import { afterEach, beforeEach, expect, test } from "bun:test";
import { createOfficialIncoming } from "../../../src/engagement/official-incoming";
import { runIncomingComments } from "../../../src/engagement/incoming-comments";
import { createDiscoveryStore } from "../../../src/engagement/incoming-discovery";
import { createReciprocityStore } from "../../../src/engagement/reciprocity-journal";
import { likeIncomingComment } from "../../../src/engagement/reciprocity-responses";
import { graphWire } from "../official-incoming/fixture";
import { ACTOR, NOW, OWNER, wireFixture } from "../web-api/fixture";

let web: Awaited<ReturnType<typeof wireFixture>>;
beforeEach(async () => { web = await wireFixture(); web.incoming.caption.text = "어디야?"; });
afterEach(async () => { await web.dispose(); });
const card = () => ({ commenter: ACTOR.username, replyPath: new URL(web.candidate(web.incoming).permalink).pathname, cardAt: NOW });

test.each(["서울숲에서 산책 중", "부산 시민공원에서 산책 중", ""])("web canonical parent text stays distinct: %j", async text => {
  web.own.caption.text = text;
  expect(await web.api.incomingComment(card())).toMatchObject({ status: "ok", value: { parentText: text, body: "어디야?" } });
});

test.each(["edited", "deleted"] as const)("web refuses %s owner context before any mutation", async change => {
  const found = await web.api.incomingComment(card());
  if (found.status !== "ok") throw new Error("Missing canonical comment");
  if (change === "edited") web.own.caption.text = "지금은 다른 곳";
  else web.posts.delete(web.own.pk);
  expect((await web.api.replyToComment(found.value, "서울숲이야")).status).toBe("blocked");
  expect(web.effects).toEqual([]);
});

test("an outgoing comment cannot use the target text after an edit", async () => {
  const found = await web.api.latestPost(ACTOR.username);
  if (found.status !== "ok") throw new Error("Missing canonical target");
  web.original.caption.text = "새로 고친 글";
  expect((await web.api.reply(found.value, "스하리 같이 가자")).status).toBe("blocked");
  expect(web.effects).toEqual([]);
});

test.each(["edited", "missing"] as const)("official dispatch refuses %s text used in generation", async change => {
  const graph = graphWire(web), official = graph.official();
  const found = await official.comment(web.incoming.fbid);
  if (found.status !== "ok") throw new Error("Missing official comment");
  expect(found.value.comment.parentText).toBe(web.own.caption.text);
  web.own.caption.text = change === "edited" ? "원글 수정" : "";
  expect((await official.reply(found.value, "서울숲이야")).status).toBe("blocked");
  expect(graph.writes).toEqual([]);
  expect(web.effects).toEqual([]);
});

test("official missing text remains unknown rather than a verified empty string", async () => {
  web.own.caption.text = "";
  const graph = graphWire(web), http = graph.http();
  const official = createOfficialIncoming(http, OWNER.username, () => NOW);
  const found = await official.comment(web.incoming.fbid);
  expect(found.status).toBe("ok");
  if (found.status !== "ok") throw new Error("Missing official comment");
  expect(found.value.comment.parentText).toBeUndefined();
});

test("official context refresh cannot start a write after the execution deadline", async () => {
  const graph = graphWire(web), http = graph.http();
  let canDispatch = true;
  const official = createOfficialIncoming({ ...http, post: async id => {
    const result = await http.post(id);
    canDispatch = false;
    return result;
  } }, OWNER.username, () => NOW);
  const found = await graph.official().comment(web.incoming.fbid);
  if (found.status !== "ok") throw new Error("Missing official comment");
  expect(await official.reply(found.value, "서울숲이야", () => canDispatch))
    .toMatchObject({ status: "blocked", detail: "incoming_deadline" });
  expect(graph.writes).toEqual([]);
});

test("controller passes exact canonical parent to writer and suppresses unsupported output without a reply reservation", async () => {
  web.own.caption.text = "서울숲에서 산책 중";
  const contexts: unknown[] = [], store = createReciprocityStore(web.dir, "70007");
  const result = await runIncomingComments({ owner: OWNER.username, limit: 1, execute: true }, {
    browser: web.api, store, discovery: createDiscoveryStore(web.dir, "70007"), now: () => NOW,
    writeReply: async (body, context) => { contexts.push({ body, ...context }); return { source: "no_reply", reason: "unsupported_reply" }; },
  });
  expect(contexts).toEqual([{ body: "어디야?", originalPostText: "서울숲에서 산책 중", previousReplies: [], timeoutMs: 300_000, recentOwnPosts: {
    status: "observed", owner: OWNER.username, source: "threads-web-graphql", observedAt: NOW,
    posts: [{ id: web.own.fbid, permalink: web.candidate(web.own).permalink, text: "서울숲에서 산책 중",
      publishedAt: web.own.taken_at * 1000 }],
  } }]);
  expect(result).toMatchObject({ code: 0, value: { liked: 1, replied: 0, skipped: 1 } });
  expect((await store.read()).acknowledgements).toBeUndefined();
  expect(web.effects).toEqual([{ kind: "like", target: web.incoming.pk }]);
});

test("an edit during generation produces zero new mutation before reply dispatch", async () => {
  const store = createReciprocityStore(web.dir, "70007"), options = { owner: OWNER.username, limit: 1, execute: true };
  await likeIncomingComment(web.comment(), options, { browser: web.api, store, now: () => NOW });
  const before = [...web.effects], contexts: unknown[] = [];
  web.own.caption.text = "서울숲에서 산책 중";
  const result = await runIncomingComments(options, {
    browser: web.api, store, discovery: createDiscoveryStore(web.dir, "70007"), now: () => NOW,
    writeReply: async (body, context) => {
      contexts.push({ body, ...context });
      web.own.caption.text = "부산으로 이동했어";
      return { source: "model", text: "서울숲이야" };
    },
  });
  expect(contexts).toEqual([{ body: "어디야?", originalPostText: "서울숲에서 산책 중", previousReplies: [], timeoutMs: 300_000, recentOwnPosts: {
    status: "observed", owner: OWNER.username, source: "threads-web-graphql", observedAt: NOW,
    posts: [{ id: web.own.fbid, permalink: web.candidate(web.own).permalink, text: "서울숲에서 산책 중",
      publishedAt: web.own.taken_at * 1000 }],
  } }]);
  expect(result).toMatchObject({ code: 1, value: { replied: 0, failed: 1 } });
  expect(web.effects).toEqual(before);
  expect((await store.read()).acknowledgements).toMatchObject([{ status: "rejected" }]);
});

test("a controller with unknown parent text never invokes an ordinary reply writer", async () => {
  let generated = false;
  const store = createReciprocityStore(web.dir, "70007");
  const browser = { ...web.api, incomingCommentState: async (value: Parameters<typeof web.api.incomingCommentState>[0]) => {
    const found = await web.api.incomingCommentState(value);
    if (found.status !== "ok") return found;
    const { parentText: _unknown, ...comment } = found.value.comment;
    return { status: "ok" as const, value: { ...found.value, comment } };
  } };
  expect(await runIncomingComments({ owner: OWNER.username, limit: 1, execute: true }, {
    browser, store, discovery: createDiscoveryStore(web.dir, "70007"), now: () => NOW,
    writeReply: async () => { generated = true; return { source: "model", text: "지어낸 답변" }; },
  })).toMatchObject({ code: 0, value: { liked: 1, replied: 0, skipped: 1 } });
  expect(generated).toBe(false);
  expect((await store.read()).acknowledgements).toBeUndefined();
});
