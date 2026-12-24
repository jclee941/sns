import { expect, test } from "bun:test";
import { runIncomingComments } from "../../../src/engagement/incoming-comments";
import type { IncomingWeb } from "../../../src/engagement/incoming-comments";
import { createDiscoveryStore } from "../../../src/engagement/incoming-discovery";
import { createReciprocityStore } from "../../../src/engagement/reciprocity-journal";
import { ACTOR, NOW, OWNER, media, wireFixture } from "../web-api/fixture";
import { graphWire } from "./fixture";

async function fixtureAtLevel(level: number) {
  const fixture = await wireFixture();
  let parent = fixture.own;
  for (let n = 1; n <= level; n++) {
    const author = n === level ? ACTOR : { id: OWNER.webId, username: OWNER.username };
    const child = media(String(2000 + n), String(92000 + n), author, parent.pk, `댓글 ${n}`, n);
    child.text_post_app_info.reply_to_author = { username: parent.user.username };
    fixture.posts.set(child.pk, child);
    fixture.parents.set(child.pk, parent.pk);
    parent = child;
  }
  const card = { kind: "reply" as const, actor: ACTOR.username, commenter: ACTOR.username,
    replyPath: new URL(fixture.candidate(parent).permalink).pathname, cardAt: NOW };
  const browser = { ...fixture.api, activityCards: async () => ({
    status: "ok" as const, value: { cards: 1, ignored: [], items: [card] },
  }) };
  const run = (api: IncomingWeb = browser) => runIncomingComments({ owner: OWNER.username, limit: 1, execute: true }, {
    browser: api, store: createReciprocityStore(fixture.dir, "70007"),
    discovery: createDiscoveryStore(fixture.dir, "70007"), now: () => NOW,
    writeReply: async () => ({ text: "반가워", source: "model" }),
  });
  return { fixture, card, browser, run, target: parent };
}

test("the provider-proven level 7 is propagated and receives only the independent like", async () => {
  const { fixture, card, run, target } = await fixtureAtLevel(7);
  try {
    expect(await fixture.api.incomingCommentState(card)).toMatchObject({ status: "ok", value: { replyLevel: 7 } });
    expect(await run()).toMatchObject({ code: 0, value: { liked: 1, replied: 0 } });
    expect(fixture.effects).toEqual([{ kind: "like", target: target.pk }]);
  } finally { await fixture.dispose(); }
});

test("provider-proven level 8 is settled without either reservation", async () => {
  const { fixture, run } = await fixtureAtLevel(8);
  try {
    expect(await run()).toMatchObject({ code: 0, value: { skipped: 1,
      receipts: [{ result: { status: "reply_chain_limit", level: 8 } }] } });
    expect(fixture.effects).toEqual([]);
    const journal = await createReciprocityStore(fixture.dir, "70007").read();
    expect(journal.acknowledgements ?? []).toEqual([]);
    expect(journal.commentLikes ?? []).toEqual([]);
    expect((await createDiscoveryStore(fixture.dir, "70007").read()).pending).toEqual([]);
  } finally { await fixture.dispose(); }
});

test("an unreadable level gets neither effect and the same comment is acted on once its level is readable", async () => {
  const { fixture, browser, run, target } = await fixtureAtLevel(1);
  try {
    const withoutLevel = { ...browser, incomingCommentState: async (card: Parameters<typeof browser.incomingCommentState>[0]) => {
      const result = await browser.incomingCommentState(card);
      if (result.status !== "ok") return result;
      return { status: "ok" as const, value: { comment: result.value.comment, replyable: result.value.replyable } };
    } };
    expect(await run(withoutLevel)).toMatchObject({ code: 0, value: { skipped: 1, skipReasons: { reply_level_unproven: 1 },
      receipts: [{ result: { status: "reply_level_unproven" } }] } });
    expect(fixture.effects).toEqual([]);
    expect(await run()).toMatchObject({ code: 0, value: { liked: 1, replied: 1 } });
    expect(fixture.effects).toEqual([{ kind: "like", target: target.pk }, { kind: "reply", target: target.pk }]);
  } finally { await fixture.dispose(); }
});

test("Graph ancestry traversal stops at the level 8 boundary", async () => {
  const { fixture, target } = await fixtureAtLevel(9);
  try {
    const graph = graphWire(fixture), official = graph.official();
    const found = await official.comment(target.fbid);
    expect(found.status).toBe("ok");
    if (found.status !== "ok") throw new Error("fixture_comment_unavailable");
    graph.reads.length = 0;
    expect(await official.replyLevel(found.value)).toEqual({ status: "ok", value: 8 });
    expect(graph.reads).toHaveLength(6);
  } finally { await fixture.dispose(); }
});

test("a failed Graph ancestry read preserves the provider hold", async () => {
  const { fixture, target } = await fixtureAtLevel(7);
  try {
    const graph = graphWire(fixture), official = graph.official();
    const found = await official.comment(target.fbid);
    if (found.status !== "ok") throw new Error("fixture_comment_unavailable");
    graph.scenario.readsLimited = true;
    expect(await official.replyLevel(found.value)).toMatchObject({ status: "blocked", reason: "rate_limit" });
  } finally { await fixture.dispose(); }
});

test("disagreeing Graph and web levels prevent both effects", async () => {
  const { fixture, browser } = await fixtureAtLevel(7);
  try {
    const web = { ...browser, incomingCommentState: async (card: Parameters<typeof browser.incomingCommentState>[0]) => {
      const result = await browser.incomingCommentState(card);
      return result.status === "ok" ? { ...result, value: { ...result.value, replyLevel: 6 } } : result;
    } };
    const result = await runIncomingComments({ owner: OWNER.username, limit: 1, execute: true }, {
      browser: web, official: graphWire(fixture).official(), store: createReciprocityStore(fixture.dir, "70007"),
      discovery: createDiscoveryStore(fixture.dir, "70007"), now: () => NOW,
      writeReply: async () => ({ text: "반가워", source: "model" }),
    });
    expect(result).toMatchObject({ code: 0, value: { skipped: 1,
      receipts: [{ result: { status: "cross_transport_mismatch" } }] } });
    expect(fixture.effects).toEqual([]);
  } finally { await fixture.dispose(); }
});

test("level disagreement still stops effects when Graph body evidence also differs", async () => {
  const { fixture, browser } = await fixtureAtLevel(7);
  try {
    const official = graphWire(fixture).official();
    const graph = { ...official, comment: async (id: string) => {
      const result = await official.comment(id);
      return result.status === "ok" ? { ...result, value: { ...result.value,
        comment: { ...result.value.comment, body: "different" } } } : result;
    } };
    const web = { ...browser, incomingCommentState: async (card: Parameters<typeof browser.incomingCommentState>[0]) => {
      const result = await browser.incomingCommentState(card);
      return result.status === "ok" ? { ...result, value: { ...result.value, replyLevel: 6 } } : result;
    } };
    expect(await runIncomingComments({ owner: OWNER.username, limit: 1, execute: true }, {
      browser: web, official: graph, store: createReciprocityStore(fixture.dir, "70007"),
      discovery: createDiscoveryStore(fixture.dir, "70007"), now: () => NOW,
      writeReply: async () => ({ text: "반가워", source: "model" }),
    })).toMatchObject({ code: 0, value: { skipped: 1,
      receipts: [{ result: { status: "cross_transport_mismatch" } }] } });
    expect(fixture.effects).toEqual([]);
  } finally { await fixture.dispose(); }
});
