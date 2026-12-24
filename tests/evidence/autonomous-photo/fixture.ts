import { afterEach } from "bun:test";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { readEnv } from "../../../src/config/env";
import { FLOW_IMAGE_MODEL } from "../../../src/config/models";
import { createNormalPostStore } from "../../../src/content/normal-posts";
import type { NormalDraft } from "../../../src/content/normal-posts";
import { automaticDrafts, sha256 } from "../../../src/content/autonomous-photo-state";
import type { AutoAccount } from "../../../src/content/autonomous-photo-state";
import { runAutonomousPhoto } from "../../../src/content/autonomous-photo-cli";
import type { AutonomousPhotoPorts } from "../../../src/content/autonomous-photo-types";
import { ACTIVE_INVITE_SCENES, INVITE_PHOTO_STYLE, INVITE_THEME } from "../../../src/content/invitation-photo";
import { createReviewCandidate, beginReviewDelivery, settleReviewDelivery } from "../../../src/review/review";
import { assetPath } from "../../../src/review/review-generate";
import { configuredPhoto } from "../../../src/engagement/photo-dispatch";
import type { PhotoPublishOptions } from "../../../src/engagement/browser-photo";
import { createTempDir, removeTempDir } from "../shared/temp-dir";

export const PHOTO = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+j1ioAAAAASUVORK5CYII=", "base64");
export const ACCOUNT: AutoAccount = { namespace: "app", id: "1111111111", username: "demo_acct", browserUserId: "2222222222" };
export const iso = (at: number): string => new Date(at).toISOString();
const roots: string[] = [];
afterEach(async () => { await Promise.all(roots.splice(0).map(root => removeTempDir(root))); });

export async function world() {
  const root = await createTempDir("sns-autonomous-photo-"); roots.push(root);
  const paths = { dataDir: join(root, "data"), envPath: join(root, "runtime.env"), cdpUrl: "http://fixture.invalid:9223" };
  const clock = { now: Date.UTC(2026, 10, 1, 9) }, events: string[] = [];
  const env: Record<string, string> = { SNS_PERSONA: "eunji", SNS_OPERATION_MODE: "review", SNS_EUNJI_AUTO_POSTS_ENABLED: "true",
    THREADS_USER_ID: ACCOUNT.id, THREADS_USERNAME: ACCOUNT.username, SNS_BROWSER_ACCOUNT_ID: ACCOUNT.browserUserId };
  async function configure(changes: Readonly<Record<string, string | undefined>> = {}) {
    for (const [key, value] of Object.entries(changes)) {
      if (value === undefined) delete env[key]; else env[key] = value;
    }
    await writeFile(paths.envPath, Object.entries(env).map(([key, value]) => `${key}=${value}`).join("\n"), { mode: 0o600 });
  }
  await configure();
  const store = createNormalPostStore(paths.dataDir, ACCOUNT.id);
  async function save(draft: NormalDraft, previous?: NormalDraft) {
    if (!await store.lock()) throw new Error("Fixture lock unavailable");
    try { await store.save(draft, previous); } finally { await store.unlock(); }
  }
  const provenance = (scene = ACTIVE_INVITE_SCENES[0].id) => ({ provider: "flow" as const, model: FLOW_IMAGE_MODEL, mode: "text" as const,
    scene, aspectRatio: "3:4" as const, imageSize: "2K" as const, generatedAt: iso(clock.now - 60_000) });
  async function source(main = "커피 식기 전에 스하리 할 사람", at = clock.now - 60_000, scene = ACTIVE_INVITE_SCENES[0].id) {
    const media = { path: assetPath(paths.dataDir, sha256(PHOTO), "image/png"), sha256: sha256(PHOTO),
      mimeType: "image/png" as const, referenceSha256: [] };
    await mkdir(join(paths.dataDir, "review-assets"), { recursive: true });
    await writeFile(media.path, PHOTO, { mode: 0o600 });
    const draft = { ...createReviewCandidate({ persona: "eunji", main, account: ACCOUNT, media, createdAt: iso(at),
      publicMediaRoot: join(paths.dataDir, "media"), normalTheme: INVITE_THEME }), normalStyle: INVITE_PHOTO_STYLE,
      imageProvenance: provenance(scene), inviteScene: scene };
    const sending = beginReviewDelivery(draft, { attemptId: `fixture-${crypto.randomUUID()}`, chatId: "-123", at: iso(at) });
    const sent = settleReviewDelivery(sending, { state: "sent", messageId: 31, at: iso(at) });
    await save(draft); await save(sending, draft); await save(sent, sending);
    return sent;
  }
  const receipt = async (options: PhotoPublishOptions, at: number) => {
    const dispatch = configuredPhoto({ status: "ok", media: { media_type: 1, fbid: "3333333333", code: "PHOTO31",
      user: { username: options.username, pk: options.browserUserId }, caption: { text: options.caption } } }, options, at);
    if (dispatch === null) throw new Error("Fixture configure evidence invalid");
    await options.onDispatch?.(dispatch);
    return { id: dispatch.postId, permalink: dispatch.permalink, authorId: ACCOUNT.browserUserId,
      takenAt: at, imageUrl: "https://fixture.invalid/image.png" };
  };
  const ports: AutonomousPhotoPorts = {
    paths, processEnv: { SNS_ENV_PATH: paths.envPath, SNS_DATA_DIR: paths.dataDir, SNS_CDP_URL: paths.cdpUrl },
    environment: readEnv, now: () => clock.now,
    identity: async () => {
      events.push("identity");
      return { status: async () => ({ status: "ok", value: { source: "threads-web-graphql", browserUserId: ACCOUNT.browserUserId,
        username: ACCOUNT.username, capturedAt: clock.now } }), close: async () => {} };
    },
    render: async scene => {
      events.push("render");
      return { status: "ok", value: { bytes: PHOTO, mime: "image/png", outputSha256: sha256(PHOTO), provenance: provenance(scene.id) } };
    },
    caption: async () => { events.push("caption"); return { main: "스하리 해주면 반하리 바로 갈게", topicTag: "" }; },
    photo: async options => {
      events.push("photo");
      return { prepare: async () => { events.push("prepare"); }, submit: async at => {
        events.push("submit"); return receipt(options, at);
      }, close: async () => { events.push("close"); } };
    },
  };
  return { root, paths, env, clock, events, store, save, source, configure, ports, receipt, provenance,
    run: (args: readonly string[] = ["run", "--execute"], supplied: AutonomousPhotoPorts = ports) => runAutonomousPhoto(args, supplied),
    automatic: async () => automaticDrafts(await store.read()),
    sourceBytes: async (draft: NormalDraft) => readFile(join(paths.dataDir, "drafts", `${draft.id}.json`), "utf8") };
}
export type World = Awaited<ReturnType<typeof world>>;
