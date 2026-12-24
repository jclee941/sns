import { afterEach, expect, test } from "bun:test";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createLegacyDraftStore, createNormalPostStore, duplicatesKnownText, planNormalPost } from "../../../src/content/normal-posts";
import type { NormalDraft } from "../../../src/content/normal-posts";
import { AUTO_PHOTO_POLICY, contentSha256, sourceAlreadyUsed } from "../../../src/content/autonomous-photo-state";
import { dailyPostGate, INVITE_PHOTO_STYLE, INVITE_THEME } from "../../../src/content/invitation-photo";
import { approveReviewCandidate, beginReviewDelivery, createReviewCandidate, settleReviewDelivery } from "../../../src/review/review";
import { nativeScheduleValid } from "../../../src/review/native-schedule-state";
import { createTempDir, removeTempDir } from "../shared/temp-dir";

const NOW = Date.parse("2026-11-15T09:00:00Z"), DAY = 86_400_000;
const iso = (at: number) => new Date(at).toISOString();
const ACCOUNT = { namespace: "app", id: "111", username: "demo_acct", browserUserId: "222" } as const;
const roots: string[] = [];
afterEach(async () => { await Promise.all(roots.splice(0).map(root => removeTempDir(root))); });

test("retired workflow records read unchanged and retain quarantine, source consumption and daily reservations", async () => {
  const root = await createTempDir("sns-historical-drafts-"); roots.push(root);
  const directory = join(root, "drafts");
  await mkdir(directory);
  const media = { path: join(root, "review-assets", "historical.png"), sha256: "a".repeat(64),
    mimeType: "image/png" as const, referenceSha256: [] };
  const photo = { ...createReviewCandidate({ persona: "eunji", account: ACCOUNT, main: "Historical photo invitation",
    media, createdAt: iso(NOW - DAY), normalTheme: INVITE_THEME, publicMediaRoot: join(root, "media") }),
    normalStyle: INVITE_PHOTO_STYLE, imageProvenance: {
      provider: "flow", model: "flow-nano-banana-pro", mode: "text", scene: "desk",
      aspectRatio: "3:4", imageSize: "2K", generatedAt: iso(NOW - DAY),
    } as const };
  const sending = beginReviewDelivery(photo, { attemptId: "historical-preview", chatId: "-123", at: iso(NOW - DAY) });
  const sent = settleReviewDelivery(sending, { state: "sent", messageId: 1, at: iso(NOW - DAY) });
  if (!sent.ownerReview) throw new Error("Missing historical review");
  const approved = approveReviewCandidate(sent, { contentHash: sent.ownerReview.contentHash,
    ownerMessage: { source: "telegram-owner", reference: "historical-owner", text: "publish", at: iso(NOW - DAY),
      userId: "555", chatId: "-123" } });
  const native: NormalDraft = { ...approved, status: "scheduled", publishChannel: "native-schedule", images: [media.path],
    ownerApprovalHash: approved.ownerReview?.approval?.approvalHash,
    nativeSchedule: { version: 1, publishAt: NOW + DAY, attemptedAt: NOW - DAY,
      scheduleAttemptedAt: NOW - DAY + 1000, verifiedAt: NOW - DAY + 2000,
      receipt: { draftId: "historical-provider-draft", itemId: "historical-item", uploadId: "1234567890123",
        imageSha256: media.sha256, authorId: ACCOUNT.browserUserId, attemptedAt: NOW - DAY } } };
  const base: NormalDraft = { id: "legacy-normal", createdAt: iso(NOW - DAY), persona: "eunji", kind: "normal",
    main: "Historical ordinary post", reply: "", links: [], images: [], status: "draft" };
  const automatic: NormalDraft = { ...base, id: "autonomous-photo-historical", main: photo.main, normalStyle: INVITE_PHOTO_STYLE,
    normalTheme: INVITE_THEME, status: "publishing", publishChannel: "browser", mainAttemptedAt: iso(NOW),
    images: [media.path], autonomousPhoto: { version: 1, policy: AUTO_PHOTO_POLICY, account: ACCOUNT, media,
      source: { kind: "private-review", reviewId: photo.id, contentHash: sent.ownerReview.contentHash, draftSha256: "b".repeat(64) },
      contentSha256: contentSha256({ main: photo.main, account: ACCOUNT, media }) } };
  const quarantined: NormalDraft = { ...base, id: "legacy-quarantined", main: "Ambiguous historical main", status: "publishing" };
  const legacyPhoto: NormalDraft = { ...base, id: "legacy-photo-dispatch", normalStyle: INVITE_PHOTO_STYLE, normalTheme: INVITE_THEME,
    main: "Historical dispatched photo", status: "published", publishChannel: "browser",
    mainAttemptedAt: iso(NOW - 2 * DAY), publishedAt: iso(NOW - 2 * DAY),
    photoDispatch: { postId: "333", permalink: "https://www.threads.com/@demo_acct/post/History" } };
  const ad = { ...base, id: "legacy-ad", kind: "ad" as const, main: "Historical advertisement", note: "Stored note", productId: "123",
    links: ["https://link.coupang.com/historical"], status: "published", publishedAt: iso(NOW - DAY) };
  const records = [native, automatic, base, quarantined, legacyPhoto, ad];
  const bytes = new Map(records.map(record => [record.id, JSON.stringify(record, null, 2) + "\n"]));
  for (const [id, raw] of bytes) await writeFile(join(directory, `${id}.json`), raw);
  const store = createNormalPostStore(root, ACCOUNT.id), snapshot = await store.read();
  expect(snapshot.drafts).toEqual(records.filter((record): record is NormalDraft => record.kind === "normal").toSorted((a, b) => a.id.localeCompare(b.id)));
  expect<readonly unknown[]>(await createLegacyDraftStore(root).read()).toEqual(records.toSorted((a, b) => a.id.localeCompare(b.id)));
  expect(nativeScheduleValid(native)).toBe(true);
  expect(sourceAlreadyUsed(snapshot, photo.id)).toBe(true);
  expect(dailyPostGate(snapshot, NOW)).toBe("daily_cap_reached");
  expect(dailyPostGate({ ...snapshot, drafts: [native] }, NOW + DAY)).toBe("daily_cap_reached");
  expect(duplicatesKnownText(snapshot, ad.main)).toBe(true);
  expect(duplicatesKnownText(snapshot, quarantined.main)).toBe(true);
  expect(planNormalPost(snapshot, "eunji")).toEqual({ status: "unresolved", draftId: automatic.id });
  const settled = { ...snapshot, drafts: snapshot.drafts.filter(draft => draft.id !== automatic.id) };
  expect(planNormalPost(settled, "eunji")).toEqual({ status: "planned", kind: "normal", draft: null });
  expect(await store.read()).toEqual(snapshot);
  for (const [id, raw] of bytes) expect(await readFile(join(directory, `${id}.json`), "utf8")).toBe(raw);
});
