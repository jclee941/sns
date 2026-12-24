import { afterEach, expect, test } from "bun:test";
import { readFile, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { COMMENT_INTERVAL, RECOVERY_AFTER, RESOLVE_AFTER, REOPEN_WITHIN, githubClient, issueBody, normalizeErrorReason,
  parseIssueFinding, publicFinding, redactErrorText, syncErrorIssues } from "../../../src/runtime/error-issues";
import type { GithubIssue, GithubPort } from "../../../src/runtime/error-issues";
import type { HealthFinding, HealthResult } from "../../../src/runtime/health";
import { runHealth } from "../../../src/runtime/health-cli";
import { fakeGithub, START } from "./fixture";
import { createTempDir, removeTempDir } from "../shared/temp-dir";

const roots: string[] = [];
afterEach(async () => { await Promise.all(roots.splice(0).map(p => removeTempDir(p))); });
const failure = (count = 10, job = "comments", exit = 1): HealthFinding => ({ kind: "job_failure", id: `failure:${job}:private-${count}`,
  detail: `${job}: ${count} consecutive failures; exit=${exit}; timedOut=false; error=none` });
const healthy = (at: number, findings: readonly HealthFinding[] = []): HealthResult => ({ at, findings, status: findings.length ? "alert" : "healthy" });
async function fixture() {
  const root = await createTempDir("sns-issues-"); roots.push(root);
  const path = join(root, "issues.json"), gh = fakeGithub();
  const tick = async (at: number, findings: readonly HealthFinding[] = [failure()], port: GithubPort = gh.port) => {
    gh.state.now = at; return syncErrorIssues(healthy(at, findings), path, port);
  };
  return { ...gh, path, root, tick };
}
function issue(number = 1, state: "open" | "closed" = "open", at = START): GithubIssue {
  return { number, state, title: "[auto-error]", body: issueBody(publicFinding(failure()), START, 1),
    created_at: new Date(START - 1000).toISOString(), closed_at: state === "closed" ? new Date(at).toISOString() : null,
    labels: [{ name: "auto-error" }], user: { login: "health-bot" } };
}

test("fingerprints ignore numeric detail, run IDs, dates, counts and durations while preserving job and semantic cause", () => {
  expect(publicFinding(failure(10)).fingerprint).toBe(publicFinding(failure(999)).fingerprint);
  expect(publicFinding(failure()).fingerprint).not.toBe(publicFinding(failure(10, "exchange")).fingerprint);
  expect(publicFinding(failure()).fingerprint).toBe(publicFinding(failure(10, "comments", 2)).fingerprint);
  expect(publicFinding(failure()).fingerprint).not.toBe(publicFinding({ ...failure(),
    detail: failure().detail.replace("error=none", "error=spawn_failed") }).fingerprint);
  for (const kind of ["stale_outcome", "deferred_streak", "stale_card_claim", "stale_deal_claim", "reply_starvation"] as const) {
    const a = publicFinding({ kind, id: "2026-11-17", detail: "card-news: request-2026-11-17-1 30 minutes" });
    const b = publicFinding({ kind, id: "2026-11-18", detail: "card-news: request-2026-11-18-6 60 minutes" });
    expect(a.fingerprint).toBe(b.fingerprint);
  }
  expect(normalizeErrorReason("attempt 5 at 2026-11-17T00:00:00Z")).toBe(normalizeErrorReason("attempt 9 at 2026-11-18T01:00:00Z"));
});
test("mismatch kinds and evidence sources do not collapse unrelated incidents", () => {
  const a: HealthFinding = { kind: "review_mismatch", id: "private", detail: "review-buttons: account_mismatch" };
  expect(publicFinding(a).fingerprint).not.toBe(publicFinding({ ...a, detail: "review-buttons: bot_mismatch" }).fingerprint);
  expect(publicFinding({ kind: "evidence_unavailable", id: "private", detail: "Card requests unreadable" }).job).toBe("card-news");
  expect(publicFinding({ kind: "evidence_unavailable", id: "private", detail: "Deal requests unreadable" }).job).toBe("deal-generate");
});
test("redacts headers, tokens, credential URLs, cookies and personal identifiers", () => {
  const sensitive = ["Bearer abcd-secret", "https://host.invalid/?access_token=foo", "Cookie: sessionid=raw; csrftoken=csrf",
    "Authorization: Basic abcdef", "email=owner@example.com", "@private_owner", "192.0.2.10",
    "+82 10 1234 5678", "github_pat_sensitive", "token='secret value'", "/state/runtime.env", "literal-private-value"];
  const redacted = redactErrorText(sensitive.join("\n"), ["literal-private-value"]);
  for (const secret of ["abcd-secret", "access_token=foo", "sessionid=raw", "abcdef", "owner@example.com",
    "private_owner", "192.0.2.10", "1234 5678", "github_pat_sensitive", "secret value", "/state/runtime.env", "literal-private-value"])
    expect(redacted).not.toContain(secret);
});
test("public projection never copies arbitrary names, post text, IDs or malformed error text", () => {
  const finding = publicFinding({ ...failure(), id: "person-id-123",
    detail: "comments: 10 consecutive failures; exit=1; timedOut=false; error=Alice Park says secret, Cookie: session=raw" });
  const body = issueBody(finding, START, 1);
  for (const text of ["Alice", "Park", "person-id", "Cookie", "session", "raw"]) expect(body).not.toContain(text);
  expect(parseIssueFinding(body)).toEqual(finding);
  expect(parseIssueFinding(body.replace(finding.fingerprint, "a".repeat(64)))).toBeNull();
  expect(parseIssueFinding("arbitrary issue body")).toBeNull();
});
test("one open issue, one comment per six hours, and monotonic observation counts", async () => {
  const f = await fixture();
  await f.tick(START);
  await f.tick(START + 5 * 60_000);
  expect(f.state.issues).toHaveLength(1);
  // Korean title and visible body; machine codes stay only in the finding marker.
  expect(f.state.issues[0]?.title).toBe("[자동 오류] 댓글 · 연속 실패");
  const visible = (f.state.issues[0]?.body ?? "").replace(/<!--[^\n]*-->\n/g, "");
  expect(visible).toStartWith("**무엇이**: 댓글 · 연속 실패\n");
  expect(visible).not.toMatch(/[A-Za-z_]{4,}/);
  expect(f.state.comments.get(1) ?? []).toHaveLength(0);
  await f.tick(START + COMMENT_INTERVAL);
  expect(f.state.comments.get(1)).toHaveLength(1);
  expect(f.state.comments.get(1)?.[0]?.body).toContain("관찰 3회");
  await f.tick(START + COMMENT_INTERVAL + 5 * 60_000);
  expect(f.state.comments.get(1)).toHaveLength(1);
  await f.tick(START + COMMENT_INTERVAL + 5 * 60_000); // same observation is not counted twice
  expect(JSON.parse(await readFile(f.path, "utf8")).incidents[publicFinding(failure()).fingerprint].count).toBe(4);
  expect((await stat(f.path)).mode & 0o777).toBe(0o600);
});
test("all issue pages are inspected, including recently closed pages, before creating", async () => {
  const f = await fixture();
  f.state.issues = Array.from({ length: 200 }, (_, i) => ({ ...issue(i + 1), body: "unrelated", state: i < 100 ? "open" : "closed" }));
  f.state.issues.push(issue(201, "closed", START - 60_000));
  await f.tick(START);
  expect(f.state.issues).toHaveLength(201);
  expect(f.state.issues.at(-1)?.state).toBe("open");
  expect(f.state.comments.get(201)?.[0]?.body).toContain("다시 열림");
  expect(f.state.calls.some(c => c.path.includes("labels=auto-error&state=all") && c.path.endsWith("page=3"))).toBe(true);
  expect(f.state.calls.some(c => c.path.includes("/search/"))).toBe(false);
});
test("lagging search misses a fresh issue but label REST inventory reuses it without ever searching", async () => {
  const f = await fixture();
  f.state.issues.push({ ...issue(), created_at: new Date(START).toISOString() });
  // The fake search endpoint always returns zero results, including for this just-created issue.
  await f.tick(START);
  expect(f.state.issues).toHaveLength(1);
  expect(f.state.calls.every(c => !c.path.includes("/search/"))).toBe(true);
  expect(f.state.calls.filter(c => c.path.startsWith("/issues?")).every(c => c.path.includes("labels=auto-error&state=all"))).toBe(true);
  expect(f.state.calls.some(c => c.method === "POST" && c.path === "/issues")).toBe(false);
});
test("same-fingerprint findings with different counts and run IDs collapse to one issue and one observation", async () => {
  const f = await fixture();
  await f.tick(START, [failure(10), { ...failure(99), id: "run-2026-11-17-999" }, failure(1000)]);
  expect(f.state.calls.filter(c => c.method === "POST" && c.path === "/issues")).toHaveLength(1);
  const ledger = JSON.parse(await readFile(f.path, "utf8"));
  expect(Object.keys(ledger.incidents)).toHaveLength(1);
  expect(ledger.incidents[publicFinding(failure()).fingerprint].count).toBe(1);
  expect(normalizeErrorReason("read failed runId=abc123 request_id=xyz456 at 2026-11-17T01:02:03Z count 19"))
    .toBe(normalizeErrorReason("read failed runId=def999 request_id=uvw789 at 2026-11-18T02:03:04Z count 88"));
  expect(normalizeErrorReason("read failed id=abc counter 3"))
    .toBe(normalizeErrorReason("read failed id=xyz counter 1234567890"));
});
test("the immediate pre-create re-list adopts a newly appeared issue and comments instead of POSTing an issue", async () => {
  const f = await fixture();
  let lists = 0;
  const racing: GithubPort = { async request<T>(method: "GET" | "POST" | "PATCH", path: string, payload?: unknown): Promise<T> {
    if (method === "GET" && path.startsWith("/issues?") && ++lists === 2)
      f.state.issues.push({ ...issue(8), created_at: new Date(START).toISOString() });
    return f.port.request<T>(method, path, payload);
  } };
  await f.tick(START, [failure()], racing);
  expect(lists).toBe(2);
  expect(f.state.calls.filter(c => c.method === "POST" && c.path === "/issues")).toHaveLength(0);
  expect(f.state.comments.get(8)).toHaveLength(1);
  expect(f.state.issues).toHaveLength(1);
});
test("manual duplicate markers keep the oldest open issue and comment there without creating another", async () => {
  const f = await fixture();
  f.state.issues.push(issue(1, "closed"), { ...issue(2), created_at: new Date(START).toISOString() },
    { ...issue(9), created_at: new Date(START - 30 * RESOLVE_AFTER).toISOString() });
  await f.tick(START);
  await f.tick(START + 60_000);
  expect(f.state.issues).toHaveLength(3);
  expect(f.state.comments.get(9)).toHaveLength(1);
  expect(f.state.comments.get(1)).toBeUndefined();
  expect(f.state.comments.get(2)).toBeUndefined();
  expect(f.state.calls.some(c => c.method === "POST" && c.path === "/issues")).toBe(false);
  expect(f.state.calls.filter(c => c.path.startsWith("/issues?")).every(c => !c.path.includes("since="))).toBe(true);
});
test("a confirmed issue number prevents duplication even if the REST inventory temporarily omits it", async () => {
  const f = await fixture(); await f.tick(START);
  const stale: GithubPort = { async request<T>(method: "GET" | "POST" | "PATCH", path: string, payload?: unknown): Promise<T> {
    if (method === "GET" && path.startsWith("/issues?")) return [] as T;
    return f.port.request<T>(method, path, payload);
  } };
  await f.tick(START + 60_000, [failure()], stale);
  expect(f.state.issues).toHaveLength(1);
  expect(f.state.calls.filter(c => c.method === "POST" && c.path === "/issues")).toHaveLength(1);
  expect(f.state.calls.some(c => c.method === "GET" && c.path === "/issues/1")).toBe(true);
});
test("recent closure reopens once; closure older than seven days gets a new incident issue", async () => {
  const f = await fixture();
  f.state.issues.push(issue(1, "closed", START - REOPEN_WITHIN));
  await f.tick(START);
  await f.tick(START + 5 * 60_000);
  expect(f.state.issues).toHaveLength(1); expect(f.state.issues[0]?.state).toBe("open");
  expect(f.state.comments.get(1)).toHaveLength(1);
  const old = await fixture();
  old.state.issues.push(issue(1, "closed", START - REOPEN_WITHIN - 1));
  await old.tick(START);
  expect(old.state.issues).toHaveLength(2);
  expect(old.state.issues[0]?.state).toBe("closed");
});
test("chooses an existing open issue over a recently closed duplicate marker", async () => {
  const f = await fixture(); f.state.issues.push(issue(1, "closed"), issue(2));
  await f.tick(START);
  expect(f.state.issues).toHaveLength(2);
  expect(f.state.issues[0]?.state).toBe("closed");
  expect(f.state.calls.some(c => c.method === "POST" && c.path === "/issues")).toBe(false);
});
test("closes with one resolved comment only after 24 hours of continuous complete absence", async () => {
  const f = await fixture(); await f.tick(START);
  const step = 10 * 60_000, missingAt = START + step;
  for (let at = missingAt; at < missingAt + RESOLVE_AFTER; at += step) await f.tick(at, []);
  expect(f.state.issues[0]?.state).toBe("open");
  await f.tick(missingAt + RESOLVE_AFTER, []);
  await f.tick(missingAt + RESOLVE_AFTER + step, []);
  expect(f.state.issues[0]?.state).toBe("closed");
  expect(f.state.comments.get(1)).toHaveLength(1);
  expect(f.state.comments.get(1)?.[0]?.body).toContain("해결됨: 24시간");
});
test("a recovered job closes its issue after an hour of clean latest outcomes, with the reason, despite unrelated unavailable evidence", async () => {
  const f = await fixture(); await f.tick(START);
  const unrelated: HealthFinding = { kind: "evidence_unavailable", id: "x", detail: "deals: scheduler outcome missing or unreadable" };
  const observe = (at: number, healthyJobs: string[]) => { f.state.now = at;
    return syncErrorIssues({ at, findings: [unrelated], status: "alert", healthyJobs }, f.path, f.port); };
  await observe(START + 60_000, ["comments"]);
  await observe(START + 60_000 + RECOVERY_AFTER - 1, ["comments"]);
  expect(f.state.issues[0]?.state).toBe("open");
  await observe(START + 60_000 + RECOVERY_AFTER, ["comments"]);
  expect(f.state.issues[0]?.state).toBe("closed");
  expect(f.state.comments.get(1)?.[0]?.body).toContain("최근 실행이 1시간 넘게 정상");
});
test("a recovered job also closes a kind outside the failure kinds, and an issue whose body lacks the structured finding by its title", async () => {
  const f = await fixture();
  const finding: HealthFinding = { kind: "evidence_unavailable", id: "e", detail: "review-buttons: scheduler outcome missing or unreadable", job: "review-buttons" };
  f.state.issues.push({ ...issue(1), title: "[auto-error] evidence_unavailable review-buttons: evidence missing", body: issueBody(publicFinding(finding), START, 1) });
  const legacy = issueBody(publicFinding(failure()), START, 1).split("\n").filter(line => !line.startsWith("<!-- sns-finding:")).join("\n");
  f.state.issues.push({ ...issue(2), title: "[auto-error] job_failure comments: consecutive failures", body: legacy });
  const observe = (at: number) => { f.state.now = at;
    return syncErrorIssues({ at, findings: [], status: "healthy", healthyJobs: ["review-buttons", "comments"] }, f.path, f.port); };
  await observe(START + 60_000);
  await observe(START + 60_000 + RECOVERY_AFTER);
  expect(f.state.issues.map(i => i.state)).toEqual(["closed", "closed"]);
});
test("a relapse or an unhealthy observation restarts the recovery hour", async () => {
  const f = await fixture(); await f.tick(START);
  const observe = (at: number, healthyJobs: string[]) => { f.state.now = at;
    return syncErrorIssues({ at, findings: [], status: "healthy", healthyJobs }, f.path, f.port); };
  await observe(START + 60_000, ["comments"]);
  await observe(START + 1_800_000, []);
  await observe(START + RECOVERY_AFTER + 60_000, ["comments"]);
  expect(f.state.issues[0]?.state).toBe("open");
  await observe(START + 2 * RECOVERY_AFTER + 60_000, ["comments"]);
  expect(f.state.issues[0]?.state).toBe("closed");
});
test("an observation outage or unavailable evidence cannot prove recovery", async () => {
  const f = await fixture(); await f.tick(START);
  await f.tick(START + 60_000, []);
  await f.tick(START + RESOLVE_AFTER + 60_000, []);
  expect(f.state.issues[0]?.state).toBe("open");
  const unavailable: HealthFinding = { kind: "evidence_unavailable", id: "missing", detail: "comments: scheduler outcome missing or unreadable" };
  await f.tick(START + RESOLVE_AFTER + 120_000, [unavailable]);
  const entry = JSON.parse(await readFile(f.path, "utf8")).incidents[publicFinding(failure()).fingerprint];
  expect(entry.missingSince).toBeUndefined();
});
test("lost create response is adopted by marker; an unknown dispatch is never replayed", async () => {
  const f = await fixture();
  const lost: GithubPort = { async request<T>(method: "GET" | "POST" | "PATCH", path: string, payload?: unknown): Promise<T> {
    const response = await f.port.request<T>(method, path, payload);
    if (method === "POST" && path === "/issues") throw new Error("response lost");
    return response;
  } };
  await expect(f.tick(START, [failure()], lost)).rejects.toThrow();
  await f.tick(START + 60_000);
  expect(f.state.issues).toHaveLength(1);
  const unknown = await fixture();
  const rejected: GithubPort = { async request<T>(method: "GET" | "POST" | "PATCH", path: string, payload?: unknown): Promise<T> {
    if (method === "POST" && path === "/issues") throw new Error("unknown");
    return unknown.port.request<T>(method, path, payload);
  } };
  await expect(unknown.tick(START, [failure()], rejected)).rejects.toThrow();
  await unknown.tick(START + 60_000);
  expect(unknown.state.issues).toHaveLength(0);
});
test("lost comment response remains rate limited and ledger loss uses remote comment timestamps", async () => {
  const f = await fixture(); await f.tick(START);
  const lost: GithubPort = { async request<T>(method: "GET" | "POST" | "PATCH", path: string, payload?: unknown): Promise<T> {
    const response = await f.port.request<T>(method, path, payload);
    if (method === "POST" && path.endsWith("/comments")) throw new Error("response lost");
    return response;
  } };
  await expect(f.tick(START + COMMENT_INTERVAL, [failure()], lost)).rejects.toThrow();
  await f.tick(START + COMMENT_INTERVAL + 60_000);
  await rm(f.path);
  await f.tick(START + COMMENT_INTERVAL + 120_000);
  expect(f.state.comments.get(1)).toHaveLength(1);
});
test("lost reopen response still produces exactly one recurrence comment on the next observation", async () => {
  const f = await fixture();
  f.state.issues.push(issue(1, "closed"));
  const lost: GithubPort = { async request<T>(method: "GET" | "POST" | "PATCH", path: string, payload?: unknown): Promise<T> {
    const response = await f.port.request<T>(method, path, payload);
    if (method === "PATCH" && path === "/issues/1") throw new Error("response lost");
    return response;
  } };
  await expect(f.tick(START, [failure()], lost)).rejects.toThrow();
  expect(f.state.issues[0]?.state).toBe("open");
  await f.tick(START + 60_000);
  await f.tick(START + 120_000);
  expect(f.state.comments.get(1)).toHaveLength(1);
  expect(f.state.comments.get(1)?.[0]?.body).toContain("다시 열림");
});
test("unknown errors keep distinct normalized cause hashes without exposing raw diagnostics", () => {
  const a = publicFinding({ ...failure(), detail: failure().detail.replace("error=none", "error=read failed at 2026-11-17T00:00:00Z run 123") });
  const b = publicFinding({ ...failure(), detail: failure().detail.replace("error=none", "error=read failed at 2026-11-18T01:00:00Z run 456") });
  const c = publicFinding({ ...failure(), detail: failure().detail.replace("error=none", "error=write failed") });
  expect(a.fingerprint).toBe(b.fingerprint);
  expect(a.fingerprint).not.toBe(c.fingerprint);
  expect(a.reason).not.toContain("read failed");
});
test("parallel health executions share a lock and malformed ledgers stop before network", async () => {
  const f = await fixture();
  const results = await Promise.all([f.tick(START), f.tick(START)]);
  expect(results).toContain("synced");
  expect(f.state.issues).toHaveLength(1);
  await writeFile(f.path, "{}");
  const calls = f.state.calls.length;
  await expect(f.tick(START + 60_000)).rejects.toThrow("invalid_issue_ledger");
  expect(f.state.calls).toHaveLength(calls);
});
test("GitHub transport uses a fixed repository, rejects redirects and never exposes response bodies", async () => {
  const calls: { url: string; init: RequestInit | undefined }[] = [];
  const fetcher = (async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(url), init }); return new Response("SECRET BODY", { status: 403 });
  }) as typeof fetch;
  await expect(githubClient("private-token", fetcher).request("POST", "/issues", {})).rejects.toThrow("github_http_403");
  expect(calls[0]?.url).toBe("https://api.github.com/repos/jclee941/sns/issues");
  expect(calls[0]?.init?.redirect).toBe("error");
});
test("health execute syncs without a Telegram topic; check never reads credentials or contacts GitHub", async () => {
  const f = await fixture();
  const config = { version: 1, outcomesDir: join(f.root, "outcomes"), jobs: ["comments"], dataDir: join(f.root, "data"),
    accountId: "123", ledgerPath: join(f.root, "health.json") };
  let credentials = 0;
  const ports = { ambient: { SNS_HEALTH_CONFIG: "/config", SNS_ERROR_ISSUES_ENV_PATH: "/protected" }, now: () => START,
    readConfig: async () => config, readCredentials: async () => { credentials++; return { SNS_ERROR_ISSUES_ENABLED: "true", SNS_ERROR_ISSUES_TOKEN: "private" }; },
    transport: { timeoutMs: 1000, fetch: async () => { throw new Error("Telegram not allowed"); } }, github: () => f.port };
  expect((await runHealth(["check"], ports)).value.issues).toBeUndefined();
  expect(credentials).toBe(0); expect(f.state.calls).toHaveLength(0);
  expect((await runHealth(["execute"], ports)).value).toMatchObject({ status: "no_action", issues: "synced" });
  expect(f.state.issues).toHaveLength(1);
});
test("ambient configuration cannot enable issue writes without the protected grant", async () => {
  const f = await fixture();
  const result = await runHealth(["execute"], {
    ambient: { SNS_HEALTH_CONFIG: "/config", SNS_ERROR_ISSUES_ENV_PATH: "/protected", SNS_ERROR_ISSUES_ENABLED: "true" },
    now: () => START, readConfig: async () => ({ version: 1, outcomesDir: join(f.root, "outcomes"), jobs: ["comments"],
      dataDir: f.root, accountId: "123", ledgerPath: f.path }),
    readCredentials: async () => ({}), transport: { timeoutMs: 1000, fetch: async () => { throw new Error("no"); } }, github: () => f.port,
  });
  expect(result.value.issues).toBe("disabled"); expect(f.state.calls).toHaveLength(0);
});
