import { expect, onTestFinished, spyOn, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { createReciprocityStore, evaluateAcknowledgement, evaluateCommentLike, evaluateFollowReturn, evaluateReciprocity } from "../../../src/engagement/reciprocity-journal";
import { reconcileCommentLike } from "../../../src/engagement/comment-like-reconcile";
import { runCommentLikeReconcileCli } from "../../../src/engagement/comment-like-reconcile-cli";
import { runReciprocityCli } from "../../../src/engagement/reciprocity-cli";
import { createNativeApiReader } from "../../../src/engagement/native-api-read";
import { createNativeApiEffects } from "../../../src/engagement/native-api-mutations";
import type { NativeApiOptions } from "../../../src/engagement/native-api-types";
import { readEnv } from "../../../src/config/env";
import { account, harness, keyed, media, now, user } from "./read-fixture";
import { createTempDir, removeTempDir } from "../shared/temp-dir";

const owner = "demo_acct";
const link = (p: ReturnType<typeof media>) => `https://www.threads.com/@${p.user.username}/post/${p.code}`;
async function fixture(extra: Record<string, string> = {}) {
  const dir = await createTempDir("native-positive-like-");
  onTestFinished(() => removeTempDir(dir));
  const parent = media("64", user("100", owner)), child = media("65", user(), null);
  child.has_liked = true;
  child.text_post_app_info.reply_to_author = { username: owner };
  const proof = { commenter: "actor", parentId: parent.fbid, parentPermalink: link(parent),
    replyId: child.fbid, replyPermalink: link(child), repliedAt: now - 100_000, observedAt: now - 20 };
  const store = createReciprocityStore(dir, "7001");
  expect(await store.lock()).toBe(true);
  try {
    const plan = evaluateCommentLike(await store.read(), { accountId: "7001", proof, now: now - 10 });
    if (plan.status !== "planned") throw new Error("seed");
    await store.save(plan.journal);
    await store.save({ ...plan.journal, commentLikes: [{ ...plan.like, status: "uncertain" }] });
  } finally { await store.unlock(); }
  const original = (await store.read()).commentLikes![0];
  const output: unknown[] = [], calls: string[] = [];
  const log = spyOn(console, "log").mockImplementation(text => output.push(JSON.parse(String(text))));
  onTestFinished(() => log.mockRestore());
  const env = { SNS_PERSONA: "eunji", THREADS_USERNAME: owner, THREADS_USER_ID: "7001",
    SNS_BROWSER_ACCOUNT_ID: "100", SNS_REACTOR_RETURNS_ENABLED: "true", SNS_OPERATION_MODE: "review", ...extra };
  const envPath = join(dir, "runtime.env");
  await Bun.write(envPath, Object.entries(env).map(([k, v]) => `${k}=${v}`).join("\n"));
  const h = harness({ viewer: { id: "100", username: owner }, byPath: {
    [new URL(link(child)).pathname]: [child, keyed(child, [parent], [parent.pk])],
    [new URL(link(parent)).pathname]: [parent],
  } });
  const nativeApi = async () => {
    calls.push("native");
    const context = { ...h.context, account: { ...account, username: owner } };
    const reader = createNativeApiReader(context);
    return { ...reader.port, ...reader.persona, ...createNativeApiEffects(context, reader), close: async () => { calls.push("closed"); } };
  };
  const forbidden = async (): Promise<never> => { throw new Error("public or secondary operation"); };
  const ports = { environment: async () => readEnv(envPath), dataDir: dir, envPath, now: () => now,
    browser: forbidden, webApi: forbidden, nativeApi, officialHttp: () => { throw new Error("Graph"); } };
  const bytes = () => readFile(join(dir, "reciprocity-7001.json"), "utf8");
  return { dir, envPath, store, original, proof, child, parent, output, calls, ports, h, bytes };
}

test("native exact dry run and execution preserve proof and attempt; a second execution reads nothing", async () => {
  const f = await fixture(), before = await f.bytes();
  const options = { envPath: f.envPath, dataDir: f.dir, now: () => now, nativeApi: f.ports.nativeApi };
  expect(await runCommentLikeReconcileCli(["--expect", f.proof.replyId, "--native-api"], options)).toBe(0);
  expect(f.output.at(-1)).toMatchObject({ status: "planned" });
  expect(await f.bytes()).toBe(before);
  expect(await runCommentLikeReconcileCli(["--expect", f.proof.replyId, "--native-api", "--execute"], options)).toBe(0);
  expect((await f.store.read()).commentLikes).toEqual([{ ...f.original, status: "succeeded", result: "already", completedAt: now }]);
  const count = f.h.navigations.length;
  expect(await runCommentLikeReconcileCli(["--expect", f.proof.replyId, "--native-api", "--execute"], options)).toBe(0);
  expect(f.h.navigations).toHaveLength(count);
  expect(f.calls).toEqual(["native", "closed", "native", "closed"]);
  expect(f.h.executions).toEqual([]);
});

test.each(["--all-interactions", "--followers-only", "--incoming-comments-only"])(
  "native executing %s reconciles once and ends without workflow effects", async mode => {
    const f = await fixture();
    expect(await runReciprocityCli(["run", "--native-api", mode, "--execute"], f.ports)).toBe(0);
    expect(f.output.at(-1)).toMatchObject({ status: "recorded", transport: "native-api" });
    expect(f.calls).toEqual(["native", "closed"]);
    expect(f.h.executions).toEqual([]);
    expect((await f.store.read()).commentLikes![0]).toMatchObject({ status: "succeeded", result: "already" });
  },
);

test.each(["false", "unknown", "evidence", "owner", "blocked", "error", "clock", "completionClock", "lock"] as const)(
  "%s preserves uncertain bytes and stops observation", async scenario => {
    const f = await fixture(), before = await f.bytes();
    let reads = 0, clocks = 0;
    const other = createReciprocityStore(f.dir, "7001");
    if (scenario === "lock") expect(await other.lock()).toBe(true);
    try {
      const result = reconcileCommentLike({ expect: f.proof.replyId, execute: true, account: { webId: "100", username: owner } }, {
        store: f.store, now: () => scenario === "clock" ? now - 100 : scenario === "completionClock" && clocks++ > 0 ? now - 1 : now,
        observe: async () => {
          reads++;
          if (scenario === "error") throw new Error("read failed");
          if (scenario === "blocked") return { status: "blocked", reason: "rate_limit", detail: "provider" };
          return { status: "ok", value: {
            evidence: { ...f.proof, ...(scenario === "evidence" ? { parentId: "999" } : {}) },
            liked: scenario === "false" ? false : scenario === "unknown" ? undefined as unknown as boolean : true,
            owner: { webId: scenario === "owner" ? "999" : "100", username: owner },
          } };
        },
      });
      if (scenario === "error") await expect(result).rejects.toThrow("read failed");
      else expect(await result).not.toMatchObject({ status: "recorded" });
      expect(reads).toBe(scenario === "clock" || scenario === "lock" ? 0 : 1);
      expect(await f.bytes()).toBe(before);
    } finally { if (scenario === "lock") await other.unlock(); }
  },
);

const holds: Record<string, string>[] = [
  { SNS_WRITES_PAUSED: "true" }, { SNS_WRITES_PAUSED_REASON: "restriction" },
  { SNS_WEB_RETRY_AT: String(now + 60_000) }, { SNS_ENGAGEMENT_RETRY_AT: String(now + 60_000) },
];
test.each(holds)("native paused/held reconciliation never opens the reader %j", async extra => {
  const f = await fixture(extra), before = await f.bytes();
  expect(await runReciprocityCli(["run", "--native-api", "--followers-only", "--execute"], f.ports)).toBe(0);
  expect(await runCommentLikeReconcileCli(["--expect", f.proof.replyId, "--native-api", "--execute"], {
    envPath: f.envPath, dataDir: f.dir, now: () => now, nativeApi: f.ports.nativeApi,
  })).toBe(0);
  expect(f.calls).toEqual([]);
  expect(await f.bytes()).toBe(before);
});

test.each([["status", "--native-api"], ["run", "--native-api", "--followers-only"],
  ["run", "--web-api", "--followers-only", "--execute"], ["run", "--browser-only", "--followers-only", "--execute"]].map(args => ({ args })))(
  "$args does not automatically reconcile", async ({ args }) => {
    const f = await fixture(), before = await f.bytes();
    await runReciprocityCli(args, f.ports);
    const nativeDry = args[0] === "run" && args.includes("--native-api");
    expect(f.calls).toEqual(nativeDry ? ["native", "closed"] : []);
    if (nativeDry) expect(f.h.executions.map(item => item.name)).toEqual(["BarcelonaFriendshipsFollowersTabQuery"]);
    expect(await f.bytes()).toBe(before);
  },
);

test.each(["acknowledgement", "follow", "bundle", "intentLike"] as const)(
  "native gate preserves %s uncertainty while independent selection remains available", async kind => {
    const f = await fixture(), dir = join(f.dir, "other"), store = createReciprocityStore(dir, "7001");
    expect(await store.lock()).toBe(true);
    try {
      const empty = await store.read();
      if (kind === "acknowledgement") {
        const plan = evaluateAcknowledgement(empty, { accountId: "7001", proof: f.proof,
          incomingText: "hello", text: "thanks", now: now - 10 });
        if (plan.status !== "planned") throw new Error("seed acknowledgement");
        await store.save(plan.journal);
        await store.save({ ...plan.journal, acknowledgements: [{ ...plan.acknowledgement,
          status: "uncertain", comment: { status: "uncertain", text: "thanks" } }] });
      } else if (kind === "follow") {
        const plan = evaluateFollowReturn(empty, { accountId: "7001", targetUsername: "actor", targetId: "200",
          followedBy: true, observedAt: now - 20, now: now - 10 });
        if (plan.status !== "planned") throw new Error("seed follow");
        await store.save(plan.journal);
        await store.save({ ...plan.journal, followReturns: [{ ...plan.followReturn, status: "uncertain", action: "uncertain" }] });
      } else if (kind === "bundle") {
        const plan = evaluateReciprocity(empty, { accountId: "7001", targetUsername: "actor",
          source: "discovery", postId: "999", now: now - 10 });
        if (plan.status !== "planned") throw new Error("seed bundle");
        await store.save(plan.journal);
        await store.save({ ...plan.journal, entries: [{ ...plan.entry, status: "uncertain",
          actions: { follow: "uncertain", like: "pending", repost: "pending" } }] });
      } else {
        const plan = evaluateCommentLike(empty, { accountId: "7001", proof: f.proof, now: now - 10 });
        if (plan.status !== "planned") throw new Error("seed intent");
        await store.save(plan.journal);
      }
    } finally { await store.unlock(); }
    const before = await readFile(join(dir, "reciprocity-7001.json"), "utf8");
    // Follow uncertainty is the one kind that gets a read-only reconciliation; it must prove no mutation and keep bytes.
    const followCalls: string[] = [];
    const effect = (name: string) => async () => { followCalls.push(`MUTATION:${name}`); throw new Error(name); };
    const followApi = async () => {
      followCalls.push("open");
      return {
        identity: async () => { followCalls.push("identity"); return { status: "ok" as const, value: owner }; },
        planFollowBack: async (target: unknown) => { followCalls.push(`plan:${JSON.stringify(target)}`); return { status: "ok" as const, value: "ready" as const }; },
        followers: async () => ({ status: "ok" as const, value: { ownerId: "100", ownerUsername: owner,
          members: [], pages: 1, complete: true, malformed: 0 } }),
        followBack: effect("followBack"), follow: effect("follow"), like: effect("like"), reply: effect("reply"),
        repost: effect("repost"), likeComment: effect("likeComment"), replyToComment: effect("replyToComment"),
        close: async () => { followCalls.push("closed"); },
      };
    };
    const ports = kind === "follow" ? { ...f.ports, nativeApi: followApi as unknown as typeof f.ports.nativeApi } : f.ports;
    expect(await runReciprocityCli(["run", "--native-api", "--followers-only", "--execute"], { ...ports, dataDir: dir })).toBe(kind === "follow" ? 0 : 1);
    expect(f.output.at(-1)).toMatchObject(kind === "follow" ? { status: "no_action",
      pending: [{ targetId: "200", status: "uncertain" }],
      reconciliations: [{ status: "deferred", reason: "target_pending" }] } :
      { status: "blocked", reason: "missing_data", detail: "native_read_query_empty" });
    expect(f.calls).toEqual(kind === "follow" ? [] : ["native", "closed"]);
    expect(followCalls).toEqual(kind === "follow" ? ["open", "identity",
      `plan:${JSON.stringify({ id: "200", username: "actor" })}`, "closed", "open", "identity", "closed"] : []);
    const after = await readFile(join(dir, "reciprocity-7001.json"), "utf8");
    expect(after).toBe(before);
    expect(JSON.parse(after).followQuarantines).toBeUndefined();
  },
);

test("old source blocked read cannot fall through to native", async () => {
  const f = await fixture(), before = await f.bytes(), calls: string[] = [];
  expect(await reconcileCommentLike({ expect: f.proof.replyId, execute: true, account: { webId: "100", username: owner } }, {
    store: f.store, now: () => now, reader: {
      post: async () => { calls.push("post"); return { status: "blocked", reason: "missing_data", detail: "rejected_target_query" }; },
      parent: async () => { throw new Error("parent read after block"); },
    },
  })).toMatchObject({ status: "blocked" });
  expect(calls).toEqual(["post"]);
  expect(f.calls).toEqual([]);
  expect(await f.bytes()).toBe(before);
});

test.each([false, true])("native provider wait persists only for execute=%s and blocks the next connection", async execute => {
  const f = await fixture(), before = await f.bytes();
  let identities = 0, observations = 0;
  const nativeApi = async (options: NativeApiOptions) => {
    const native = await f.ports.nativeApi();
    return { ...native, identity: async () => {
      identities++;
      await options.onRateLimit?.(now + 60_000);
      return { status: "blocked" as const, reason: "rate_limit" as const, detail: "provider_wait", retryAt: now + 60_000 };
    }, observeCommentLike: async () => { observations++; throw new Error("read after wait"); } };
  };
  const args = ["--expect", f.proof.replyId, "--native-api", ...(execute ? ["--execute"] : [])];
  const options = { envPath: f.envPath, dataDir: f.dir, now: () => now, nativeApi };
  expect(await runCommentLikeReconcileCli(args, options)).toBe(0);
  const retryAt = (await readEnv(f.envPath))["SNS_WEB_RETRY_AT"];
  if (execute) expect(retryAt).toBe(String(now + 60_000));
  else expect(retryAt).toBeUndefined();
  if (execute) {
    expect(await runCommentLikeReconcileCli(args, options)).toBe(0);
    expect(f.output.at(-1)).toMatchObject({ status: "wait" });
  }
  expect([identities, observations]).toEqual([1, 0]);
  expect(f.calls).toEqual(["native", "closed"]);
  expect(await f.bytes()).toBe(before);
});

test.each(["unliked", "child", "parent", "error"] as const)(
  "canonical native %s stops with unchanged uncertainty", async scenario => {
    const f = await fixture(), before = await f.bytes();
    if (scenario === "unliked") f.child.has_liked = false;
    if (scenario === "child") f.child.fbid = "999";
    if (scenario === "parent") f.parent.fbid = "999";
    const nativeApi = scenario !== "error" ? f.ports.nativeApi : async () => {
      const native = await f.ports.nativeApi();
      return { ...native, observeCommentLike: async () => { throw new Error("read failed"); } };
    };
    const code = await runCommentLikeReconcileCli(["--expect", f.proof.replyId, "--native-api", "--execute"], {
      envPath: f.envPath, dataDir: f.dir, now: () => now, nativeApi,
    });
    expect(code).toBe(scenario === "error" ? 1 : 0);
    expect(f.output.at(-1)).not.toMatchObject({ status: "recorded" });
    expect(f.calls).toEqual(["native", "closed"]);
    expect(await f.bytes()).toBe(before);
    expect(await f.store.lock()).toBe(true);
    await f.store.unlock();
  },
);
