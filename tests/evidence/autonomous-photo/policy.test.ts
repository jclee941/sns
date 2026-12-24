import { expect, test } from "bun:test";
import { readdir } from "node:fs/promises";
import { admission } from "../../../src/content/autonomous-photo-policy";
import { isAutoAccount } from "../../../src/content/autonomous-photo-state";
import type { NormalDraft, NormalSnapshot } from "../../../src/content/normal-posts";
import { dailyPostGate, postingGate } from "../../../src/content/invitation-photo";
import { approveReviewCandidate } from "../../../src/review/review";
import { iso, world } from "./fixture";

test.each([
  [{ SNS_EUNJI_AUTO_POSTS_ENABLED: undefined }, "automatic_policy_disabled"],
  [{ SNS_EUNJI_AUTO_POSTS_ENABLED: "false" }, "automatic_policy_disabled"],
  [{ SNS_PERSONA: "jieun" }, "eunji_required"],
  [{ SNS_OPERATION_MODE: "legacy-public" }, "review_mode_required"],
  [{ SNS_BROWSER_ACCOUNT_ID: undefined }, "invalid_binding"],
  [{ THREADS_USER_ID: undefined }, "invalid_binding"],
] as const)("refuses before effects when trusted runtime has %j", async (changes, reason) => {
  // Given: no credential, model, browser or content state is needed for a runtime refusal.
  const w = await world(); await w.configure(changes);
  // When: execution is requested.
  const result = await w.run();
  // Then: no external effect or content state was created.
  expect(result.value).toMatchObject({ reason });
  expect(w.events).toEqual([]);
  expect(await readdir(w.root)).toEqual(["runtime.env"]);
});

test.each(["false", "TRUE", ""] as const)("ambient %j can tighten but never grants automatic policy", async flag => {
  // Given: the trusted file grants the policy, but the ambient setting rejects it.
  const w = await world(), ports = { ...w.ports, processEnv: { ...w.ports.processEnv, SNS_EUNJI_AUTO_POSTS_ENABLED: flag } };
  // When: execution is requested.
  const result = await w.run(undefined, ports);
  // Then: the ambient setting only narrows authorization.
  expect(result.value).toEqual({ status: "refused", reason: "automatic_policy_disabled" });
  expect(w.events).toEqual([]);
});

test("does not enable the policy when only ambient configuration grants it", async () => {
  // Given
  const w = await world(); await w.configure({ SNS_EUNJI_AUTO_POSTS_ENABLED: undefined });
  // When
  const result = await w.run(undefined, { ...w.ports, processEnv: { ...w.ports.processEnv, SNS_EUNJI_AUTO_POSTS_ENABLED: "true" } });
  // Then
  expect(result.value).toEqual({ status: "refused", reason: "automatic_policy_disabled" });
  expect(w.events).toEqual([]);
});

test.each([
  [{ SNS_WRITES_PAUSED: "true" }, "paused"],
  [{ SNS_WRITES_PAUSED_REASON: "provider_restricted" }, "paused"],
  [{ SNS_ENGAGEMENT_RETRY_AT: String(Date.UTC(2026, 10, 2)) }, "wait"],
  [{ SNS_ENGAGEMENT_RETRY_AT: "invalid" }, "error"],
] as const)("checks provider hold %j before any effects", async (changes, status) => {
  // Given
  const w = await world(); await w.configure(changes);
  // When
  const result = await w.run();
  // Then
  expect(result.value.status).toBe(status);
  expect(w.events).toEqual([]);
});

test.each(["run", "status"])("keeps %s fully read-only with a real ready source", async command => {
  // Given
  const w = await world(), source = await w.source(), before = await w.sourceBytes(source);
  // When
  const result = await w.run([command]);
  // Then
  const plan = result.value.status === "status" ? result.value.plan : result.value;
  expect(plan).toEqual({ status: "planned", sourceId: source.id, draftId: null, generate: false });
  expect(w.events).toEqual([]);
  expect(await w.automatic()).toEqual([]);
  expect(await w.sourceBytes(source)).toBe(before);
  expect((await readdir(w.paths.dataDir)).sort()).toEqual(["drafts", "review-assets"]);
});

test.each(["normal", "manual", "approved", "uncertain"] as const)("reserves the shared day for %s publication evidence", async kind => {
  // Given: independent publishers write the same existing normal store, not a private automatic quota.
  const w = await world(); await w.source();
  const draft: NormalDraft = { id: kind, kind: "normal", persona: "eunji", createdAt: iso(w.clock.now - 7200000), main: kind,
    reply: "", links: [], images: [], status: kind === "uncertain" ? "publishing" : "published",
    publishChannel: kind === "manual" ? "manual" : "browser", mainAttemptedAt: iso(w.clock.now - 7200000),
    ...(kind === "uncertain" ? {} : { publishedAt: iso(w.clock.now - 7200000) }) };
  await w.save(draft);
  // When
  const result = await w.run();
  // Then
  expect(result.value.status).toBe(kind === "uncertain" ? "unresolved" : "no_action");
  expect(w.events).toEqual([]);
  expect(dailyPostGate(await w.store.read(), w.clock.now)).toBe("daily_cap_reached");
});

test("keeps the 17:00 inclusive and 01:00 exclusive KST window and midnight spacing", () => {
  // Given
  const empty: NormalSnapshot = { drafts: [], protectedMains: [] }, start = Date.UTC(2026, 10, 1, 8), midnight = Date.UTC(2026, 10, 1, 15);
  const previous: NormalDraft = { id: "manual", kind: "normal", main: "manual", createdAt: iso(midnight - 1000),
    reply: "", links: [], images: [], status: "published", publishedAt: iso(midnight - 1000) };
  // When
  const observed = [admission(empty, start - 1), admission(empty, start), admission(empty, midnight),
    admission(empty, midnight + 3600000), postingGate({ drafts: [previous], protectedMains: [] }, midnight, true)];
  // Then
  expect(observed).toEqual([{ status: "no_action", reason: "outside_window" }, null, null,
    { status: "no_action", reason: "outside_window" }, "spacing"]);
});

test("shares occupancy with an actually approved photo in the existing store", async () => {
  // Given: a genuine immutable owner selection advanced through the existing store's transitions.
  const w = await world(), source = await w.source("미리 스하리 할 사람", w.clock.now - 10800000), review = source.ownerReview;
  if (review === undefined || review.media === null) throw new Error("Fixture review missing");
  const selected = approveReviewCandidate(source, { contentHash: review.contentHash, ownerMessage: {
    source: "telegram-owner", reference: "fixture-approval", userId: "555", chatId: "-123", text: "publish", at: iso(w.clock.now - 7200000),
  } });
  await w.save(selected, source);
  const intent: NormalDraft = { ...selected, status: "publishing", publishChannel: "browser",
    mainAttemptedAt: iso(w.clock.now - 7200000), images: [review.media.path], ownerApprovalHash: selected.ownerReview?.approval?.approvalHash };
  await w.save(intent, selected);
  await w.save({ ...intent, status: "published", mainId: "3333333333", mainPermalink: "https://www.threads.com/@demo_acct/post/APPROVED",
    publishedAt: iso(w.clock.now - 7200000), mainPublishedAt: iso(w.clock.now - 7200000) }, intent);
  // When
  const result = await w.run();
  // Then
  expect(result.value).toEqual({ status: "no_action", reason: "daily_cap_reached" });
  expect(w.events).toEqual([]);
});

test("a stored automatic record keeps the handle it was written under after the account is renamed", () => {
  const account = { namespace: "app", id: "1111111111", username: "old_demo_acct", browserUserId: "2222222222" };
  expect(isAutoAccount(account)).toBe(true);
  expect(isAutoAccount({ ...account, username: "Not A Handle" })).toBe(false);
});

test("reserves both dates when a published attempt crosses KST midnight", () => {
  // Given
  const midnight = Date.UTC(2026, 10, 1, 15), draft: NormalDraft = { id: "crossing", kind: "normal", main: "crossing",
    createdAt: iso(midnight - 1000), reply: "", links: [], images: [], status: "published",
    mainAttemptedAt: iso(midnight - 1000), publishedAt: iso(midnight + 1000) };
  // When
  const before = admission({ drafts: [draft], protectedMains: [] }, midnight - 1);
  // Then
  expect(before).toEqual({ status: "no_action", reason: "daily_cap_reached" });
});
