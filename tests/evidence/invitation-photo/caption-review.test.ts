import { expect, onTestFinished, test } from "bun:test";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { FLOW_IMAGE_MODEL } from "../../../src/config/models";
import { ACTIVE_INVITE_SCENES } from "../../../src/content/invitation-photo";
import { runInvitationPhoto } from "../../../src/content/invitation-photo-cli";
import { createNormalPostStore } from "../../../src/content/normal-posts";
import { approveReviewCandidate } from "../../../src/review/review";
import { executeApproved, REVIEW_RUNTIME_PATHS } from "../../../src/review/review-publish";
import type { PublishPorts } from "../../../src/review/review-publish";
import { configuredPhoto } from "../../../src/engagement/photo-dispatch";
import { createTempDir, removeTempDir } from "../shared/temp-dir";

test("synthetic generated photo invitation keeps exact caption and image through preview approval and publication", async () => {
  const root = await createTempDir("invite-caption-review-");
  onTestFinished(() => removeTempDir(root));
  const now = Date.UTC(2026, 10, 3, 8, 30), at = new Date(now).toISOString();
  const dataDir = join(root, "data"), envPath = join(root, "env"), cdpUrl = "http://fixture.invalid:9223";
  const account = { namespace: "app" as const, id: "1111111111", username: "demo_acct", browserUserId: "2222222222" };
  const env = { SNS_PERSONA: "eunji", SNS_OPERATION_MODE: "review", THREADS_USERNAME: account.username, THREADS_USER_ID: account.id,
    SNS_BROWSER_ACCOUNT_ID: account.browserUserId, SNS_REVIEW_OWNER_ID: "555", SNS_REVIEW_CHAT_ID: "-123" };
  const bytes = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aL1sAAAAASUVORK5CYII=", "base64");
  const hash = createHash("sha256").update(bytes).digest("hex");
  const expected = "스하리 해주면 반하리 갈게\n늦어도 반하리는 꼭 갈게.";
  const scene = ACTIVE_INVITE_SCENES[1]!;
  let previewCaption = "", previewPhotoHash = "", renderedScene = "", captionScene = "", publishedCaption = "", publishedPhotoHash = "";
  const result = await runInvitationPhoto(["run", "--execute", "--scene", scene.id], {
    dataDir, environment: async () => env,
    telegramEnvironment: async () => ({ SNS_TELEGRAM_BOT_TOKEN: `12345:${"a".repeat(25)}`, SNS_TELEGRAM_BOT_USERNAME: "fixture_bot",
      SNS_REVIEW_CHAT_ID: "-123" }),
    now: () => now, attemptId: () => "fixture-attempt",
    render: async selected => {
      renderedScene = selected.id;
      return { status: "ok", value: { bytes, mime: "image/png", outputSha256: hash,
        provenance: { provider: "flow", model: FLOW_IMAGE_MODEL, mode: "text", scene: selected.id,
          aspectRatio: "3:4", imageSize: "1K", generatedAt: at } } };
    },
    caption: async input => { captionScene = input.scene.id; return { main: "스하리 해주면 반하리 갈게", topicTag: "" }; },
    transport: { timeoutMs: 1000, fetch: async (url, init) => {
      if (url.endsWith("/getMe")) return Response.json({ ok: true, result: { is_bot: true, username: "fixture_bot" } });
      if (url.endsWith("/getChat")) return Response.json({ ok: true, result: { id: -123, type: "private" } });
      if (!url.endsWith("/sendPhoto") || !(init.body instanceof FormData)) throw new Error("unexpected synthetic request");
      const photo = init.body.get("photo");
      if (!(photo instanceof Blob)) throw new Error("missing preview image");
      previewCaption = String(init.body.get("caption"));
      previewPhotoHash = createHash("sha256").update(new Uint8Array(await photo.arrayBuffer())).digest("hex");
      return Response.json({ ok: true, result: { message_id: 41, chat: { id: -123 } } });
    } },
  });
  if (result.value.status !== "offered") throw new Error(`synthetic preview not offered: ${JSON.stringify(result)}`);
  const candidateId = result.value.candidateId;
  const store = createNormalPostStore(dataDir, account.id);
  const draft = (await store.read()).drafts.find(item => item.id === candidateId);
  if (!draft?.ownerReview?.media) throw new Error("missing synthetic candidate");
  expect(draft.main).toBe(expected);
  expect(previewCaption).toBe(`[일상글] 게시 전에 확인해 주세요 · 11/3 17:30\n\n${expected}\n\n` +
    `• 상태: 미리보기\n• 계정: 은지\n• 수동 처리: 공개 ${draft.id} / 보류 ${draft.id}\n` +
    `• 내용 확인값: ${draft.ownerReview.contentHash}\n• 번호: #${draft.ownerReview.contentHash.slice(0, 6)}`);
  expect([renderedScene, captionScene, draft.inviteScene]).toEqual([scene.id, scene.id, scene.id]);
  expect(previewPhotoHash).toBe(hash);
  expect(createHash("sha256").update(await readFile(draft.ownerReview.media.path)).digest("hex")).toBe(hash);

  const approved = approveReviewCandidate(draft, { contentHash: draft.ownerReview.contentHash,
    ownerMessage: { source: "telegram-owner", reference: "synthetic-owner", text: "공개", at, userId: "555", chatId: "-123" } });
  expect(approved.ownerReview?.approval?.selection.main).toBe(expected);
  expect(approved.ownerReview?.approval?.selection.mediaSha256).toBe(hash);
  if (!await store.lock()) throw new Error("synthetic store busy");
  try { await store.save(approved, draft); } finally { await store.unlock(); }

  const paths = { ...REVIEW_RUNTIME_PATHS, eunji: { envPath, dataDir, cdpUrl, lockPath: join(root, "lock"), deployment: "test" } };
  const ports: PublishPorts = {
    paths, processEnv: { SNS_ENV_PATH: envPath, SNS_DATA_DIR: dataDir, SNS_CDP_URL: cdpUrl },
    environment: async () => env, stageRoot: join(root, "stage"), now: () => now,
    identity: async () => ({ status: async () => ({ status: "ok", value: { source: "threads-web-graphql",
      browserUserId: account.browserUserId, username: account.username, capturedAt: now } }), close: async () => {} }),
    text: async () => { throw new Error("unexpected text publication"); },
    photo: async options => {
      publishedCaption = options.caption;
      publishedPhotoHash = createHash("sha256").update(await readFile(options.imagePath)).digest("hex");
      return { prepare: async () => {}, submit: async attemptedAt => {
        const dispatch = configuredPhoto({ status: "ok", media: { fbid: "5555555555", code: "PHOTO1", media_type: 1,
          user: { pk: account.browserUserId, username: account.username }, caption: { text: options.caption } } }, options, attemptedAt);
        if (dispatch === null) throw new Error("missing synthetic photo dispatch");
        await options.onDispatch?.(dispatch);
        return { id: "5555555555", permalink: "https://www.threads.com/@demo_acct/post/PHOTO1",
          authorId: account.browserUserId, takenAt: attemptedAt, imageUrl: "https://fixture.invalid/photo.png" };
      }, close: async () => {} };
    },
    reader: async () => ({ read: async () => null, close: async () => {} }),
  };
  expect((await executeApproved(draft.id, ports)).status).toBe("published");
  expect([publishedCaption, publishedPhotoHash]).toEqual([expected, hash]);
  expect((await store.read()).drafts.find(item => item.id === draft.id)?.main).toBe(expected);
});
