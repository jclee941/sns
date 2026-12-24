import { afterEach, expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import {
  adoptReviewDelivery, beginReviewDelivery, ownerReviewValid, ReviewError, settleReviewDelivery, validateApproval,
} from "../../../src/review/review";
import type { ReviewDelivery, ReviewRoute } from "../../../src/review/review";
import { cleanup, clock, delivery, fixture, migratedFixture, OLD_ROUTE, review, RUNTIME } from "./fixtures";

afterEach(cleanup);

test("adopts a separately sent receipt through the real store without changing the candidate or approving it", async () => {
  // Given an exact photo candidate with a persisted, positively sent primary preview.
  const context = await fixture(), sent = await context.offer();
  // When the verified replacement is adopted and round-tripped through the shared draft store.
  const adopted = adoptReviewDelivery(sent, context.replacement);
  await context.store.save(adopted, sent);
  const reloaded = await context.load();
  // Then the complete old receipt is retained and only the active delivery changes.
  expect(reloaded).toEqual({
    ...sent, ownerReview: { ...review(sent), delivery: context.replacement, deliveryHistory: [context.original] },
  });
  expect(review(sent).deliveryHistory).toBeUndefined();
  expect(validateApproval(reloaded, RUNTIME)).toEqual({ status: "refused", reason: "no_approval" });
});

test("an identical already-applied adoption is idempotent after a disk round-trip", async () => {
  // Given a durably adopted preview.
  const context = await migratedFixture(), previous = await context.load();
  // When the same receipt is adopted again.
  const repeated = adoptReviewDelivery(previous, { ...context.replacement });
  await context.store.save(repeated, previous);
  // Then no new history entry or state transition is manufactured.
  expect(repeated).toBe(previous);
  expect(review(await context.load()).deliveryHistory).toEqual([context.original]);
});

const routeChanges: readonly ReviewRoute[] = [
  { chatId: OLD_ROUTE.chatId, threadId: 5 },
  { chatId: "-100800", threadId: OLD_ROUTE.threadId },
];
test.each(routeChanges)("a distinct chat or topic is a valid new route: %j", async route => {
  // Given a sent preview and a verified replacement whose route differs in one component.
  const context = await fixture(), sent = await context.offer();
  const replacement = { ...context.replacement, ...route };
  // When it is adopted through the real store.
  const adopted = adoptReviewDelivery(sent, replacement);
  await context.store.save(adopted, sent);
  // Then the exact replacement route is active.
  expect(review(await context.load()).delivery).toEqual(replacement);
});

const malformed: readonly (readonly [string, (receipt: ReviewDelivery) => ReviewDelivery])[] = [
  ["sending", receipt => ({ ...receipt, state: "sending" })],
  ["uncertain", receipt => ({ ...receipt, state: "uncertain" })],
  ["rejected", receipt => ({ ...receipt, state: "rejected" })],
  ["different content", receipt => ({ ...receipt, contentHash: "a".repeat(64) })],
  ["malformed hash", receipt => ({ ...receipt, contentHash: "bad-hash" })],
  ["missing settlement", receipt => { const { settledAt: omitted, ...rest } = receipt; return rest; }],
  ["invalid start", receipt => ({ ...receipt, startedAt: "invalid" })],
  ["invalid settlement", receipt => ({ ...receipt, settledAt: "invalid" })],
  ["reversed settlement", receipt => ({ ...receipt, settledAt: clock(29) })],
  ["missing message", receipt => { const { messageId: omitted, ...rest } = receipt; return rest; }],
  ["zero message", receipt => ({ ...receipt, messageId: 0 })],
  ["fractional message", receipt => ({ ...receipt, messageId: 1.5 })],
  ["unsafe message", receipt => ({ ...receipt, messageId: Number.MAX_SAFE_INTEGER + 1 })],
  ["empty room", receipt => ({ ...receipt, chatId: "" })],
  ["invalid topic", receipt => ({ ...receipt, threadId: 0 })],
  ["empty attempt", receipt => ({ ...receipt, attemptId: "" })],
];
test.each(malformed)("refuses a replacement with %s", async (_name, change) => {
  // Given a valid pending, sent preview.
  const context = await fixture(), sent = await context.offer();
  // When a replacement lacks a valid positive receipt for the exact content.
  const invalid = change(context.replacement);
  // Then adoption fails without changing the stored primary delivery.
  expect(() => adoptReviewDelivery(sent, invalid)).toThrow(new ReviewError("invalid_delivery"));
  expect(await context.load()).toEqual(sent);
});

test("same-route replacements and reused receipt identities are conflicting adoptions", async () => {
  // Given a migrated preview with its original receipt retained.
  const context = await migratedFixture();
  const conflicts: readonly ReviewDelivery[] = [
    { ...context.replacement, attemptId: "conflict", messageId: 32 },
    { ...context.replacement, settledAt: clock(32) },
    { ...context.third, attemptId: context.replacement.attemptId },
    { ...context.third, attemptId: context.original.attemptId },
    context.original,
  ];
  // When a conflicting replacement is supplied.
  for (const conflict of conflicts) {
    // Then neither a duplicate route nor historical receipt reuse can replace the active message.
    expect(() => adoptReviewDelivery(context.adopted, conflict)).toThrow(new ReviewError("invalid_delivery"));
  }
  expect(await context.load()).toEqual(context.adopted);
});

const heldStates: readonly ("sending" | "uncertain" | "rejected")[] = ["sending", "uncertain", "rejected"];
test.each(heldStates)("does not clear an existing %s delivery hold", async state => {
  // Given a persisted delivery that is not positively sent.
  const context = await fixture();
  await context.store.save(context.sending, context.draft);
  const held = state === "sending" ? context.sending : settleReviewDelivery(context.sending, { state, at: clock(11) });
  if (held !== context.sending) await context.store.save(held, context.sending);
  const forged = { ...held, ownerReview: { ...review(held), delivery: context.replacement, deliveryHistory: [delivery(held)] } };
  // When an operator or a raw store update tries to adopt over the unresolved/refused effect.
  expect(() => adoptReviewDelivery(held, context.replacement)).toThrow(new ReviewError("invalid_delivery"));
  await expect(context.store.save(forged, held)).rejects.toMatchObject({ reason: "invalid_draft" });
  // Then the real store rejects the attempted hold clearing too.
  expect(ownerReviewValid(forged)).toBe(false);
  expect(await context.load()).toEqual(held);
});

test("an unoffered candidate cannot gain a sent delivery or history through insertion or update", async () => {
  // Given a persisted candidate with no delivery reservation.
  const context = await fixture();
  const forged = {
    ...context.draft, ownerReview: { ...review(context.draft), delivery: context.replacement, deliveryHistory: [context.original] },
  };
  // When adoption or direct storage tries to manufacture an offer.
  expect(() => adoptReviewDelivery(context.draft, context.replacement)).toThrow(new ReviewError("invalid_delivery"));
  await expect(context.store.save(forged, context.draft)).rejects.toMatchObject({ reason: "invalid_draft" });
  // Then the candidate remains unseen and the malformed initial history is rejected.
  await expect(context.store.save(forged)).rejects.toMatchObject({ reason: "invalid_draft" });
  expect(await context.load()).toEqual(context.draft);
});

test("an old sent record with reversed settlement cannot be adopted even if legacy parsing accepts it", async () => {
  // Given an older single-delivery record whose settlement predates its reservation.
  const context = await fixture();
  await context.store.save(context.sending, context.draft);
  const reversed = settleReviewDelivery(context.sending, { state: "sent", messageId: 5455, at: clock(9) });
  await context.store.save(reversed, context.sending);
  // When a verified receipt is offered for migration.
  expect(() => adoptReviewDelivery(reversed, context.replacement)).toThrow(new ReviewError("invalid_delivery"));
  // Then its previous state is retained, not reclassified by migration.
  expect(await context.load()).toEqual(reversed);
});

test("adoption never resets the preview into an offerable delivery attempt", async () => {
  // Given a durably migrated candidate.
  const context = await migratedFixture();
  // When another delivery reservation is attempted.
  expect(() => beginReviewDelivery(context.adopted, { ...OLD_ROUTE, attemptId: "resend", at: clock(90) })).toThrow(ReviewError);
  // Then both actual sent receipts remain present on disk.
  const raw = await readFile(join(context.root, "drafts", context.adopted.id + ".json"), "utf8");
  const persisted: unknown = JSON.parse(raw);
  expect(persisted).toEqual(context.adopted);
});
