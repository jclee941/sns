import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createNormalPostStore } from "../../../src/content/normal-posts";
import type { NormalDraft } from "../../../src/content/normal-posts";
import { ACTIVE_INVITE_SCENES, INVITE_PHOTO_STYLE, INVITE_THEME } from "../../../src/content/invitation-photo";
import { runInvitationPhoto } from "../../../src/content/invitation-photo-cli";
import { AUTO_PHOTO_POLICY, contentSha256, fingerprint, sha256 } from "../../../src/content/autonomous-photo-state";
import type { AutoDraft } from "../../../src/content/autonomous-photo-state";
import { beginReviewDelivery, createReviewCandidate, settleReviewDelivery } from "../../../src/review/review";
import type { ReviewRoute } from "../../../src/review/review-types";
import { createTempDir, removeTempDir } from "../shared/temp-dir";

const NOW = Date.parse("2026-11-03T08:30:00Z"), DAY = 86_400_000;
const ACCOUNT = { namespace: "app", id: "111", username: "demo_acct", browserUserId: "222" } as const;
const CURRENT: ReviewRoute = { chatId: "-123", threadId: 5 }, RETIRED: ReviewRoute = { chatId: "-999", threadId: 3664 };
const AMBIENT = ["SNS_OPERATION_MODE", "SNS_WRITES_PAUSED", "SNS_WRITES_PAUSED_REASON", "SNS_ENGAGEMENT_RETRY_AT", "SNS_WEB_RETRY_AT"];
const saved = { ...process.env }, roots: string[] = [];
beforeEach(() => { for (const key of AMBIENT) delete process.env[key]; });
afterEach(async () => {
  process.env = { ...saved };
  await Promise.all(roots.splice(0).map(root => removeTempDir(root)));
});

async function world() {
  const root = await createTempDir("sns-invite-backlog-");
  roots.push(root);
  const imagePath = join(root, "photo.png");
  const bytes = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aL1sAAAAASUVORK5CYII=", "base64");
  await writeFile(imagePath, bytes);
  const media = { path: imagePath, sha256: sha256(bytes), mimeType: "image/png" as const, referenceSha256: [] };
  const store = createNormalPostStore(root, ACCOUNT.id);
  const save = async (next: NormalDraft, previous?: NormalDraft) => {
    if (!(await store.lock())) throw new TypeError("Unexpected fixture lock");
    try { await store.save(next, previous); } finally { await store.unlock(); }
  };
  let offers = 0;
  const offer = async (route: ReviewRoute, inviteScene: string = ACTIVE_INVITE_SCENES[0].id, text?: string): Promise<NormalDraft> => {
    const index = ++offers, createdAt = new Date(NOW - (4 - index) * DAY).toISOString();
    const candidate = { ...createReviewCandidate({ persona: "eunji", main: text ?? `스하리 해주면 반하리 갈게 ${index}`, account: ACCOUNT, media, createdAt,
      publicMediaRoot: join(root, "media"), normalTheme: INVITE_THEME }), normalStyle: INVITE_PHOTO_STYLE, inviteScene };
    const sending = beginReviewDelivery(candidate, { attemptId: `fixture-${index}`, ...route, at: createdAt });
    const sent = settleReviewDelivery(sending, { state: "sent", messageId: 40 + index, at: createdAt });
    await save(candidate);
    await save(sending, candidate);
    await save(sent, sending);
    return sent;
  };
  const unused = async (): Promise<never> => { throw new TypeError("Planning must not contact any service"); };
  const plan = (...extra: string[]) => runInvitationPhoto(["run", ...extra], {
    dataDir: root, now: () => NOW, attemptId: () => "unused", render: unused, caption: unused, telegramEnvironment: unused,
    transport: { timeoutMs: 1000, fetch: unused },
    environment: async () => ({ SNS_PERSONA: "eunji", THREADS_USERNAME: ACCOUNT.username, THREADS_USER_ID: ACCOUNT.id,
      SNS_BROWSER_ACCOUNT_ID: ACCOUNT.browserUserId, SNS_REVIEW_OWNER_ID: "555", SNS_REVIEW_CHAT_ID: CURRENT.chatId,
      SNS_REVIEW_THREAD_ID: String(CURRENT.threadId) }),
  });
  return { root, imagePath, media, save, offer, plan };
}

test("a candidate whose photo a publication already consumed no longer holds one of the two generation slots", async () => {
  // Given: two offered photo invitations, the first already consumed by a published automatic derivative.
  const w = await world(), consumed = await w.offer(CURRENT);
  await w.offer(CURRENT);
  if (consumed.ownerReview === undefined) throw new TypeError("Missing fixture review");
  const derivative: AutoDraft = {
    id: "autonomous-photo-fixture", createdAt: new Date(NOW - DAY).toISOString(), persona: "eunji", kind: "normal",
    normalStyle: INVITE_PHOTO_STYLE, normalTheme: INVITE_THEME, main: consumed.main, reply: "", links: [], images: [w.imagePath],
    autonomousPhoto: { version: 1, policy: AUTO_PHOTO_POLICY, account: ACCOUNT, media: w.media,
      source: { kind: "private-review", reviewId: consumed.id, contentHash: consumed.ownerReview.contentHash, draftSha256: fingerprint(consumed) },
      contentSha256: contentSha256({ main: consumed.main, account: ACCOUNT, media: w.media }) },
    status: "published", publishChannel: "browser", mainAttemptedAt: new Date(NOW - DAY).toISOString(),
    publishedAt: new Date(NOW - DAY).toISOString(), mainId: "9001", mainPermalink: "https://www.threads.com/@demo_acct/post/AutomaticFixture",
  };
  await w.save(derivative);

  // When: the generator plans its next run.
  const result = await w.plan();

  // Then: only the still-publishable candidate counts, so a new candidate may be generated.
  expect(result).toMatchObject({ code: 0, value: { status: "planned", backlog: { open: 1, limit: 2 } } });
});

test("a preview from a scene that is no longer active holds no slot, while current-scene previews still fill both", async () => {
  // Given: an undecided preview of a retired photo style and one of the current style, both in the current room.
  const w = await world();
  await w.offer(CURRENT, "sleeve-lap");
  await w.offer(CURRENT);

  // When: the generator plans, before and after a second current-style preview is offered.
  const before = await w.plan();
  await w.offer(CURRENT);
  const after = await w.plan();

  // Then: the retired-style preview never counts, and the two current-style previews fill the backlog.
  expect(before).toMatchObject({ code: 0, value: { status: "planned", backlog: { open: 1, limit: 2 } } });
  expect(after).toEqual({ code: 0, value: { status: "no_action", reason: "backlog_full", backlog: { open: 2, limit: 2 } } });
});

test("a candidate offered in a review room the runtime no longer uses holds no slot, while current-room candidates fill both", async () => {
  // Given: an undecided candidate left in a previous review room and one offered in the current room.
  const w = await world();
  await w.offer(RETIRED);
  await w.offer(CURRENT);

  // When: the generator plans, before and after a second current-room candidate is offered.
  const before = await w.plan();
  await w.offer(CURRENT);
  const after = await w.plan();

  // Then: the previous-room candidate never counts, and the two current-room candidates fill the backlog.
  expect(before).toMatchObject({ code: 0, value: { status: "planned", backlog: { open: 1, limit: 2 } } });
  expect(after).toEqual({ code: 0, value: { status: "no_action", reason: "backlog_full", backlog: { open: 2, limit: 2 } } });
});

test("an operator may plan each exact active scene; retired and unknown scenes are refused before the store is read", async () => {
  // Given: an empty store.
  const w = await world();
  // When / Then: every explicit active selection is honored, including choices other than the default.
  expect(ACTIVE_INVITE_SCENES.length).toBeGreaterThan(1);
  expect(await w.plan()).toMatchObject({ code: 0, value: { status: "planned", scene: ACTIVE_INVITE_SCENES[0].id } });
  for (const scene of ACTIVE_INVITE_SCENES) {
    expect(await w.plan("--scene", scene.id)).toMatchObject({ code: 0, value: { status: "planned", scene: scene.id } });
  }

  // A corrupt draft makes a real store read fail; invalid scene arguments must be rejected first.
  await mkdir(join(w.root, "drafts"));
  await writeFile(join(w.root, "drafts", "corrupt.json"), "{");
  expect(await w.plan("--scene", ACTIVE_INVITE_SCENES[0].id)).toEqual({ code: 1, value: { status: "error", reason: "invalid_draft" } });
  for (const scene of ["pov-riverside-bench-skirt", "casual-riverside-bench-skirt", "unknown-scene"]) {
    expect(await w.plan("--scene", scene)).toEqual({ code: 1, value: { status: "error", reason: "invalid_arguments" } });
  }
});

test("a preview whose caption breaks the current text rules stays decidable but holds no slot", async () => {
  // Given: one preview written under older rules (a weekend line) and one valid preview, both in the current room.
  const w = await world();
  await w.offer(CURRENT, ACTIVE_INVITE_SCENES[0].id, "주말에 놀러 가는 중 스하리 해주면 반하리 갈게");
  await w.offer(CURRENT);
  // When / Then: only the valid preview counts toward the two-slot limit.
  expect(await w.plan()).toMatchObject({ code: 0, value: { status: "planned", backlog: { open: 1, limit: 2 } } });
});
