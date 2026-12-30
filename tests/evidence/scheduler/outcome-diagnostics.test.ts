import { expect, spyOn, test } from "bun:test";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createDiagnosticsCollector, MAX_FAILURE_LINES, nextJobOutcome, observeRunOutput, parseJobOutcome, readJobOutcome, sanitizeDiagnostic, saveJobOutcome } from "../../../src/runtime/job-outcomes";
import type { JobRunOutcome } from "../../../src/runtime/job-outcomes";
import { startScheduler } from "../../../src/runtime/scheduler";
import { createNativeApiReader } from "../../../src/engagement/native-api-read";
import { harness } from "../native-api/read-fixture";
import { createTempDir, removeTempDir } from "../shared/temp-dir";

const stream = (text: string) => new ReadableStream<Uint8Array>({
  start(controller) { controller.enqueue(new TextEncoder().encode(text)); controller.close(); } });
const base = { job: "invitations", timedOut: false, error: null, reason: null } as const;

test("stdout skip summaries persist in run history without raw candidate data or excess reason keys", async () => {
  const directory = await createTempDir("sns-outcome-skips-");
  try {
    const accepted = Array.from({ length: 19 }, (_, i) => `skip_${String.fromCharCode(97 + i)}`);
    const observed = await observeRunOutput(stream(JSON.stringify({
      status: "no_action", stopReason: "quiet_scan_budget", checkedPosts: 28,
      skipped: [{ reason: "age", username: "private_actor", id: "123456789", text: "private caption" },
        ...accepted.map(reason => ({ reason })), { reason: "overflow" }, { reason: "age" },
        { reason: "@private_actor" }, { reason: "x".repeat(65) }, { reason: "123456789" }, null],
    })), async () => {});
    await saveJobOutcome(directory, { ...base, ...observed, runId: "r", finishedAt: 1, exitCode: 0 });
    await saveJobOutcome(directory, { ...base, runId: "next", finishedAt: 2, exitCode: 0 });
    const first = (await readJobOutcome(directory, "invitations"))?.history?.[0];
    expect(first).toMatchObject({ checkedPosts: 28, status: "no_action", stopReason: "quiet_scan_budget" });
    expect(first?.skipReasons).toEqual({ age: 2, ...Object.fromEntries(accepted.map(reason => [reason, 1])) });
    expect(await readFile(join(directory, "invitations.json"), "utf8")).not.toMatch(/private_actor|123456789|private caption/);
  } finally { await removeTempDir(directory); }
});

test("a blocked run stores status, reason and detail; the last result line wins", async () => {
  const forwarded: string[] = [];
  const seen = await observeRunOutput(stream([
    JSON.stringify({ status: "recorded" }),
    "not json",
    JSON.stringify({ status: "blocked", reason: "identity_mismatch", detail: "native_read_viewer_unavailable", transport: "native-api" }),
  ].join("\n")), async chunk => { forwarded.push(new TextDecoder().decode(chunk)); });
  expect(seen).toEqual({ reason: null, status: "blocked", stopReason: "identity_mismatch", detail: "native_read_viewer_unavailable" });
  expect(forwarded.join("")).toContain("not json");
});

test("non-token values are dropped and account_mismatch keeps its reason", async () => {
  const seen = await observeRunOutput(stream(JSON.stringify({
    status: "blocked", reason: "https://threads.net/@someone", detail: "/data/state/file.json" }) + "\n"), async () => {});
  expect(seen).toEqual({ reason: null, status: "blocked", stopReason: "unspecified_block" });
  expect(await observeRunOutput(stream(JSON.stringify({ status: "error", reason: "account_mismatch", detail: "Bad Detail" })), async () => {}))
    .toEqual({ reason: "account_mismatch", status: "error", stopReason: "account_mismatch" });
  expect(await observeRunOutput(stream(JSON.stringify({ status: "x".repeat(65) })), async () => {})).toEqual({ reason: null });
});

test("a nested preflight stop is persisted even after an effect receipt from the same run", async () => {
  const recorded = { status: "recorded", entry: { status: "rejected", comment: { status: "pending" } },
    outcome: { status: "blocked", reason: "missing_data", detail: "native_context" } };
  const observe = (...lines: object[]) => observeRunOutput(stream(lines.map(line => JSON.stringify(line)).join("\n")), async () => {});
  expect(await observe(recorded)).toEqual({ reason: null, status: "recorded" });
  const seen = await observe(recorded, { status: "blocked", stage: "preflight", entries: [recorded.entry],
    outcome: { status: "blocked", reason: "browser_error", detail: "native_read_provider_rejected", text: "private" } });
  const run = nextJobOutcome(null, { ...base, ...seen, runId: "stop", finishedAt: 1, exitCode: 1 });
  expect(run.history?.[0]).toEqual({ ...base, runId: "stop", finishedAt: 1, exitCode: 1,
    status: "blocked", stopReason: "browser_error", detail: "native_read_provider_rejected" });
  expect(run.repeatedFailure?.key).toBe("exit_1");
});

test("a child account-lock deferral is neutral after a failure and retains its cause", async () => {
  const previous = nextJobOutcome(null, { ...base, runId: "failure", finishedAt: 1, exitCode: 1 });
  const seen = await observeRunOutput(stream(JSON.stringify(
    { status: "blocked", outcome: { status: "wait", reason: "journal_busy", retryAt: 1000 } })), async () => {});
  const outcome = nextJobOutcome(previous, { ...base, ...seen, runId: "busy", finishedAt: 2, exitCode: 75 });
  expect(outcome).toMatchObject({ stopReason: "journal_busy", deferredStreak: 1,
    consecutiveFailures: 1, failureRunId: "failure", repeatedFailure: previous.repeatedFailure });
  expect(await observeRunOutput(stream(JSON.stringify({ status: "recorded", stopReason: "deadline" })), async () => {}))
    .toEqual({ reason: null, status: "recorded", stopReason: "deadline" });
});

test("diagnostics keep the last five allowlisted events and only token or integer fields", () => {
  const collector = createDiagnosticsCollector();
  const lines = [
    { event: "operation_diagnostic", stage: "cli_setup" },
    ...[1, 2, 3, 4, 5, 6].map(n => ({ event: "native_effect_failure", action: "follow", stage: "mutation", status: "blocked",
      reason: `reason_${n}`, detail: "ok_detail", username: "someone", url: "https://x.test/a", text: "hello", dispatched: true })),
    { event: "native_read_boundary_blocked", boundary: "discovery", mode: "post", reason: "missing_data", detail: "native_read_navigation",
      path: "/@someone/post/ABC", viewerDiagnostic: { readyState: "loading" } },
    { event: "native_read_provider_rejected_diagnostic", mode: "posts", scope: "instance", category: "graphql_errors",
      code: 1675030, errorSubcode: 1.5, status: "bad value", httpStatus: 429 },
    { event: "native_original_read_blocked", stage: "feed", reason: "unknown", detail: "Not A Token" },
  ];
  const text = lines.map(line => JSON.stringify(line)).join("\n") + "\nnot json\n";
  collector.push(new TextEncoder().encode(text.slice(0, 40)));
  collector.push(new TextEncoder().encode(text.slice(40)));
  const kept = collector.finish();
  expect(kept).toHaveLength(5);
  expect(kept.slice(-3)).toEqual([
    { event: "native_read_boundary_blocked", boundary: "discovery", mode: "post", reason: "missing_data", detail: "native_read_navigation" },
    { event: "native_read_provider_rejected_diagnostic", category: "graphql_errors", code: 1675030, httpStatus: 429 },
    { event: "native_original_read_blocked", stage: "feed", reason: "unknown" },
  ]);
  expect(kept[1]).toEqual({ event: "native_effect_failure", action: "follow", stage: "mutation", status: "blocked", reason: "reason_6", detail: "ok_detail" });
  expect(JSON.stringify(kept)).not.toMatch(/someone|https|hello|path|\/@/);
});

test("provider rejection diagnostics keep only the structural GraphQL error facts", () => {
  const collector = createDiagnosticsCollector();
  collector.push(new TextEncoder().encode([
    { event: "native_read_provider_rejected_diagnostic", mode: "search", scope: "target", category: "graphql_errors", errors: 2,
      dataPresent: false, severity: "warning", pathHead: "x_alias", message: "private text" },
    { event: "native_read_provider_rejected_diagnostic", category: "graphql_errors", errors: 1.5, dataPresent: "no",
      severity: "Warning!", pathHead: "/@someone" },
  ].map(line => JSON.stringify(line)).join("\n") + "\n"));
  const kept = collector.finish();
  expect(kept).toEqual([
    { event: "native_read_provider_rejected_diagnostic", category: "graphql_errors", errors: 2, dataPresent: false, severity: "warning", pathHead: "x_alias" },
    { event: "native_read_provider_rejected_diagnostic", category: "graphql_errors" },
  ]);
  expect(parseJobOutcome(JSON.parse(JSON.stringify(nextJobOutcome(null, { ...base, runId: "r", finishedAt: 1, exitCode: 1, diagnostics: kept }))))
    .diagnostics).toEqual(kept);
  expect(() => parseJobOutcome({ ...nextJobOutcome(null, { ...base, runId: "r", finishedAt: 1, exitCode: 1 }),
    diagnostics: [{ event: "native_read_provider_rejected_diagnostic", dataPresent: "yes" }] })).toThrow("invalid_job_outcome");
});

test("a native read navigation block reaches the exchange outcome without route data or a changed stop", async () => {
  const h = harness({ redirects: { "/@owner": "/@private_actor/post/123456789" } });
  const collector = createDiagnosticsCollector();
  const push = (line: string) => collector.push(new TextEncoder().encode(`${line}\n`));
  const spy = spyOn(console, "error").mockImplementation(line => push(String(line)));
  const failure = await createNativeApiReader(h.context, undefined, async () => {}).port.identity()
    .finally(() => spy.mockRestore());
  expect(failure).toEqual({ status: "blocked", reason: "missing_data", detail: "native_read_navigation" });
  expect(h.navigations).toEqual(["/@owner", "/@owner"]);
  const observed = await observeRunOutput(stream(JSON.stringify(failure)), async () => {});
  const diagnostics = collector.finish();
  const directory = await createTempDir("sns-outcome-navigation-");
  try {
    await saveJobOutcome(directory, { ...base, ...observed, job: "exchange", runId: "r", finishedAt: 1, exitCode: 1, diagnostics });
    expect(await readJobOutcome(directory, "exchange")).toMatchObject({
      status: "blocked", stopReason: "missing_data", detail: "native_read_navigation", exitCode: 1,
      diagnostics: [{ event: "native_read_navigation_diagnostic", mode: "identity", readKind: "own_identity",
        stage: "readiness", expectedRoute: "profile", observedRoute: "post", documentChanged: false,
        navigationRetried: true, freshIdentity: "not_attempted" }],
    });
    expect(await readFile(join(directory, "exchange.json"), "utf8")).not.toMatch(/private_actor|123456789|\/@|https:/);
  } finally { await removeTempDir(directory); }
});

test("navigation diagnostics reject tokens outside the fixed vocabulary", () => {
  const collector = createDiagnosticsCollector();
  collector.push(new TextEncoder().encode(JSON.stringify({ event: "native_read_navigation_diagnostic",
    mode: "private_actor", stage: "secret", readKind: "private_actor", expectedRoute: "123456789",
    observedRoute: "https://example.invalid/?token=secret", documentChanged: true, navigationRetried: "yes",
    freshIdentity: "secret", username: "private_actor" })));
  expect(collector.finish()).toEqual([{ event: "native_read_navigation_diagnostic", documentChanged: true }]);
});

test("failed mutation diagnostics keep status, detail and only the structural provider facts", () => {
  const collector = createDiagnosticsCollector();
  collector.push(new TextEncoder().encode([
    { event: "native_effect_failure", action: "follow", stage: "mutation", status: "failed", reason: "provider", detail: "payload_errors",
      dispatched: true, providerDiagnostic: { origin: "payload_errors", code: 190 }, code: 190, errorSubcode: 459, httpStatus: 403,
      errors: 2, dataPresent: false, severity: "error", category: "graphql_errors", pathHead: "xdt_follow_user", message: "private text" },
    { event: "native_effect_failure", action: "like", status: "Failed!", detail: "x y", code: -1, errors: 1.5, dataPresent: "yes",
      severity: "Critical", category: "https://x.test", pathHead: "/@someone" },
  ].map(line => JSON.stringify(line)).join("\n") + "\n"));
  const kept = collector.finish();
  expect(kept).toEqual([
    { event: "native_effect_failure", action: "follow", stage: "mutation", status: "failed", reason: "provider", detail: "payload_errors",
      code: 190, errorSubcode: 459, httpStatus: 403, errors: 2, dataPresent: false, severity: "error", category: "graphql_errors",
      pathHead: "xdt_follow_user" },
    // Only well-typed values survive: the bad token, count, boolean, severity, category and path head are all dropped.
    { event: "native_effect_failure", action: "like", code: -1 },
  ]);
  expect(JSON.stringify(kept)).not.toMatch(/private|someone|x\.test/);
  const stored = parseJobOutcome(JSON.parse(JSON.stringify(nextJobOutcome(null, { ...base, runId: "r", finishedAt: 1, exitCode: 1, diagnostics: kept }))));
  expect(stored.diagnostics).toEqual(kept);
});

test("the stored outcome keeps status, reason, detail and diagnostics in history without growing it", async () => {
  const directory = await createTempDir("sns-outcome-");
  try {
    const diagnostics = [{ event: "native_original_read_blocked", stage: "feed", reason: "missing_data", detail: "native_read_feed_post" }] as const;
    for (let i = 0; i < 250; i++) await saveJobOutcome(directory, { ...base, runId: `run-${i}`, finishedAt: 1_000 + i, exitCode: 1,
      status: "blocked", stopReason: "missing_data", detail: "native_read_feed_post", diagnostics: [...diagnostics, ...diagnostics] });
    const stored = await readJobOutcome(directory, "invitations");
    expect(stored?.history).toHaveLength(200);
    expect(stored?.history?.map(entry => entry.runId)[0]).toBe("run-50");
    // Only the newest 40 runs keep diagnostics; older entries keep their summary and timing.
    expect(stored?.history?.filter(entry => entry.diagnostics !== undefined).map(entry => entry.runId))
      .toEqual(Array.from({ length: 40 }, (_, i) => `run-${210 + i}`));
    expect(stored?.history?.[159]).toMatchObject({ runId: "run-209", exitCode: 1, finishedAt: 1_209, status: "blocked",
      stopReason: "missing_data", detail: "native_read_feed_post" });
    expect(stored?.history?.[159]).not.toHaveProperty("diagnostics");
    expect(stored?.history?.at(-1)).toMatchObject({ status: "blocked", stopReason: "missing_data", detail: "native_read_feed_post" });
    expect(stored?.history?.at(-1)?.diagnostics).toHaveLength(2);
    expect(stored).toMatchObject({ consecutiveFailures: 250, repeatedFailure: { key: "exit_1", count: 250 } });
    expect((await readFile(join(directory, "invitations.json"), "utf8")).length).toBeLessThan(60_000);
  } finally { await removeTempDir(directory); }
});

test("invalid stored fields are rejected and old files without them still parse", async () => {
  const run: JobRunOutcome = { ...base, runId: "r", finishedAt: 1, exitCode: 1 };
  const current = nextJobOutcome(null, run);
  expect(parseJobOutcome(JSON.parse(JSON.stringify(current)))).toEqual(current);
  expect(() => parseJobOutcome({ ...current, status: "Blocked!" })).toThrow("invalid_job_outcome");
  expect(() => parseJobOutcome({ ...current, diagnostics: Array(6).fill({ event: "native_effect_failure" }) })).toThrow("invalid_job_outcome");
  expect(() => parseJobOutcome({ ...current, diagnostics: [{ event: "native_effect_failure", action: "https://x.test" }] })).toThrow("invalid_job_outcome");
  expect(() => parseJobOutcome({ ...current, diagnostics: [{ event: "other" }] })).toThrow("invalid_job_outcome");
  const directory = await createTempDir("sns-outcome-");
  try {
    const old = { version: 1, job: "invitations", runId: "old", finishedAt: 5, exitCode: 1, timedOut: false, error: null, reason: null,
      consecutiveFailures: 1, failureRunId: "old", repeatedFailure: { key: "exit_1", count: 1, finishedAt: 5 } };
    await writeFile(join(directory, "invitations.json"), JSON.stringify(old));
    const next = nextJobOutcome(await readJobOutcome(directory, "invitations"), { ...run, runId: "new", status: "blocked" });
    expect(next.history?.map(entry => entry.runId)).toEqual(["old", "new"]);
    expect(next.history?.[0]).not.toHaveProperty("status");
  } finally { await removeTempDir(directory); }
});

test("exit 75 stays neutral and keeps the failure streak even with a reported status", () => {
  const failed = nextJobOutcome(null, { ...base, runId: "a", finishedAt: 1, exitCode: 1, status: "blocked" });
  const busy = nextJobOutcome(failed, { ...base, runId: "b", finishedAt: 2, exitCode: 75, status: "busy" });
  expect(busy).toMatchObject({ consecutiveFailures: 1, failureRunId: "a", repeatedFailure: failed.repeatedFailure });
});

test("the scheduler records what the child observation reports", async () => {
  let tick = () => {};
  const recorded = Promise.withResolvers<JobRunOutcome>();
  const scheduler = startScheduler("invitations", {
    now: () => 1_793_548_800_000,
    cron: (_schedule, callback) => { tick = callback; return { stop() {} }; },
    spawn: () => ({ exited: Promise.resolve(1), killGroup() {},
      observed: Promise.resolve({ status: "blocked", stopReason: "rate_limit", diagnostics: [{ event: "native_effect_failure", action: "follow" }] }) }),
    recordOutcome: async outcome => { recorded.resolve(outcome); },
    deadline: () => () => {}, log: () => {},
  });
  tick();
  expect(await recorded.promise).toMatchObject({ job: "invitations", exitCode: 1, status: "blocked", stopReason: "rate_limit",
    diagnostics: [{ event: "native_effect_failure", action: "follow" }] });
  await scheduler.stop();
});

test("the discovery follow cooldown event keeps only retryAt, streak and trigger", () => {
  const collector = createDiagnosticsCollector();
  collector.push(new TextEncoder().encode([
    { event: "discovery_follow_cooldown", retryAt: 1793777400000, streak: 3, trigger: "rate", username: "someone", url: "https://x.test/a" },
    { event: "discovery_follow_cooldown", retryAt: 1.5, streak: "3", trigger: "https://x.test/a" },
  ].map(line => JSON.stringify(line)).join("\n") + "\n"));
  const kept = collector.finish();
  expect(kept).toEqual([{ event: "discovery_follow_cooldown", retryAt: 1793777400000, streak: 3, trigger: "rate" }, { event: "discovery_follow_cooldown" }]);
  expect(parseJobOutcome(JSON.parse(JSON.stringify(nextJobOutcome(null, { ...base, runId: "r", finishedAt: 1, exitCode: 0, diagnostics: kept }))))
    .diagnostics).toEqual(kept);
});

test("comment_rejected events are counted per reason and persisted without any other field", async () => {
  const collector = createDiagnosticsCollector();
  const rejected = (reason: unknown, extra: object = {}) => JSON.stringify({ event: "comment_rejected", reason, attempt: 1, ...extra });
  collector.push(new TextEncoder().encode([
    rejected("duplicate", { text: "private caption", username: "private_actor" }), rejected("duplicate"), rejected("too_long"),
    rejected("Bad Reason"), rejected("x".repeat(65)), rejected(7), "not json",
    JSON.stringify({ event: "other", reason: "duplicate" }),
  ].join("\n") + "\n"));
  collector.finish();
  const commentRejections = collector.commentRejections();
  expect(commentRejections).toEqual({ duplicate: 2, too_long: 1 });
  const directory = await createTempDir("sns-outcome-rejections-");
  try {
    await saveJobOutcome(directory, { ...base, runId: "r", finishedAt: 1, exitCode: 0, commentRejections });
    expect((await readJobOutcome(directory, "invitations"))?.commentRejections).toEqual({ duplicate: 2, too_long: 1 });
    expect(await readFile(join(directory, "invitations.json"), "utf8")).not.toMatch(/private/);
  } finally { await removeTempDir(directory); }
  const many = createDiagnosticsCollector();
  many.push(new TextEncoder().encode(Array.from({ length: 25 }, (_, i) => rejected(`reason_${String.fromCharCode(97 + i)}`)).join("\n") + "\n"));
  many.finish();
  expect(Object.keys(many.commentRejections())).toHaveLength(20);
  const run = nextJobOutcome(null, { ...base, runId: "r", finishedAt: 1, exitCode: 0, commentRejections });
  expect(() => parseJobOutcome({ ...run, commentRejections: { "Bad Reason": 1 } })).toThrow("invalid_job_outcome");
  expect(() => parseJobOutcome({ ...run, commentRejections: { duplicate: 0 } })).toThrow("invalid_job_outcome");
  expect(() => parseJobOutcome({ ...run, commentRejections: Object.fromEntries(Array.from({ length: 21 }, (_, i) => [`r_${String.fromCharCode(97 + i)}`, 1])) }))
    .toThrow("invalid_job_outcome");
});

test("a failed run appends one sanitized line to the failures log, trimmed to the newest 500, and exits 0 and 75 add none", async () => {
  const directory = await createTempDir("sns-outcome-failures-");
  const path = join(directory, "invitations.failures.jsonl");
  try {
    await saveJobOutcome(directory, { ...base, runId: "ok", finishedAt: 1, exitCode: 0 });
    await saveJobOutcome(directory, { ...base, runId: "busy", finishedAt: 2, exitCode: 75 });
    expect(await Bun.file(path).exists()).toBe(false);
    await saveJobOutcome(directory, { ...base, runId: "bad", finishedAt: 3, exitCode: 1, status: "blocked", stopReason: "rate_limit",
      detail: "native_read", checkedPosts: 4, skipReasons: { age: 2 }, commentRejections: { duplicate: 1 },
      diagnostics: [{ event: "native_effect_failure", action: "follow" }] });
    expect(await readFile(path, "utf8")).toBe(JSON.stringify({ finishedAt: 3, exitCode: 1, status: "blocked", stopReason: "rate_limit",
      detail: "native_read", checkedPosts: 4, skipReasons: { age: 2 }, commentRejections: { duplicate: 1 } }) + "\n");
    await saveJobOutcome(directory, { ...base, runId: "timeout", finishedAt: 4, exitCode: null, timedOut: true });
    for (let i = 0; i < MAX_FAILURE_LINES + 5; i++) await saveJobOutcome(directory, { ...base, runId: `f-${i}`, finishedAt: 10 + i, exitCode: 2 });
    const lines = (await readFile(path, "utf8")).trimEnd().split("\n").map(line => JSON.parse(line) as { finishedAt: number });
    expect(lines).toHaveLength(MAX_FAILURE_LINES);
    expect(lines[0]?.finishedAt).toBe(15);
    expect(lines.at(-1)?.finishedAt).toBe(10 + MAX_FAILURE_LINES + 4);
  } finally { await removeTempDir(directory); }
});

test("follower full-scan pacing diagnostics keep only allowlisted numeric and reason fields", () => {
  expect(sanitizeDiagnostic({
    event: "follower_full_scan_paced", retryAt: 1_800_001_800_000, consecutiveIncomplete: 2, reason: "deadline",
    username: "private_actor", token: "secret",
  })).toEqual({
    event: "follower_full_scan_paced", retryAt: 1_800_001_800_000, consecutiveIncomplete: 2, reason: "deadline",
  });
  expect(sanitizeDiagnostic({
    event: "follower_full_scan_deferred", retryAt: 1_800_001_800_000, consecutiveIncomplete: 1, reason: "incomplete",
    extra: "dropped",
  })).toEqual({
    event: "follower_full_scan_deferred", retryAt: 1_800_001_800_000, consecutiveIncomplete: 1, reason: "incomplete",
  });
  expect(sanitizeDiagnostic({
    event: "follower_full_scan_paced", retryAt: 1_800_001_800_000, consecutiveIncomplete: 1, reason: "unknown_reason",
  })).toEqual({
    event: "follower_full_scan_paced", retryAt: 1_800_001_800_000, consecutiveIncomplete: 1,
  });
});
