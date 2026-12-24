import { afterEach, expect, test } from "bun:test";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createNormalPostStore } from "../../../src/content/normal-posts";
import { INVITE_PHOTO_STYLE, INVITE_THEME } from "../../../src/content/invitation-photo";
import { AUTO_PHOTO_POLICY, contentSha256, fingerprint, sha256, sourceAlreadyUsed } from "../../../src/content/autonomous-photo-state";
import type { AutoDraft, AutoPhotoMetadata } from "../../../src/content/autonomous-photo-state";
import { approveReviewCandidate, beginReviewDelivery, createReviewCandidate, settleReviewDelivery } from "../../../src/review/review";
import type { NormalDraft } from "../../../src/content/normal-posts";
import { executeApproved, planApproved, REVIEW_RUNTIME_PATHS } from "../../../src/review/review-publish";
import type { PublishPorts } from "../../../src/review/review-publish";
import { runApprovedNext } from "../../../src/review/approved-next-cli";
import { createTempDir, removeTempDir } from "../shared/temp-dir";

const NOW = Date.parse("2026-11-01T09:00:00Z"), DAY = 86_400_000;
const ACCOUNT = { namespace: "app", id: "111", username: "demo_acct", browserUserId: "222" } as const;
const roots: string[] = [];
afterEach(async () => { await Promise.all(roots.splice(0).map(root => removeTempDir(root))); });

async function world() {
  const root = await createTempDir("sns-auto-approved-");
  roots.push(root);
  const imagePath = join(root, "photo.png");
  const bytes = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aL1sAAAAASUVORK5CYII=", "base64");
  await writeFile(imagePath, bytes);
  const media = { path: imagePath, sha256: sha256(bytes), mimeType: "image/png" as const, referenceSha256: [] };
  const store = createNormalPostStore(root, ACCOUNT.id);
  let preview = 40, reads = 0;
  async function candidate(main: string, at: number): Promise<NormalDraft> {
    const createdAt = new Date(at).toISOString();
    const candidate = { ...createReviewCandidate({ persona: "eunji", main, account: ACCOUNT, media,
      createdAt, publicMediaRoot: join(root, "media"), normalTheme: INVITE_THEME }), normalStyle: INVITE_PHOTO_STYLE };
    const sending = beginReviewDelivery(candidate, { attemptId: `fixture-${++preview}`, chatId: "-123", at: createdAt });
    const sent = settleReviewDelivery(sending, { state: "sent", messageId: preview, at: createdAt });
    if (!await store.lock()) throw new TypeError("Unexpected fixture lock");
    try { await store.save(candidate); await store.save(sending, candidate); await store.save(sent, sending); } finally { await store.unlock(); }
    return sent;
  }
  async function approve(draft: NormalDraft): Promise<NormalDraft> {
    if (!draft.ownerReview) throw new TypeError("Missing fixture review");
    const approved = approveReviewCandidate(draft, { contentHash: draft.ownerReview.contentHash,
      ownerMessage: { source: "telegram-owner", reference: `fixture-owner-${preview}`, text: "publish",
        at: new Date(NOW).toISOString(), userId: "555", chatId: "-123" } });
    if (!await store.lock()) throw new TypeError("Unexpected approval lock");
    try { await store.save(approved, draft); } finally { await store.unlock(); }
    return approved;
  }
  const source = await candidate("An original private invitation", NOW - 2 * DAY);
  if (!source.ownerReview) throw new TypeError("Missing source review");
  const metadata: AutoPhotoMetadata = { version: 1, policy: AUTO_PHOTO_POLICY, account: ACCOUNT, media,
    source: { kind: "private-review" as const, reviewId: source.id, contentHash: source.ownerReview.contentHash,
      draftSha256: fingerprint(source) },
    contentSha256: contentSha256({ main: source.main, account: ACCOUNT, media }) };
  const automatic: AutoDraft = {
    id: "autonomous-photo-fixture", createdAt: new Date(NOW - DAY).toISOString(), persona: "eunji", kind: "normal",
    normalStyle: INVITE_PHOTO_STYLE, normalTheme: INVITE_THEME, main: source.main, reply: "", links: [], images: [imagePath],
    autonomousPhoto: metadata, status: "published", publishChannel: "browser",
    mainAttemptedAt: new Date(NOW - DAY).toISOString(), publishedAt: new Date(NOW - DAY).toISOString(),
    mainId: "9001", mainPermalink: "https://www.threads.com/@demo_acct/post/AutomaticFixture",
  };
  if (!await store.lock()) throw new TypeError("Unexpected derivative lock");
  try { await store.save(automatic); } finally { await store.unlock(); }
  const approved = await approve(source), envPath = join(root, "runtime.env"), cdpUrl = "http://fixture-browser:9223";
  const paths = { ...REVIEW_RUNTIME_PATHS, eunji: { ...REVIEW_RUNTIME_PATHS.eunji, envPath, dataDir: root, cdpUrl } };
  const ports: PublishPorts = {
    environment: async () => ({ SNS_PERSONA: "eunji", THREADS_USERNAME: ACCOUNT.username, THREADS_USER_ID: ACCOUNT.id,
      SNS_BROWSER_ACCOUNT_ID: ACCOUNT.browserUserId, SNS_REVIEW_OWNER_ID: "555", SNS_REVIEW_CHAT_ID: "-123" }),
    processEnv: { SNS_ENV_PATH: envPath, SNS_DATA_DIR: root, SNS_CDP_URL: cdpUrl },
    paths, stageRoot: join(root, "stage"), now: () => NOW,
    identity: async () => {
      reads += 1;
      return { status: async () => ({ status: "ok", value: {
        source: "threads-web-graphql", username: ACCOUNT.username, browserUserId: ACCOUNT.browserUserId, capturedAt: NOW,
      } }), close: async () => {} };
    },
    photo: async () => { throw new TypeError("Consumed source must not open a publisher"); },
    text: async () => { throw new TypeError("Photo fixture must not publish text"); },
    reader: async () => { throw new TypeError("Unattempted fixture needs no reconciliation"); },
  };
  return { root, store, source: approved, ports, candidate, approve, reads: () => reads };
}

test("a later genuine approval cannot plan another publication of an already used automatic source", async () => {
  // Given: yesterday's automatic derivative and a fresh real-store owner approval today.
  const w = await world(), before = await readFile(join(w.root, "drafts", `${w.source.id}.json`));
  expect(sourceAlreadyUsed(await w.store.read(), w.source.id)).toBe(true);
  // When: the exact approved command plans that source on an otherwise empty KST day.
  const result = await planApproved(w.source.id, w.ports);
  // Then: permanent source admission stops it without altering the genuine approval.
  expect(result).toEqual({ status: "no_action", reason: "source_already_used" });
  expect(await readFile(join(w.root, "drafts", `${w.source.id}.json`))).toEqual(before);
  expect(w.reads()).toBe(0);
});

test("the exact approved executor refuses a consumed source before live identity or staging", async () => {
  // Given: the same consumed-source situation across fresh store instances.
  const w = await world(), before = await w.store.read();
  // When: exact execution is requested.
  const result = await executeApproved(w.source.id, w.ports);
  // Then: no browser port or new intent is reached.
  expect(result).toEqual({ status: "no_action", reason: "source_already_used" });
  expect(w.reads()).toBe(0);
  expect(await w.store.read()).toEqual(before);
});

test("the approved selector skips a consumed source instead of starving a fresh approved photo", async () => {
  // Given: an older consumed source before a different, genuinely approved photo.
  const w = await world(), fresh = await w.approve(await w.candidate("A different private invitation", NOW - 1000));
  // When: the existing photo-only selector plans the next candidate.
  const result = await runApprovedNext(["plan", "--photo-invitation"], {
    publish: w.ports, telegramEnvironment: async () => { throw new TypeError("Planning must not read a bot"); },
    transport: { timeoutMs: 1000, fetch: async () => { throw new TypeError("Planning must not send"); } },
  });
  // Then: consumed content cannot pin the queue head forever.
  expect(result.value).toMatchObject({ status: "next", draftId: fresh.id, kind: "photo" });
  expect(w.reads()).toBe(0);
});
