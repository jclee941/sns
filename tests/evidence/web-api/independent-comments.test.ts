import { afterEach, beforeEach, expect, test } from "bun:test";
import { createReciprocityStore } from "../../../src/engagement/reciprocity-journal";
import { runAllInteractions } from "../../../src/engagement/reciprocity-browser-run";
import { ACTOR, NOW, OWNER, wireFixture } from "./fixture";

let fixture: Awaited<ReturnType<typeof wireFixture>>;
beforeEach(async () => { fixture = await wireFixture(); });
afterEach(async () => { await fixture.dispose(); });
const options = { owner: OWNER.username, persona: "eunji", queries: ["fixture invitation"], limit: 10,
  execute: true, invitations: false } as const;

async function withoutOriginal() {
  const person = fixture.people.get(ACTOR.id);
  if (person === undefined) throw new TypeError("Missing fixture actor");
  person.friendship_status.following = true;
  fixture.original.caption.text = "오늘도 스하리 같이 해요";
  fixture.incoming.caption.text = "스하리 왔어";
  fixture.posts.delete(fixture.original.pk);
  return createReciprocityStore(fixture.dir, "70007");
}
async function scheduled(store: ReturnType<typeof createReciprocityStore>, limit = 10) {
  const api = await fixture.open();
  try { return await runAllInteractions({ ...options, limit }, { browser: api, store, now: () => NOW,
    writeReply: async () => ({ source: "model", text: "함께 이야기 나누자" }) }); }
  finally { await api.close(); }
}

test.each([[false, 10], [true, 10], [true, 1]] as const)(
  "an owned-post comment gets independent reply/like without an author original: replyLast=%s, limit=%s", async (replyLast, limit) => {
  const store = await withoutOriginal();
  fixture.scenario.replyLast = replyLast;
  const results: Awaited<ReturnType<typeof scheduled>>[] = [];

  for (let run = 0; run < 3; run++) results.push(await scheduled(store, limit));

  expect(results.map(result => result.value.status)).toEqual(["reply_recorded", "comment_like_recorded", "no_action"]);
  expect(fixture.effects).toEqual([
    { kind: "reply", target: fixture.incoming.pk }, { kind: "like", target: fixture.incoming.pk },
  ]);
  const state = await store.read();
  expect(state.entries).toEqual([]);
  expect(state.acknowledgements).toMatchObject([{ status: "succeeded", proof: { replyId: fixture.incoming.fbid } }]);
  expect(state.commentLikes).toMatchObject([{ status: "succeeded", result: "done", proof: { replyId: fixture.incoming.fbid } }]);
});

test("independent comment receipts never suppress a later eligible author return or replay either comment effect", async () => {
  const store = await withoutOriginal();
  await scheduled(store);
  await scheduled(store);
  const before = await store.read();
  fixture.posts.set(fixture.original.pk, fixture.original);

  const result = await scheduled(store);

  expect(result.value).toMatchObject({ status: "recorded", entry: { status: "succeeded", targetUsername: ACTOR.username } });
  expect(fixture.effects).toEqual([
    { kind: "reply", target: fixture.incoming.pk }, { kind: "like", target: fixture.incoming.pk },
    { kind: "like", target: fixture.original.pk }, { kind: "repost", target: fixture.original.pk },
  ]);
  const state = await store.read();
  expect(state.acknowledgements).toEqual(before.acknowledgements);
  expect(state.commentLikes).toEqual(before.commentLikes);
  expect(state.entries).toHaveLength(1);
});

test.each([false, true])("dedicated incoming ownership keeps exchange comment effects separate while author returns remain: %s", async hasOriginal => {
  const store = await withoutOriginal();
  if (hasOriginal) fixture.posts.set(fixture.original.pk, fixture.original);
  const api = await fixture.open();
  try {
    const result = await runAllInteractions(options, {
      browser: api, store, now: () => NOW, incomingCommentOwner: "dedicated",
    });
    expect(result.value.status).toBe(hasOriginal ? "recorded" : "no_action");
    expect(fixture.effects).toEqual(hasOriginal ? [
      { kind: "like", target: fixture.original.pk }, { kind: "repost", target: fixture.original.pk },
    ] : []);
    const state = await store.read();
    expect(state.acknowledgements).toBeUndefined();
    expect(state.commentLikes).toBeUndefined();
    expect(state.entries).toHaveLength(hasOriginal ? 1 : 0);
  } finally { await api.close(); }
});
