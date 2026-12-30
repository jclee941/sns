import { afterEach, expect, test } from "bun:test";
import { mkdir, readFile, readdir, rm, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { checkHealth, executeHealth, OUTCOME_CLOCK_SKEW_MS, parseHealthConfig } from "../../../src/runtime/health";
import type { HealthConfig } from "../../../src/runtime/health";
import { runHealth } from "../../../src/runtime/health-cli";
import { createReciprocityStore } from "../../../src/engagement/reciprocity-journal";
import { renderHealthAlert, renderHealthRecovery } from "../../../src/runtime/health-alert";
import { nextJobOutcome, observeButtonOutput, parseJobOutcome, readJobOutcome, saveJobOutcome, trackPublishRun } from "../../../src/runtime/job-outcomes";
import { startScheduler } from "../../../src/runtime/scheduler";
import type { ReviewTelegramTransport } from "../../../src/review/review-telegram";
import { createTempDir, removeTempDir } from "../shared/temp-dir";

const now = Date.parse("2026-11-15T05:00:00.000Z");
const roots: string[] = [];
afterEach(async () => { await Promise.all(roots.splice(0).map(root => removeTempDir(root))); });
async function fixture() {
  const root = await createTempDir("sns-health-"); roots.push(root);
  const config = parseHealthConfig({ version: 1, outcomesDir: join(root, "outcomes"), jobs: ["card-news", "review-buttons"],
    dataDir: join(root, "data"), accountId: "123", ledgerPath: join(root, "alerts", "ledger.json"),
    chatId: "-100123456", topicId: 57 });
  const outcome = async (job: string, code = 0, runId = `${job}-run`, reason: "account_mismatch" | "bot_mismatch" | null = null) =>
    saveJobOutcome(config.outcomesDir, { job, runId, finishedAt: now, exitCode: code, timedOut: false, error: null, reason });
  await outcome("card-news"); await outcome("review-buttons");
  const claims = async (age = 31 * 60_000, status = "claimed") => {
    await mkdir(config.dataDir, { recursive: true });
    const path = join(config.dataDir, "card-news-requests-123.json");
    await writeFile(path, JSON.stringify({ version: 1, binding: JSON.stringify({ account: { id: "123" } }), control: null,
      requests: [{ id: "card-1", requestedAt: new Date(now - age).toISOString(), source: "text", requesterId: "42", status, reason: null }] }));
    await utimes(path, new Date(now - age), new Date(now - age));
    return path;
  };
  return { config, root, outcome, claims };
}
function telegram(mode: "sent" | "uncertain" | "rejected" | "bot" | "nonforum" = "sent") {
  const calls: { method: string; body: Record<string, unknown> }[] = [];
  const transport: ReviewTelegramTransport = { timeoutMs: 1000, fetch: async (url, init) => {
    const method = url.split("/").at(-1)!;
    const body = JSON.parse(String(init.body)) as Record<string, unknown>;
    calls.push({ method, body });
    if (method === "getMe") return Response.json({ ok: true, result: { id: 19, is_bot: true, username: mode === "bot" ? "wrong_bot" : "health_bot" } });
    if (method === "getChat") return Response.json({ ok: true, result: { id: -100123456, type: "supergroup", is_forum: mode !== "nonforum" } });
    if (mode === "uncertain") throw new Error("transport failed after dispatch");
    if (mode === "rejected") return Response.json({ ok: false }, { status: 403 });
    return Response.json({ ok: true, result: { message_id: 99, message_thread_id: 57, chat: { id: -100123456 } } });
  } };
  return { calls, ports: { now: () => now, transport, telegram: { token: `123456:${"a".repeat(35)}`, expectedBotUsername: "health_bot" } } };
}

test("default threshold is ten and forum route requires an explicit non-General topic", () => {
  const raw = { version: 1, outcomesDir: "/tmp/outcomes", jobs: ["review-buttons"], dataDir: "/tmp/data", accountId: "123", ledgerPath: "/tmp/ledger" };
  expect(parseHealthConfig(raw).consecutiveFailures).toBe(10);
  for (const fields of [{ chatId: "123" }, { topicId: 1 }, { topicId: 0 }, { jobs: ["unknown"] }, { consecutiveFailures: 0 }, { outcomesDir: "relative" }])
    expect(() => parseHealthConfig({ ...raw, ...fields })).toThrow();
});
test("healthy check performs no writes and no credential or Telegram access", async () => {
  const { config, root } = await fixture();
  const fake = telegram();
  const before = await readdir(root);
  const result = await runHealth(["check", "--config", "/unused"], { ambient: {}, now: () => now,
    readConfig: async () => config, readCredentials: async () => { throw new Error("must not read"); }, transport: fake.ports.transport });
  expect(result.code).toBe(0); expect(result.value.status).toBe("healthy");
  expect(fake.calls).toEqual([]); expect(await readdir(root)).toEqual(before);
});
test("ownerless and malformed account locks alert without recovery; other accounts do not", async () => {
  const { config } = await fixture(), lock = join(config.dataDir, "reciprocity-123.json.lock");
  await mkdir(join(config.dataDir, "reciprocity-456.json.lock"), { recursive: true });
  expect((await checkHealth(config, now)).status).toBe("healthy");
  const store = createReciprocityStore(config.dataDir, config.accountId, { now: () => now });
  expect(await store.lock()).toBe(true);
  expect((await checkHealth(config, now)).status).toBe("healthy"); await store.unlock();
  await mkdir(lock);
  for (const malformed of [false, true]) {
    if (malformed) await writeFile(join(lock, "owner.json"), "{", { mode: 0o600 });
    const before = await readdir(config.dataDir);
    const result = await checkHealth(config, now);
    expect(result.findings).toEqual([expect.objectContaining({ id: expect.stringMatching(/^legacy-account-lock:123:/),
      detail: expect.stringContaining("automatic recovery refused") })]);
    expect(await store.lock()).toBe(false);
    expect(await readdir(config.dataDir)).toEqual(before);
    expect(await readdir(lock)).toEqual(malformed ? ["owner.json"] : []);
    if (malformed) expect(await readFile(join(lock, "owner.json"), "utf8")).toBe("{");
  }
});
test("failed exits are counted across persisted runs, threshold configurable, and success resets the incident", async () => {
  const { config, outcome } = await fixture();
  for (let i = 1; i <= 9; i++) await outcome("card-news", 1, `fail-${i}`);
  expect((await checkHealth(config, now)).findings).toEqual([]);
  expect((await checkHealth({ ...config, consecutiveFailures: 9 }, now)).findings[0]?.kind).toBe("job_failure");
  await outcome("card-news", 1, "fail-10");
  const failure = await readJobOutcome(config.outcomesDir, "card-news");
  expect(failure).toMatchObject({ consecutiveFailures: 10, failureRunId: "fail-1", exitCode: 1 });
  expect((await checkHealth(config, now)).findings[0]?.id).toBe("failure:card-news:fail-1");
  await outcome("card-news");
  expect((await readJobOutcome(config.outcomesDir, "card-news"))?.consecutiveFailures).toBe(0);
  expect((await checkHealth(config, now)).status).toBe("healthy");
});
test.each(["account_mismatch", "bot_mismatch"] as const)("review-buttons %s alerts immediately", async reason => {
  const { config, outcome } = await fixture();
  await outcome("review-buttons", 1, "mismatch", reason);
  expect((await checkHealth(config, now)).findings).toEqual([
    expect.objectContaining({ kind: "review_mismatch", detail: `review-buttons: ${reason}` }),
  ]);
});
test("stale claim alerts without altering the claim, source bytes or draft directory", async () => {
  const { config, claims } = await fixture();
  const path = await claims(), before = await readFile(path, "utf8");
  const fake = telegram();
  expect((await executeHealth(config, fake.ports)).status).toBe("sent");
  expect((await checkHealth(config, now)).findings[0]?.kind).toBe("stale_card_claim");
  expect(await readFile(path, "utf8")).toBe(before);
  expect(await readdir(config.dataDir)).toEqual(["card-news-requests-123.json"]);
});
test("recent queue modification cannot prove an old request was claimed thirty minutes ago", async () => {
  const { config, claims } = await fixture();
  const path = await claims(60 * 60_000);
  await utimes(path, new Date(now), new Date(now));
  expect((await checkHealth(config, now)).status).toBe("healthy");
});
test.each(["pending", "done", "failed"])("an old %s card request is not a stale claim", async status => {
  const { config, claims } = await fixture(); await claims(60 * 60_000, status);
  expect((await checkHealth(config, now)).status).toBe("healthy");
});
test("a draft referencing the request excludes the stale claim", async () => {
  const { config, claims } = await fixture(); await claims();
  await mkdir(join(config.dataDir, "drafts"));
  await writeFile(join(config.dataDir, "drafts", "candidate.json"), JSON.stringify({ id: "candidate", cardCandidate: { requestId: "card-1" } }));
  expect((await checkHealth(config, now)).status).toBe("healthy");
});
test("missing or malformed outcome evidence is unavailable rather than healthy", async () => {
  const { config } = await fixture();
  await rm(join(config.outcomesDir, "card-news.json"));
  await writeFile(join(config.outcomesDir, "review-buttons.json"), "{}");
  expect((await checkHealth(config, now)).findings.map(f => f.kind)).toEqual(["evidence_unavailable", "evidence_unavailable"]);
});
test("an outcome finished while the check scanned is current evidence; a far-future one is unavailable", async () => {
  const { config, outcome } = await fixture();
  await saveJobOutcome(config.outcomesDir, { job: "card-news", runId: "scan", finishedAt: now + 1, exitCode: 0, timedOut: false, error: null, reason: null });
  const scanned = await checkHealth(config, now);
  expect(scanned.findings).toEqual([]);
  expect(scanned.healthyJobs).toEqual(["card-news", "review-buttons"]);
  await saveJobOutcome(config.outcomesDir, { job: "card-news", runId: "future", finishedAt: now + OUTCOME_CLOCK_SKEW_MS + 1, exitCode: 0, timedOut: false, error: null, reason: null });
  expect((await checkHealth(config, now)).findings.map(f => f.kind)).toEqual(["evidence_unavailable"]);
  await outcome("card-news", 1, "failed");
  expect((await checkHealth(config, now)).healthyJobs).toEqual(["review-buttons"]);
});
test("a proven live FIFO wait is not stale; neither coalescing nor entry hides a real failure", async () => {
  const { config, outcome } = await fixture();
  const jobs = { ...config, jobs: ["comments"], consecutiveFailures: 1 };
  const late = now + 2 * 3_600_000;
  const active = await trackPublishRun(config.outcomesDir, "comments");
  const kinds = async (at: number) => (await checkHealth(jobs, at)).findings.map(f => f.kind);
  try {
    expect(await kinds(late)).toEqual([]); // even its first completed receipt can be behind the queue
    await outcome("comments", 1);
    expect(await kinds(late)).toEqual(["job_failure"]);
    active.entered(late);
    expect(await kinds(late)).toEqual(["job_failure"]);
    expect(await kinds(late + 21 * 60_000)).toEqual(["stale_outcome", "job_failure"]);
  } finally { await active.close(); }
  expect(await kinds(late)).toEqual(["stale_outcome", "job_failure"]); // a leftover file is not proof
});
test("foreign card account evidence is not interpreted as this account's claims", async () => {
  const { config, claims } = await fixture(); const path = await claims();
  const text = await readFile(path, "utf8"); await writeFile(path, text.replace('123', '456'));
  expect((await checkHealth(config, now)).findings[0]?.kind).toBe("evidence_unavailable");
});
test("missing config or topic is no_action without credentials, ledger creation or network", async () => {
  const { config, root, claims } = await fixture(); await claims();
  const fake = telegram();
  const { topicId: _topicId, ...withoutTopic } = config;
  for (const configured of [false, true]) {
    const result = await runHealth(["execute"], { ambient: configured ? { SNS_HEALTH_CONFIG: "/unused" } : {},
      now: () => now, readConfig: async () => withoutTopic,
      readCredentials: async () => { throw new Error("must not read"); }, transport: fake.ports.transport });
    expect(result.value.status).toBe("no_action");
  }
  expect(fake.calls).toEqual([]); expect(await readdir(root)).not.toContain("alerts");
});
test("reservation exists before transport and repeated failures never send again for the same incident", async () => {
  const { config, claims } = await fixture(); await claims();
  const fake = telegram(), original = fake.ports.transport.fetch;
  const transport: ReviewTelegramTransport = { ...fake.ports.transport, fetch: async (url, init) => {
    const ledger = JSON.parse(await readFile(config.ledgerPath, "utf8")) as { batches: { state: string }[] };
    expect(ledger.batches[0]?.state).toBe("sending");
    return original(url, init);
  } };
  expect((await executeHealth(config, { ...fake.ports, transport })).status).toBe("sent");
  expect((await executeHealth(config, fake.ports)).reason).toBe("already_reserved");
  const send = fake.calls.filter(c => c.method === "sendMessage");
  expect(send).toHaveLength(1); expect(send[0]?.body["message_thread_id"]).toBe(57);
  expect(send[0]?.body["chat_id"]).toBe(-100123456);
});
test.each(["uncertain", "rejected", "bot", "nonforum"] as const)("%s Telegram delivery is never automatically retried", async mode => {
  const { config, claims } = await fixture(); await claims();
  const fake = telegram(mode);
  expect(["uncertain", "rejected"]).toContain((await executeHealth(config, fake.ports)).status);
  const count = fake.calls.length;
  expect((await executeHealth(config, fake.ports)).reason).toBe("already_reserved");
  expect(fake.calls).toHaveLength(count);
  if (mode === "bot" || mode === "nonforum") expect(fake.calls.some(c => c.method === "sendMessage")).toBe(false);
});
test("a leftover sending reservation and a stale ledger lock never permit a resend", async () => {
  const { config, claims } = await fixture(); await claims(); const fake = telegram();
  await executeHealth(config, fake.ports);
  const ledger = JSON.parse(await readFile(config.ledgerPath, "utf8")) as { batches: Record<string, unknown>[] };
  ledger.batches = ledger.batches.map(({ settledAt: _at, messageId: _message, ...batch }) => ({ ...batch, state: "sending" }));
  await writeFile(config.ledgerPath, JSON.stringify(ledger));
  fake.calls.splice(0);
  expect((await executeHealth(config, fake.ports)).reason).toBe("already_reserved");
  await mkdir(`${config.ledgerPath}.lock`);
  expect((await executeHealth(config, fake.ports)).reason).toBe("ledger_busy");
  expect(fake.calls).toEqual([]);
});
test("route changes do not redirect an existing alert ledger", async () => {
  const { config, claims } = await fixture(); await claims(); const fake = telegram();
  await executeHealth(config, fake.ports); fake.calls.splice(0);
  expect((await executeHealth({ ...config, topicId: 58 }, fake.ports)).reason).toBe("route_mismatch");
  expect(fake.calls).toEqual([]);
});
test("bounded stdout observation forwards bytes and retains only exact mismatch reasons", async () => {
  const chunks = ['{"status":"error","rea', 'son":"account_mismatch"}\n', "x".repeat(9000) + '\n', '{"status":"error","reason":"secret-provider-text"}\n'];
  const forwarded: string[] = [];
  const stream = new ReadableStream<Uint8Array>({ start(controller) {
    chunks.forEach(chunk => controller.enqueue(new TextEncoder().encode(chunk))); controller.close();
  } });
  expect(await observeButtonOutput(stream, async chunk => { forwarded.push(new TextDecoder().decode(chunk)); })).toBe("account_mismatch");
  expect(forwarded.join("")).toBe(chunks.join(""));
});
test("scheduler persists settled errors, mismatch reasons and spawn failures before stop resolves", async () => {
  const { config } = await fixture();
  for (const mode of ["exit", "spawn"] as const) {
    let tick = () => {};
    const scheduler = startScheduler("review-buttons", {
      cron: (_schedule, callback) => { tick = callback; return { stop() {} }; },
      spawn: () => {
        if (mode === "spawn") throw new Error("fixture spawn");
        return { exited: Promise.resolve(1), outcomeReason: Promise.resolve("account_mismatch"), killGroup() {} };
      },
      now: () => now, deadline: () => () => {}, log() {},
      recordOutcome: outcome => saveJobOutcome(config.outcomesDir, outcome),
    });
    tick(); await scheduler.stop();
    expect(await readJobOutcome(config.outcomesDir, "review-buttons")).toMatchObject(mode === "exit"
      ? { reason: "account_mismatch", consecutiveFailures: 1 } : { error: "spawn_failed", consecutiveFailures: 2 });
  }
});
test("outcome parser rejects inconsistent streak evidence", () => {
  expect(() => parseJobOutcome({ version: 1, job: "card-news", runId: "r", finishedAt: now,
    exitCode: 1, timedOut: false, error: null, reason: null, consecutiveFailures: 0, failureRunId: null })).toThrow();
});

test("busy exits preserve failure streaks and last failure across bounded durable history", async () => {
  const { config, outcome } = await fixture();
  await outcome("card-news", 75, "busy-first");
  expect(await readJobOutcome(config.outcomesDir, "card-news")).toMatchObject({ consecutiveFailures: 0, failureRunId: null });
  await outcome("card-news", 1, "failed");
  const failed = await readJobOutcome(config.outcomesDir, "card-news");
  for (let i = 0; i < 250; i++) await outcome("card-news", 75, `busy-${i}`);
  const busy = await readJobOutcome(config.outcomesDir, "card-news");
  expect(busy).toMatchObject({ consecutiveFailures: 1, failureRunId: "failed", repeatedFailure: failed?.repeatedFailure });
  expect(busy?.history).toHaveLength(200);
  expect(busy?.history?.[0]?.runId).toBe("busy-50");
  await outcome("card-news", 1, "failed-again");
  expect(await readJobOutcome(config.outcomesDir, "card-news")).toMatchObject({
    consecutiveFailures: 2, repeatedFailure: { key: "exit_1", count: 2 } });
  await outcome("card-news", 0, "success");
  expect(await readJobOutcome(config.outcomesDir, "card-news")).toMatchObject({ consecutiveFailures: 0, repeatedFailure: null });
});

test("an outcome older than the longest schedule gap plus the job timeout and grace is stale, once per last run", async () => {
  const { config } = await fixture();
  // review-buttons: one-minute gap + 120 s timeout + 10 min grace.
  const limit = now + 60_000 + 120_000 + 10 * 60_000;
  expect((await checkHealth(config, limit)).status).toBe("healthy");
  expect((await checkHealth(config, limit + 1)).findings).toEqual([
    expect.objectContaining({ id: "stale:review-buttons:review-buttons-run", kind: "stale_outcome" })]);
});

test("the split engagement schedules use their exact maximum gaps without relaxing the 10-minute grace", async () => {
  const { config, outcome } = await fixture();
  for (const [job, maxGapMin, timeoutMin] of [
    ["followers", 16, 10],
    ["exchange", 31, 20],
    ["invitations", 30, 15],
  ] as const) {
    await outcome(job);
    const pending = { ...config, jobs: [job] };
    const limit = now + (maxGapMin + timeoutMin + 10) * 60_000;
    expect((await checkHealth(pending, limit)).findings).toEqual([]);
    expect((await checkHealth(pending, limit + 1)).findings).toContainEqual(
      expect.objectContaining({ kind: "stale_outcome", job }));
  }
});

test("active repeated-failure backoff extends the stale_outcome deadline to the post-backoff fire without hiding real stalls", async () => {
  const { config } = await fixture();
  const followersConfig = { ...config, jobs: ["followers"], consecutiveFailures: 10 };
  const staleOf = async (cfg: HealthConfig, at: number) =>
    (await checkHealth(cfg, at)).findings.filter(finding => finding.kind === "stale_outcome");

  // Three identical timeout failures ending at 23:55:23 KST -> 30m backoff until 00:25:23 KST ->
  // next scheduled fire is 00:35:00 KST; deadline is 00:35:00 + 10m timeout + 10m grace = 00:55:00 KST.
  const t3 = Date.parse("2026-12-30T23:55:23+09:00");
  for (let i = 1; i <= 3; i++) {
    await saveJobOutcome(config.outcomesDir, {
      job: "followers", runId: `to-${i}`, finishedAt: t3 - (3 - i) * 15 * 60_000,
      exitCode: 143, timedOut: true, error: null, reason: null,
    });
  }
  // 44.6m after t3 (> 36m regular window): still inside the backoff + next-fire budget, so no false stale_outcome.
  expect(await staleOf(followersConfig, Date.parse("2026-12-31T00:40:00+09:00"))).toEqual([]);
  const backoffDeadline = Date.parse("2026-12-31T00:55:00+09:00");
  expect(await staleOf(followersConfig, backoffDeadline)).toEqual([]);
  // Once the post-backoff fire + timeout + grace passes with no finished run, stale_outcome still alerts.
  expect(await staleOf(followersConfig, backoffDeadline + 1)).toEqual([
    expect.objectContaining({ id: "stale:followers:to-3", kind: "stale_outcome", job: "followers" }),
  ]);

  // Deal-hour schedule awareness + exact-minute boundary:
  // 11:36:00.000 + 30m = 12:06:00.000 (exact deal-hour tick eligible immediately -> deadline 12:26:00).
  const exactDeal = Date.parse("2026-12-30T11:36:00.000+09:00");
  for (let i = 1; i <= 3; i++) {
    await saveJobOutcome(config.outcomesDir, {
      job: "followers", runId: `deal-exact-${i}`, finishedAt: exactDeal - (3 - i) * 15 * 60_000,
      exitCode: 1, timedOut: false, error: null, reason: null,
    });
  }
  const exactDeadline = Date.parse("2026-12-30T12:26:00.000+09:00");
  expect(await staleOf(followersConfig, exactDeadline)).toEqual([]);
  expect(await staleOf(followersConfig, exactDeadline + 1)).toHaveLength(1);

  // 1ms later (11:36:00.001 + 30m = 12:06:00.001): 12:06:00 is skipped by backoff -> next fire 12:20:00 -> deadline 12:40:00.
  await saveJobOutcome(config.outcomesDir, {
    job: "followers", runId: "deal-after-1", finishedAt: exactDeal + 1,
    exitCode: 1, timedOut: false, error: null, reason: null,
  });
  const shiftedDeadline = Date.parse("2026-12-30T12:40:00.000+09:00");
  expect(await staleOf(followersConfig, shiftedDeadline)).toEqual([]);
  expect(await staleOf(followersConfig, shiftedDeadline + 1)).toHaveLength(1);

  // A deferred exit 75 recorded after backoff already elapsed keeps the regular window from outcome.finishedAt.
  const deferredAt = Date.parse("2026-12-30T12:25:00.000+09:00");
  await saveJobOutcome(config.outcomesDir, {
    job: "followers", runId: "deal-deferred", finishedAt: deferredAt,
    exitCode: 75, timedOut: false, error: null, reason: null,
  });
  const regularAfterDeferred = deferredAt + (16 + 10 + 10) * 60_000;
  expect(await staleOf(followersConfig, regularAfterDeferred)).toEqual([]);
  expect(await staleOf(followersConfig, regularAfterDeferred + 1)).toHaveLength(1);
});

test("stale_outcome backoff does not apply to <3 failures, target-scoped exit_2, or quotaCadence jobs", async () => {
  const { config } = await fixture();
  const staleOf = async (job: string, at: number) =>
    (await checkHealth({ ...config, jobs: [job], consecutiveFailures: 10 }, at)).findings.filter(finding => finding.kind === "stale_outcome");
  const base = Date.parse("2026-12-30T23:55:23+09:00");

  // Only 2 identical failures (< 3): regular followers window (16 + 10 + 10 = 36m).
  for (let i = 1; i <= 2; i++) {
    await saveJobOutcome(config.outcomesDir, {
      job: "followers", runId: `two-${i}`, finishedAt: base - (2 - i) * 15 * 60_000,
      exitCode: 1, timedOut: false, error: null, reason: null,
    });
  }
  const regularFollowers = base + 36 * 60_000;
  expect(await staleOf("followers", regularFollowers)).toEqual([]);
  expect(await staleOf("followers", regularFollowers + 1)).toHaveLength(1);

  // Target-scoped exit_2 never enters scheduler backoff: regular followers window still applies.
  for (let i = 1; i <= 3; i++) {
    await saveJobOutcome(config.outcomesDir, {
      job: "followers", runId: `target-${i}`, finishedAt: base - (3 - i) * 15 * 60_000,
      exitCode: 2, timedOut: false, error: null, reason: null, status: "partial",
    });
  }
  expect(await staleOf("followers", regularFollowers)).toEqual([]);
  expect(await staleOf("followers", regularFollowers + 1)).toHaveLength(1);

  // quotaCadence job (card-news: 1m gap + 30m timeout + 10m grace = 41m) never backs off.
  for (let i = 1; i <= 3; i++) {
    await saveJobOutcome(config.outcomesDir, {
      job: "card-news", runId: `quota-${i}`, finishedAt: base - (3 - i) * 60_000,
      exitCode: 1, timedOut: false, error: null, reason: null,
    });
  }
  const regularCardNews = base + (1 + 30 + 10) * 60_000;
  expect(await staleOf("card-news", regularCardNews)).toEqual([]);
  expect(await staleOf("card-news", regularCardNews + 1)).toHaveLength(1);

  // Mixed failure keys (consecutiveFailures >= 3 but repeatedFailure.count < 3) never enter scheduler backoff.
  await saveJobOutcome(config.outcomesDir, {
    job: "followers", runId: "mix-1", finishedAt: base - 30 * 60_000,
    exitCode: 1, timedOut: false, error: null, reason: null,
  });
  await saveJobOutcome(config.outcomesDir, {
    job: "followers", runId: "mix-2", finishedAt: base - 15 * 60_000,
    exitCode: 143, timedOut: true, error: null, reason: null,
  });
  await saveJobOutcome(config.outcomesDir, {
    job: "followers", runId: "mix-3", finishedAt: base,
    exitCode: 1, timedOut: false, error: null, reason: null,
  });
  expect(await staleOf("followers", regularFollowers)).toEqual([]);
  expect(await staleOf("followers", regularFollowers + 1)).toHaveLength(1);
});

test("active idleStretch extends stale_outcome to the post-stretch fire across exit-75 deferrals without hiding real stalls", async () => {
  const { config } = await fixture();
  const invConfig = { ...config, jobs: ["invitations"], consecutiveFailures: 10 };
  const staleOf = async (at: number) =>
    (await checkHealth(invConfig, at)).findings.filter(finding => finding.kind === "stale_outcome");

  // invitations ("11,41 * * * *", timeout 15m, grace 10m, idleStretch: 3 runs / 45m).
  // 3 consecutive exit-0 no_action runs ending at 11:11:05 KST -> retryAt 11:56:05 KST ->
  // 11:41 tick is skipped by idle_stretch -> next fire is 12:11:00 KST -> deadline 12:36:00 KST.
  const t3 = Date.parse("2026-12-30T11:11:05+09:00");
  for (let i = 1; i <= 3; i++) {
    await saveJobOutcome(config.outcomesDir, {
      job: "invitations", runId: `idle-${i}`, finishedAt: t3 - (3 - i) * 30 * 60_000,
      exitCode: 0, timedOut: false, error: null, reason: null, status: "no_action",
    });
  }
  // At 12:10:00 KST (58m55s after t3 > 55m regular stale window), 12:11:00 hasn't even fired yet: MUST NOT alert stale_outcome!
  expect(await staleOf(Date.parse("2026-12-30T12:10:00+09:00"))).toEqual([]);
  const stretchDeadline = Date.parse("2026-12-30T12:36:00+09:00");
  expect(await staleOf(stretchDeadline)).toEqual([]);
  expect(await staleOf(stretchDeadline + 1)).toEqual([
    expect.objectContaining({ id: "stale:invitations:idle-3", kind: "stale_outcome", job: "invitations" }),
  ]);

  // Interleaved exit-75 deferral before retryAt preserves the same idleStretch deadline.
  await saveJobOutcome(config.outcomesDir, {
    job: "invitations", runId: "idle-busy", finishedAt: t3 + 5 * 60_000,
    exitCode: 75, timedOut: false, error: null, reason: null,
  });
  expect(await staleOf(Date.parse("2026-12-30T12:15:00+09:00"))).toEqual([]);
  expect(await staleOf(stretchDeadline)).toEqual([]);
  expect(await staleOf(stretchDeadline + 1)).toHaveLength(1);

  // Only 2 idle runs (< 3) or a non-idle run ("recorded") keeps the regular 55m window.
  await saveJobOutcome(config.outcomesDir, {
    job: "invitations", runId: "acted", finishedAt: Date.parse("2026-12-30T12:12:00+09:00"),
    exitCode: 0, timedOut: false, error: null, reason: null, status: "recorded",
  });
  const regularLimit = Date.parse("2026-12-30T12:12:00+09:00") + (30 + 15 + 10) * 60_000;
  expect(await staleOf(regularLimit)).toEqual([]);
  expect(await staleOf(regularLimit + 1)).toHaveLength(1);
});
test("a lock-busy streak alerts at the configured count under the id of its first deferred run", async () => {
  const { config, outcome } = await fixture();
  for (let i = 1; i <= 5; i++) await outcome("card-news", 75, `busy-${i}`);
  expect((await checkHealth(config, now)).status).toBe("healthy");
  await outcome("card-news", 75, "busy-6");
  expect(await readJobOutcome(config.outcomesDir, "card-news")).toMatchObject({ deferredStreak: 6, consecutiveFailures: 0 });
  expect((await checkHealth(config, now)).findings).toEqual([
    expect.objectContaining({ id: "deferred:card-news:busy-1", kind: "deferred_streak" })]);
  await outcome("card-news", 75, "busy-7");
  expect((await checkHealth(config, now)).findings[0]?.id).toBe("deferred:card-news:busy-1");
  await outcome("card-news");
  expect(await readJobOutcome(config.outcomesDir, "card-news")).toMatchObject({ deferredStreak: 0 });
  expect((await checkHealth({ ...config, deferredRuns: 1 }, now)).status).toBe("healthy");
});
test("a deal collection slot and its retry both ending without a batch alert; a collected batch clears it", async () => {
  const { config } = await fixture();
  const deals = { ...config, jobs: ["deal-collect"] };
  const collect = (runId: string, exitCode: number, status?: string) => saveJobOutcome(config.outcomesDir, { job: "deal-collect", runId,
    finishedAt: now, exitCode, timedOut: false, error: null, reason: null, ...(status === undefined ? {} : { status, stopReason: "collection_hourly_limit" }) });
  await collect("slot", 2, "no_action");
  expect((await checkHealth(deals, now)).status).toBe("healthy");
  await collect("busy", 75);
  await collect("retry", 0, "no_action");
  expect((await checkHealth(deals, now)).findings).toEqual([expect.objectContaining({ id: "deal-slot:slot", kind: "deal_slot_empty",
    detail: expect.stringContaining("no_action/collection_hourly_limit") })]);
  await collect("refill", 2, "no_action");
  expect((await checkHealth(deals, now)).findings).toEqual([expect.objectContaining({ id: "deal-slot:slot", kind: "deal_slot_empty",
    count: 3, detail: expect.stringContaining("no_action/collection_hourly_limit") })]);
  await saveJobOutcome(config.outcomesDir, { job: "deal-collect", runId: "ok", finishedAt: now, exitCode: 0, timedOut: false,
    error: null, reason: null, status: "collected" });
  expect((await checkHealth(deals, now)).status).toBe("healthy");
});
test("a stale deal claim without a draft alerts read-only; a matching draft or a foreign binding does not count as a claim", async () => {
  const { config } = await fixture();
  await mkdir(config.dataDir, { recursive: true });
  const path = join(config.dataDir, "deal-requests-123.json"), at = new Date(now - 31 * 60_000);
  const write = async (accountId: string) => {
    await writeFile(path, JSON.stringify({ version: 1, binding: JSON.stringify([{ id: accountId, username: "eunji" }, "-100123456", 57, ["42"]]),
      requests: [{ id: "deal-auto-2026-11-15", at: at.toISOString(), status: "claimed", reason: null }] }));
    await utimes(path, at, at);
  };
  await write("123");
  const before = await readFile(path, "utf8");
  expect((await checkHealth(config, now)).findings).toEqual([expect.objectContaining({
    id: `claim:123:deal-auto-2026-11-15:${at.toISOString()}`, kind: "stale_deal_claim" })]);
  expect(await readFile(path, "utf8")).toBe(before);
  await mkdir(join(config.dataDir, "drafts"));
  await writeFile(join(config.dataDir, "drafts", "deal.json"), JSON.stringify({ id: "deal", dealCandidate: { requestId: "deal-auto-2026-11-15" } }));
  expect((await checkHealth(config, now)).status).toBe("healthy");
  await write("456");
  expect((await checkHealth(config, now)).findings).toEqual([expect.objectContaining({ id: "evidence:deals:123", kind: "evidence_unavailable" })]);
});
test("comment likes without any incoming reply in four hours alert once until a reply succeeds", async () => {
  const { config } = await fixture();
  await mkdir(config.dataDir, { recursive: true });
  const path = join(config.dataDir, "reciprocity-123.json");
  const like = (at: number) => ({ status: "succeeded", attemptedAt: at - 1000, completedAt: at, result: "done" });
  const reply = (at: number) => ({ status: "succeeded", attemptedAt: at - 1000, completedAt: at });
  const journal = (likes: number[], replies: number[], accountId = "123") => writeFile(path, JSON.stringify({ version: 1, accountId,
    updatedAt: now, entries: [], commentLikes: likes.map(like), acknowledgements: replies.map(reply) }));
  const oldReply = now - 5 * 3_600_000;
  await journal([now - 3_600_000, now - 2 * 3_600_000], [oldReply]);
  expect((await checkHealth(config, now)).status).toBe("healthy");
  await journal([now - 3_600_000, now - 2 * 3_600_000, now - 3 * 3_600_000], [oldReply]);
  expect((await checkHealth(config, now)).findings).toEqual([expect.objectContaining({ id: `replies:123:${oldReply}`, kind: "reply_starvation" })]);
  await journal([now - 3_600_000, now - 2 * 3_600_000, now - 3 * 3_600_000], [oldReply, now - 60_000]);
  expect((await checkHealth(config, now)).status).toBe("healthy");
  await journal([], [], "456");
  expect((await checkHealth(config, now)).findings[0]?.id).toBe("evidence:journal:123");
});
test("a configured but missing health file stays no_action without credentials; other read errors fail", async () => {
  const missing = Object.assign(new Error("missing"), { code: "ENOENT" });
  const base = { ambient: { SNS_HEALTH_CONFIG: "/run/config/sns/health.json" }, now: () => now,
    readCredentials: async () => { throw new Error("must not read"); }, transport: telegram().ports.transport };
  expect(await runHealth(["execute"], { ...base, readConfig: async () => { throw missing; } })).toMatchObject({
    code: 0, value: { status: "no_action", reason: "health_config_not_configured" } });
  expect(await runHealth(["execute"], { ...base, readConfig: async () => { throw new Error("EISDIR"); } })).toMatchObject({
    code: 1, value: { status: "error", reason: "health_io_or_config" } });
  const real = await runHealth(["execute"], { ...base, ambient: { SNS_HEALTH_CONFIG: join(tmpdir(), `sns-health-missing-${crypto.randomUUID()}.json`) },
    readConfig: path => Bun.file(path).json() });
  expect(real.value.reason).toBe("health_config_not_configured");
});
test("deferred-run threshold is configurable and validated", () => {
  const raw = { version: 1, outcomesDir: "/tmp/outcomes", jobs: ["health"], dataDir: "/tmp/data", accountId: "123", ledgerPath: "/tmp/ledger" };
  expect(parseHealthConfig(raw).deferredRuns).toBe(6);
  expect(parseHealthConfig({ ...raw, deferredRuns: 2 }).deferredRuns).toBe(2);
  for (const deferredRuns of [0, 1.5, "3"]) expect(() => parseHealthConfig({ ...raw, deferredRuns })).toThrow();
});
test("outcome timing fields are kept, validated and absent ones stay readable", () => {
  const run = { job: "card-news", runId: "r", finishedAt: now, exitCode: 0, timedOut: false, error: null, reason: null } as const;
  expect(nextJobOutcome(null, { ...run, startedAt: now - 5000, waitMs: 1200 })).toMatchObject({ startedAt: now - 5000, waitMs: 1200, deferredStreak: 0 });
  expect(nextJobOutcome(null, { ...run, startedAt: now, waitMs: null }).waitMs).toBeNull();
  for (const bad of [{ startedAt: -1 }, { waitMs: 1.5 }, { deferredStreak: "2" }])
    expect(() => parseJobOutcome({ ...run, version: 1, consecutiveFailures: 0, failureRunId: null, ...bad })).toThrow();
});

test("legacy outcome receipts remain readable and malformed bounded history is refused", () => {
  const legacy = { version: 1 as const, job: "card-news", runId: "r", finishedAt: now,
    exitCode: 1, timedOut: false, error: null, reason: null, consecutiveFailures: 1, failureRunId: "r" };
  expect(parseJobOutcome(legacy)).toEqual(legacy);
  for (const history of [[{}], Array(201).fill(legacy), [{ ...legacy, job: "review-buttons" }]])
    expect(() => parseJobOutcome({ ...legacy, history })).toThrow();
});

type RunSpec = readonly [exitCode: number | null, status?: string, extra?: { timedOut?: boolean; error?: string; reason?: "account_mismatch" | "bot_mismatch" }];
async function streakFindings(job: string, runs: readonly RunSpec[]) {
  const root = await createTempDir("sns-health-streak-"); roots.push(root);
  const config = { ...parseHealthConfig({ version: 1, outcomesDir: join(root, "outcomes"), jobs: [job],
    dataDir: join(root, "data"), accountId: "123", ledgerPath: join(root, "ledger.json"), consecutiveFailures: 3 }) };
  for (const [index, [exitCode, status, extra]] of runs.entries())
    await saveJobOutcome(config.outcomesDir, { job, runId: `run-${index + 1}`, finishedAt: now, exitCode, timedOut: extra?.timedOut ?? false,
      error: extra?.error ?? null, reason: extra?.reason ?? null, ...(status === undefined ? {} : { status }) });
  return (await checkHealth(config, now)).findings.filter(finding => finding.kind === "job_failure");
}
test("a streak whose latest run is a Threads rate-limit hold is not alerted; any other latest failure still is", async () => {
  const root = await createTempDir("sns-health-wait-"); roots.push(root);
  const config = parseHealthConfig({ version: 1, outcomesDir: join(root, "outcomes"), jobs: ["invitations"],
    dataDir: join(root, "data"), accountId: "123", ledgerPath: join(root, "ledger.json"), consecutiveFailures: 3 });
  const save = (index: number, stop: Record<string, string>) => saveJobOutcome(config.outcomesDir, { job: "invitations",
    runId: `run-${index}`, finishedAt: now, exitCode: 1, timedOut: false, error: null, reason: null, status: "blocked", ...stop });
  for (const index of [1, 2, 3]) await save(index, { stopReason: "rate_limit", detail: "native_read_provider_wait" });
  const failures = async () => (await checkHealth(config, now)).findings.filter(finding => finding.kind === "job_failure");
  expect(await failures()).toEqual([]);
  await save(4, { stopReason: "browser_error", detail: "native_read_provider_rejected" });
  expect(await failures()).toEqual([expect.objectContaining({ kind: "job_failure", job: "invitations", count: 4 })]);
});
test("target-only exit 2 does not build a job-failure streak for reciprocity jobs", async () => {
  expect(await streakFindings("exchange", [[2, "partial"], [2, "partial"], [2, "recorded"], [2, "uncertain"]])).toEqual([]);
  expect(await streakFindings("comments", [[2, "deferred"], [2, "no_action"], [2, "follow_back_recorded"]])).toEqual([]);
  expect(await streakFindings("followers", [[1], [2, "partial"], [1], [1]])).toEqual([]);
  expect(await streakFindings("invitations", [[2, "partial"], [75], [75], [75]])).toEqual([]);
});
test("real failures after a target-only boundary count and name the first failure of the streak", async () => {
  const findings = await streakFindings("exchange", [[1], [2, "partial"], [1], [75], [1], [1]]);
  expect(findings).toEqual([expect.objectContaining({ id: "failure:exchange:run-3", kind: "job_failure" })]);
  expect(findings[0]!.detail).toContain("3 consecutive failures");
});
test("exit 2 without a positive target-only identification stays a failure", async () => {
  for (const run of [[2, "partial", { timedOut: true }], [2, "partial", { reason: "account_mismatch" }], [2, "partial", { error: "spawn_failed" }],
    [2, "unknown_status"], [2]] as const)
    expect(await streakFindings("exchange", [run, run, run])).toHaveLength(1);
});
test("without a boundary in retained history, stored failure accounting is kept", async () => {
  expect(await streakFindings("exchange", [[1], [1], [1]])).toEqual([expect.objectContaining({ id: "failure:exchange:run-1" })]);
});
test("deal-collect exit 2 and non-reciprocity jobs keep counting exit 2 as failure", async () => {
  expect(await streakFindings("deal-collect", [[2, "partial"], [2, "partial"], [2, "partial"]])).toHaveLength(1);
  expect(await streakFindings("card-news", [[2, "partial"], [2, "partial"], [2, "partial"]])).toHaveLength(1);
});
test("health check leaves saved outcome bytes unchanged", async () => {
  const { config, outcome } = await fixture();
  await outcome("card-news", 2, "two");
  const path = join(config.outcomesDir, "card-news.json"), before = await readFile(path, "utf8");
  await checkHealth(config, now);
  expect(await readFile(path, "utf8")).toBe(before);
});

async function invitationTimeouts(error: string | null = null) {
  const root = await createTempDir("sns-health-alert-"); roots.push(root);
  const config = parseHealthConfig({ version: 1, outcomesDir: join(root, "outcomes"), jobs: ["invitations"], dataDir: join(root, "data"),
    accountId: "123", ledgerPath: join(root, "alerts", "ledger.json"), consecutiveFailures: 3, chatId: "-100123456", topicId: 57 });
  // 10:32, 10:44 and 10:56 KST on the alert's KST day.
  for (const [index, minutes] of [92, 104, 116].entries())
    await saveJobOutcome(config.outcomesDir, { job: "invitations", runId: `run-${index + 1}`, startedAt: now - 300 * 60_000 + minutes * 60_000,
      finishedAt: now - 300 * 60_000 + minutes * 60_000 + 605_000, exitCode: 143, timedOut: true, error, reason: null });
  // Checked one minute after the last run finished, so the outcome is fresh.
  return { config, at: now - 300 * 60_000 + 116 * 60_000 + 665_000 };
}
test("a job failure carries structured alert facts while its id and issue-parsed detail keep their template", async () => {
  const { config, at } = await invitationTimeouts();
  const [finding, ...rest] = (await checkHealth(config, at)).findings;
  expect(rest).toEqual([]);
  expect(finding).toEqual({ id: "failure:invitations:run-1", kind: "job_failure",
    detail: "invitations: 3 consecutive failures; exit=143; timedOut=true; error=none",
    job: "invitations", count: 3, exitCode: 143, timedOut: true, error: null, since: now - 300 * 60_000 + 92 * 60_000 });
});
test("the Korean alert shows severity and one what/since/cause/next block per finding without error codes", async () => {
  const { config, at } = await invitationTimeouts("spawn <failed> & more");
  const findings = [...(await checkHealth(config, at)).findings,
    { id: "deal-slot:retry", kind: "deal_slot_empty", detail: "x", job: "deal-collect", since: now - 26 * 3_600_000, count: 2, result: "no_action/collection_hourly_limit" },
    { id: "evidence:job:comments", kind: "evidence_unavailable", detail: "x", job: "comments" },
  ] as const;
  const text = renderHealthAlert(findings, at), blocks = text.split("\n\n");
  expect(blocks).toHaveLength(findings.length + 2);
  expect(blocks[0]).toBe("[점검] 작업을 확인해 주세요 · 11/15 11:07\n🔴 교류 초대 멈춤 외 2건 · 확인 필요");
  expect(blocks[1]!.split("\n")).toEqual(["교류 초대", "무엇이: 3번 연속 실패", "언제부터: 10:32",
    "원인: 제한 시간을 넘겨 강제 종료됨", "다음: 사람 확인 필요 · 자동으로 풀리지 않음"]);
  // Another KST day names its date; a known transient reason retries by itself.
  expect(blocks[2]!.split("\n")).toEqual(["특가 수집", "무엇이: 수집 2번 연속 상품 없음", "언제부터: 11/14 12:00",
    "원인: 1시간 수집 제한에 걸림 (상품 유무와 무관)", "다음: 자동 재시도 · 다음 실행에서 다시 시도함"]);
  expect(blocks[3]!.split("\n")[2]).toBe("언제부터: 확인 안 됨");
  // No raw job ids, codes, exit numbers or the old read-only footer.
  for (const absent of ["invitations", "deal-collect", "comments", "143", "collection_hourly_limit", "읽기 전용"]) expect(text).not.toContain(absent);
  expect(renderHealthAlert([findings[1]], at)).toStartWith("[점검] 자동 회복을 기다려요 · 11/15 11:07\n🟡 특가 수집 특가 없음 · 자동 회복 중");
});
test("failure codes become plain Korean causes, raw error text is never shown, and a recovery shows the incident window", () => {
  const failure = { id: "failure:review-buttons:r", kind: "job_failure", detail: "x", job: "review-buttons", count: 10, exitCode: 1,
    timedOut: false, error: null, result: "telegram_unavailable" } as const;
  const text = renderHealthAlert([failure], now);
  expect(text).toContain("원인: 텔레그램에 연결하지 못함");
  expect(text).not.toContain("telegram_unavailable");
  // The most specific code wins: detail over stop reason over status.
  expect(renderHealthAlert([{ ...failure, job: "exchange", result: "error/browser_error/native_read_provider_rejected" }], now))
    .toContain("원인: Threads가 읽기 요청을 거절함");
  // Unknown scheduler error text is never shown, and the old lock note is now the item itself.
  const { result: _codes, ...uncoded } = failure;
  expect(renderHealthAlert([{ ...uncoded, error: "spawn <failed> & more" }], now)).not.toContain("spawn");
  expect(renderHealthAlert([{ id: "legacy", kind: "evidence_unavailable", detail: "x", result: "account_lock_owner_unverified" }], now))
    .toContain("무엇이: 계정 잠금의 소유자를 확인할 수 없음");
  expect(renderHealthRecovery([{ job: "exchange", since: now - 28 * 60_000, until: now, delayed: false }], now)).toBe(
    "[점검] 작업이 정상으로 돌아왔어요 · 11/15 14:00\n교류 교환\n\n• 상태: 회복\n• 교류 교환: 13:32~14:00 멈춤 후 회복\n• 번호: #52277d");
});
test("execution sends the rendered alert as Telegram HTML", async () => {
  const { config, at } = await invitationTimeouts();
  const fake = telegram();
  expect((await executeHealth(config, { ...fake.ports, now: () => at })).status).toBe("sent");
  const send = fake.calls.find(call => call.method === "sendMessage")!;
  expect(send.body["parse_mode"]).toBe("HTML");
  expect(send.body["text"]).toBe(renderHealthAlert((await checkHealth(config, at)).findings, at));
});

test("a recovered alerted job gets one short recovery message in the same topic, once", async () => {
  const { config, at } = await invitationTimeouts();
  const fake = telegram();
  expect((await executeHealth(config, { ...fake.ports, now: () => at })).status).toBe("sent");
  const clean = at + 10 * 60_000;
  await saveJobOutcome(config.outcomesDir, { job: "invitations", runId: "run-4", startedAt: clean - 60_000, finishedAt: clean,
    exitCode: 0, timedOut: false, error: null, reason: null });
  const later = clean + 60_000;
  expect((await checkHealth(config, later)).healthyJobs).toContain("invitations");
  expect((await executeHealth(config, { ...fake.ports, now: () => later })).status).toBe("sent");
  const sends = fake.calls.filter(call => call.method === "sendMessage");
  expect(sends).toHaveLength(2);
  expect(sends[1]!.body["message_thread_id"]).toBe(57);
  expect(sends[1]!.body["parse_mode"]).toBe("HTML");
  expect(sends[1]!.body["text"]).toBe(
    "[점검] 작업이 정상으로 돌아왔어요 · 11/15 11:18\n교류 초대\n\n• 상태: 회복\n• 교류 초대: 10:32~11:17 멈춤 후 회복\n• 번호: #1d8322");
  const ledger = JSON.parse(await readFile(config.ledgerPath, "utf8")) as { batches: { eventKeys: string[]; state: string }[] };
  expect(ledger.batches.at(-1)).toMatchObject({ eventKeys: ["recovered:failure:invitations:run-1"], state: "sent" });
  // Once per recovery: the next healthy observation sends nothing.
  expect((await executeHealth(config, { ...fake.ports, now: () => later + 60_000 })).reason).toBe("healthy");
  expect(fake.calls.filter(call => call.method === "sendMessage")).toHaveLength(2);
});

test("deferred streaks name whether they waited on the shared lock or were busy inside the command; legacy 75s stay unknown", async () => {
  const { config } = await fixture();
  const run = (job: string, runId: string, admission?: "entered" | "not_entered" | "unknown") =>
    saveJobOutcome(config.outcomesDir, { job, runId, finishedAt: now, exitCode: 75, timedOut: false, error: null, reason: null,
      ...(admission === undefined ? {} : { admission }) });
  for (let i = 1; i <= 6; i++) await run("card-news", `w-${i}`, "not_entered");
  for (let i = 1; i <= 6; i++) await run("review-buttons", `c-${i}`, "entered");
  expect(await readJobOutcome(config.outcomesDir, "review-buttons")).toMatchObject({ busyKind: "in_command", deferredStreak: 6 });
  const { findings } = await checkHealth(config, now);
  expect(findings).toEqual(expect.arrayContaining([
    expect.objectContaining({ job: "card-news", kind: "deferred_streak", result: "lock_wait" }),
    expect.objectContaining({ job: "review-buttons", kind: "deferred_streak", result: "in_command" })]));
  expect(renderHealthAlert(findings, now)).toContain("작업 안에서 계정·저장소를 다른 작업이 쓰는 중");
  await saveJobOutcome(config.outcomesDir, { job: "card-news", runId: "w-7", finishedAt: now, exitCode: 75, timedOut: false, error: null, reason: null, admission: "entered" });
  expect((await checkHealth(config, now)).findings).toContainEqual(expect.objectContaining({ job: "card-news", result: "mixed" }));
  const legacy = nextJobOutcome(null, { job: "card-news", runId: "old", finishedAt: now, exitCode: 75, timedOut: false, error: null, reason: null });
  expect(legacy.busyKind).toBeUndefined();
  expect(() => parseJobOutcome({ ...legacy, busyKind: "other" })).toThrow();
});
