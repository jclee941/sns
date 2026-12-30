import { afterEach, expect, test } from "bun:test";
import { createHmac } from "node:crypto";
import { readFile, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { acquireFileLock } from "../../../src/config/file-lock";
import type { HealthFinding, HealthResult } from "../../../src/runtime/health-types";
import { runHealth } from "../../../src/runtime/health-cli";
import {
  ATTEMPT_BACKOFF_MS,
  DEFAULT_DEFECT_COOLDOWN_MS,
  LEDGER_RETENTION_MS,
  PROXY_STATUS_STALE_MS,
  R2_STATUS_STALE_MS,
  T3_DEFECT_EVENT_TYPE,
  parseDefectCooldownMs,
  readCfInfraDefects,
  sanitizeInfraReason,
  signT3WebhookBody,
  syncT3DefectWebhook,
  validateT3DefectWebhookUrl,
  type T3DefectWebhookPayload,
} from "../../../src/runtime/t3-defect-webhook";
import { createTempDir, removeTempDir } from "../shared/temp-dir";

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map(path => removeTempDir(path)));
});

const START = Date.parse("2026-12-30T01:00:00.000Z");
const SECRET = "test-hmac-secret-0123456789abcdef";
const HOOK_URL = "https://relay.example.invalid/v1/hooks/test/task/token";

const failure = (count = 3, job = "comments", error = "none"): HealthFinding => ({
  kind: "job_failure",
  id: `failure:${job}:private-run-${count}`,
  detail: `${job}: ${count} consecutive failures; exit=1; timedOut=false; error=${error}`,
  job,
});

const healthResult = (at: number, findings: readonly HealthFinding[] = []): HealthResult => ({
  status: findings.length > 0 ? "alert" : "healthy",
  at,
  findings,
});

interface RecordedRequest {
  readonly url: string;
  readonly method: string;
  readonly redirect: RequestRedirect | undefined;
  readonly headers: Record<string, string>;
  readonly body: string;
}

function makeFakeFetch(status = 202) {
  const requests: RecordedRequest[] = [];
  let nextStatus = status;
  let shouldThrow = false;
  const fetcher = (async (input: string | URL | Request, init?: RequestInit) => {
    const rawHeaders = new Headers(init?.headers);
    const headers: Record<string, string> = {};
    rawHeaders.forEach((value, key) => { headers[key.toLowerCase()] = value; });
    requests.push({
      url: String(input),
      method: init?.method ?? "GET",
      redirect: init?.redirect,
      headers,
      body: typeof init?.body === "string" ? init.body : "",
    });
    if (shouldThrow) throw new Error("network_down");
    return new Response("ok", { status: nextStatus });
  }) as typeof fetch;
  return {
    requests,
    fetcher,
    setStatus(code: number) { nextStatus = code; shouldThrow = false; },
    setThrow(flag: boolean) { shouldThrow = flag; },
  };
}

test("validateT3DefectWebhookUrl accepts HTTPS and loopback HTTP and rejects unsafe URLs", () => {
  expect(validateT3DefectWebhookUrl(`  ${HOOK_URL}  `)).toBe(HOOK_URL);
  expect(validateT3DefectWebhookUrl("http://127.0.0.1:8787/hook")).toBe("http://127.0.0.1:8787/hook");
  expect(validateT3DefectWebhookUrl("http://localhost:9000/hook")).toBe("http://localhost:9000/hook");
  expect(validateT3DefectWebhookUrl("http://[::1]:9000/hook")).toBe("http://[::1]:9000/hook");

  for (const bad of [
    "",
    "   ",
    "http://relay.example.invalid/hook",
    "ftp://relay.example.invalid/hook",
    "https://user:pass@relay.example.invalid/hook",
    "https://@relay.example.invalid/hook",
    "https://:@relay.example.invalid/hook",
    "https://relay.example.invalid\\@evil.invalid/hook",
    "https://169.254.169.254/latest/meta-data",
    "https://[fe80::1]/hook",
    "https://relay.example.invalid/hook#frag",
    "https://relay.example.invalid/hook#",
    "https://relay.example.invalid/hook\nX-Inject: 1",
    `https://relay.example.invalid/${"a".repeat(2100)}`,
  ]) {
    expect(() => validateT3DefectWebhookUrl(bad)).toThrow();
  }
});

test("sanitizeInfraReason keeps explicit machine codes and hashes prose or bare hostnames", () => {
  expect(sanitizeInfraReason("r2_refused_mass_deletion:9442", "fallback")).toBe("r2_refused_mass_deletion:9442");
  expect(sanitizeInfraReason("country_mismatch:US", "fallback")).toBe("country_mismatch:US");
  expect(sanitizeInfraReason("probe_http_429", "fallback")).toBe("probe_http_429");
  expect(sanitizeInfraReason("TimeoutError", "fallback")).toBe("TimeoutError");

  const leakedHost = sanitizeInfraReason("getaddrinfo ENOTFOUND deadbeef0123456789abcdef01234567.r2.cloudflarestorage.com", "fallback");
  expect(leakedHost).toMatch(/^redacted_infra_error_[a-f0-9]{12}$/);
  expect(leakedHost).not.toContain("deadbeef");
  expect(leakedHost).not.toContain("cloudflarestorage");

  const prose = sanitizeInfraReason("Alice Park connection refused", "fallback");
  expect(prose).toMatch(/^redacted_infra_error_[a-f0-9]{12}$/);
  expect(prose).not.toContain("Alice");
});

test("parseDefectCooldownMs clamps bounds and falls back cleanly on invalid inputs", () => {
  expect(parseDefectCooldownMs(undefined)).toBe(DEFAULT_DEFECT_COOLDOWN_MS);
  expect(parseDefectCooldownMs("not-a-number")).toBe(DEFAULT_DEFECT_COOLDOWN_MS);
  expect(parseDefectCooldownMs("1000")).toBe(5 * 60_000);
  expect(parseDefectCooldownMs(String(48 * 3_600_000))).toBe(24 * 3_600_000);
  expect(parseDefectCooldownMs(String(3_600_000))).toBe(3_600_000);
});

test("syncT3DefectWebhook sends HMAC-SHA256 signed redacted payload with no redirects and enforces cooldown/recovery", async () => {
  const root = await createTempDir("sns-t3-defect-");
  roots.push(root);
  const ledgerPath = join(root, "defect-ledger.json");
  const fake = makeFakeFetch(202);

  const sensitiveFinding = failure(3, "comments", "Alice Park Cookie: sessionid=raw https://secret.invalid/token");
  const r1 = await syncT3DefectWebhook({
    result: healthResult(START, [sensitiveFinding]),
    ledgerPath,
    webhookUrl: HOOK_URL,
    hmacSecret: SECRET,
    fetch: fake.fetcher,
  });
  expect(r1).toBe("sent");
  expect(fake.requests).toHaveLength(1);
  const req = fake.requests[0]!;
  expect(req.url).toBe(HOOK_URL);
  expect(req.method).toBe("POST");
  expect(req.redirect).toBe("error");
  expect(req.headers["x-t3-event"]).toBe(T3_DEFECT_EVENT_TYPE);
  const expectedSig = `sha256=${createHmac("sha256", SECRET).update(req.body, "utf8").digest("hex")}`;
  expect(req.headers["x-t3-signature-256"]).toBe(expectedSig);
  expect(signT3WebhookBody(SECRET, req.body)).toBe(expectedSig);

  const payload = JSON.parse(req.body) as T3DefectWebhookPayload;
  expect(payload.schema_version).toBe("1");
  expect(payload.repository).toBe("jclee941/sns");
  expect(payload.actionable).toBe("true");
  expect(payload.event_id).toBe(req.headers["x-t3-event-id"]);
  expect(payload.coalesce_key).toBe("sns-defect-job_failure-comments");
  expect(payload.defect_count).toBe(1);
  expect(payload.defects[0]?.kind).toBe("job_failure");
  expect(payload.defects[0]?.job).toBe("comments");
  for (const leak of ["Alice", "Park", "sessionid", "secret.invalid", "private-run"]) {
    expect(req.body).not.toContain(leak);
  }
  expect((await stat(ledgerPath)).mode & 0o777).toBe(0o600);

  // Within cooldown: repeated observation does not re-dispatch.
  const r2 = await syncT3DefectWebhook({
    result: healthResult(START + 5 * 60_000, [failure(4, "comments", "Alice Park Cookie: sessionid=raw")]),
    ledgerPath,
    webhookUrl: HOOK_URL,
    hmacSecret: SECRET,
    fetch: fake.fetcher,
  });
  expect(r2).toBe("synced");
  expect(fake.requests).toHaveLength(1);

  // Monotonic clock guard ignores older or identical timestamps.
  const rOld = await syncT3DefectWebhook({
    result: healthResult(START + 5 * 60_000, [failure(5, "exchange")]),
    ledgerPath,
    webhookUrl: HOOK_URL,
    hmacSecret: SECRET,
    fetch: fake.fetcher,
  });
  expect(rOld).toBe("synced");
  expect(fake.requests).toHaveLength(1);

  // Incomplete evidence (evidence_unavailable) cannot reset cooldown.
  const incomplete: HealthFinding = { kind: "evidence_unavailable", id: "e1", detail: "deals: missing" };
  await syncT3DefectWebhook({
    result: healthResult(START + 10 * 60_000, [incomplete]),
    ledgerPath,
    webhookUrl: HOOK_URL,
    hmacSecret: SECRET,
    fetch: fake.fetcher,
  });
  await syncT3DefectWebhook({
    result: healthResult(START + 15 * 60_000, [incomplete]),
    ledgerPath,
    webhookUrl: HOOK_URL,
    hmacSecret: SECRET,
    fetch: fake.fetcher,
  });
  const countBeforeRelapse = fake.requests.length;
  const rStillCooled = await syncT3DefectWebhook({
    result: healthResult(START + 20 * 60_000, [sensitiveFinding]),
    ledgerPath,
    webhookUrl: HOOK_URL,
    hmacSecret: SECRET,
    fetch: fake.fetcher,
  });
  expect(rStillCooled).toBe("synced");
  expect(fake.requests).toHaveLength(countBeforeRelapse);

  // Two consecutive complete healthy observations reset cooldown so genuine recurrence fires immediately.
  await syncT3DefectWebhook({
    result: healthResult(START + 25 * 60_000, []),
    ledgerPath,
    webhookUrl: HOOK_URL,
    hmacSecret: SECRET,
    fetch: fake.fetcher,
  });
  await syncT3DefectWebhook({
    result: healthResult(START + 30 * 60_000, []),
    ledgerPath,
    webhookUrl: HOOK_URL,
    hmacSecret: SECRET,
    fetch: fake.fetcher,
  });
  const rRelapse = await syncT3DefectWebhook({
    result: healthResult(START + 35 * 60_000, [sensitiveFinding]),
    ledgerPath,
    webhookUrl: HOOK_URL,
    hmacSecret: SECRET,
    fetch: fake.fetcher,
  });
  expect(rRelapse).toBe("sent");
  expect(fake.requests).toHaveLength(countBeforeRelapse + 1);
});

test("failed delivery applies attempt backoff, lock contention returns busy, and retention prunes expired entries", async () => {
  const root = await createTempDir("sns-t3-backoff-");
  roots.push(root);
  const ledgerPath = join(root, "defect-ledger.json");
  const fake = makeFakeFetch(503);

  const r1 = await syncT3DefectWebhook({
    result: healthResult(START, [failure()]),
    ledgerPath,
    webhookUrl: HOOK_URL,
    hmacSecret: SECRET,
    fetch: fake.fetcher,
  });
  expect(r1).toBe("error");
  expect(fake.requests).toHaveLength(1);

  // Lock contention returns "busy" without network call.
  const held = await acquireFileLock(`${ledgerPath}.flock`, { wait: false });
  expect(held).not.toBeNull();
  try {
    const busy = await syncT3DefectWebhook({
      result: healthResult(START + ATTEMPT_BACKOFF_MS, [failure()]),
      ledgerPath,
      webhookUrl: HOOK_URL,
      hmacSecret: SECRET,
      fetch: fake.fetcher,
    });
    expect(busy).toBe("busy");
    expect(fake.requests).toHaveLength(1);
  } finally {
    await held!.close();
  }

  // Within ATTEMPT_BACKOFF_MS: suppressed instead of hammering unreachable endpoint every 5 minutes.
  const r2 = await syncT3DefectWebhook({
    result: healthResult(START + 5 * 60_000, [failure()]),
    ledgerPath,
    webhookUrl: HOOK_URL,
    hmacSecret: SECRET,
    fetch: fake.fetcher,
  });
  expect(r2).toBe("synced");
  expect(fake.requests).toHaveLength(1);

  // After backoff expires and relay recovers: dispatches once and starts full cooldown.
  fake.setStatus(202);
  const r3 = await syncT3DefectWebhook({
    result: healthResult(START + ATTEMPT_BACKOFF_MS, [failure()]),
    ledgerPath,
    webhookUrl: HOOK_URL,
    hmacSecret: SECRET,
    fetch: fake.fetcher,
  });
  expect(r3).toBe("sent");
  expect(fake.requests).toHaveLength(2);

  // Even under incomplete observations, expired dispatched entries older than retention + cooldown are pruned.
  const incomplete: HealthFinding = { kind: "evidence_unavailable", id: "e1", detail: "deals: missing" };
  await syncT3DefectWebhook({
    result: healthResult(START + ATTEMPT_BACKOFF_MS + LEDGER_RETENTION_MS + 60_000, [incomplete]),
    ledgerPath,
    webhookUrl: HOOK_URL,
    hmacSecret: SECRET,
    fetch: fake.fetcher,
  });
  const saved = JSON.parse(await readFile(ledgerPath, "utf8")) as { entries: Record<string, unknown> };
  expect(Object.keys(saved.entries)).toHaveLength(1);
});

test("Cloudflare R2 and proxy local status probes validate schema, detect staleness/ok=false, and block incomplete recovery reset", async () => {
  const root = await createTempDir("sns-t3-infra-");
  roots.push(root);
  const ledgerPath = join(root, "defect-ledger.json");
  const r2StatusPath = join(root, "r2-status.json");
  const proxyStatusPath = join(root, "proxy-status.json");
  const fake = makeFakeFetch(202);

  // Missing status files (ENOENT) yield zero defects.
  expect(await readCfInfraDefects({ r2StatusPath, proxyStatusPath }, START)).toEqual([]);

  // Empty objects, missing timestamps on ok:true, and future timestamps are rejected as invalid (never silently healthy).
  await writeFile(r2StatusPath, "{}");
  await writeFile(proxyStatusPath, JSON.stringify({ ok: true, checkedAt: START + 10 * 60_000 }));
  expect((await readCfInfraDefects({ r2StatusPath, proxyStatusPath }, START)).map(d => d.reason)).toEqual([
    "r2_status_invalid",
    "proxy_status_invalid",
  ]);
  await writeFile(r2StatusPath, JSON.stringify({ ok: true }));
  expect((await readCfInfraDefects({ r2StatusPath }, START)).map(d => d.reason)).toEqual(["r2_status_invalid"]);

  // Corrupt JSON reports unreadable, while stale r2-sync and ok:false proxy report exact sanitized reasons.
  await writeFile(r2StatusPath, "{not-json");
  await writeFile(proxyStatusPath, JSON.stringify({ ok: false, reason: "country_mismatch:US", checkedAt: START }));
  expect((await readCfInfraDefects({ r2StatusPath, proxyStatusPath }, START)).map(d => d.reason)).toEqual([
    "r2_status_unreadable",
    "country_mismatch:US",
  ]);

  await writeFile(r2StatusPath, JSON.stringify({
    ok: true,
    lastSweepOk: true,
    lastSweepAt: START - R2_STATUS_STALE_MS - 60_000,
  }));
  await writeFile(proxyStatusPath, JSON.stringify({
    ok: true,
    country: "KR",
    checkedAt: START - PROXY_STATUS_STALE_MS - 60_000,
  }));

  // Tick 1: streak=1 < INFRA_STREAK_THRESHOLD (2) -> recorded, not yet dispatched.
  const tick1 = await syncT3DefectWebhook({
    result: healthResult(START, []),
    ledgerPath,
    webhookUrl: HOOK_URL,
    hmacSecret: SECRET,
    infraPaths: { r2StatusPath, proxyStatusPath },
    fetch: fake.fetcher,
  });
  expect(tick1).toBe("synced");
  expect(fake.requests).toHaveLength(0);

  // Tick 2: streak=2 -> dispatches both sustained Cloudflare infra defects in one signed batch.
  const tick2 = await syncT3DefectWebhook({
    result: healthResult(START + 5 * 60_000, []),
    ledgerPath,
    webhookUrl: HOOK_URL,
    hmacSecret: SECRET,
    infraPaths: { r2StatusPath, proxyStatusPath },
    fetch: fake.fetcher,
  });
  expect(tick2).toBe("sent");
  expect(fake.requests).toHaveLength(1);
  const payload = JSON.parse(fake.requests[0]!.body) as T3DefectWebhookPayload;
  expect(payload.defect_count).toBe(2);
  expect(payload.defects.map(d => [d.kind, d.job, d.reason])).toEqual([
    ["cf_r2_sync_failure", "r2-sync", "r2_sync_stale"],
    ["cf_proxy_unhealthy", "proxy-bridge", "proxy_probe_stale"],
  ]);

  // Corrupt status file cannot reset cooldown of previously dispatched infra defects.
  await writeFile(r2StatusPath, "{bad");
  await writeFile(proxyStatusPath, JSON.stringify({ ok: true, country: "KR", checkedAt: START + 10 * 60_000 }));
  await syncT3DefectWebhook({
    result: healthResult(START + 10 * 60_000, []),
    ledgerPath,
    webhookUrl: HOOK_URL,
    hmacSecret: SECRET,
    infraPaths: { r2StatusPath, proxyStatusPath },
    fetch: fake.fetcher,
  });
  await syncT3DefectWebhook({
    result: healthResult(START + 15 * 60_000, []),
    ledgerPath,
    webhookUrl: HOOK_URL,
    hmacSecret: SECRET,
    infraPaths: { r2StatusPath, proxyStatusPath },
    fetch: fake.fetcher,
  });
  const countBeforeCheck = fake.requests.length;
  // Restoring stale proxy defect stays cooled down because incomplete status never proved recovery.
  await writeFile(r2StatusPath, JSON.stringify({ ok: true, lastSweepOk: true, lastSweepAt: START + 20 * 60_000 }));
  await writeFile(proxyStatusPath, JSON.stringify({ ok: true, country: "KR", checkedAt: START - PROXY_STATUS_STALE_MS - 60_000 }));
  await syncT3DefectWebhook({
    result: healthResult(START + 20 * 60_000, []),
    ledgerPath,
    webhookUrl: HOOK_URL,
    hmacSecret: SECRET,
    infraPaths: { r2StatusPath, proxyStatusPath },
    fetch: fake.fetcher,
  });
  const stillCooled = await syncT3DefectWebhook({
    result: healthResult(START + 25 * 60_000, []),
    ledgerPath,
    webhookUrl: HOOK_URL,
    hmacSecret: SECRET,
    infraPaths: { r2StatusPath, proxyStatusPath },
    fetch: fake.fetcher,
  });
  expect(stillCooled).toBe("synced");
  expect(fake.requests).toHaveLength(countBeforeCheck);
});

test("runHealth enforces fail-closed protected grant, surfaces misconfiguration as error, and fails open on delivery/ledger errors", async () => {
  const root = await createTempDir("sns-t3-cli-");
  roots.push(root);
  const config = {
    version: 1,
    outcomesDir: join(root, "outcomes"),
    jobs: ["comments"],
    dataDir: join(root, "data"),
    accountId: "123",
    ledgerPath: join(root, "health.json"),
  };
  const fake = makeFakeFetch(202);
  let credentialReads = 0;

  // `check` never reads credentials or touches network.
  const checkRes = await runHealth(["check"], {
    ambient: { SNS_HEALTH_CONFIG: "/config", SNS_T3_DEFECT_WEBHOOK_ENV_PATH: "/protected" },
    now: () => START,
    readConfig: async () => config,
    readCredentials: async () => { credentialReads++; return {}; },
    transport: { timeoutMs: 1000, fetch: async () => { throw new Error("not allowed"); } },
    defectWebhookFetch: fake.fetcher,
  });
  expect(checkRes.value.defectWebhook).toBeUndefined();
  expect(credentialReads).toBe(0);
  expect(fake.requests).toHaveLength(0);

  // Ambient SNS_T3_DEFECT_WEBHOOK_ENABLED=true cannot enable dispatch without protected file grant.
  const denied = await runHealth(["execute"], {
    ambient: {
      SNS_HEALTH_CONFIG: "/config",
      SNS_T3_DEFECT_WEBHOOK_ENV_PATH: "/protected",
      SNS_T3_DEFECT_WEBHOOK_ENABLED: "true",
    },
    now: () => START,
    readConfig: async () => config,
    readCredentials: async () => ({
      SNS_T3_DEFECT_WEBHOOK_URL: HOOK_URL,
      SNS_T3_DEFECT_WEBHOOK_SECRET: SECRET,
    }),
    transport: { timeoutMs: 1000, fetch: async () => { throw new Error("not allowed"); } },
    defectWebhookFetch: fake.fetcher,
  });
  expect(denied.code).toBe(0);
  expect(denied.value.defectWebhook).toBe("disabled");
  expect(fake.requests).toHaveLength(0);

  // Protected grant with invalid URL or missing secret surfaces "error" (never silently "disabled") while staying fail-open.
  const badUrl = await runHealth(["execute"], {
    ambient: { SNS_HEALTH_CONFIG: "/config", SNS_T3_DEFECT_WEBHOOK_ENV_PATH: "/protected" },
    now: () => START + 30_000,
    readConfig: async () => config,
    readCredentials: async () => ({
      SNS_T3_DEFECT_WEBHOOK_ENABLED: "true",
      SNS_T3_DEFECT_WEBHOOK_URL: "http://relay.example.invalid/insecure",
      SNS_T3_DEFECT_WEBHOOK_SECRET: SECRET,
    }),
    transport: { timeoutMs: 1000, fetch: async () => { throw new Error("not allowed"); } },
    defectWebhookFetch: fake.fetcher,
  });
  expect(badUrl.code).toBe(0);
  expect(badUrl.value.defectWebhook).toBe("error");

  const missingSecret = await runHealth(["execute"], {
    ambient: { SNS_HEALTH_CONFIG: "/config", SNS_T3_DEFECT_WEBHOOK_ENV_PATH: "/protected" },
    now: () => START + 45_000,
    readConfig: async () => config,
    readCredentials: async () => ({
      SNS_T3_DEFECT_WEBHOOK_ENABLED: "true",
      SNS_T3_DEFECT_WEBHOOK_URL: HOOK_URL,
    }),
    transport: { timeoutMs: 1000, fetch: async () => { throw new Error("not allowed"); } },
    defectWebhookFetch: fake.fetcher,
  });
  expect(missingSecret.code).toBe(0);
  expect(missingSecret.value.defectWebhook).toBe("error");

  // Protected grant enables signed webhook dispatch; ambient false can still restrict it.
  const restricted = await runHealth(["execute"], {
    ambient: {
      SNS_HEALTH_CONFIG: "/config",
      SNS_T3_DEFECT_WEBHOOK_ENV_PATH: "/protected",
      SNS_T3_DEFECT_WEBHOOK_ENABLED: "false",
    },
    now: () => START + 60_000,
    readConfig: async () => config,
    readCredentials: async () => ({
      SNS_T3_DEFECT_WEBHOOK_ENABLED: "true",
      SNS_T3_DEFECT_WEBHOOK_URL: HOOK_URL,
      SNS_T3_DEFECT_WEBHOOK_SECRET: SECRET,
    }),
    transport: { timeoutMs: 1000, fetch: async () => { throw new Error("not allowed"); } },
    defectWebhookFetch: fake.fetcher,
  });
  expect(restricted.value.defectWebhook).toBe("disabled");

  // Corrupt defect ledger stays fail-open (exit code 0, defectWebhook="error").
  await writeFile(`${config.ledgerPath}.t3-defect.json`, "{corrupt-ledger");
  const corruptLedger = await runHealth(["execute"], {
    ambient: { SNS_HEALTH_CONFIG: "/config", SNS_T3_DEFECT_WEBHOOK_ENV_PATH: "/protected" },
    now: () => START + 90_000,
    readConfig: async () => config,
    readCredentials: async () => ({
      SNS_T3_DEFECT_WEBHOOK_ENABLED: "true",
      SNS_T3_DEFECT_WEBHOOK_URL: HOOK_URL,
      SNS_T3_DEFECT_WEBHOOK_SECRET: SECRET,
    }),
    transport: { timeoutMs: 1000, fetch: async () => { throw new Error("not allowed"); } },
    defectWebhookFetch: fake.fetcher,
  });
  expect(corruptLedger.code).toBe(0);
  expect(corruptLedger.value.defectWebhook).toBe("error");

  // Network failure on defect webhook stays fail-open (exit code 0, defectWebhook="error").
  await writeFile(`${config.ledgerPath}.t3-defect.json`, JSON.stringify({ version: 1, observedAt: 0, entries: {} }));
  fake.setThrow(true);
  const failedDelivery = await runHealth(["execute"], {
    ambient: {
      SNS_HEALTH_CONFIG: "/config",
      SNS_T3_DEFECT_WEBHOOK_ENV_PATH: "/protected",
    },
    now: () => START + 120_000,
    readConfig: async () => config,
    readCredentials: async () => ({
      SNS_T3_DEFECT_WEBHOOK_ENABLED: "true",
      SNS_T3_DEFECT_WEBHOOK_URL: HOOK_URL,
      SNS_T3_DEFECT_WEBHOOK_SECRET: SECRET,
    }),
    transport: { timeoutMs: 1000, fetch: async () => { throw new Error("not allowed"); } },
    defectWebhookFetch: fake.fetcher,
  });
  expect(failedDelivery.code).toBe(0);
  expect(failedDelivery.value.defectWebhook).toBe("error");
  expect(fake.requests).toHaveLength(1);
});
