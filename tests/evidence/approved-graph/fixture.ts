import { onTestFinished } from "bun:test";
import { createHash } from "node:crypto";
import { stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { readEnv } from "../../../src/config/env";
import { createNormalPostStore } from "../../../src/content/normal-posts";
import type { NormalDraft, NormalSnapshot } from "../../../src/content/normal-posts";
import { INVITE_PHOTO_STYLE, INVITE_THEME } from "../../../src/content/invitation-photo";
import { GRAPH_STAGE, ONCE_ROUTE, serveOnce } from "../../../src/integrations/one-time-media";
import { approveReviewCandidate, beginReviewDelivery, createReviewCandidate, settleReviewDelivery } from "../../../src/review/review";
import { REVIEW_RUNTIME_PATHS } from "../../../src/review/review-publish";
import type { PublishPorts } from "../../../src/review/review-publish";
import type { NextPorts } from "../../../src/review/approved-next-cli";
import { createTempDir, removeTempDir } from "../shared/temp-dir";

export const ACCOUNT = { namespace: "app" as const, id: "1111111111", username: "demo_acct", browserUserId: "2222222222" };
export const MEDIA_BASE = "https://media.example";
export const CONTAINER_ID = "7000000001", MEDIA_ID = "8000000001";
export const PERMALINK = "https://www.threads.com/@demo_acct/post/GRAPH1";
/** 18:00 KST, inside the posting window. */
export const T0 = Date.UTC(2026, 9, 31, 9);
export const HOUR = 3_600_000;
const ONCE_PREFIX = ONCE_ROUTE.replace(":name", "");
const RUNTIME = {
  SNS_PERSONA: "eunji", SNS_JIEUN_THREADS_USERNAME: "jieun_fixture", THREADS_USERNAME: ACCOUNT.username, THREADS_USER_ID: ACCOUNT.id,
  THREADS_ACCESS_TOKEN: "synthetic-graph-token", SNS_BROWSER_ACCOUNT_ID: ACCOUNT.browserUserId, SNS_REVIEW_OWNER_ID: "555",
  SNS_REVIEW_CHAT_ID: "-123", SNS_THREADS_TRANSPORT: "web-api",
};
export const sha256 = (bytes: Uint8Array): string => createHash("sha256").update(bytes).digest("hex");
/** Graph's own timestamp format: second precision with a `+0000` offset. */
export const graphTimestamp = (ms: number): string => new Date(ms).toISOString().replace(/\.\d{3}Z$/, "+0000");
const json = (body: unknown, status = 200, headers: Record<string, string> = {}): Response =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });
const unused = async (): Promise<never> => { throw new Error("the protected web session must not be used"); };

export async function exists(path: string): Promise<boolean> {
  try { await stat(path); return true; }
  catch (error) { if (error instanceof Error && "code" in error && error.code === "ENOENT") return false; throw error; }
}
export function draftOf(snapshot: NormalSnapshot, id: string): NormalDraft {
  const draft = snapshot.drafts.find(candidate => candidate.id === id);
  if (draft === undefined) throw new Error(`missing draft ${id}`);
  return draft;
}

/** A real temporary Eunji account store, trusted runtime file and clock; only Graph, Telegram and time are fakes. */
export async function graphWorld() {
  const root = await createTempDir("approved-graph-");
  onTestFinished(() => removeTempDir(root));
  const dataDir = join(root, "data"), envPath = join(root, "runtime.env"), stageDir = join(dataDir, GRAPH_STAGE);
  await writeFile(envPath, Object.entries(RUNTIME).map(([key, value]) => `${key}=${value}\n`).join(""), { mode: 0o600 });
  const clock = { now: T0 };
  const paths = { ...REVIEW_RUNTIME_PATHS, eunji: { envPath, dataDir, cdpUrl: "http://browser.invalid:9223", lockPath: join(root, "lock"), deployment: "test" } };
  const ports: PublishPorts = {
    environment: readEnv, processEnv: { SNS_ENV_PATH: envPath, SNS_DATA_DIR: dataDir, SNS_PUBLIC_MEDIA_BASE: MEDIA_BASE },
    paths, stageRoot: join(root, "browser-stage"), now: () => clock.now,
    identity: unused, text: unused, photo: unused, reader: unused,
    wait: async milliseconds => { clock.now += milliseconds; },
  };
  const store = createNormalPostStore(dataDir, ACCOUNT.id);
  /** One owner-approved Eunji photo invitation exactly as the review buttons record it. */
  async function approvedPhoto(main: string): Promise<NormalDraft> {
    const at = new Date(clock.now - HOUR).toISOString(), bytes = new TextEncoder().encode(`approved-png:${main}`);
    const image = join(root, `${sha256(bytes)}.png`);
    await writeFile(image, bytes);
    const media = { path: image, sha256: sha256(bytes), mimeType: "image/png" as const, referenceSha256: [] };
    const draft = { ...createReviewCandidate({ persona: "eunji", main, account: ACCOUNT, media, createdAt: at,
      publicMediaRoot: join(dataDir, "media"), normalTheme: INVITE_THEME }), normalStyle: INVITE_PHOTO_STYLE };
    const sending = beginReviewDelivery(draft, { attemptId: `attempt-${sha256(bytes).slice(0, 8)}`, chatId: "-123", at });
    const sent = settleReviewDelivery(sending, { state: "sent", messageId: 1, at });
    if (sent.ownerReview === undefined) throw new Error("missing fixture review");
    const approved = approveReviewCandidate(sent, { contentHash: sent.ownerReview.contentHash,
      ownerMessage: { source: "telegram-owner", reference: "owner", text: "공개", at, userId: "555", chatId: "-123" } });
    if (!(await store.lock())) throw new Error("fixture lock");
    try { await store.save(draft); await store.save(sending, draft); await store.save(sent, sending); await store.save(approved, sent); }
    finally { await store.unlock(); }
    return approved;
  }
  return { root, dataDir, envPath, stageDir, clock, ports, store, approvedPhoto };
}
export type GraphWorld = Awaited<ReturnType<typeof graphWorld>>;

export interface GraphPost {
  readonly id: string; readonly username: string; readonly text: string; readonly media_type: string;
  readonly permalink: string; readonly timestamp: string; readonly is_reply: boolean;
}
export const post = (overrides: Partial<GraphPost> & Pick<GraphPost, "id" | "text" | "timestamp">): GraphPost => ({
  username: ACCOUNT.username, media_type: "IMAGE", permalink: `https://www.threads.net/@${ACCOUNT.username}/post/P${overrides.id}`,
  is_reply: false, ...overrides,
});
export interface GraphScript {
  /** Replaces Meta's container creation; by default Meta fetches the image URL through the real one-time route. */
  readonly create?: () => Response;
  /** Container statuses returned by successive polls; the last one repeats. */
  readonly statuses?: readonly string[];
  /** `lost` drops the publish response after Meta created the post. */
  readonly publish?: "ok" | "lost";
}
interface Call { readonly method: string; readonly path: string; readonly params: URLSearchParams }

/** Wire-level Graph fake. Creation makes Meta fetch the one-time URL through the real route handler, so a container finishes
 * only when that URL served the approved bytes. */
export function fakeGraph(world: GraphWorld, script: GraphScript = {}) {
  const calls: Call[] = [], fetched: { readonly status: number; readonly sha256: string }[] = [];
  const state = { statuses: [...(script.statuses ?? ["IN_PROGRESS", "FINISHED"])], created: null as GraphPost | null, ownPosts: [] as GraphPost[] };
  let main = "", mediaType = "IMAGE";
  async function metaFetch(imageUrl: string): Promise<boolean> {
    const url = new URL(imageUrl);
    const response = url.origin === MEDIA_BASE && url.pathname.startsWith(ONCE_PREFIX)
      ? await serveOnce(world.stageDir, url.pathname.slice(ONCE_PREFIX.length), world.clock.now) : new Response(null, { status: 404 });
    const bytes = new Uint8Array(await response.arrayBuffer());
    fetched.push({ status: response.status, sha256: sha256(bytes) });
    return response.status === 200;
  }
  const graph = async (request: Request): Promise<Response> => {
    const url = new URL(request.url), params = request.method === "POST" ? new URLSearchParams(await request.text()) : url.searchParams;
    const path = url.pathname;
    calls.push({ method: request.method, path, params });
    if (request.headers.get("authorization") !== "Bearer synthetic-graph-token") return json({ error: { code: 190 } }, 401);
    if (path === "/v1.0/me") return json({ id: ACCOUNT.id, username: ACCOUNT.username });
    if (request.method === "POST" && path === `/v1.0/${ACCOUNT.id}/threads`) {
      if (script.create !== undefined) return script.create();
      main = params.get("text") ?? "";
      mediaType = params.get("media_type") ?? "IMAGE";
      if (mediaType !== "TEXT" && !(await metaFetch(params.get("image_url") ?? ""))) state.statuses = ["ERROR"];
      return json({ id: CONTAINER_ID });
    }
    if (path === `/v1.0/${CONTAINER_ID}`) return json({ status: state.statuses.length > 1 ? state.statuses.shift() : state.statuses[0], id: CONTAINER_ID });
    if (request.method === "POST" && path === `/v1.0/${ACCOUNT.id}/threads_publish`) {
      // Meta Threads Graph API accepts media_type=TEXT on container creation, but returns media_type=TEXT_POST on readback.
      state.created = post({ id: MEDIA_ID, text: main, media_type: mediaType === "TEXT" ? "TEXT_POST" : mediaType,
        timestamp: graphTimestamp(world.clock.now), permalink: "https://www.threads.net/@demo_acct/post/GRAPH1" });
      if (script.publish === "lost") throw new TypeError("connection reset");
      return json({ id: MEDIA_ID });
    }
    if (path === `/v1.0/${MEDIA_ID}` && state.created !== null) return json(state.created);
    const listed = state.ownPosts.find(candidate => path === `/v1.0/${candidate.id}`);
    if (listed !== undefined) return json(listed);
    if (path === `/v1.0/${ACCOUNT.id}/threads`) return json({ data: state.ownPosts });
    return json({ error: { code: 100, message: "unknown fixture path" } }, 400);
  };
  return {
    calls, fetched, state,
    /** The production fetch port: Graph plus the publisher's own check of the public one-time URL. */
    fetch: async (request: Request): Promise<Response> => {
      const url = new URL(request.url);
      if (url.origin !== MEDIA_BASE) return graph(request);
      return url.pathname.startsWith(ONCE_PREFIX)
        ? serveOnce(world.stageDir, url.pathname.slice(ONCE_PREFIX.length), world.clock.now) : new Response(null, { status: 404 });
    },
    writes: (): readonly Call[] => calls.filter(call => call.method === "POST"),
  };
}
export type FakeGraph = ReturnType<typeof fakeGraph>;

/** The private receipt bot: a verified private supergroup that records each sent message. */
export function fakeTelegram() {
  const sent: string[] = [];
  const fetch = async (url: string, init: RequestInit): Promise<Response> => {
    const method = url.slice(url.lastIndexOf("/") + 1), body = typeof init.body === "string" ? JSON.parse(init.body) : {};
    if (method === "getMe") return json({ ok: true, result: { is_bot: true, username: "synthetic_bot" } });
    if (method === "getChat") return json({ ok: true, result: { id: -123, type: "supergroup" } });
    if (method === "sendMessage") { sent.push(String(body.text)); return json({ ok: true, result: { message_id: 77, chat: { id: -123 } } }); }
    return json({ ok: false }, 400);
  };
  return { sent, transport: { fetch, timeoutMs: 1000 } };
}
export function nextPorts(world: GraphWorld, graph: FakeGraph, telegram = fakeTelegram()): NextPorts {
  return {
    publish: { ...world.ports, fetch: graph.fetch }, transport: telegram.transport,
    telegramEnvironment: async () => ({ SNS_TELEGRAM_BOT_TOKEN: "123456:abcdefghijklmnopqrstuvwxyz", SNS_TELEGRAM_BOT_USERNAME: "synthetic_bot",
      SNS_REVIEW_CHAT_ID: "-123" }),
  };
}
