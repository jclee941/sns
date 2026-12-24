import { createHash } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createNormalPostStore } from "../../../src/content/normal-posts";
import type { NormalDraft } from "../../../src/content/normal-posts";
import {
  adoptReviewDelivery, beginReviewDelivery, createReviewCandidate, ReviewError, settleReviewDelivery,
} from "../../../src/review/review";
import type {
  OwnerReview, OwnerSelection, ReviewAccount, ReviewDelivery, ReviewRoute, ReviewRuntime,
} from "../../../src/review/review";
import { createTempDir, removeTempDir } from "../shared/temp-dir";

export const ACCOUNT: ReviewAccount = { namespace: "app", id: "1111111111", username: "review_fixture", browserUserId: "2222222222" };
export const OLD_ROUTE: ReviewRoute = { chatId: "-100200", threadId: 3664 };
export const NEW_ROUTE: ReviewRoute = { chatId: "-100400", threadId: 5 };
const OWNER_ID = "555";
export const RUNTIME: ReviewRuntime = { ...NEW_ROUTE, ownerUserIds: [OWNER_ID], account: ACCOUNT };
export const clock = (seconds = 0): string => new Date(Date.UTC(2026, 9, 31, 12) + seconds * 1000).toISOString();
const roots: string[] = [];
export async function cleanup(): Promise<void> {
  await Promise.all(roots.splice(0).map(root => removeTempDir(root)));
}
export function review(draft: NormalDraft): OwnerReview {
  if (draft.ownerReview === undefined) throw new ReviewError("invalid_candidate");
  return draft.ownerReview;
}
export function delivery(draft: NormalDraft): ReviewDelivery {
  const receipt = review(draft).delivery;
  if (receipt === undefined) throw new ReviewError("invalid_delivery");
  return receipt;
}
export function selection(draft: NormalDraft, receipt = delivery(draft)): OwnerSelection {
  const previewMessageId = receipt.messageId;
  if (previewMessageId === undefined) throw new ReviewError("invalid_delivery");
  return {
    contentHash: review(draft).contentHash,
    ownerMessage: {
      source: "telegram-owner", reference: "owner-fixture", text: "selected", at: clock(120), userId: OWNER_ID,
      chatId: receipt.chatId, ...(receipt.threadId === undefined ? {} : { threadId: receipt.threadId }),
      callback: { queryId: "query-fixture", previewMessageId },
    },
  };
}
export async function fixture() {
  const root = await createTempDir("review-route-migration-");
  roots.push(root);
  const path = join(root, "private.png");
  const bytes = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+j0x8AAAAASUVORK5CYII=", "base64");
  await writeFile(path, bytes);
  const draft = createReviewCandidate({
    persona: "eunji", main: "Private photo fixture", account: ACCOUNT, createdAt: clock(), publicMediaRoot: join(root, "media"),
    media: { path, sha256: createHash("sha256").update(bytes).digest("hex"), mimeType: "image/png", referenceSha256: ["f".repeat(64)] },
  });
  const sending = beginReviewDelivery(draft, { ...OLD_ROUTE, attemptId: "primary-fixture", at: clock(10) });
  const settled = settleReviewDelivery(sending, { state: "sent", messageId: 5455, at: clock(11) });
  const original = { ...delivery(settled), providerReceipt: { sender: "fixture-bot", photo: ["fixture-photo"] } };
  const sent: NormalDraft = { ...settled, ownerReview: { ...review(settled), delivery: original } };
  const replacement: ReviewDelivery = {
    ...NEW_ROUTE, attemptId: "independent-fixture", contentHash: review(draft).contentHash,
    state: "sent", startedAt: clock(30), settledAt: clock(31), messageId: 31,
  };
  const third: ReviewDelivery = {
    ...replacement, chatId: "-100600", threadId: 9, attemptId: "third-fixture", messageId: 41, startedAt: clock(50), settledAt: clock(51),
  };
  const store = createNormalPostStore(root, ACCOUNT.id);
  if (!(await store.lock())) throw new ReviewError("invalid_candidate");
  await store.save(draft);
  return {
    root, store, draft, sending, sent, original, replacement, third,
    async offer(): Promise<NormalDraft> {
      await store.save(sending, draft);
      await store.save(sent, sending);
      return sent;
    },
    async load(): Promise<NormalDraft> {
      const [stored] = (await store.read()).drafts;
      if (stored === undefined) throw new ReviewError("invalid_candidate");
      return stored;
    },
  };
}
export async function migratedFixture() {
  const context = await fixture();
  const sent = await context.offer();
  const adopted = adoptReviewDelivery(sent, context.replacement);
  await context.store.save(adopted, sent);
  return { ...context, adopted };
}
