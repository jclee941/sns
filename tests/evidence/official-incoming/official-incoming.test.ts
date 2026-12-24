import { afterEach, beforeEach, expect, test } from "bun:test";
import { runIncomingComments } from "../../../src/engagement/incoming-comments";
import type { IncomingCommentPorts } from "../../../src/engagement/incoming-comments";
import { createDiscoveryStore } from "../../../src/engagement/incoming-discovery";
import { createReciprocityStore } from "../../../src/engagement/reciprocity-journal";
import { createOfficialIncoming } from "../../../src/engagement/official-incoming";
import { ACTOR, NOW, OWNER, media, wireFixture } from "../web-api/fixture";
import { graphWire } from "./fixture";

let web: Awaited<ReturnType<typeof wireFixture>>, graph: ReturnType<typeof graphWire>, holds: number[];
let replyCalls = 0;
beforeEach(async () => { web = await wireFixture(); graph = graphWire(web); holds = []; replyCalls = 0; });
afterEach(async () => { await web.dispose(); });
const store = () => createReciprocityStore(web.dir, "70007");
const discovery = () => createDiscoveryStore(web.dir, "70007");
/** The web transport without notifications: official discovery is then the only source of new comments. */
const quiet = () => ({ ...web.api, activityCards: async () => ({ status: "ok" as const, value: { cards: 0, ignored: [], items: [] } }) });
const run = (extra: Partial<IncomingCommentPorts> = {}, limit = 5, at = NOW) => runIncomingComments({ owner: OWNER.username, limit, execute: true }, {
  browser: quiet(), official: graph.official(), store: store(), discovery: discovery(), now: () => at,
  writeReply: async () => ({ text: replyTexts[replyCalls++ % replyTexts.length] ?? "고마워요", source: "model" }), onGraphHold: async retryAt => { holds.push(retryAt); }, ...extra,
});
/** Replies must differ from earlier owner replies (durable duplicate check), so each call yields the next distinct text. */
const replyTexts = ["고마워요", "오늘도 좋은 하루 보내세요", "따뜻한 말씀 감사합니다", "다음에 또 놀러 오세요", "응원이 큰 힘이 돼요"];
const webReplies = () => web.effects.filter(effect => effect.kind === "reply");
const comment = (pk: string, parent: { readonly pk: string }, user: { readonly id: string; readonly username: string }, text: string,
  level: number, replyTo: string) => {
  const post = media(pk, String(80000 + Number(pk)), user, parent.pk, text, level);
  post.text_post_app_info.reply_to_author = { username: replyTo };
  web.posts.set(post.pk, post); web.parents.set(post.pk, parent.pk);
  return post;
};

test("official discovery reaches an old ordinary comment: the web likes it and Graph publishes one verified nested reply", async () => {
  web.own.taken_at -= 30 * 86_400; web.incoming.taken_at -= 30 * 86_400;
  web.incoming.caption.text = "Nice outfit";
  expect(await run()).toMatchObject({ code: 0, value: { status: "recorded", discovered: 1, liked: 1, replied: 1, failed: 0 } });
  expect(graph.writes).toEqual([{ media_type: "TEXT", text: "고마워요", reply_to_id: web.incoming.fbid, auto_publish_text: "true" }]);
  expect(web.effects).toEqual([{ kind: "like", target: web.incoming.pk }]);
  const reply = [...web.posts.values()].find(post => post.user.pk === OWNER.webId && web.parents.get(post.pk) === web.incoming.pk);
  expect((await store().read()).acknowledgements).toEqual([expect.objectContaining({ status: "succeeded",
    proof: expect.objectContaining({ replyId: web.incoming.fbid, parentId: web.own.fbid }),
    comment: { status: "done", text: "고마워요", permalink: `https://www.threads.com/@${OWNER.username}/post/${reply?.code}` } })]);
  expect(await run()).toMatchObject({ code: 0, value: { status: "no_action", liked: 0, replied: 0 } });
  expect(graph.writes).toHaveLength(1);
  expect(web.effects).toHaveLength(1);
});

test("a nested reply under the owner's reply is liked and answered once on the web, a foreign-parent reply is never relabeled, an answered comment is not re-answered", async () => {
  const other = { id: "20003", username: "fixture_other" }, owner = { id: OWNER.webId, username: OWNER.username };
  const ownerReply = comment("1201", web.incoming, owner, "고마워요", 2, ACTOR.username);
  const foreign = comment("1203", web.incoming, other, "나도 왔어", 2, ACTOR.username);
  const nested = comment("1202", ownerReply, ACTOR, "또 놀러올게", 3, OWNER.username);
  web.incoming.text_post_app_info.has_viewer_replied = true;
  expect(await run()).toMatchObject({ code: 0, value: { liked: 2, replied: 1, failed: 0 } });
  expect(web.effects).toEqual([{ kind: "like", target: web.incoming.pk }, { kind: "like", target: nested.pk },
    { kind: "reply", target: nested.pk }]);
  expect(graph.writes).toEqual([]);
  expect(webReplies()).toHaveLength(1);
  const state = await store().read();
  expect(state.acknowledgements?.map(item => item.proof.replyId)).toEqual([nested.fbid]);
  expect(state.commentLikes?.map(item => [item.proof.replyId, item.proof.parentId]))
    .toEqual([[web.incoming.fbid, web.own.fbid], [nested.fbid, ownerReply.fbid]]);
  expect(JSON.stringify(state)).not.toContain(foreign.fbid);
});

test("a row read past the effect budget is saved as pending with the advanced cursor and handled before newer rows", async () => {
  graph.scenario.pageSize = 2;
  const rows = [web.incoming, ...["1301", "1302", "1303"].map((pk, index) => comment(pk, web.own, ACTOR, `댓글 ${index}`, 1, OWNER.username))];
  const handled: (string | undefined)[] = [];
  for (let turn = 0; turn < rows.length; turn++) {
    expect(await run({}, 1)).toMatchObject({ code: 0, value: { liked: 1, replied: 1 } });
    handled.push(graph.writes.at(-1)?.["reply_to_id"]);
    if (turn === 0) expect(await discovery().read()).toMatchObject({
      root: { id: web.own.fbid, after: "cursor-2" }, pending: [{ id: rows[1]?.fbid }],
    });
  }
  expect(handled).toEqual(rows.map(row => row.fbid));
  expect(web.effects.map(effect => effect.target)).toEqual(rows.map(row => row.pk));
  expect((await discovery().read()).pending).toEqual([]);
});

test("a container-style response ID is never the receipt: only the exact fresh own child under the comment settles it", async () => {
  graph.scenario.containerId = true;
  expect(await run()).toMatchObject({ code: 0, value: { replied: 1, failed: 0 } });
  expect((await store().read()).acknowledgements).toMatchObject([{ status: "succeeded", comment: { status: "done" } }]);
  expect(graph.writes).toHaveLength(1);
});

test.each([
  { skew: -2, replied: 1, status: "recorded" },
  { skew: -61, replied: 0, status: "uncertain" },
])("Graph receipt accepts bounded clock skew but not a stale child: $skew", async ({ skew, replied, status }) => {
  graph.scenario.replySkewSeconds = skew;
  expect(await run()).toMatchObject({ value: { status, replied } });
  expect(graph.writes).toHaveLength(1);
});

test("a scheduler-bounded run retains later comments instead of starting another late dispatch", async () => {
  const later = comment("1301", web.own, ACTOR, "나도 왔어", 1, OWNER.username);
  let clock = NOW;
  const http = graph.http();
  const official = createOfficialIncoming({
    ...http,
    replyText: async input => {
      const result = await http.replyText(input);
      clock = NOW + 360_001;
      return result;
    },
  }, OWNER.username, () => clock);
  const result = await run({ official, now: () => clock });
  expect(result).toMatchObject({ code: 0, value: { liked: 1, replied: 1 } });
  expect(graph.writes.map(write => write["reply_to_id"])).toEqual([web.incoming.fbid]);
  expect((await discovery().read()).pending.map(row => row.id)).toContain(later.fbid);
});

test("an unseen Graph reply remains target-pending and is never retried on either transport", async () => {
  graph.scenario.replyLost = true; graph.scenario.replyHidden = true;
  expect(await run()).toMatchObject({ code: 1, value: { status: "uncertain", failed: 1, replied: 0 } });
  const before = await store().read();
  expect(before.acknowledgements).toMatchObject([{ status: "uncertain", comment: { status: "uncertain" } }]);
  expect(await run()).toMatchObject({ code: 0, value: { status: "deferred", reason: "target_pending",
    pending: before.acknowledgements } });
  expect(await store().read()).toEqual(before);
  expect(graph.writes).toHaveLength(1);
  expect(webReplies()).toEqual([]);
});

test("an owner child under a different immediate parent cannot mark an incoming comment answered", async () => {
  const http = graph.http();
  const official = createOfficialIncoming({
    ...http,
    replies: async () => ({ status: "ok" as const, value: { data: [{
      id: "99001", username: OWNER.username, permalink: `https://www.threads.com/@${OWNER.username}/post/OtherReply`,
      timestamp: new Date(NOW).toISOString(), is_reply: true, replied_to: { id: "99999" }, root_post: { id: web.own.fbid },
    }] } }),
  }, OWNER.username, () => NOW);
  expect(await official.ownerReplied(web.incoming.fbid)).toMatchObject({
    status: "blocked", reason: "missing_data", detail: "graph_replies_parent_association",
  });
  expect(graph.writes).toEqual([]);
});

test("a known Graph refusal holds only that comment, and a later fresh attempt leaves the refused record immutable", async () => {
  graph.scenario.replyRefused = true;
  expect(await run()).toMatchObject({ code: 1, value: { status: "partial", liked: 1, replied: 0, failed: 1 } });
  expect(holds).toEqual([]);
  const refused = (await store().read()).acknowledgements?.[0];
  expect(refused).toMatchObject({ status: "rejected" });
  expect(webReplies()).toEqual([]);
  expect(await run({}, 5, NOW + 60_000)).toMatchObject({ value: { replied: 0, deferred: 1 } });
  expect(graph.writes).toHaveLength(1);
  graph.scenario.replyRefused = false;
  expect(await run({}, 5, NOW + 3_600_001)).toMatchObject({ code: 0, value: { replied: 1, liked: 0 } });
  const replies = (await store().read()).acknowledgements;
  expect(replies?.[0]).toEqual(refused);
  expect(replies?.map(item => item.status)).toEqual(["rejected", "succeeded"]);
  expect(graph.writes).toHaveLength(2);
});

test("different transport IDs correlate by exact canonical comment without becoming web mutation IDs", async () => {
  graph.scenario.ids.set(web.incoming.fbid, "88001");
  graph.scenario.ids.set(web.own.fbid, "88002");
  expect(await run({ browser: web.api })).toMatchObject({ code: 0, value: { liked: 1, replied: 1, failed: 0 } });
  expect(graph.writes.map(write => write["reply_to_id"])).toEqual(["88001"]);
  expect(web.effects).toEqual([{ kind: "like", target: web.incoming.pk }]);
  const state = await store().read();
  expect(state.commentLikes?.[0]?.proof.replyId).toBe(web.incoming.fbid);
  expect(state.acknowledgements?.[0]?.proof.replyId).toBe("88001");
  expect(await run({ browser: web.api })).toMatchObject({ value: { liked: 0, replied: 0 } });
  expect(graph.writes).toHaveLength(1);
});

test("a Graph body mismatch leaves the independently verified web comment available for both effects", async () => {
  const official = graph.official();
  expect(await run({
    browser: web.api,
    official: {
      ...official,
      comment: async id => {
        const result = await official.comment(id);
        return result.status === "ok" ? { ...result, value: { ...result.value,
          comment: { ...result.value.comment, body: "changed canonical body" } } } : result;
      },
    },
  })).toMatchObject({ code: 0, value: { deferred: 0, liked: 1, replied: 1 } });
  expect(graph.writes).toEqual([]);
  expect(web.effects).toEqual([{ kind: "like", target: web.incoming.pk }, { kind: "reply", target: web.incoming.pk }]);
});

test("a comment answered on the web is recognized under its Graph ID by its canonical permalink and never answered twice", async () => {
  graph.scenario.ids.set(web.incoming.fbid, "88001");
  expect(await run({ browser: web.api, official: null })).toMatchObject({ code: 0, value: { liked: 1, replied: 1 } });
  expect(await run({ browser: web.api })).toMatchObject({ code: 0, value: { liked: 0, replied: 0, already: 1 } });
  expect(graph.writes).toEqual([]);
  expect(web.effects).toEqual([{ kind: "like", target: web.incoming.pk }, { kind: "reply", target: web.incoming.pk }]);
});

test("a web-only hold never stops official replies, and the like waits in the backlog until the web returns", async () => {
  expect(await run({ browser: null })).toMatchObject({ code: 0, value: { liked: 0, replied: 1 } });
  expect(web.effects).toEqual([]);
  expect(await run()).toMatchObject({ code: 0, value: { liked: 1, replied: 0 } });
  expect(graph.writes).toHaveLength(1);
  expect(web.effects).toEqual([{ kind: "like", target: web.incoming.pk }]);
});

test("while Graph writes are paused, official reads still discover the comment and the web publishes its reply", async () => {
  expect(await run({ officialWrites: false })).toMatchObject({ code: 0, value: { discovered: 1, liked: 1, replied: 1 } });
  expect(graph.writes).toEqual([]);
  expect(graph.reads).toContain(`${web.own.fbid}/conversation`);
  expect(webReplies()).toEqual([{ kind: "reply", target: web.incoming.pk }]);
});

test.each(["ready", "unavailable", "uncertain"] as const)("explicit web reply selection retains Graph discovery without Graph reply fallback: %s", async outcome => {
  web.incoming.caption.text = "Nice outfit";
  const browser = { ...quiet(), replyToComment: outcome === "ready" ? web.api.replyToComment
    : async () => outcome === "uncertain" ? { status: "uncertain" as const }
      : { status: "blocked" as const, reason: "missing_data" as const, detail: "native_capability_unavailable" } };
  expect(await run({ browser, replyTransport: "web" })).toMatchObject({ value: {
    discovered: 1, liked: 1, replied: outcome === "ready" ? 1 : 0,
    ...(outcome === "uncertain" ? { status: "uncertain" } : {}),
    receipts: expect.arrayContaining([expect.objectContaining({ effect: "reply", channel: "web" })]),
  } });
  expect(graph.reads).toContain(`${web.own.fbid}/conversation`);
  expect(graph.reads).toContain(web.incoming.fbid);
  expect(graph.writes).toEqual([]);
  expect(webReplies()).toHaveLength(outcome === "ready" ? 1 : 0);
});

test("explicit web reply selection keeps Graph discovery available while the web provider is held", async () => {
  expect(await run({ browser: null, replyTransport: "web" })).toMatchObject({ value: { discovered: 1, replied: 0 } });
  expect(graph.reads).toContain(`${web.own.fbid}/conversation`);
  expect(graph.writes).toEqual([]);
  expect((await store().read()).acknowledgements ?? []).toEqual([]);
});

test("a Graph rate limit holds Graph only: web likes and replies continue in the same run", async () => {
  graph.scenario.readsLimited = true;
  expect(await run({ browser: web.api })).toMatchObject({ code: 0, value: { liked: 1, replied: 1,
    waits: [{ provider: "graph", retryAt: NOW + 900_000 }] } });
  expect(holds).toEqual([NOW + 900_000]);
  expect(graph.writes).toEqual([]);
  expect(webReplies()).toHaveLength(1);
});
