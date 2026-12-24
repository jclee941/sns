import { afterEach, expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { createNormalPostStore } from "../../../src/content/normal-posts";
import type { NormalDraft } from "../../../src/content/normal-posts";
import { runPublicationAbsence } from "../../../src/content/publication-absence-cli";
import type { AbsencePorts } from "../../../src/content/publication-absence-cli";
import { dailyPostGate } from "../../../src/content/invitation-photo";
import { dealGenerationGate } from "../../../src/content/deal-publication-policy";
import { dealRequests, requestOwnerDeal } from "../../../src/review/deal-requests";
import { ACCOUNT, NOW, batch } from "../deals/fixture";
import { createTempDir, removeTempDir } from "../shared/temp-dir";

const ID = "review-eunji-2026-11-15-deleted00001", MEDIA = "90000000000000002", ATTEMPT = NOW - 3 * 3_600_000;
const runtime = { account: ACCOUNT, ownerUserIds: ["555"], chatId: "-123", threadId: 5, cardThreadId: 42 };
const roots: string[] = [];
afterEach(async () => { await Promise.all(roots.splice(0).map(root => removeTempDir(root))); });

const published = (extra: Partial<NormalDraft> = {}): NormalDraft => ({ id: ID, createdAt: new Date(ATTEMPT - 60_000).toISOString(), kind: "normal",
  persona: "eunji", normalTheme: "coupang-deal", main: "삭제된 특가", reply: "", links: [], images: [], status: "published",
  publishChannel: "graph", mainAttemptedAt: new Date(ATTEMPT).toISOString(), publishedAt: new Date(ATTEMPT + 30_000).toISOString(), mainId: MEDIA,
  dealCandidate: { batchId: batch().batchId, observedAt: batch().observedAt, products: batch().products, requestId: "deal-auto-2026-11-15" },
  graphDispatch: { version: 1, source: "graph-container", imageSha256: "a".repeat(64), appUserId: ACCOUNT.id, attemptedAt: ATTEMPT,
    containerId: "7000000002", mediaId: MEDIA }, ...extra });

async function world(lookup: "found" | "not_found" | "unavailable" = "not_found", draft: NormalDraft = published()) {
  const dir = await createTempDir("sns-owner-deleted-");
  roots.push(dir);
  const store = createNormalPostStore(dir, ACCOUNT.id), lookups: string[] = [];
  if (!(await store.lock())) throw new TypeError("Unexpected fixture lock");
  try { await store.save(draft); } finally { await store.unlock(); }
  const ports: AbsencePorts = { dataDir: dir, now: () => NOW,
    environment: async () => ({ THREADS_USER_ID: ACCOUNT.id, SNS_REVIEW_OWNER_ID: "555,1001" }),
    ownPosts: async () => { throw new Error("record-deleted never scans own posts"); },
    graphObject: async (_env, id) => { lookups.push(id); return lookup; },
    publicPage: async () => { throw new Error("record-deleted never reads the public page"); } };
  return { dir, store, ports, lookups, draft, file: join(dir, "drafts", `${draft.id}.json`) };
}
const args = (...extra: string[]) => ["record-deleted", "--draft", ID, "--owner-user", "555", "--owner-text", "오늘 다시 올려야지 ..",
  "--owner-at", new Date(NOW - 60_000).toISOString(), ...extra];

test("a Graph-verified owner deletion releases today's deal cap for a new owner request and publication, and nothing else", async () => {
  // Given: today's three published deals (cap=3), the done automatic request, and two/three cards already attempted today.
  const w = await world(), queue = dealRequests(w.dir, runtime), before = await readFile(w.file, "utf8");
  await queue.save([{ id: "deal-auto-2026-11-15", at: new Date(ATTEMPT - 120_000).toISOString(), status: "done", reason: null }]);
  if (!(await w.store.lock())) throw new TypeError("Unexpected lock");
  try {
    for (const n of [1, 2]) await w.store.save(published({ id: `review-eunji-2026-11-15-extra000000${n}`, mainId: `180000000000001${n}`,
      dealCandidate: { ...w.draft.dealCandidate!, requestId: `deal-auto-2026-11-15-s${n}` } }));
  } finally { await w.store.unlock(); }
  const next = { ...w.draft, id: "next-deal", status: "draft" as const };
  const cards = [1, 2, 3].map(n => ({ ...w.draft, id: `card-${n}`, normalTheme: "card-news", dealCandidate: undefined, graphDispatch: undefined,
    mainAttemptedAt: new Date(NOW - n * 60_000).toISOString() }));
  expect(await requestOwnerDeal(queue, w.store, NOW)).toEqual({ status: "refused", reason: "daily_cap_reached" });
  // When: the owner plans (Graph read, no write), then executes.
  const planned = await runPublicationAbsence(args(), w.ports);
  expect(await readFile(w.file, "utf8")).toBe(before);
  const recorded = await runPublicationAbsence(args("--execute"), w.ports);
  // Then: one exact record on its own media ID, every other field unchanged.
  expect(planned).toMatchObject({ code: 0, value: { status: "planned", ownerDeleted: { mediaId: MEDIA, ownerUserId: "555" } } });
  expect(recorded).toMatchObject({ code: 0, value: { status: "recorded" } });
  expect(w.lookups).toEqual([MEDIA, MEDIA]);
  const snapshot = await w.store.read(), stored = snapshot.drafts.find(item => item.id === ID)!;
  const { ownerDeleted, ...rest } = stored;
  expect(ownerDeleted).toEqual({ version: 1, at: new Date(NOW - 60_000).toISOString(), ownerUserId: "555", ownerText: "오늘 다시 올려야지 ..",
    verifiedAt: new Date(NOW).toISOString(), mediaId: MEDIA });
  expect(rest).toEqual(w.draft);
  // The deal cap and generation gate release; the card quota and other originals are unchanged.
  expect(dailyPostGate(snapshot, NOW, { draft: next, candidates: 1 })).toBeNull();
  expect(dealGenerationGate(snapshot, NOW, await queue.read())).toBeNull();
  const withCards = { ...snapshot, drafts: [...snapshot.drafts, ...cards] };
  expect(dailyPostGate(withCards, NOW, { draft: cards[0]!, candidates: 3 })).toBe("daily_cap_reached");
  expect(dailyPostGate({ ...snapshot, drafts: [...snapshot.drafts, ...cards.slice(0, 2)] }, NOW, { draft: cards[0]!, candidates: 3 })).toBeNull();
  expect(dailyPostGate(snapshot, NOW)).toBeNull();
  expect(await requestOwnerDeal(queue, w.store, NOW)).toEqual({ status: "requested", requestId: "deal-owner-2026-11-15-1" });
  // Repeating the identical decision is a no-op without another Graph read; a different decision is refused.
  expect(await runPublicationAbsence(args("--execute"), w.ports)).toMatchObject({ code: 0, value: { status: "already_recorded" } });
  expect(w.lookups).toHaveLength(2);
  expect(await runPublicationAbsence(["record-deleted", "--draft", ID, "--owner-user", "555", "--owner-text", "다른 말",
    "--owner-at", new Date(NOW).toISOString(), "--execute"], w.ports)).toEqual({ code: 1, value: { status: "refused", reason: "already_recorded" } });
});

test("the store never lets the record change, disappear or appear on anything but a published deal's own media ID", async () => {
  const w = await world();
  await runPublicationAbsence(args("--execute"), w.ports);
  const stored = (await w.store.read()).drafts.find(item => item.id === ID)!;
  const { ownerDeleted: record, ...removed } = stored;
  if (!(await w.store.lock())) throw new TypeError("Unexpected lock");
  try {
    await expect(w.store.save(removed as NormalDraft, stored)).rejects.toThrow();
    await expect(w.store.save({ ...stored, ownerDeleted: { ...record!, ownerText: "변경" } }, stored)).rejects.toThrow();
  } finally { await w.store.unlock(); }
  const other = await world("not_found", published({ id: "other-deal" }));
  const fresh = (await other.store.read()).drafts[0]!;
  if (!(await other.store.lock())) throw new TypeError("Unexpected lock");
  try {
    await expect(other.store.save({ ...fresh, ownerDeleted: { ...record!, mediaId: "123" } }, fresh)).rejects.toThrow();
  } finally { await other.store.unlock(); }
});

test.each([
  ["Graph still finds the post", "found", published(), "555", "public_match"],
  ["Graph is unavailable", "unavailable", published(), "555", "graph_unavailable"],
  ["the requester is not a listed owner", "not_found", published(), "999", "owner"],
  ["the draft is an unpublished deal", "not_found", published({ status: "publishing", publishedAt: undefined }), "555", "not_published_deal"],
  ["the draft is a published card", "not_found", published({ normalTheme: "card-news", dealCandidate: undefined }), "555", "not_published_deal"],
] as const)("%s refuses and writes nothing", async (_label, lookup, draft, owner, reason) => {
  const w = await world(lookup, draft), before = await readFile(w.file, "utf8");
  const command = ["record-deleted", "--draft", ID, "--owner-user", owner, "--owner-text", "삭제했어", "--owner-at", new Date(NOW).toISOString(), "--execute"];
  expect(await runPublicationAbsence(command, w.ports)).toEqual({ code: 1, value: { status: "refused", reason } });
  expect(await readFile(w.file, "utf8")).toBe(before);
  if (reason !== "public_match" && reason !== "graph_unavailable") expect(w.lookups).toEqual([]);
});
