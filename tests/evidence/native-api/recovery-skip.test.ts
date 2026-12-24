import { expect, onTestFinished, spyOn, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { createReciprocityStore, evaluateCommentLike, RECOVERY_SKIP_BACKOFF } from "../../../src/engagement/reciprocity-journal";
import { RECOVERY_VISIT_CAP, runReciprocityCli } from "../../../src/engagement/reciprocity-cli";
import { readEnv } from "../../../src/config/env";
import type { createThreadsNativeApi } from "../../../src/engagement/native-api";
import { createTempDir, removeTempDir } from "../shared/temp-dir";

const owner = "demo_acct", now = 1_800_000_000_000;
const proof = (n: number) => ({ commenter: `actor${n}`, parentId: "64",
  parentPermalink: `https://www.threads.com/@${owner}/post/Parent64`, replyId: String(650 + n),
  replyPermalink: `https://www.threads.com/@actor${n}/post/Reply${n}`, repliedAt: now - 100_000, observedAt: now - 30 });
type Observation = { status: "liked" } | Record<string, unknown>;

/** `count` uncertain comment likes, oldest first; `script` decides each read-only observation by commenter. */
async function fixture(count: number, script: (commenter: string) => Observation) {
  const dir = await createTempDir("native-recovery-skip-");
  onTestFinished(() => removeTempDir(dir));
  const store = createReciprocityStore(dir, "7001");
  expect(await store.lock()).toBe(true);
  try {
    for (let n = 1; n <= count; n++) {
      const plan = evaluateCommentLike(await store.read(), { accountId: "7001", proof: proof(n), now: now - 20 + n });
      if (plan.status !== "planned") throw new Error(`seed ${n}`);
      await store.save(plan.journal);
      const likes = plan.journal.commentLikes!;
      await store.save({ ...plan.journal, commentLikes: likes.map(like => like.proof.replyId === proof(n).replyId
        ? { ...like, status: "uncertain" as const } : like) });
    }
  } finally { await store.unlock(); }
  const calls: string[] = [], output: unknown[] = [], events: Record<string, unknown>[] = [];
  const log = spyOn(console, "log").mockImplementation(text => output.push(JSON.parse(String(text))));
  const err = spyOn(console, "error").mockImplementation(text => {
    try { events.push(JSON.parse(String(text))); } catch { /* non-JSON diagnostics are irrelevant here */ }
  });
  onTestFinished(() => { log.mockRestore(); err.mockRestore(); });
  const forbidden = (name: string) => async () => { calls.push(`MUTATION:${name}`); throw new Error(name); };
  const nativeApi = (async () => {
    calls.push("open");
    return {
      identity: async () => ({ status: "ok", value: owner }),
      observeCommentLike: async (card: { readonly commenter: string }) => {
        calls.push(`observe:${card.commenter}`);
        const found = script(card.commenter);
        if (found.status !== "liked") return found;
        const n = Number(card.commenter.slice("actor".length));
        return { status: "ok", value: { evidence: proof(n), liked: true, owner: { webId: "100", username: owner } } };
      },
      followers: async () => ({ status: "ok", value: { ownerId: "100", ownerUsername: owner, members: [],
        pages: 1, complete: true, malformed: 0 } }),
      planFollowBack: forbidden("planFollowBack"),
      followBack: forbidden("followBack"), follow: forbidden("follow"), like: forbidden("like"), reply: forbidden("reply"),
      repost: forbidden("repost"), likeComment: forbidden("likeComment"), replyToComment: forbidden("replyToComment"),
      unfollow: forbidden("unfollow"),
      close: async () => { calls.push("closed"); },
    };
  }) as unknown as typeof createThreadsNativeApi;
  const envPath = join(dir, "runtime.env");
  const env = { SNS_PERSONA: "eunji", THREADS_USERNAME: owner, THREADS_USER_ID: "7001",
    SNS_BROWSER_ACCOUNT_ID: "100", SNS_REACTOR_RETURNS_ENABLED: "true", SNS_OPERATION_MODE: "review" };
  await Bun.write(envPath, Object.entries(env).map(([k, v]) => `${k}=${v}`).join("\n"));
  const secondary = async (): Promise<never> => { throw new Error("secondary operation"); };
  const ports = (at: number) => ({ environment: async () => readEnv(envPath), dataDir: dir, envPath, now: () => at,
    browser: secondary, webApi: secondary, nativeApi, officialHttp: () => { throw new Error("Graph"); } });
  const run = (at = now) => runReciprocityCli(["run", "--native-api", "--followers-only", "--execute"], ports(at));
  const likes = async () => (await store.read()).commentLikes ?? [];
  const bytes = () => readFile(join(dir, "reciprocity-7001.json"), "utf8");
  return { store, calls, output, events, run, likes, bytes };
}
const gone = { status: "blocked", reason: "missing_data", detail: "native_read_comment_gone" };
const key = async (f: Awaited<ReturnType<typeof fixture>>, n: number) =>
  `like:${proof(n).replyId}:${(await f.likes()).find(like => like.proof.replyId === proof(n).replyId)!.attemptedAt}`;

test("a record-scoped failure backs off that record and the next record is still reconciled", async () => {
  const f = await fixture(2, commenter => commenter === "actor1" ? gone : { status: "liked" });
  const first = (await f.likes())[0]!, record = await key(f, 1);
  expect(await f.run()).toBe(0);
  expect(f.output.at(-1)).toMatchObject({ status: "recorded", like: { proof: { replyId: proof(2).replyId }, status: "succeeded" } });
  expect(f.calls).toEqual(["open", "observe:actor1", "closed", "open", "observe:actor2", "closed"]);
  const [one, two] = await f.likes();
  expect(one).toEqual(first);
  expect(two).toMatchObject({ status: "succeeded", result: "already" });
  expect(await f.store.recoverySkips.read()).toEqual([
    { key: record, failedAt: now, failures: 1, retryAt: now + RECOVERY_SKIP_BACKOFF[0] }]);
  expect(f.events).toContainEqual({ event: "recovery_record_skipped", record, reason: "missing_data",
    detail: "native_read_comment_gone", failures: 1, retryAt: now + RECOVERY_SKIP_BACKOFF[0] });
  expect(f.calls.some(call => call.startsWith("MUTATION"))).toBe(false);
});

test.each([
  ["rate limit", { status: "blocked", reason: "rate_limit", detail: "provider" }],
  ["identity mismatch", { status: "blocked", reason: "identity_mismatch", detail: "comment_like_owner" }],
  ["instance read failure", { status: "blocked", reason: "missing_data", detail: "native_read_module", nativeScope: "instance" }],
  ["session failure", { status: "blocked", reason: "browser_error", detail: "session" }],
  ["closed instance", { status: "blocked", reason: "closed", detail: "page" }],
] as const)("a global %s on the first record still stops the run before the next record", async (_name, failure) => {
  const f = await fixture(2, commenter => commenter === "actor1" ? failure : { status: "liked" });
  const before = await f.bytes();
  expect(await f.run()).toBe(1);
  expect(f.output.at(-1)).toMatchObject({ status: "blocked", reason: failure.reason });
  expect(f.calls).toEqual(["open", "observe:actor1", "closed"]);
  expect(await f.bytes()).toBe(before);
  expect(await f.store.recoverySkips.read()).toEqual([]);
  expect(f.events.some(event => event.event === "recovery_record_skipped")).toBe(false);
});

test("a record inside its retry-after window is not read; at the deadline it is read again and escalates", async () => {
  const f = await fixture(1, () => gone), record = await key(f, 1), before = await f.bytes();
  // Recovery no longer ends the run: the independently scoped follower scan proceeds.
  await f.run();
  expect(f.output.at(-1)).toMatchObject({ status: "no_action", pending: [{ proof: { replyId: proof(1).replyId }, status: "uncertain" }] });
  expect(f.calls.filter(call => call.startsWith("observe:"))).toEqual(["observe:actor1"]);
  const due = now + RECOVERY_SKIP_BACKOFF[0];
  f.calls.length = 0;
  await f.run(due - 1);
  expect(f.output.at(-1)).toMatchObject({ status: "no_action" });
  expect(f.calls).not.toContain("observe:actor1");
  expect(f.events).toContainEqual({ event: "recovery_backoff_summary", count: 1, retryAt: due });
  f.calls.length = 0;
  await f.run(due);
  expect(f.calls.filter(call => call.startsWith("observe:"))).toEqual(["observe:actor1"]);
  expect(await f.store.recoverySkips.read()).toEqual([
    { key: record, failedAt: due, failures: 2, retryAt: due + RECOVERY_SKIP_BACKOFF[1] }]);
  expect(await f.bytes()).toBe(before);
  expect((await f.likes())[0]).toMatchObject({ status: "uncertain" });
  expect(f.calls.some(call => call.startsWith("MUTATION"))).toBe(false);
});

test("one summary covers all backed-off records and reports the earliest deadline", async () => {
  const f = await fixture(2, () => gone);
  const due = now + RECOVERY_SKIP_BACKOFF[0];
  expect(await f.store.lock()).toBe(true);
  try {
    await f.store.recoverySkips.save([
      { key: await key(f, 1), failedAt: now + 1, failures: 1, retryAt: due + 1 },
      { key: await key(f, 2), failedAt: now, failures: 1, retryAt: due },
    ]);
  } finally { await f.store.unlock(); }
  expect(await f.run(now + 1)).toBe(0);
  expect(f.events).toEqual([{ event: "recovery_backoff_summary", count: 2, retryAt: due }]);
  expect(f.calls.filter(call => call.startsWith("observe:"))).toEqual([]);
});

test("exhausted like recovery stays isolated across runs without releasing duplicate admission", async () => {
  const f = await fixture(1, () => gone), before = await f.bytes();
  let due = now;
  for (const delay of RECOVERY_SKIP_BACKOFF) {
    expect(await f.run(due)).toBe(0);
    due += delay;
  }
  expect(await f.run(due)).toBe(0);
  expect(f.calls.filter(call => call === "observe:actor1")).toHaveLength(4);
  f.calls.length = 0;
  expect(await f.run(due + 2 * RECOVERY_SKIP_BACKOFF[2])).toBe(0);
  expect(f.calls).toEqual(["open", "closed"]);
  expect(await f.bytes()).toBe(before);
  expect(evaluateCommentLike(await f.store.read(), { accountId: "7001", proof: proof(1), now: due }).status).toBe("unresolved");
});

test("the per-run visit cap leaves later records for a later run without reading or replaying them", async () => {
  const f = await fixture(RECOVERY_VISIT_CAP + 1, () => gone), before = await f.bytes();
  await f.run();
  expect(f.output.at(-1)).toMatchObject({ status: "no_action" });
  const observed = f.calls.filter(call => call.startsWith("observe:"));
  expect(observed).toEqual(Array.from({ length: RECOVERY_VISIT_CAP }, (_, i) => `observe:actor${i + 1}`));
  const last = await key(f, RECOVERY_VISIT_CAP + 1);
  expect(f.events).toContainEqual({ event: "recovery_visit_cap_summary", count: 1, cap: RECOVERY_VISIT_CAP });
  expect((await f.store.recoverySkips.read()).map(row => row.key)).not.toContain(last);
  expect(await f.bytes()).toBe(before);
  expect(f.calls.some(call => call.startsWith("MUTATION"))).toBe(false);
});
