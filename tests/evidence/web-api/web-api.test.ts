import { afterEach, beforeEach, expect, test } from "bun:test";
import { createReciprocityStore } from "../../../src/engagement/reciprocity-journal";
import { likeIncomingComment, acknowledgeParticipation } from "../../../src/engagement/reciprocity-responses";
import { parseReactionProof, WEB_REACTION_SOURCE } from "../../../src/engagement/browser-reactions";
import { webPost } from "../../../src/engagement/web-api-data";
import { mediaIdFromCode } from "../../../src/engagement/web-api-contracts";
import { ACTOR, code, media, NOW, OWNER, wireFixture } from "./fixture";

let fixture: Awaited<ReturnType<typeof wireFixture>>;
beforeEach(async () => { fixture = await wireFixture(); });
afterEach(async () => { await fixture.dispose(); });

test("verified web identity, original plan, latest original and follower list do not confuse numeric namespaces", async () => {
  const { api, original, candidate, requests } = fixture;
  expect(await api.identity()).toEqual({ status: "ok", value: OWNER.username });
  expect(await api.plan(candidate(original))).toEqual({ status: "ok", value: { follow: "ready", like: "ready" } });
  expect(await api.latestPost(ACTOR.username)).toEqual({ status: "ok", value: candidate(original) });
  expect(await api.followers?.(1)).toMatchObject({ status: "ok", value: {
    ownerId: OWNER.webId, ownerUsername: OWNER.username, complete: true, pages: 1,
    members: [{ id: ACTOR.id, username: ACTOR.username, relation: { followedBy: true } }],
  } });
  const target = requests.find(request => request.name === "BarcelonaPostPageTargetQuery");
  expect(target?.variables.postID).toBe(original.pk);
  expect(target?.variables.postID).not.toBe(original.fbid);
  expect(fixture.effects).toEqual([]);
});

test("a mismatched live viewer stops every effect before dispatch", async () => {
  fixture.scenario.viewerMismatch = true;
  expect(await fixture.api.like(fixture.candidate(fixture.original))).toMatchObject({ status: "blocked", reason: "identity_mismatch" });
  expect(await fixture.api.followBack?.({ id: ACTOR.id, username: ACTOR.username })).toMatchObject({ status: "blocked", reason: "identity_mismatch" });
  expect(fixture.effects).toEqual([]);
});

test("the same code and body with a changed journal FBID is not an admissible target", async () => {
  fixture.scenario.wrongTarget = true;
  expect(await fixture.api.like(fixture.candidate(fixture.original))).toMatchObject({ status: "blocked", detail: "web_candidate_changed" });
  expect(fixture.effects).toEqual([]);
});

test("notification tuples bind composite media/user IDs and retain explicit ignored bucket/unknown stories", async () => {
  const scan = await fixture.api.activityCards(20);
  expect(scan.status).toBe("ok");
  if (scan.status !== "ok") throw new Error("scan_missing");
  expect(scan.value.cards).toBe(6);
  expect(scan.value.items.map(card => card.kind)).toEqual(["reply", "like", "repost", "follow"]);
  expect(scan.value.ignored.map(item => item.reason)).toEqual(["notification_bucket", "notification_type"]);
  const request = fixture.requests.find(request => request.name === "BarcelonaActivityFeedV2ListPaginationQuery");
  expect(request?.variables.selected_filters).toBeNull();
  expect(request?.path).toBe("/api/graphql");
  const like = scan.value.items.find(card => card.kind === "like");
  if (!like) throw new Error("like_card_missing");
  const proof = await fixture.api.reactionEvidence(like);
  expect(proof).toMatchObject({ status: "ok", value: { source: WEB_REACTION_SOURCE, kind: "like", parentId: fixture.own.fbid } });
  if (proof.status !== "ok") throw new Error("proof_missing");
  expect(parseReactionProof({ ...proof.value, observedAt: NOW })).toEqual({ ...proof.value, observedAt: NOW });
  expect(parseReactionProof({ ...proof.value, source: "threads-activity-card", observedAt: NOW }))
    .toMatchObject({ source: "threads-activity-card" });
});

test("unknown nonempty activity is ignored explicitly, never represented as an unavailable or invented empty feed", async () => {
  fixture.scenario.unknownActivity = true;
  expect(await fixture.api.activityCards(20)).toMatchObject({ status: "ok", value: {
    cards: 2, items: [], ignored: [{ reason: "notification_bucket" }, { reason: "notification_type" }],
  } });
});

test("followers distinguish missing connection and repeated pagination from a proven empty result", async () => {
  fixture.scenario.followersMissing = true;
  expect(await fixture.api.followers?.(1)).toMatchObject({ status: "blocked", detail: "web_followers_shape" });
  fixture.scenario.followersMissing = false;
  fixture.scenario.followersCycle = true;
  expect(await fixture.api.followers?.(3)).toMatchObject({ status: "blocked", detail: "web_followers_pagination" });
});

test("canonical incoming proof uses the exact child and separately read level-bound owner parent", async () => {
  const cards = await fixture.api.replyCards(20);
  if (cards.status !== "ok") throw new Error("cards_missing");
  expect(await fixture.api.incomingComment(cards.value[0])).toEqual({ status: "ok",
    value: { ...fixture.comment(), evidence: { ...fixture.comment().evidence, commenterWebId: fixture.incoming.user.pk },
      parentText: fixture.own.caption.text } });
  expect(await fixture.api.commenterProof(cards.value[0])).toEqual({ status: "ok",
    value: { ...fixture.comment().evidence, commenterWebId: fixture.incoming.user.pk } });
  fixture.scenario.wrongParent = true;
  expect(await fixture.api.incomingComment(cards.value[0])).toMatchObject({ status: "blocked" });
});

test("a changed canonical web actor ID cannot dispatch using the earlier selected identity", async () => {
  const selected = { ...fixture.candidate(fixture.original), webActorId: ACTOR.id };
  fixture.original.user.pk = "99999";
  fixture.original.id = `${fixture.original.pk}_99999`;
  expect(await fixture.api.like(selected)).toMatchObject({ status: "blocked", detail: "web_candidate_changed" });
  expect(fixture.effects).toEqual([]);
});

test("likeComment likes the incoming comment's media PK, not its parent, author original or journal FBID", async () => {
  expect(await fixture.api.likeComment?.(fixture.comment())).toEqual({ status: "done" });
  expect(fixture.effects).toEqual([{ kind: "like", target: fixture.incoming.pk }]);
  expect(fixture.own.has_liked).toBe(false);
  expect(fixture.original.has_liked).toBe(false);
  expect(await fixture.api.likeComment?.(fixture.comment())).toEqual({ status: "already" });
  expect(fixture.effects).toHaveLength(1);
});

test("changed incoming body or child/parent binding is rejected without a dispatch", async () => {
  expect(await fixture.api.likeComment?.({ ...fixture.comment(), body: "changed body" })).toMatchObject({ status: "blocked" });
  fixture.scenario.wrongParent = true;
  expect(await fixture.api.replyToComment(fixture.comment(), "반하리~")).toMatchObject({ status: "blocked" });
  expect(fixture.effects).toEqual([]);
});

const likeFailures: ("likeLost" | "likeRejected" | "likeWrongAck" | "readbackMismatch")[] = ["likeLost", "likeRejected", "likeWrongAck", "readbackMismatch"];
test.each(likeFailures)(
  "possible like dispatch with %s stays uncertain forever within the port and is never replayed", async scenario => {
    fixture.scenario[scenario] = true;
    const candidate = fixture.candidate(fixture.original);
    expect(await fixture.api.like(candidate)).toEqual({ status: "uncertain" });
    fixture.scenario[scenario] = false;
    expect(await fixture.api.like(candidate)).toEqual({ status: "uncertain" });
    expect(fixture.effects).toEqual([{ kind: "like", target: fixture.original.pk }]);
  },
);

test("follow-back accepts a request as requested, never a confirmed mutual following", async () => {
  fixture.scenario.followRequested = true;
  expect(await fixture.api.planFollowBack?.(ACTOR)).toEqual({ status: "ok", value: "ready" });
  expect(await fixture.api.followBack?.(ACTOR)).toEqual({ status: "requested" });
  expect(await fixture.api.planFollowBack?.(ACTOR)).toEqual({ status: "ok", value: "requested" });
  expect(await fixture.api.followBack?.(ACTOR)).toEqual({ status: "requested" });
  expect(fixture.effects).toEqual([{ kind: "follow", target: ACTOR.id }]);
});

test("normal bundle follow cannot promote a sent request to done and never replays it", async () => {
  fixture.scenario.followRequested = true;
  const target = fixture.candidate(fixture.original);
  expect(await fixture.api.follow(target)).toEqual({ status: "uncertain" });
  const person = fixture.people.get(ACTOR.id);
  if (!person) throw new Error("fixture_actor_missing");
  person.friendship_status.outgoing_request = false;
  expect(await fixture.api.follow(target)).toEqual({ status: "uncertain" });
  expect(fixture.effects).toHaveLength(1);
});

test("nested reply config targets the exact incoming media PK and requires canonical own child plus exact parent", async () => {
  const sent = await fixture.api.replyToComment(fixture.comment(), "반하리~");
  expect(sent).toMatchObject({ status: "done" });
  const request = fixture.requests.find(request => request.path === "/api/v1/media/configure_text_only_post/");
  if (!request) throw new Error("reply_wire_missing");
  expect(request.variables.caption).toBe("반하리~");
  expect(JSON.parse(String(request.variables.text_post_app_info))).toMatchObject({
    reply_id: fixture.incoming.pk, text_with_entities: { entities: [], text: "반하리~" },
  });
  expect(fixture.effects).toEqual([{ kind: "reply", target: fixture.incoming.pk }]);
});

const replyFailures: ("replyLost" | "replyWrongParent")[] = ["replyLost", "replyWrongParent"];
test.each(replyFailures)("reply %s cannot become a safe rejection or trigger a second configure", async scenario => {
  fixture.scenario[scenario] = true;
  expect(await fixture.api.reply(fixture.candidate(fixture.original), "exact reply")).toEqual({ status: "uncertain" });
  fixture.scenario[scenario] = false;
  // Provider state may now say replied; the original unresolved admission still prevents resubmission.
  expect(await fixture.api.reply(fixture.candidate(fixture.original), "exact reply")).toEqual({ status: "uncertain" });
  expect(fixture.effects).toEqual([{ kind: "reply", target: fixture.original.pk }]);
});

test("persistedReply reconciles an exact own canonical child and parent without submitting anything", async () => {
  const parent = fixture.original;
  const child = media("1200", "99000", { id: OWNER.webId, username: OWNER.username }, parent.pk, "saved text", 1);
  child.text_post_app_info.reply_to_author = { username: ACTOR.username };
  fixture.posts.set(child.pk, child); fixture.parents.set(child.pk, parent.pk);
  expect(await fixture.api.persistedReply?.({ parentUsername: ACTOR.username, parentId: parent.fbid, text: "saved text", since: NOW - 20_000 }))
    .toEqual({ status: "ok", value: { permalink: fixture.candidate(child).permalink, parent: fixture.candidate(parent) } });
  expect(fixture.effects).toEqual([]);
  const duplicate = { ...structuredClone(child), pk: "1201", id: `1201_${OWNER.webId}`, fbid: "99001", code: code("1201") };
  fixture.posts.set(duplicate.pk, duplicate); fixture.parents.set(duplicate.pk, parent.pk);
  expect(await fixture.api.persistedReply?.({ parentUsername: ACTOR.username, parentId: parent.fbid, text: "saved text", since: NOW - 20_000 }))
    .toMatchObject({ status: "blocked", detail: "web_persisted_reply_ambiguous_or_absent" });
});

test("durable comment-like intent precedes wire dispatch and a lost response prevents a new adapter retry", async () => {
  const store = createReciprocityStore(fixture.dir, "70007"), comment = fixture.comment();
  fixture.scenario.likeLost = true;
  fixture.beforeEffect(async () => {
    expect((await store.read()).commentLikes).toMatchObject([{ status: "intent", proof: { replyId: fixture.incoming.fbid } }]);
  });
  const ports = { store, browser: fixture.api, now: () => NOW };
  expect(await likeIncomingComment(comment, { owner: OWNER.username, execute: true }, ports))
    .toMatchObject({ status: "comment_like_recorded", like: { status: "uncertain" } });
  const fresh = await fixture.open();
  try {
    expect(await likeIncomingComment(comment, { owner: OWNER.username, execute: true }, { ...ports, browser: fresh }))
      .toMatchObject({ status: "unresolved" });
  } finally { await fresh.close(); }
  expect(fixture.effects).toHaveLength(1);
});

test("durable acknowledgement intent precedes configure and canonical nested proof completes it", async () => {
  const store = createReciprocityStore(fixture.dir, "70007");
  fixture.beforeEffect(async () => {
    expect((await store.read()).acknowledgements).toMatchObject([{ status: "intent", proof: { replyId: fixture.incoming.fbid } }]);
  });
  expect(await acknowledgeParticipation({ ...fixture.comment(), parentText: fixture.own.caption.text },
    { owner: OWNER.username, execute: true },
    { store, browser: fixture.api, now: () => NOW,
      writeReply: async () => ({ source: "model", text: "소식 나누니 반가워" }) }))
    .toMatchObject({ status: "reply_recorded", acknowledgement: { status: "succeeded", comment: { status: "done" } } });
  expect(fixture.effects).toHaveLength(1);
});

test("only unambiguous HTTPS original single-image data produces photo URL evidence", () => {
  const photo = media("4000000000000000061", "18000000000000062", { id: OWNER.webId, username: OWNER.username });
  photo.media_type = 1;
  photo.image_versions2.candidates = [{ url: "https://cdn.example.test/photo.jpg", width: 640, height: 480 }];
  expect(webPost(photo)?.photo).toEqual({ imageUrl: "https://cdn.example.test/photo.jpg" });
  for (const mutate of [
    (post: typeof photo) => { post.text_post_app_info.is_reply = true; },
    (post: typeof photo) => { post.text_post_app_info.reply_to_author = { username: ACTOR.username }; },
    (post: typeof photo) => { post.media_type = 2; },
    (post: typeof photo) => { Reflect.set(post, "carousel_media", [{}]); },
    (post: typeof photo) => { Reflect.set(post, "video_versions", [{}]); },
    (post: typeof photo) => { Reflect.set(post.text_post_app_info.share_info, "quoted_post", {}); },
    (post: typeof photo) => { Reflect.set(post.text_post_app_info.share_info, "quoted_attachment_post", {}); },
    (post: typeof photo) => { Reflect.set(post.text_post_app_info.share_info, "reposted_post", {}); },
    (post: typeof photo) => { post.image_versions2.candidates[0].url = "http://cdn.example.test/photo.jpg"; },
    (post: typeof photo) => { post.image_versions2.candidates[0].url = "https://secret@cdn.example.test/photo.jpg"; },
    (post: typeof photo) => { post.image_versions2.candidates[0].url = "https://cdn.example.test:8443/photo.jpg"; },
    (post: typeof photo) => { post.image_versions2.candidates[0].url = "https://cdn.example.test/photo.jpg#frag"; },
    (post: typeof photo) => { post.image_versions2.candidates[0].width = 0; },
    (post: typeof photo) => { post.image_versions2.candidates[0].width = 8193; },
    (post: typeof photo) => { post.image_versions2.candidates[0].width = 5000; post.image_versions2.candidates[0].height = 4000; },
  ]) {
    const changed = structuredClone(photo); mutate(changed);
    expect(webPost(changed)?.photo).toBeUndefined();
  }
  expect(mediaIdFromCode("DeC2s6dkAA9")).toBe(photo.pk);
  expect(mediaIdFromCode("ADeC2s6dkAA9")).toBeNull();
});

test("an observed captionless photo is explicit no text, not a missing-caption fallback", () => {
  const post = media("1300", "99100");
  post.media_type = 1;
  Reflect.set(post, "caption", null);
  Reflect.set(post.text_post_app_info, "text_fragments", { fragments: [] });
  expect(webPost(post)?.candidate.text).toBe("");
  Reflect.deleteProperty(post.text_post_app_info, "text_fragments");
  expect(webPost(post)).toBeNull();
  Reflect.set(post.text_post_app_info, "text_fragments", { fragments: [] });
  Reflect.deleteProperty(post, "caption");
  expect(webPost(post)).toBeNull();
});

test("original and reply proofs reject absent or malformed reply-author metadata without requiring canonical reply_level", () => {
  const original = media("1401", "99101");
  Reflect.deleteProperty(original.text_post_app_info, "reply_level");
  expect(webPost(original)).toMatchObject({ isReply: false, replyToUsername: null, replyLevel: null,
    mediaId: "1401", providerId: `1401_${ACTOR.id}`, candidate: { id: "99101", evidence: { textOnly: true, quoted: false } } });
  for (const author of [undefined, {}, "missing", { username: ACTOR.username }]) {
    const invalid = structuredClone(original);
    Reflect.set(invalid.text_post_app_info, "reply_to_author", author);
    expect(webPost(invalid)).toBeNull();
  }
  const reply = media("1402", "99102", ACTOR, fixture.own.pk, "reply body", 1);
  Reflect.set(reply.text_post_app_info, "reply_to_author", null);
  expect(webPost(reply)).toBeNull();
});

test("closed ports do not perform identity reads or effects", async () => {
  await fixture.api.close();
  const count = fixture.requests.length;
  expect(await fixture.api.identity()).toMatchObject({ status: "blocked", reason: "closed" });
  expect(fixture.requests).toHaveLength(count);
});

test("profile posts accept omitted xdt_text_app_user when target rows match and reject foreign-only or mismatched owner feeds", async () => {
  fixture.scenario.profilePostsMode = "omitOwner";
  expect(await fixture.api.latestPost(ACTOR.username)).toEqual({
    status: "ok", value: fixture.candidate(fixture.original),
  });

  fixture.scenario.profilePostsMode = "foreignOnly";
  expect(await fixture.api.latestPost(ACTOR.username)).toMatchObject({
    status: "blocked", reason: "missing_data", detail: "web_profile_posts_association",
  });

  fixture.scenario.profilePostsMode = "wrongOwner";
  expect(await fixture.api.latestPost(ACTOR.username)).toMatchObject({
    status: "blocked", reason: "missing_data", detail: "web_profile_posts_association",
  });
});
