import { afterEach, expect, test } from "bun:test";
import { createHmac } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { readEnv } from "../../../src/config/env";
import { createThreadsHttp } from "../../../src/integrations/threads-http";
import { createThreadsWebhookHandler } from "../../../src/integrations/threads-webhook";
import { createThreadsWebhookInbox } from "../../../src/integrations/threads-webhook-inbox";
import { POLL_INTERVAL_MS, runIncomingCommentsCommand } from "../../../src/engagement/incoming-cli";
import { owedReturnCards, runAllInteractions } from "../../../src/engagement/reciprocity-browser-run";
import { createReciprocityStore, unresolvedRecord } from "../../../src/engagement/reciprocity-journal";
import { APP_ID, graphWire } from "../official-incoming/fixture";
import { ACTOR, NOW, OWNER, wireFixture } from "../web-api/fixture";
import type { FixtureMedia } from "../web-api/fixture";

const worlds: Awaited<ReturnType<typeof wireFixture>>[] = [];
afterEach(async () => { for (const web of worlds.splice(0)) await web.dispose(); });
const HOOK_APP = "12345", SECRET = "synthetic-hook-secret";

async function world(options: { readonly writesPaused?: boolean; readonly native?: boolean } = {}) {
  const web = await wireFixture(); worlds.push(web);
  // An ordinary comment by default; the 반하리 case sets its own text.
  web.incoming.caption.text = "Nice coffee";
  const graph = graphWire(web), store = createReciprocityStore(web.dir, APP_ID), envPath = join(web.dir, "runtime.env");
  const env = { SNS_PERSONA: "eunji", THREADS_APP_ID: HOOK_APP, THREADS_APP_SECRET: SECRET, SNS_THREADS_WEBHOOK_VERIFY_TOKEN: "verify",
    SNS_BROWSER_ACCOUNT_ID: OWNER.webId, THREADS_ACCESS_TOKEN: "fixture-token", THREADS_USER_ID: APP_ID,
    ...(options.writesPaused ? { SNS_WRITES_PAUSED_REASON: "meta_api_access_blocked_200" } : {}) };
  await writeFile(envPath, Object.entries(env).map(([k, v]) => k + "=" + v + "\n").join(""), { mode: 0o600 });
  const receive = createThreadsWebhookHandler({ environment: () => readEnv(envPath), inbox: createThreadsWebhookInbox(web.dir),
    now: () => NOW, log: () => undefined });
  let opened = 0;
  const run = async (at = NOW) => runIncomingCommentsCommand({ env: await readEnv(envPath),
    binding: { persona: "eunji", accountNamespace: "app", accountId: APP_ID, username: OWNER.username }, store, limit: 5, execute: true }, {
    environment: readEnv, envPath, dataDir: web.dir, now: () => at,
    webApi: async settings => {
      if (options.native) throw new Error("Explicit native selection must not open the HTTP adapter");
      opened++; return web.open(settings.officialRepost ? { officialRepost: settings.officialRepost } : {});
    },
    ...(options.native ? { nativeBrowser: async () => { opened++; return web.open(); } } : {}),
    officialHttp: settings => createThreadsHttp({ ...settings, fetch: graph.fetch }),
    writeReply: async () => ({ text: "고마워", source: "model" }),
  });
  async function notify(post: FixtureMedia) {
    const raw = JSON.stringify({ app_id: HOOK_APP, topic: "moderate", target_id: post.fbid, time: NOW / 1000, subscription_id: APP_ID,
      values: [{ field: "replies", value: { id: post.fbid, username: post.user.username, permalink: web.candidate(post).permalink } }] });
    return receive(new Request("https://callback.invalid/webhook", { method: "POST", body: raw,
      headers: { "x-hub-signature-256": "sha256=" + createHmac("sha256", SECRET).update(raw).digest("hex") } }));
  }
  return { web, graph, store, run, notify, opened: () => opened };
}

test.each([false, true])("minute ticks skip discovery until the full poll interval: native=%s", async native => {
  // Given: one full poll at NOW.
  const w = await world({ native });
  expect((await w.run()).value).not.toHaveProperty("reason", "poll_interval");
  const reads = w.graph.reads.length, opened = w.opened();
  // When: the next tick arrives a minute later, then exactly one interval later.
  const quiet = await w.run(NOW + 60_000);
  // Then: the quiet tick makes no request, and the interval reopens full discovery.
  expect(quiet).toEqual({ code: 0, value: { status: "no_action", reason: "poll_interval", nextPollAt: NOW + POLL_INTERVAL_MS } });
  expect([w.graph.reads.length, w.opened()]).toEqual([reads, opened]);
  expect((await w.run(NOW + POLL_INTERVAL_MS)).value).not.toHaveProperty("reason", "poll_interval");
  expect(w.opened()).toBeGreaterThan(opened);
});

test.each([false, true])("a signed reply notification is acted on even inside the poll interval: native=%s", async native => {
  // Given: a quiet full poll a minute ago, then a new comment with its signed notification.
  const w = await world({ native }), comment = w.web.incoming;
  w.web.posts.delete(comment.pk);
  await w.run(NOW - 60_000);
  w.web.posts.set(comment.pk, comment);
  expect((await w.notify(comment)).status).toBe(200);
  // When: the next minute tick runs.
  const result = await w.run();
  // Then: the notified comment is answered at once and its receipt is settled.
  expect(result).toMatchObject({ code: 0, value: { replied: 1, webhook: { received: 1, replies: 1, acknowledged: 1 } } });
  expect(w.graph.writes.map(item => item["reply_to_id"])).toEqual([comment.fbid]);
});

test.each([false, true])("a 스하리 notification settles immediately and its eligible return completes next turn, only once: native=%s", async native => {
  // Given: a positive incoming participant has an eligible invitation, and web carries every effect.
  const w = await world({ writesPaused: true, native }), comment = w.web.incoming;
  comment.caption.text = "스하리";
  w.web.original.caption.text = "스하리 같이 이야기 나눠요";
  expect((await w.notify(comment)).status).toBe(200);
  // When: the bounded comments run handles the notification.
  const result = await w.run();
  // Then: the exact like and contextual reply settle the webhook, leaving the bundle selectable by exchange.
  expect(result).toMatchObject({ code: 0, value: { liked: 1, replied: 1,
    webhook: { received: 1, replies: 1, acknowledged: 1 },
    returns: [{ status: "deferred", reason: "deadline", detail: "bundle_settlement_unbounded", owed: 1 }] } });
  const journal = await w.store.read();
  expect(journal.acknowledgements?.map(item => item.comment.text)).toEqual(["고마워"]);
  expect(journal.acknowledgements).toMatchObject([{ status: "succeeded", targetUsername: ACTOR.username,
    proof: { replyId: comment.fbid }, comment: { status: "done", text: "고마워" } }]);
  expect(journal.commentLikes).toMatchObject([{ status: "succeeded", result: "done", proof: { replyId: comment.fbid } }]);
  expect(journal.entries).toEqual([]);
  expect(unresolvedRecord(journal)).toBeUndefined();
  expect(owedReturnCards(journal, { owner: OWNER.username, now: NOW })).toEqual([
    { commenter: ACTOR.username, replyPath: new URL(w.web.candidate(comment).permalink).pathname, cardAt: comment.taken_at * 1000 },
  ]);
  expect(w.web.effects).toEqual([{ kind: "like", target: comment.pk }, { kind: "reply", target: comment.pk }]);

  // A new exchange turn reopens both the durable store and adapter, then runs the actual coordinator.
  const at = NOW + 60_000, nextStore = createReciprocityStore(w.web.dir, APP_ID), browser = await w.web.open({ now: () => at });
  try {
    const returned = await runAllInteractions({
      owner: OWNER.username, persona: "eunji", queries: [], limit: 3, execute: true, invitations: false,
    }, { browser, store: nextStore, now: () => at, owner: OWNER.username, incomingCommentOwner: "dedicated" });
    expect(returned).toMatchObject({ code: 0, value: { status: "recorded", entry: { status: "succeeded" } } });
  } finally { await browser.close(); }
  const after = await nextStore.read();
  expect(after.entries).toEqual([expect.objectContaining({ source: "inbound", targetUsername: ACTOR.username, status: "succeeded",
    actions: { follow: "done", like: "done", repost: "done" } })]);
  expect(after.acknowledgements).toEqual(journal.acknowledgements);
  expect(after.commentLikes).toEqual(journal.commentLikes);
  expect(owedReturnCards(after, { owner: OWNER.username, now: at })).toEqual([]);
  expect(unresolvedRecord(after)).toBeUndefined();
  const effects = [{ kind: "like", target: comment.pk }, { kind: "reply", target: comment.pk },
    { kind: "follow", target: ACTOR.id }, { kind: "like", target: w.web.original.pk }, { kind: "repost", target: w.web.original.pk }];
  expect(w.web.effects).toEqual(effects);
  // A later full poll still owes nothing and repeats neither the earning effects nor the return bundle.
  expect((await w.run(NOW + POLL_INTERVAL_MS)).value).not.toHaveProperty("returns");
  expect(w.web.effects).toEqual(effects);
});
