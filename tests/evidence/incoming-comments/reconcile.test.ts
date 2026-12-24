import { expect, spyOn, test } from "bun:test";
import { join } from "node:path";
import { createReciprocityStore } from "../../../src/engagement/reciprocity-journal";
import { likeIncomingComment } from "../../../src/engagement/reciprocity-responses";
import { reconcileCommentLike } from "../../../src/engagement/comment-like-reconcile";
import { runCommentLikeReconcileCli } from "../../../src/engagement/comment-like-reconcile-cli";
import { createWebApiReader } from "../../../src/engagement/web-api-read";
import { createThreadsWebHttp } from "../../../src/integrations/threads-web-http";
import { loadThreadsSession } from "../../../src/integrations/threads-session";
import { readEnv } from "../../../src/config/env";
import { NOW, OWNER, wireFixture } from "../web-api/fixture";

test("lost like resolves only from fresh canonical reads, without another effect", async () => {
  const previousOwner = OWNER.username;
  OWNER.username = "demo_acct";
  const fixture = await wireFixture(), saved = { ...process.env };
  const log = spyOn(console, "log").mockImplementation(() => undefined), clock = spyOn(Date, "now").mockReturnValue(NOW + 10);
  try {
    const store = createReciprocityStore(fixture.dir, "70007");
    fixture.scenario.likeLost = true;
    const result = await likeIncomingComment(fixture.comment(), { owner: OWNER.username, execute: true },
      { browser: fixture.api, store, now: () => NOW });
    expect(result).toMatchObject({ status: "comment_like_recorded", like: { status: "uncertain" } });
    const original = (await store.read()).commentLikes?.[0];
    if (original === undefined || original.status !== "uncertain") throw new Error("Expected uncertain like");
    expect(fixture.effects).toHaveLength(1);
    const envPath = join(fixture.dir, "runtime.env");
    await Bun.write(envPath, `SNS_PERSONA=eunji\nTHREADS_USERNAME=${OWNER.username}\nTHREADS_USER_ID=70007\nSNS_BROWSER_ACCOUNT_ID=${OWNER.webId}\nSNS_WEB_SESSION_PATH=${join(fixture.dir, "session.json")}\n`);
    process.env["SNS_ENV_PATH"] = envPath;
    process.env["SNS_DATA_DIR"] = fixture.dir;
    const ports = { envPath, dataDir: fixture.dir, now: () => NOW + 10 };
    expect(await runCommentLikeReconcileCli(["--expect", original.proof.replyId], ports)).toBe(0);
    expect(JSON.parse(String(log.mock.calls.at(-1)?.[0]))).toMatchObject({ status: "planned" });
    expect((await store.read()).commentLikes?.[0]).toEqual(original);
    expect(await runCommentLikeReconcileCli(["--expect", original.proof.replyId, "--execute"], ports)).toBe(0);
    expect(JSON.parse(String(log.mock.calls.at(-1)?.[0]))).toMatchObject({ status: "recorded" });
    const updated = (await store.read()).commentLikes?.[0];
    if (updated === undefined || updated.status !== "succeeded") throw new Error("Expected resolved like");
    expect(updated).toEqual({ ...original, status: "succeeded", result: "already", completedAt: NOW + 10 });
    expect(fixture.effects).toHaveLength(1);
    expect(await store.lock()).toBe(true);
    try {
      const journal = await store.read();
      await expect(store.save({ ...journal, commentLikes: [original] })).rejects.toThrow();
      await expect(store.save({ ...journal, commentLikes: [{ ...updated, proof: { ...updated.proof, commenter: "other" } }] })).rejects.toThrow();
      await expect(store.save({ ...journal, commentLikes: [{ ...updated, result: "done" }] })).rejects.toThrow();
    } finally { await store.unlock(); }
  } finally { clock.mockRestore(); log.mockRestore(); process.env = saved; await fixture.dispose(); OWNER.username = previousOwner; }
});

test.each(["unliked", "missing", "wrongTarget", "wrongParent", "viewerMismatch", "clock", "busy"] as const)(
  "%s leaves the uncertain receipt untouched", async scenario => {
    const fixture = await wireFixture();
    try {
      const store = createReciprocityStore(fixture.dir, "70007");
      fixture.scenario.likeLost = true;
      await likeIncomingComment(fixture.comment(), { owner: OWNER.username, execute: true },
        { browser: fixture.api, store, now: () => NOW });
      const before = await store.read();
      if (scenario === "unliked") fixture.incoming.has_liked = false;
      if (scenario === "missing") fixture.posts.delete(fixture.incoming.pk);
      if (scenario === "wrongTarget") fixture.scenario.wrongTarget = true;
      if (scenario === "wrongParent") fixture.scenario.wrongParent = true;
      if (scenario === "viewerMismatch") fixture.scenario.viewerMismatch = true;
      const session = await loadThreadsSession(join(fixture.dir, "session.json"), OWNER, NOW);
      const reader = createWebApiReader(createThreadsWebHttp(session, { now: () => NOW }), OWNER, () => NOW);
      const other = createReciprocityStore(fixture.dir, "70007");
      if (scenario === "busy") expect(await other.lock()).toBe(true);
      const result = await reconcileCommentLike({ expect: fixture.incoming.fbid, execute: true, account: OWNER },
        { store, reader, now: () => scenario === "clock" ? NOW - 1 : NOW + 1 });
      expect(result).not.toMatchObject({ status: "recorded" });
      expect(await store.read()).toEqual(before);
      expect(fixture.effects).toHaveLength(1);
      if (scenario === "busy") await other.unlock();
    } finally { await fixture.dispose(); }
  },
);

test("provider wait is retained and prevents the next read", async () => {
  const previousOwner = OWNER.username;
  OWNER.username = "demo_acct";
  const fixture = await wireFixture(), log = spyOn(console, "log").mockImplementation(() => undefined);
  try {
    const store = createReciprocityStore(fixture.dir, "70007");
    fixture.scenario.likeLost = true;
    await likeIncomingComment(fixture.comment(), { owner: OWNER.username, execute: true },
      { browser: fixture.api, store, now: () => NOW });
    const before = await store.read(), path = join(fixture.dir, "runtime.env");
    await Bun.write(path, `SNS_PERSONA=eunji\nTHREADS_USERNAME=${OWNER.username}\nTHREADS_USER_ID=70007\nSNS_BROWSER_ACCOUNT_ID=${OWNER.webId}\nSNS_WEB_SESSION_PATH=${join(fixture.dir, "session.json")}\n`);
    const priorFetch = globalThis.fetch;
    let requests = 0;
    globalThis.fetch = Object.assign(async () => { requests++; return new Response("", { status: 429, headers: { "retry-after": "60" } }); },
      { preconnect: priorFetch.preconnect });
    const ports = { envPath: path, dataDir: fixture.dir, now: () => NOW + 1 };
    expect(await runCommentLikeReconcileCli(["--expect", fixture.incoming.fbid, "--execute"], ports)).toBe(0);
    expect((await readEnv(path))["SNS_WEB_RETRY_AT"]).toBe(String(NOW + 60_001));
    expect(await store.read()).toEqual(before);
    expect(await runCommentLikeReconcileCli(["--expect", fixture.incoming.fbid, "--execute"], ports)).toBe(0);
    expect(JSON.parse(String(log.mock.calls.at(-1)?.[0]))).toMatchObject({ status: "wait", reason: "cooldown" });
    expect(requests).toBe(1);
    expect(fixture.effects).toHaveLength(1);
  } finally { log.mockRestore(); await fixture.dispose(); OWNER.username = previousOwner; }
});

test("journal refuses false resolution and stale completion", async () => {
  const fixture = await wireFixture();
  try {
    const store = createReciprocityStore(fixture.dir, "70007");
    fixture.scenario.likeLost = true;
    await likeIncomingComment(fixture.comment(), { owner: OWNER.username, execute: true },
      { browser: fixture.api, store, now: () => NOW });
    expect(await store.lock()).toBe(true);
    try {
      const journal = await store.read(), like = journal.commentLikes?.[0];
      if (like === undefined) throw new Error("Expected uncertain like");
      await expect(store.save({ ...journal, updatedAt: NOW + 1,
        commentLikes: [{ ...like, status: "rejected", completedAt: NOW + 1 }] })).rejects.toThrow();
      await expect(store.save({ ...journal, updatedAt: NOW + 1,
        commentLikes: [{ ...like, status: "succeeded", result: "done", completedAt: NOW + 1 }] })).rejects.toThrow();
      await expect(store.save({ ...journal, updatedAt: NOW + 1,
        commentLikes: [{ ...like, status: "succeeded", result: "already", completedAt: NOW - 1 }] })).rejects.toThrow();
    } finally { await store.unlock(); }
  } finally { await fixture.dispose(); }
});
