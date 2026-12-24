import { afterEach, expect, test } from "bun:test";
import { join } from "node:path";
import { writeFile } from "node:fs/promises";
import {
  adoptReviewDelivery, approveReviewCandidate, ownerReviewValid, rejectReviewCandidate, ReviewError,
  validateApproval, validateReviewAuthorization,
} from "../../../src/review/review";
import type { NormalDraft } from "../../../src/content/normal-posts";
import type { ApprovalRefusal, OwnerSelection, ReviewDelivery, ReviewRuntime } from "../../../src/review/review";
import { ACCOUNT, cleanup, clock, delivery, fixture, migratedFixture, OLD_ROUTE, review, RUNTIME, selection } from "./fixtures";

afterEach(cleanup);

test("successive verified route changes append exactly one complete prior receipt", async () => {
  // Given one durable route migration.
  const context = await migratedFixture();
  // When a later independently sent preview is adopted.
  const adopted = adoptReviewDelivery(context.adopted, context.third);
  await context.store.save(adopted, context.adopted);
  // Then the history remains oldest-first and retains both complete provider receipts.
  const reloaded = await context.load();
  expect(review(reloaded).deliveryHistory).toEqual([context.original, context.replacement]);
  expect(delivery(reloaded)).toEqual(context.third);
});

type HistoryChange = (history: readonly ReviewDelivery[]) => readonly ReviewDelivery[] | undefined;
const changes: readonly (readonly [string, HistoryChange])[] = [
  ["removed", () => undefined],
  ["emptied", () => []],
  ["truncated", history => history.slice(1)],
  ["reordered", history => [...history].reverse()],
  ["rewritten", history => history.map((receipt, index) => index === 0 ? { ...receipt, messageId: 99 } : receipt)],
  ["extended", history => [...history, {
    attemptId: "unrelated", contentHash: history[0]?.contentHash ?? "", state: "sent", chatId: "-100800",
    messageId: 99, startedAt: clock(70), settledAt: clock(71),
  }]],
];
test.each(changes)("history cannot be %s by an unrelated draft edit", async (_name, change) => {
  // Given two legitimate adoptions, so truncation and reordering are independently observable.
  const context = await migratedFixture();
  const current = adoptReviewDelivery(context.adopted, context.third);
  await context.store.save(current, context.adopted);
  const { deliveryHistory: history, ...rest } = review(current);
  if (history === undefined) throw new ReviewError("invalid_delivery");
  const replacement = change(history);
  const altered = {
    ...current, localNote: "unrelated", ownerReview: replacement === undefined ? rest : { ...rest, deliveryHistory: replacement },
  };
  // When an unrelated edit tampers with any existing history entry or its append-only shape.
  await expect(context.store.save(altered, current)).rejects.toMatchObject({ reason: "invalid_draft" });
  // Then storage still exposes the untouched original receipt sequence.
  expect(await context.load()).toEqual(current);
});

test("unrelated edits may retain the history but cannot piggyback on the adoption itself", async () => {
  // Given a sent draft and the exact valid adoption result.
  const context = await fixture(), sent = await context.offer();
  const adopted = adoptReviewDelivery(sent, context.replacement);
  // When unrelated metadata is mixed into the adoption write.
  const piggyback = { ...adopted, localNote: "piggyback" };
  await expect(context.store.save(piggyback, sent)).rejects.toMatchObject({ reason: "invalid_draft" });
  // Then only a separate edit after the exact adoption can succeed without changing history.
  await context.store.save(adopted, sent);
  const annotated = { ...adopted, localNote: "separate" };
  await context.store.save(annotated, adopted);
  expect(review(await context.load()).deliveryHistory).toEqual([context.original]);
});

test("a delivery cannot be overwritten without appending its complete prior receipt", async () => {
  // Given a positively sent primary preview.
  const context = await fixture(), sent = await context.offer();
  const overwrite = { ...sent, ownerReview: { ...review(sent), delivery: context.replacement } };
  // When a caller bypasses the adoption helper and overwrites the delivery in place.
  await expect(context.store.save(overwrite, sent)).rejects.toMatchObject({ reason: "invalid_draft" });
  // Then the previous complete sent receipt remains active.
  expect(await context.load()).toEqual(sent);
});

const evidenceKeys = [
  "publishChannel", "mainAttemptedAt", "ownerApprovalHash", "mainId", "mainPermalink", "mainPublishedAt", "replyId", "publishedAt", "photoReceipt",
];
test.each(evidenceKeys)("a nominal draft with existing %s publication evidence cannot migrate", async key => {
  // Given a nominal draft carrying publication evidence that must not be cleared or inherited.
  const context = await fixture(), sent = await context.offer();
  const attempted: NormalDraft = { ...sent, [key]: clock(90) };
  // When a verified replacement is supplied.
  expect(() => adoptReviewDelivery(attempted, context.replacement)).toThrow(new ReviewError("invalid_delivery"));
  // Then the actual stored candidate has not changed.
  expect(await context.load()).toEqual(sent);
});

const publicationStates: readonly ("publishing" | "partial" | "published")[] = ["publishing", "partial", "published"];
test.each(publicationStates)("a valid %s record cannot migrate", async status => {
  // Given a real, separately approved publication reservation.
  const context = await fixture(), sent = await context.offer();
  const approved = approveReviewCandidate(sent, selection(sent));
  await context.store.save(approved, sent);
  const publishing: NormalDraft = {
    ...approved, status: "publishing", images: [join(context.root, "staged.png")],
    publishChannel: "browser", mainAttemptedAt: clock(150),
  };
  await context.store.save(publishing, approved);
  const current: NormalDraft = { ...publishing, status };
  await context.store.save(current, publishing);
  // When a replacement is offered after publication has begun.
  expect(() => adoptReviewDelivery(current, context.replacement)).toThrow(new ReviewError("invalid_delivery"));
  // Then storage retains the original publication state and owner decision.
  expect(await context.load()).toEqual(current);
});

test("approval cannot be inherited from the displaced preview or forged into an adoption write", async () => {
  // Given a sent primary preview and an otherwise valid new-room adoption.
  const context = await fixture(), sent = await context.offer();
  const adopted = adoptReviewDelivery(sent, context.replacement);
  const oldApproval = review(approveReviewCandidate(sent, selection(sent))).approval;
  const inherited: NormalDraft = { ...adopted, ownerReview: { ...review(adopted), approval: oldApproval } };
  const piggybacked = approveReviewCandidate(adopted, selection(adopted));
  // When old or even separately well-formed new approval is combined with the migration.
  expect(ownerReviewValid(inherited)).toBe(false);
  await expect(context.store.save(inherited, sent)).rejects.toMatchObject({ reason: "invalid_draft" });
  await expect(context.store.save(piggybacked, sent)).rejects.toMatchObject({ reason: "invalid_draft" });
  // Then the migration must first be saved without owner approval.
  await context.store.save(adopted, sent);
  expect(validateApproval(await context.load(), RUNTIME)).toEqual({ status: "refused", reason: "no_approval" });
});

test("owner refusal cannot be grafted from the old route or added while adopting", async () => {
  // Given a pending sent draft and a new verified preview.
  const context = await fixture(), sent = await context.offer();
  const adopted = adoptReviewDelivery(sent, context.replacement);
  const oldChoice = selection(sent), { callback: omitted, ...oldMessage } = oldChoice.ownerMessage;
  const oldRejection = review(rejectReviewCandidate(sent, { ...oldChoice, ownerMessage: oldMessage })).rejection;
  const inherited = { ...adopted, ownerReview: { ...review(adopted), rejection: oldRejection } };
  const piggybacked = rejectReviewCandidate(adopted, selection(adopted));
  // When a rejection is combined with adoption instead of a new independent owner decision.
  await expect(context.store.save(inherited, sent)).rejects.toMatchObject({ reason: "invalid_draft" });
  await expect(context.store.save(piggybacked, sent)).rejects.toMatchObject({ reason: "invalid_draft" });
  // Then the candidate's previous delivery and undecided state remain unchanged.
  expect(await context.load()).toEqual(sent);
});

const oldDecisions: readonly (readonly [string, (draft: NormalDraft, choice: OwnerSelection) => NormalDraft])[] = [
  ["approved", approveReviewCandidate], ["rejected", rejectReviewCandidate],
];
test.each(oldDecisions)("an existing %s decision cannot be erased by adoption", async (_name, decide) => {
  // Given a persisted owner decision bound to the original preview.
  const context = await fixture(), sent = await context.offer(), decided = decide(sent, selection(sent));
  await context.store.save(decided, sent);
  const forged = { ...adoptReviewDelivery(sent, context.replacement), ownerApprovalHash: "forged" };
  // When migration attempts to discard that decision.
  expect(() => adoptReviewDelivery(decided, context.replacement)).toThrow(new ReviewError("invalid_delivery"));
  await expect(context.store.save(forged, decided)).rejects.toMatchObject({ reason: "invalid_draft" });
  // Then the old approval or refusal is retained without any new history.
  expect(await context.load()).toEqual(decided);
});

test("only the exact active preview callback and hash can approve or reject after migration", async () => {
  // Given a durable route migration with two actual message IDs.
  const context = await migratedFixture(), valid = selection(context.adopted);
  const stale: readonly OwnerSelection[] = [
    selection(context.sent),
    { ...valid, contentHash: "a".repeat(64) },
    { ...valid, ownerMessage: { ...valid.ownerMessage, ...OLD_ROUTE } },
    { ...valid, ownerMessage: { ...valid.ownerMessage, callback: { queryId: "stale", previewMessageId: 5455 } } },
  ];
  // When old-room, old-message, or wrong-content evidence is submitted.
  for (const choice of stale) {
    expect(() => approveReviewCandidate(context.adopted, choice)).toThrow(new ReviewError("invalid_selection"));
    expect(() => rejectReviewCandidate(context.adopted, choice)).toThrow(new ReviewError("invalid_selection"));
  }
  // Then migration alone has not granted publication authority.
  expect(validateApproval(await context.load(), RUNTIME)).toEqual({ status: "refused", reason: "no_approval" });
});

test("new approval authorizes only the configured active owner, room, topic and account", async () => {
  // Given a saved migration followed by a separate exact owner decision in the new room.
  const context = await migratedFixture();
  const approved = approveReviewCandidate(context.adopted, selection(context.adopted));
  await context.store.save(approved, context.adopted);
  const stored = await context.load();
  const mismatches: readonly (readonly [ReviewRuntime, ApprovalRefusal])[] = [
    [{ ...RUNTIME, ...OLD_ROUTE }, "route"],
    [{ ...RUNTIME, threadId: 6 }, "route"],
    [{ ...RUNTIME, ownerUserIds: ["666"] }, "owner"],
    [{ ...RUNTIME, account: { ...ACCOUNT, id: "3333333333" } }, "account"],
  ];
  // When publication authority is evaluated against the configured route and identity.
  expect(validateReviewAuthorization(stored, RUNTIME).status).toBe("approved");
  expect(validateApproval(stored, RUNTIME).status).toBe("approved");
  // Then historical delivery routes and unrelated owners/accounts confer no authority.
  for (const [runtime, reason] of mismatches) {
    expect(validateReviewAuthorization(stored, runtime)).toEqual({ status: "refused", reason });
  }
  expect(review(stored).deliveryHistory).toEqual([context.original]);
});

test("existing single-delivery records remain readable and approvable without synthesized history", async () => {
  // Given a persisted legacy-shaped owner-review record with one sent delivery.
  const context = await fixture(), sent = await context.offer();
  // When its existing original-room owner decision is saved normally.
  const approved = approveReviewCandidate(sent, selection(sent));
  await context.store.save(approved, sent);
  // Then the old storage and authorization contract remains supported.
  const stored = await context.load();
  expect(review(stored).deliveryHistory).toBeUndefined();
  expect(validateApproval(stored, { ...RUNTIME, ...OLD_ROUTE }).status).toBe("approved");
});

test("malformed delivery history fails a real disk read closed", async () => {
  // Given a migrated candidate whose stored history is corrupted outside the guarded store.
  const context = await migratedFixture();
  const corrupted = { ...context.adopted, ownerReview: { ...review(context.adopted), deliveryHistory: [{ ...context.original, settledAt: "invalid" }] } };
  await writeFile(join(context.root, "drafts", context.adopted.id + ".json"), JSON.stringify(corrupted));
  // When the real shared store parses the record.
  await expect(context.store.read()).rejects.toMatchObject({ reason: "invalid_draft" });
  // Then the boundary validator rejects the same malformed historical receipt.
  expect(ownerReviewValid(corrupted)).toBe(false);
});

test("a stale competing adoption cannot replace an already-persisted route history", async () => {
  // Given one committed adoption and a competing valid adoption derived from the old sent draft.
  const context = await migratedFixture();
  const stale = adoptReviewDelivery(context.sent, context.third);
  // When a stale writer attempts to save against its former snapshot.
  await expect(context.store.save(stale, context.sent)).rejects.toMatchObject({ reason: "history_conflict" });
  // Then the durable adopted preview and complete old receipt remain unchanged.
  expect(await context.load()).toEqual(context.adopted);
});
