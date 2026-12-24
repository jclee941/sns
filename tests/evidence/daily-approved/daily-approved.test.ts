import { afterEach, expect, test } from "bun:test";
import { rm, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { createNormalPostStore } from "../../../src/content/normal-posts";
import { approveReviewCandidate, beginReviewDelivery, createReviewCandidate, settleReviewDelivery } from "../../../src/review/review";
import { executeApproved, REVIEW_RUNTIME_PATHS } from "../../../src/review/review-publish";
import type { PublishPorts } from "../../../src/review/review-publish";
import { dailyPostGate, INVITE_PHOTO_STYLE, INVITE_THEME, postingGate } from "../../../src/content/invitation-photo";
import { runApprovedNext } from "../../../src/review/approved-next-cli";
import type { NormalDraft, NormalSnapshot } from "../../../src/content/normal-posts";
import { configuredPhoto } from "../../../src/engagement/photo-dispatch";
import { createTempDir, removeTempDir } from "../shared/temp-dir";

const globalsAccount = { namespace: "app" as const, id: "1111111111", username: "demo_acct", browserUserId: "2222222222" };
const iso = (at: number) => new Date(at).toISOString();
const roots: string[] = [];
afterEach(async () => { await Promise.all(roots.splice(0).map(path => removeTempDir(path))); });

async function setup(persona: "eunji" | "jieun" = "eunji") {
  const account = persona === "eunji" ? globalsAccount : { ...globalsAccount, id: "3333333333", username: "jieun_fixture", browserUserId: "6666666666" };
  const root = await createTempDir("daily-approved-"); roots.push(root);
  const dataDir = join(root, "data"), envPath = join(root, "env"), cdpUrl = "http://localhost:9223";
  const paths = { ...REVIEW_RUNTIME_PATHS, [persona]: { envPath, dataDir, cdpUrl, lockPath: join(root, "lock"), deployment: "test" } };
  const env = { SNS_PERSONA: persona, SNS_JIEUN_THREADS_USERNAME: "jieun_fixture", THREADS_USERNAME: account.username, THREADS_USER_ID: account.id,
    SNS_BROWSER_ACCOUNT_ID: account.browserUserId, SNS_REVIEW_OWNER_ID: "555", SNS_REVIEW_CHAT_ID: "-123" };
  const clock = { now: Date.UTC(2026, 9, 31, 9) }, events: string[] = [];
  const ports: PublishPorts = {
    environment: async () => env, processEnv: { SNS_ENV_PATH: envPath, SNS_DATA_DIR: dataDir, SNS_CDP_URL: cdpUrl },
    paths, stageRoot: join(root, "stage"), now: () => clock.now,
    identity: async () => ({ status: async () => ({ status: "ok", value: { source: "threads-web-graphql", ...account, capturedAt: clock.now } }), close: async () => {} }),
    text: async () => ({ publish: async () => { events.push("publish"); return { status: "published", id: "4444444444",
      permalink: `https://www.threads.com/@${account.username}/post/POST1` }; }, close: async () => {} }),
    photo: async () => { throw new Error("unexpected photo"); },
    reader: async () => ({ read: async () => null, close: async () => {} }),
  };
  const store = createNormalPostStore(dataDir, account.id);
  async function candidate(main: string, photo = false, approved = true) {
    const at = iso(clock.now - 3600000);
    const bytes = new Uint8Array([137,80,78,71,13,10,26,10,0,0,0,13,73,72,68,82,1,2,3,0,0,0,0,73,69,78,68,174,66,96,130]);
    const image = join(root, `${main}.png`);
    if (photo) await writeFile(image, bytes);
    const media = photo ? { path: image, sha256: createHash("sha256").update(bytes).digest("hex"), mimeType: "image/png" as const, referenceSha256: [] } : null;
    const base = createReviewCandidate({ persona, main, account, media, createdAt: at, publicMediaRoot: join(dataDir, "media"),
      ...(photo ? { normalTheme: INVITE_THEME } : {}) });
    const draft = photo ? { ...base, normalStyle: INVITE_PHOTO_STYLE } : base;
    const sending = beginReviewDelivery(draft, { attemptId: `attempt-${main}`, chatId: "-123", at });
    const sent = settleReviewDelivery(sending, { state: "sent", messageId: 1, at });
    if (sent.ownerReview === undefined) throw new Error("missing fixture review");
    const selected = approveReviewCandidate(sent, { contentHash: sent.ownerReview.contentHash,
      ownerMessage: { source: "telegram-owner", reference: "owner", text: "공개", at, userId: "555", chatId: "-123" } });
    if (!(await store.lock())) throw new Error("fixture lock");
    try { await store.save(draft); await store.save(sending, draft); await store.save(sent, sending); if (approved) await store.save(selected, sent); }
    finally { await store.unlock(); }
    return approved ? selected : sent;
  }
  return { ports, clock, events, candidate, store };
}

test("two distinct genuine approvals cannot both publish on the same KST day", async () => {
  const w = await setup(), first = await w.candidate("first"), second = await w.candidate("second");
  expect((await executeApproved(first.id, w.ports)).status).toBe("published");
  w.clock.now += 2 * 3600000;
  expect((await executeApproved(second.id, w.ports)).status).toBe("no_action");
  expect(w.events).toEqual(["publish"]);
});

test("published receipt is idempotent and a later KST day is eligible", async () => {
  const w = await setup(), first = await w.candidate("first"), second = await w.candidate("second");
  expect((await executeApproved(first.id, w.ports)).status).toBe("published");
  expect((await executeApproved(first.id, w.ports)).status).toBe("already_published");
  w.clock.now += 24 * 3600000;
  expect((await executeApproved(second.id, w.ports)).status).toBe("published");
  expect(w.events).toHaveLength(2);
});

test("an uncertain attempt remains unresolved and prevents another dispatch", async () => {
  const w = await setup(), first = await w.candidate("first"), second = await w.candidate("second");
  const ports: PublishPorts = { ...w.ports, text: async () => ({ publish: async () => { w.events.push("publish"); return null; }, close: async () => {} }) };
  expect((await executeApproved(first.id, ports)).status).toBe("uncertain");
  w.clock.now += 2 * 3600000;
  expect((await executeApproved(second.id, ports)).status).toBe("unresolved");
  expect(dailyPostGate(await w.store.read(), w.clock.now)).toBe("daily_cap_reached");
  expect(w.events).toEqual(["publish"]);
});

test("concurrent approved executions contend on the real account lock", async () => {
  const w = await setup(), first = await w.candidate("first"), second = await w.candidate("second");
  const started = Promise.withResolvers<void>(), wait = Promise.withResolvers<void>();
  const ports: PublishPorts = { ...w.ports, text: async () => ({ publish: async () => {
    w.events.push("publish"); started.resolve(); await wait.promise;
    return { status: "published", id: "4444444444", permalink: "https://www.threads.com/@demo_acct/post/POST1" };
  }, close: async () => {} }) };
  const running = executeApproved(first.id, ports);
  await started.promise;
  expect((await executeApproved(second.id, ports)).status).toBe("busy");
  wait.resolve();
  expect((await running).status).toBe("published");
  expect((await executeApproved(second.id, ports)).status).toBe("no_action");
  expect(w.events).toEqual(["publish"]);
});

test("KST midnight separates days without altering the existing window and spacing gates", () => {
  const midnight = Date.UTC(2026, 9, 31, 15);
  const draft: NormalDraft = { id: "old", createdAt: iso(midnight - 10000), kind: "normal", main: "old", reply: "",
    links: [], images: [], status: "published", publishedAt: iso(midnight - 1000), persona: "eunji" };
  const snapshot: NormalSnapshot = { drafts: [draft], protectedMains: [] };
  expect(dailyPostGate(snapshot, midnight - 1)).toBe("daily_cap_reached");
  expect(dailyPostGate(snapshot, midnight)).toBeNull();
  expect(postingGate(snapshot, midnight, false)).toBe("spacing");
  expect(postingGate({ drafts: [], protectedMains: [] }, midnight + 3600000, false)).toBe("outside_window");
  expect(dailyPostGate({ drafts: [{ ...draft, persona: "jieun" }], protectedMains: [] }, midnight - 1)).toBeNull();
});

test("photo-only plan ignores older text and unapproved photos", async () => {
  const w = await setup(), text = await w.candidate("text"), pending = await w.candidate("pending", true, false);
  const next = { publish: w.ports, telegramEnvironment: async () => { throw new Error("must not read"); },
    transport: { timeoutMs: 1000, fetch: async () => { throw new Error("must not send"); } } };
  expect((await runApprovedNext(["plan"], next)).value).toMatchObject({ status: "next", draftId: text.id });
  expect((await runApprovedNext(["plan", "--photo-invitation"], next)).value).toEqual({ status: "no_action", reason: "no_approved_candidate" });
  const photo = await w.candidate("photo", true);
  expect((await runApprovedNext(["plan", "--photo-invitation"], next)).value).toMatchObject({ status: "next", draftId: photo.id, kind: "photo" });
  expect(pending.status).toBe("draft");
  expect(w.events).toEqual([]);
});

test("holds, unapproved candidates and account mismatches refuse before browser dispatch", async () => {
  const w = await setup(), pending = await w.candidate("pending", false, false), approved = await w.candidate("approved");
  expect((await executeApproved(pending.id, w.ports)).status).toBe("refused");
  const paused: PublishPorts = { ...w.ports, processEnv: { ...w.ports.processEnv, SNS_WRITES_PAUSED: "true" } };
  expect((await executeApproved(approved.id, paused)).status).toBe("paused");
  const mismatched: PublishPorts = { ...w.ports, environment: async path => ({ ...await w.ports.environment(path), SNS_REVIEW_OWNER_ID: "999" }) };
  expect((await executeApproved(approved.id, mismatched)).status).toBe("refused");
  const wrongAccount: PublishPorts = { ...w.ports, environment: async path => ({ ...await w.ports.environment(path), THREADS_USER_ID: "9999999999" }) };
  expect((await executeApproved(approved.id, wrongAccount)).status).toBe("refused");
  expect(w.events).toEqual([]);
});

test("Jieun's approved exact executor is not subject to Eunji's daily quota", async () => {
  const w = await setup("jieun"), first = await w.candidate("first"), second = await w.candidate("second");
  expect((await executeApproved(first.id, w.ports)).status).toBe("published");
  expect((await executeApproved(second.id, w.ports)).status).toBe("published");
  expect(w.events).toHaveLength(2);
});

test("photo-only execution uses the approved bytes and configure-bound receipt", async () => {
  const w = await setup(), photo = await w.candidate("photo", true);
  const media = photo.ownerReview?.media;
  if (media === null || media === undefined) throw new Error("missing fixture media");
  const ports: PublishPorts = { ...w.ports, photo: async options => ({
    prepare: async () => {},
    submit: async at => {
      const bytes = await Bun.file(options.imagePath).bytes();
      expect(createHash("sha256").update(bytes).digest("hex")).toBe(media.sha256);
      w.events.push("photo");
      const dispatch = configuredPhoto({ status: "ok", media: { fbid: "5555555555", code: "PHOTO1", media_type: 1,
        user: { pk: globalsAccount.browserUserId, username: globalsAccount.username }, caption: { text: options.caption } } }, options, at);
      if (dispatch === null) throw new Error("missing dispatch");
      await options.onDispatch?.(dispatch);
      return { id: "5555555555", permalink: "https://www.threads.com/@demo_acct/post/PHOTO1",
        authorId: globalsAccount.browserUserId, takenAt: at, imageUrl: "https://fixture.invalid/photo.jpg" };
    }, close: async () => {},
  }) };
  expect((await executeApproved(photo.id, ports)).status).toBe("published");
  expect((await executeApproved(photo.id, ports)).status).toBe("already_published");
  expect(w.events).toEqual(["photo"]);
});

test("missing approved media blocks photo-only selection without browser access", async () => {
  const w = await setup(), photo = await w.candidate("photo", true);
  const path = photo.ownerReview?.media?.path;
  if (path === undefined) throw new Error("missing fixture media");
  await rm(path);
  const next = { publish: w.ports, telegramEnvironment: async () => { throw new Error("must not read"); },
    transport: { timeoutMs: 1000, fetch: async () => { throw new Error("must not send"); } } };
  expect((await runApprovedNext(["execute", "--photo-invitation"], next)).value).toEqual({ status: "blocked", draftId: photo.id, reason: "media_unverified" });
  expect(w.events).toEqual([]);
});

test("a daily slot consumed after selection returns a normal no-action result without photo dispatch", async () => {
  // Given: an approved photo selected before a concurrent genuine approved publication consumes the day.
  const w = await setup(), other = await w.candidate("other"), photo = await w.candidate("photo", true);
  const next = { publish: w.ports, telegramEnvironment: async () => {
    expect((await executeApproved(other.id, w.ports)).status).toBe("published");
    return { SNS_TELEGRAM_BOT_TOKEN: "synthetic-token", SNS_TELEGRAM_BOT_USERNAME: "synthetic_bot", SNS_REVIEW_CHAT_ID: "-123" };
  }, transport: { timeoutMs: 1000, fetch: async () => { throw new Error("receipt must not send"); } } };
  // When: the exact locked publisher rechecks that photo's daily admission.
  const result = await runApprovedNext(["execute", "--photo-invitation"], next);
  // Then: the expected quota stop is successful and does not dispatch a second publication.
  expect(result).toEqual({ code: 0, value: { status: "no_action", reason: "daily_cap_reached" } });
  expect(w.events).toEqual(["publish"]);
  expect((await w.store.read()).drafts.find(draft => draft.id === photo.id)?.status).toBe("draft");
});
