import { expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { createLegacyDraftStore, createNormalPostStore, normalDraft, planNormalPost } from "../../../src/content/normal-posts";
import type { NormalDraft } from "../../../src/content/normal-posts";
import { dailyPostGate } from "../../../src/content/invitation-photo";
import type { PublicationAbsence } from "../../../src/content/publication-absence";
import { createReciprocityStore } from "../../../src/engagement/reciprocity-journal";
import { approveReviewCandidate, beginReviewDelivery, createReviewCandidate, settleReviewDelivery } from "../../../src/review/review";
import { readCoreDrafts, saveCoreDraft } from "../../../src/storage/core-storage";
import { NOW, publication } from "../api-review/fixture";
import { bytes, createCoreFixture } from "./fixture";

const iso = (at: number) => new Date(at).toISOString();
async function first(store: ReturnType<typeof createNormalPostStore>): Promise<NormalDraft> {
  const draft = (await store.read()).drafts[0];
  if (!draft) throw new TypeError("missing normal fixture");
  return draft;
}
const imported = (dataDir: string, value: NormalDraft) => saveCoreDraft(dataDir, {
  filename: `${value.id}.json`, id: value.id, raw: bytes(JSON.stringify(value, null, 1) + "\n"),
}, () => undefined);

test("normal SQLite updates preserve co-resident raw legacy bytes, private extras, and optional absence", async () => {
  using f = createCoreFixture();
  const store = createNormalPostStore(f.dataDir, "123"), previous = await first(store);
  const archive = readFileSync(join(f.dataDir, "drafts/draft-a.json"));
  const next = { ...previous, main: "changed only in the selected store", privateExtra: { references: ["retained"], absent: null } };
  expect(await store.lock()).toBe(true);
  await store.save(next, previous);
  await store.unlock();
  expect(await first(createNormalPostStore(f.dataDir, "123"))).toEqual(next);
  expect(Object.hasOwn(await first(store), "mainAttemptedAt")).toBe(false);
  expect(readCoreDrafts(f.dataDir).find(row => row.filename === "legacy-b.json")?.raw).toEqual(f.drafts[1]?.raw);
  expect(readFileSync(join(f.dataDir, "drafts/draft-a.json"))).toEqual(archive);
  expect((await store.read()).protectedMains).toEqual(["ad or legacy"]);
});

test("unmarked imported publication ambiguity remains byte-identical, protected, and unselectable", async () => {
  using f = createCoreFixture();
  const store = createNormalPostStore(f.dataDir, "123"), source = await first(store);
  const historical = { ...source, id: "quarantined-normal", status: "publishing" as const, main: "protected historical body",
    historicalExtra: { arbitrary: ["unchanged", 1] } };
  imported(f.dataDir, historical);
  const before = readCoreDrafts(f.dataDir).find(row => row.id === historical.id)?.raw;
  const snapshot = await store.read();
  expect(snapshot.drafts.find(draft => draft.id === historical.id)).toEqual(historical);
  expect(snapshot.protectedMains).toEqual(["ad or legacy", historical.main]);
  expect(planNormalPost(snapshot, "eunji")).toEqual({ status: "planned", kind: "normal", draft: null });
  expect(await store.lock()).toBe(true);
  await store.save({ ...source, main: "unrelated changed draft" }, source);
  await store.unlock();
  expect(readCoreDrafts(f.dataDir).find(row => row.id === historical.id)?.raw).toEqual(before);
});

test.each(["changed-previous", "different-id", "duplicate-insert", "missing-update"] as const)(
  "%s fails without replacement and retains the exact unhealthy account ownership", async kind => {
    using f = createCoreFixture();
    const store = createNormalPostStore(f.dataDir, "123"), previous = await first(store);
    const before = readCoreDrafts(f.dataDir);
    expect(await store.lock()).toBe(true);
    let draft = { ...previous, main: "never persisted" }, expected = "history_conflict";
    let basis: NormalDraft | undefined = previous;
    switch (kind) {
      case "changed-previous": basis = { ...previous, main: "stale view" }; break;
      case "different-id": basis = { ...previous, id: "different" }; break;
      case "duplicate-insert": basis = undefined; expected = "io"; break;
      case "missing-update": draft = { ...draft, id: "absent" }; basis = { ...previous, id: "absent" }; expected = "io"; break;
      default: kind satisfies never;
    }
    await expect(store.save(draft, basis)).rejects.toThrow(expected);
    expect(readCoreDrafts(f.dataDir)).toEqual(before);
    await expect(store.unlock()).rejects.toThrow("io");
    expect(existsSync(join(f.dataDir, "reciprocity-123.json.lock"))).toBe(true);
    expect(await createReciprocityStore(f.dataDir, "123").lock()).toBe(false);
    expect(await store.lock()).toBe(false);
  });

test.each([
  { links: [1] }, { imageProvenance: { provider: "flow", model: "unknown" } },
  { photoDispatch: { version: 1, source: "configure-response", postId: "7", permalink: "unbound" } },
  { graphDispatch: { version: 1, source: "graph-container", imageSha256: "invalid", appUserId: "123", attemptedAt: 1 } },
  { photoReceipt: { id: "1", permalink: "unbound", authorId: "123", takenAt: "invalid", imageUrl: "image" } },
  { ownerReview: { version: 1 } }, { status: "scheduled" }, { publicationAbsence: { version: 1 } },
  { autonomousPhoto: { version: 1, policy: "eunji-auto-photo-v1" } },
])("malformed active normal rows fail the unchanged domain validator: %j", async patch => {
  using f = createCoreFixture();
  const store = createNormalPostStore(f.dataDir, "123"), draft = await first(store), malformed = { ...draft, ...patch };
  saveCoreDraft(f.dataDir, { filename: `${draft.id}.json`, id: draft.id, raw: bytes(JSON.stringify(malformed)) }, () => undefined);
  expect(normalDraft(malformed)).toBe(false);
  await expect(store.read()).rejects.toThrow("invalid_draft");
});

test("domain rejection keeps healthy ownership and historical image provenance cannot be erased", async () => {
  using f = createCoreFixture();
  const store = createNormalPostStore(f.dataDir, "123"), source = await first(store);
  const old = { ...source, imageProvenance: { provider: "flow", model: "flow-nano-banana-pro", mode: "text",
    scene: "desk", aspectRatio: "3:4", imageSize: "2K", generatedAt: source.createdAt } } satisfies NormalDraft;
  imported(f.dataDir, old);
  expect(await store.lock()).toBe(true);
  const { imageProvenance: _provenance, ...erased } = old;
  await expect(store.save({ ...old, id: "new-historical" })).rejects.toThrow("invalid_draft");
  await expect(store.save(erased, old)).rejects.toThrow("invalid_draft");
  await expect(store.save({ ...old, createdAt: "invalid" }, old)).rejects.toThrow("invalid_draft");
  await store.save({ ...old, main: "historical metadata preserved" }, old);
  await store.unlock();
  expect((await first(store)).imageProvenance).toEqual(old.imageProvenance);
  expect(existsSync(join(f.dataDir, "reciprocity-123.json.lock"))).toBe(false);
});

test("exact review approval and native reservation transitions survive SQLite reopen without becoming published", async () => {
  using f = createCoreFixture();
  const p = publication("photo");
  if (!p.media) throw new TypeError("photo fixture requires media");
  const store = createNormalPostStore(f.dataDir, "123");
  const candidate = createReviewCandidate({ persona: "eunji", main: p.main, account: { ...p.account, id: "123" },
    media: { ...p.media, path: join(f.dataDir, "review-assets/selected.png") },
    createdAt: iso(NOW - 20_000), publicMediaRoot: join(f.dataDir, "media") });
  const sending = beginReviewDelivery(candidate, { attemptId: "preview", chatId: p.ownerMessage.chatId,
    threadId: p.ownerMessage.threadId, at: p.ownerMessage.at });
  const sent = settleReviewDelivery(sending, { state: "sent", messageId: 17, at: p.ownerMessage.at });
  if (!sent.ownerReview) throw new TypeError("review fixture missing");
  const approved = approveReviewCandidate(sent, { contentHash: sent.ownerReview.contentHash, ownerMessage: p.ownerMessage });
  const reserved: NormalDraft = { ...approved, status: "scheduling", publishChannel: "native-schedule", images: ["private-stage.png"],
    ownerApprovalHash: approved.ownerReview?.approval?.approvalHash, nativeSchedule: { version: 1, publishAt: NOW + 3_600_000, attemptedAt: NOW } };
  const receipt: NormalDraft = { ...reserved, nativeSchedule: { ...reserved.nativeSchedule, version: 1,
    publishAt: NOW + 3_600_000, attemptedAt: NOW, receipt: { draftId: "private-draft", itemId: "item",
      uploadId: "777", imageSha256: p.media.sha256, authorId: p.account.browserUserId, attemptedAt: NOW } } };
  const attempted: NormalDraft = { ...receipt, nativeSchedule: { ...receipt.nativeSchedule, version: 1,
    publishAt: NOW + 3_600_000, attemptedAt: NOW, scheduleAttemptedAt: NOW + 1000 } };
  const scheduled: NormalDraft = { ...attempted, status: "scheduled", nativeSchedule: { ...attempted.nativeSchedule,
    version: 1, publishAt: NOW + 3_600_000, attemptedAt: NOW, verifiedAt: NOW + 2000 } };
  expect(await store.lock()).toBe(true);
  let previous: NormalDraft | undefined;
  for (const next of [candidate, sending, sent, approved, reserved, receipt, attempted, scheduled]) {
    await store.save(next, previous); previous = next;
  }
  await expect(store.save({ ...approved, ownerReview: undefined }, scheduled)).rejects.toThrow("invalid_draft");
  await expect(store.save({ ...scheduled, status: "draft", nativeSchedule: undefined }, scheduled)).rejects.toThrow("invalid_draft");
  await store.unlock();
  const snapshot = await createNormalPostStore(f.dataDir, "123").read(), stored = snapshot.drafts.find(draft => draft.id === candidate.id);
  expect(stored).toEqual(scheduled);
  expect(stored?.ownerReview).toEqual(approved.ownerReview);
  expect(stored?.mainId).toBeUndefined();
  expect(stored?.publishedAt).toBeUndefined();
  expect(dailyPostGate(snapshot, NOW + 3_600_000)).toBe("daily_cap_reached");
});

test("an exact absence settlement remains irreversible and retains its attempted KST day admission", async () => {
  using f = createCoreFixture();
  const store = createNormalPostStore(f.dataDir, "123"), source = await first(store);
  const reserved: NormalDraft = { ...source, publishChannel: "web-api", status: "publishing", mainAttemptedAt: iso(NOW) };
  const absence: PublicationAbsence = { version: 1, decision: { source: "telegram-owner", userId: "30003", text: "settle", at: iso(NOW + 1000) },
    evidence: { checkedAt: iso(NOW + 1000), source: "threads-graph-own-posts", windowStart: iso(NOW - 1000), windowEnd: iso(NOW + 1000),
      scanned: 1, exactMatches: 0, permalink: "https://www.threads.com/@fixture/post/Absent",
      publicPage: { status: 404, hasPostText: false }, dispatchedPost: { id: "777", found: false } } };
  expect(await store.lock()).toBe(true);
  await store.save(reserved, source);
  const settled = { ...reserved, publicationAbsence: absence };
  await store.save(settled, reserved);
  await expect(store.save(reserved, settled)).rejects.toThrow("invalid_draft");
  await expect(store.save({ ...settled, main: "altered settlement" }, reserved)).rejects.toThrow("invalid_draft");
  await store.unlock();
  const snapshot = await store.read();
  expect(snapshot.drafts).toEqual([settled]);
  expect(planNormalPost(snapshot, "eunji")).toEqual({ status: "planned", kind: "normal", draft: null });
  expect(dailyPostGate(snapshot, NOW)).toBe("daily_cap_reached");
  expect(dailyPostGate(snapshot, NOW + 86_400_000)).toBeNull();
});

test("real cross-process SQL contention poisons draft ownership without releasing the shared directory lock", async () => {
  using f = createCoreFixture();
  const messages: unknown[] = [], pending: ((message: unknown) => void)[] = [];
  const child = Bun.spawn([process.execPath, join(import.meta.dir, "fixture.ts"), "hold", f.path], {
    env: { ...process.env, SNS_ENV_PATH: undefined, SNS_DATA_DIR: undefined }, stdin: "ignore", stdout: "pipe", stderr: "pipe",
    ipc(message) { const consume = pending.shift(); if (consume) consume(message); else messages.push(message); },
  });
  const next = () => messages.length ? Promise.resolve(messages.shift()) : new Promise<unknown>(resolve => pending.push(resolve));
  try {
    expect(await next()).toEqual({ event: "locked" });
    const store = createNormalPostStore(f.dataDir, "123"), before = await first(store);
    expect(await store.lock()).toBe(true);
    expect(await createLegacyDraftStore(f.dataDir, "123").lock()).toBe(false);
    await expect(store.save({ ...before, main: "blocked write" }, before)).rejects.toThrow("io");
    child.send("release");
    expect(await next()).toEqual({ event: "released" });
    expect(await child.exited).toBe(0);
    expect(await first(store)).toEqual(before);
    await expect(store.unlock()).rejects.toThrow("io");
    expect(existsSync(join(f.dataDir, "reciprocity-123.json.lock"))).toBe(true);
    expect(await createReciprocityStore(f.dataDir, "123", { accountNamespace: "browser" }).lock()).toBe(false);
  } finally { child.kill(); await child.exited; }
});
