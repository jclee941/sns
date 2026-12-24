import { afterEach, expect, test } from "bun:test";
import { createHmac } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { readEnv } from "../../../src/config/env";
import { createThreadsHttp } from "../../../src/integrations/threads-http";
import { createThreadsWebhookHandler } from "../../../src/integrations/threads-webhook";
import { createThreadsWebhookInbox } from "../../../src/integrations/threads-webhook-inbox";
import { runIncomingCommentsCommand } from "../../../src/engagement/incoming-cli";
import type { NormalDraft } from "../../../src/content/normal-posts";
import { INVITE_PHOTO_STYLE, INVITE_THEME } from "../../../src/content/invitation-photo";
import { approveReviewCandidate, beginReviewDelivery, createReviewCandidate, settleReviewDelivery } from "../../../src/review/review";
import { appendNotices } from "../../../src/engagement/threads-notices";
import { INCOMING_START_WINDOW_MS } from "../../../src/engagement/incoming-comment-types";
import { createDiscoveryStore, PENDING_CAP } from "../../../src/engagement/incoming-discovery";
import { createReciprocityStore } from "../../../src/engagement/reciprocity-journal";
import { APP_ID, graphWire } from "../official-incoming/fixture";
import { ACTOR, NOW, OWNER, media, wireFixture } from "../web-api/fixture";
import type { FixtureMedia } from "../web-api/fixture";

const worlds: Awaited<ReturnType<typeof wireFixture>>[] = [];
afterEach(async () => { for (const web of worlds.splice(0)) await web.dispose(); });
const HOOK_APP = "12345", SECRET = "synthetic-hook-secret";

async function world() {
  const web = await wireFixture(); worlds.push(web);
  web.incoming.caption.text = "Nice coffee";
  const graph = graphWire(web), store = createReciprocityStore(web.dir, APP_ID), discovery = createDiscoveryStore(web.dir, APP_ID);
  const envPath = join(web.dir, "runtime.env"), bodies: string[] = [];
  const env = { SNS_PERSONA: "eunji", THREADS_APP_ID: HOOK_APP, THREADS_APP_SECRET: SECRET,
    SNS_THREADS_WEBHOOK_VERIFY_TOKEN: "synthetic-verify", SNS_BROWSER_ACCOUNT_ID: OWNER.webId,
    THREADS_ACCESS_TOKEN: "fixture-token", THREADS_USER_ID: APP_ID, SNS_WEB_RETRY_AT: String(NOW + 3_600_000) };
  await writeFile(envPath, Object.entries(env).map(([k, v]) => `${k}=${v}\n`).join(""), { mode: 0o600 });
  const inbox = createThreadsWebhookInbox(web.dir);
  const receive = createThreadsWebhookHandler({ environment: () => readEnv(envPath), inbox, now: () => NOW });
  async function notify(post: FixtureMedia, time = NOW / 1000, field = "replies", topic = "moderate", live = true) {
    const change = { field, value: { id: post.fbid, username: post.user.username, permalink: web.candidate(post).permalink,
      text: "스하리", root_post: { owner_id: APP_ID, username: OWNER.username } } };
    // Live Meta deliveries wrap the change in an array; the documented form is a single object.
    const raw = JSON.stringify({ app_id: HOOK_APP, topic, target_id: post.fbid, time, subscription_id: APP_ID,
      values: live ? [change] : change });
    return receive(new Request("https://callback.invalid/webhook", { method: "POST", body: raw, headers: {
      "x-hub-signature-256": `sha256=${createHmac("sha256", SECRET).update(raw).digest("hex")}`,
    } }));
  }
  const run = async (limit = 5, execute = true) => runIncomingCommentsCommand({
    env: await readEnv(envPath), binding: { persona: "eunji", accountNamespace: "app", accountId: APP_ID, username: OWNER.username },
    store, limit, execute,
  }, {
    environment: readEnv, envPath, dataDir: web.dir, now: () => NOW,
    webApi: async () => { throw new Error("Held web transport must not open"); },
    officialHttp: options => createThreadsHttp({ ...options, fetch: graph.fetch }),
    writeReply: async body => { bodies.push(body); return { text: body === "Nice coffee" ? "고마워" : "다음 얘기도 들려줘", source: "model" }; },
  });
  function another(pk: string, fbid: string, parent = web.own) {
    const post = media(pk, fbid, ACTOR, parent.pk, "Another comment", 1);
    post.text_post_app_info.reply_to_author = { username: parent.user.username };
    web.posts.set(pk, post); web.parents.set(pk, parent.pk);
    return post;
  }
  return { web, graph, store, discovery, inbox, receive, notify, run, bodies, another };
}

test.each([true, false])("a signed reply event (live array form: %p) reaches the existing Graph responder without scanning feeds or trusting payload text", async live => {
  const w = await world();
  expect((await w.notify(w.web.incoming, NOW / 1000, "replies", "moderate", live)).status).toBe(200);
  expect(await w.run()).toMatchObject({ code: 0, value: { status: "recorded", replied: 1,
    webhook: { received: 1, replies: 1, acknowledged: 1 } } });
  expect(w.bodies).toEqual(["Nice coffee"]);
  expect(w.graph.writes).toEqual([{ media_type: "TEXT", text: "고마워", reply_to_id: w.web.incoming.fbid, auto_publish_text: "true" }]);
  // Only the bounded "ai" comment check lists own posts (at most its three-post window); discovery never scans conversations.
  expect(w.graph.reads.filter(path => path === `${APP_ID}/threads`).length).toBeLessThanOrEqual(3);
  expect(w.graph.reads.some(path => path.endsWith("/conversation"))).toBe(false);
  expect(w.web.effects).toEqual([]);
  expect(await w.inbox.pending(HOOK_APP, 10)).toEqual([]);
});

test("redelivery with different notification bytes cannot send a second reply to the same comment", async () => {
  const w = await world();
  await w.notify(w.web.incoming);
  await w.run();
  await w.notify(w.web.incoming, NOW / 1000 + 1);
  expect(await w.run()).toMatchObject({ code: 0, value: { replied: 0, webhook: { acknowledged: 1 } } });
  expect(w.graph.writes).toHaveLength(1);
  expect((await w.store.read()).acknowledgements).toHaveLength(1);
});

test("a signed claim about an owned root cannot authorize a reply to a foreign parent", async () => {
  const w = await world(), foreign = w.another("1401", "91401", w.web.original);
  await w.notify(foreign);
  expect(await w.run()).toMatchObject({ value: { replied: 0 } });
  expect(w.graph.writes).toHaveLength(0);
  expect((await w.store.read()).acknowledgements ?? []).toHaveLength(0);
});

test("provider waits and read-only planning retain inbox delivery for a later execution", async () => {
  const w = await world();
  await w.notify(w.web.incoming);
  expect(await w.run(5, false)).toMatchObject({ value: { status: "planned", webhook: { acknowledged: 0 } } });
  expect(await w.inbox.pending(HOOK_APP, 10)).toHaveLength(1);
  expect(w.graph.writes).toHaveLength(0);
  w.graph.scenario.readsLimited = true;
  expect(await w.run()).toMatchObject({ value: { status: "wait", webhook: { acknowledged: 0 } } });
  expect(await w.inbox.pending(HOOK_APP, 10)).toHaveLength(1);
});

test("an uncertain outgoing reply stays journal-owned and is never replayed from its webhook", async () => {
  const w = await world();
  await w.notify(w.web.incoming);
  w.graph.scenario.replyLost = true;
  // Hidden as well, so read-back cannot prove the lost reply and it stays genuinely uncertain.
  w.graph.scenario.replyHidden = true;
  await w.run();
  const pending = (await w.store.read()).acknowledgements?.[0];
  if (pending === undefined) throw new Error("Expected reserved uncertain reply");
  expect(pending.status).toBe("uncertain");
  expect(await w.inbox.pending(HOOK_APP, 10)).toEqual([]);
  await w.notify(w.web.incoming, NOW / 1000 + 1);
  expect(await w.run()).toMatchObject({ value: { status: "deferred", reason: "target_pending", pending: [pending] } });
  expect((await w.store.read()).acknowledgements).toEqual([pending]);
  expect(w.graph.writes).toHaveLength(1);
});

test("a full discovery checkpoint cannot drop overflow webhook comments or repeat their effects", async () => {
  const w = await world(), second = w.another("1402", "91402");
  if (!await w.store.lock()) throw new Error("Fixture lock");
  try {
    const state = await w.discovery.read();
    await w.discovery.save({ ...state, pending: Array.from({ length: PENDING_CAP }, (_, i) => ({
      id: String(100000 + i), path: `/@${ACTOR.username}/post/Q${i}`, commenter: ACTOR.username,
    })) });
  } finally { await w.store.unlock(); }
  await w.notify(w.web.incoming);
  await w.notify(second);
  expect(await w.run(1)).toMatchObject({ value: { replied: 1 } });
  expect((await w.discovery.read()).pending).toHaveLength(PENDING_CAP);
  expect(await w.inbox.pending(HOOK_APP, 10)).toHaveLength(1);
  expect(await w.run(1)).toMatchObject({ value: { replied: 1 } });
  expect(await w.inbox.pending(HOOK_APP, 10)).toEqual([]);
  expect(new Set(w.graph.writes.map(write => write.reply_to_id)).size).toBe(2);
});

test("own replies and publish notifications do not form an automatic reply loop", async () => {
  const w = await world();
  await w.notify(w.web.own);
  await w.notify(w.web.own, NOW / 1000, "publish", "interaction");
  // An empty official feed keeps this test focused on the two notifications rather than normal backfill.
  w.web.posts.delete(w.web.incoming.pk);
  expect(await w.run()).toMatchObject({ value: { replied: 0, webhook: { received: 2, replies: 0, acknowledged: 2 } } });
  expect(w.graph.writes).toHaveLength(0);
});

test("a notice burst that hits the start deadline settles decided receipts instead of livelocking the reply queue", async () => {
  const w = await world();
  let clock = NOW;
  const noticeIds = ["95001", "95002", "95003"];
  const sendDelete = async (id: string, offsetSec: number) => {
    const raw = JSON.stringify({
      app_id: HOOK_APP, topic: "moderate", target_id: id, time: NOW / 1000 + offsetSec, subscription_id: APP_ID,
      values: [{ field: "delete", value: { id, username: OWNER.username, deleted_at: "2026-12-07T16:00:00+0000" } }],
    });
    const res = await w.receive(new Request("https://callback.invalid/webhook", {
      method: "POST", body: raw,
      headers: { "x-hub-signature-256": `sha256=${createHmac("sha256", SECRET).update(raw).digest("hex")}` },
    }));
    expect(res.status).toBe(200);
  };
  for (let i = 0; i < noticeIds.length; i++) await sendDelete(noticeIds[i]!, i + 1);
  expect((await w.notify(w.web.incoming, NOW / 1000 + 10)).status).toBe(200);

  const readNoticeIds: string[] = [];
  const runTick = async () => runIncomingCommentsCommand({
    env: await readEnv(join(w.web.dir, "runtime.env")),
    binding: { persona: "eunji", accountNamespace: "app", accountId: APP_ID, username: OWNER.username },
    store: w.store, limit: 5, execute: true,
  }, {
    environment: readEnv, envPath: join(w.web.dir, "runtime.env"), dataDir: w.web.dir, now: () => clock,
    webApi: async () => { throw new Error("Held web transport must not open"); },
    officialHttp: options => createThreadsHttp({
      ...options,
      fetch: async (request: Request) => {
        const match = /^\/v1\.0\/(\d+)$/.exec(new URL(request.url).pathname);
        if (match?.[1] && noticeIds.includes(match[1])) {
          readNoticeIds.push(match[1]);
          // Two reads consume the start window, leaving the third notice and the reply for the next tick.
          clock += Math.ceil(INCOMING_START_WINDOW_MS / 2) + 1;
          w.graph.scenario.replySkewSeconds = Math.floor((clock - NOW) / 1000);
          return Response.json({ error: { code: 100, error_subcode: 33, message: "not found" } }, { status: 400 });
        }
        return w.graph.fetch(request);
      },
    }),
    writeReply: async () => ({ text: "고마워", source: "model" }),
  });

  // First tick: hits start deadline after deciding 2 of 3 delete notices, settles those 2, keeps undecided notice + reply pending.
  const first = await runTick();
  expect(first).toMatchObject({
    code: 0,
    value: { status: "no_action", stopReason: "deadline", webhook: { received: 4, replies: 1, acknowledged: 2, notices: { deleted: 2 } } },
  });
  expect(readNoticeIds).toHaveLength(2);
  expect(new Set(readNoticeIds).size).toBe(2);
  expect(await w.inbox.pending(HOOK_APP, 10)).toHaveLength(2);
  expect(w.graph.writes).toHaveLength(0);

  // Second tick: never re-reads settled notices, resolves the remaining delete notice, answers the reply, and drains the inbox.
  const second = await runTick();
  expect(second).toMatchObject({
    code: 0,
    value: { status: "recorded", replied: 1, webhook: { received: 2, replies: 1, acknowledged: 2, notices: { deleted: 1 } } },
  });
  expect(readNoticeIds).toHaveLength(3);
  expect([...readNoticeIds].sort()).toEqual(noticeIds);
  expect(await w.inbox.pending(HOOK_APP, 10)).toEqual([]);
  expect(w.graph.writes).toHaveLength(1);
});

test("own publish webhooks with only an already-confirmed retired scheduled draft spend zero Graph reads and do not block replies", async () => {
  const w = await world();
  const account = { namespace: "app" as const, id: APP_ID, username: OWNER.username, browserUserId: OWNER.webId };
  const asset = { path: join(w.web.dir, "review-assets", "retired.png"), sha256: "a".repeat(64),
    mimeType: "image/png" as const, referenceSha256: [] };
  const publishAt = Date.UTC(2026, 10, 3, 15, 50), createdIso = "2026-11-03T10:00:00.000Z";
  const base = { ...createReviewCandidate({ persona: "eunji", account, main: "퇴근길에 본 노을", media: asset,
    createdAt: createdIso, normalTheme: INVITE_THEME, publicMediaRoot: join(w.web.dir, "media") }), normalStyle: INVITE_PHOTO_STYLE };
  const sent = settleReviewDelivery(beginReviewDelivery(base, { attemptId: "retired-preview", chatId: "-123", at: createdIso }),
    { state: "sent", messageId: 1, at: createdIso });
  const approved = approveReviewCandidate(sent, { contentHash: sent.ownerReview!.contentHash,
    ownerMessage: { source: "telegram-owner", reference: "retired-owner", text: "publish", at: createdIso, userId: "555", chatId: "-123" } });
  const retired: NormalDraft = { ...approved, status: "scheduled", publishChannel: "native-schedule", images: [asset.path],
    ownerApprovalHash: approved.ownerReview?.approval?.approvalHash,
    nativeSchedule: { version: 1, publishAt, attemptedAt: publishAt - 3_600_000, scheduleAttemptedAt: publishAt - 1_200_000,
      verifiedAt: publishAt - 1_198_000, receipt: { draftId: "provider-draft", itemId: "provider-item", uploadId: "1234567890123",
        imageSha256: asset.sha256, authorId: OWNER.webId, attemptedAt: publishAt - 3_600_000 } } };
  await mkdir(join(w.web.dir, "drafts"), { recursive: true });
  await writeFile(join(w.web.dir, "drafts", `${retired.id}.json`), JSON.stringify(retired, null, 2));
  await appendNotices(w.web.dir, APP_ID, [{
    kind: "published", mediaId: "18000000000000011", permalink: `https://www.threads.com/@${OWNER.username}/post/FixturePost11`,
    publishedAt: publishAt - 1_000, verifiedAt: publishAt + 1_800_000, draftId: retired.id,
  }]);

  for (let i = 0; i < 5; i++) {
    const id = String(96000 + i);
    const raw = JSON.stringify({
      app_id: HOOK_APP, topic: "interaction", target_id: APP_ID, time: NOW / 1000 + i, subscription_id: APP_ID,
      values: [{ field: "publish", value: { id, username: OWNER.username, media_type: "TEXT_POST" } }],
    });
    expect((await w.receive(new Request("https://callback.invalid/webhook", {
      method: "POST", body: raw,
      headers: { "x-hub-signature-256": `sha256=${createHmac("sha256", SECRET).update(raw).digest("hex")}` },
    }))).status).toBe(200);
  }
  expect((await w.notify(w.web.incoming, NOW / 1000 + 10)).status).toBe(200);

  const result = await w.run();
  expect(result).toMatchObject({
    code: 0,
    value: { status: "recorded", replied: 1, webhook: { received: 6, replies: 1, acknowledged: 6, notices: { published: 0, ignored: 5, pending: 0 } } },
  });
  expect(w.graph.reads.filter(path => /^9600\d$/.test(path))).toEqual([]);
  expect(await w.inbox.pending(HOOK_APP, 10)).toEqual([]);
});
