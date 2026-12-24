import { afterEach, beforeEach, expect, test } from "bun:test";
import { readdir } from "node:fs/promises";
import { runIncomingComments } from "../../../src/engagement/incoming-comments";
import { runInvitationFirst } from "../../../src/engagement/reciprocity-browser-run";
import { writeReciprocityComment } from "../../../src/content/writer";
import { createDiscoveryStore } from "../../../src/engagement/incoming-discovery";
import { createReciprocityStore } from "../../../src/engagement/reciprocity-journal";
import { officialOwnPostContext } from "../../../src/engagement/official-incoming";
import { recentOwnPosts } from "../../../src/engagement/recent-own-posts";
import type { IncomingReplyContext } from "../../../src/content/incoming-reply";
import type { IncomingCommentPorts } from "../../../src/engagement/incoming-comment-types";
import { graphWire } from "../official-incoming/fixture";
import { ACTOR, NOW, OWNER, media, wireFixture } from "../web-api/fixture";

let web: Awaited<ReturnType<typeof wireFixture>>;
beforeEach(async () => { web = await wireFixture(); web.incoming.caption.text = "어제 산책 어디였어?"; });
afterEach(async () => { await web.dispose(); });
const addManual = () => {
  const post = media("1400", "91400", { id: OWNER.webId, username: OWNER.username }, null, "어제 서울숲에서 산책했어");
  post.taken_at -= 86_400;
  web.posts.set(post.pk, post);
  return post;
};
const run = (contexts: IncomingReplyContext[], extra: Partial<IncomingCommentPorts> = {}) =>
  runIncomingComments({ owner: OWNER.username, limit: 3, execute: false }, {
    browser: web.api, store: createReciprocityStore(web.dir, "70007"),
    discovery: createDiscoveryStore(web.dir, "70007"), now: () => NOW,
    writeReply: async (_body, context) => { contexts.push(context); return { text: "서울숲이었어", source: "model" }; },
    ...extra,
  });

test("a manual live post absent from draft files reaches replies once per run and refreshes next run", async () => {
  const manual = addManual(), later = media("1401", "91401", ACTOR, web.own.pk, "나도 궁금해", 1);
  web.posts.set(later.pk, later); web.parents.set(later.pk, web.own.pk);
  const contexts: IncomingReplyContext[] = [], before = await readdir(web.dir);
  const notifications = [web.incoming, later].map(post => ({
    id: post.fbid, path: new URL(web.candidate(post).permalink).pathname, commenter: ACTOR.username,
  }));
  expect(await run(contexts, { notifications })).toMatchObject({ code: 0, value: { planned: 4 } });
  expect(contexts).toHaveLength(2);
  expect(contexts[0]?.recentOwnPosts).toBe(contexts[1]?.recentOwnPosts);
  expect(contexts[0]).toMatchObject({ originalPostText: web.own.caption.text, recentOwnPosts: {
    status: "observed", owner: OWNER.username, source: "threads-web-graphql", observedAt: NOW,
    posts: expect.arrayContaining([{ id: manual.fbid, permalink: web.candidate(manual).permalink,
      text: manual.caption.text, publishedAt: manual.taken_at * 1000 }]),
  } });
  expect(web.requests.filter(value => value.name === "BarcelonaProfileThreadsTabDirectQuery")).toHaveLength(1);
  manual.caption.text = "어제 부산 시민공원에서 산책했어";
  contexts.length = 0;
  expect((await run(contexts, { notifications })).code).toBe(0);
  expect(contexts[0]?.recentOwnPosts).toMatchObject({ posts: expect.arrayContaining([expect.objectContaining({ text: manual.caption.text })]) });
  expect(web.requests.filter(value => value.name === "BarcelonaProfileThreadsTabDirectQuery")).toHaveLength(2);
  expect(await readdir(web.dir)).toEqual(before);
  expect(web.effects).toEqual([]);
});

test("official discovery reuses its existing owner page for manual supporting context", async () => {
  const manual = addManual(), graph = graphWire(web), contexts: IncomingReplyContext[] = [];
  expect((await run(contexts, { official: graph.official() })).code).toBe(0);
  expect(contexts[0]?.recentOwnPosts).toMatchObject({ status: "observed", source: "threads-graph",
    posts: expect.arrayContaining([expect.objectContaining({ id: manual.fbid, text: manual.caption.text })]) });
  expect(graph.reads.filter(path => path === "70007/threads")).toHaveLength(1);
});

test("foreign Graph authors are excluded and unknown text stays different from known empty text", () => {
  const rows = [
    { id: "10", username: OWNER.username, permalink: `https://www.threads.com/@${OWNER.username}/post/A`, is_reply: false, text: "" },
    { id: "11", username: OWNER.username, permalink: `https://www.threads.com/@${OWNER.username}/post/B`, is_reply: false },
    { id: "12", username: ACTOR.username, permalink: `https://www.threads.com/@${ACTOR.username}/post/C`, is_reply: false, text: "foreign" },
  ];
  expect(officialOwnPostContext(OWNER.username, rows, NOW)).toMatchObject({
    posts: [{ id: "10", text: "", publishedAt: null }, { id: "11", text: null, publishedAt: null }],
  });
});

test("unavailable supporting history is not fabricated into an empty timeline", async () => {
  const contexts: IncomingReplyContext[] = [];
  const browser = { ...web.api, recentOwnPosts: async () =>
    ({ status: "blocked", reason: "missing_data", detail: "timeline_unavailable" } as const) };
  expect((await run(contexts, { browser })).code).toBe(0);
  expect(contexts[0]?.recentOwnPosts).toEqual({ status: "unavailable" });
  expect(contexts[0]?.originalPostText).toBe(web.own.caption.text);
});

test.each(["identity_mismatch", "rate_limit"] as const)("supporting history %s cannot authorize generation or replies", async reason => {
  let generated = false;
  const browser = { ...web.api, recentOwnPosts: async () => ({ status: "blocked", reason, detail: "history_stop", retryAt: NOW + 60_000 } as const) };
  const result = await run([], { browser, writeReply: async () => { generated = true; return { text: "안 돼", source: "model" }; } });
  expect(generated).toBe(false);
  expect(result).toMatchObject({ value: { replied: 0 } });
  expect(web.effects).toEqual([]);
});

test("outgoing contextual invitation reply uses the live supporting owner snapshot", async () => {
  const manual = addManual();
  web.original.caption.text = "스하리 산책 이야기 같이 하자";
  const result = await runInvitationFirst({ owner: OWNER.username, persona: "eunji", personaContext: async () => undefined,
    queries: ["스하리"], limit: 5, execute: true }, {
    browser: web.api,
    store: createReciprocityStore(web.dir, "70007"), now: () => NOW,
    writeComment: input => writeReciprocityComment(input, async () => {
      expect(input.recentOwnPosts).toMatchObject({ posts: expect.arrayContaining([
        expect.objectContaining({ id: manual.fbid, text: manual.caption.text }),
      ]) });
      return { text: "산책하며 이야기 나누자" };
    }, async () => true),
  });
  expect(result).toMatchObject({ code: 0, value: { status: "recorded", entry: {
    status: "succeeded", comment: { status: "done", text: "산책하며 이야기 나누자" },
  } } });
  expect([...web.posts.values()].filter(post => post.user.username === OWNER.username &&
    web.parents.get(post.pk) === web.original.pk).map(post => post.caption.text)).toEqual(["산책하며 이야기 나누자"]);
});

test("supporting observations exclude foreign, future and old rows and remain bounded", () => {
  const rows = Array.from({ length: 8 }, (_, index) => ({
    id: String(100 + index), username: OWNER.username, permalink: `https://www.threads.com/@${OWNER.username}/post/P${index}`,
    text: `body ${index}`, publishedAt: NOW - index * 1000, original: true,
  }));
  rows.push({ ...rows[0]!, id: "999", username: ACTOR.username }, { ...rows[0]!, id: "998", publishedAt: NOW + 1 },
    { ...rows[0]!, id: "997", publishedAt: NOW - 8 * 86_400_000 });
  expect(recentOwnPosts(OWNER.username, "threads-graph", NOW, rows)).toMatchObject({ status: "observed",
    posts: rows.slice(0, 5).map(({ id, permalink, text, publishedAt }) => ({ id, permalink, text, publishedAt })) });
});
