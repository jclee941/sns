import { createThreadsWebHttp } from "../integrations/threads-web-http";
import { loadThreadsSession } from "../integrations/threads-session";
import { isRecord as object } from "../config/record";
import { apiPhotoConfigure, readApiPhoto } from "./api-photo-upload";
import { configuredPhoto } from "./photo-dispatch";
import { apiOriginalMatches, createApiOriginalReader } from "./api-text";
import type { PhotoPublishOptions, PhotoPublisher } from "./browser-photo";
import type { PhotoReceipt } from "./photo-receipt";
import type { PhotoDispatch } from "./photo-dispatch";
import type { WebPost } from "./web-api-data";

export class ApiPhotoError extends Error {
  constructor(readonly reason: string) { super(`API photo transport: ${reason}`); }
}
let lastUploadAt = 0;

/**
 * Internal one-attempt transport, not approval or publication policy. prepare is read-only;
 * callers must reserve their durable publishing intent before submit. cdpUrl is never read.
 */
export async function createApiPhotoPublisher(options: PhotoPublishOptions, settings: {
  readonly sessionPath: string;
  readonly fetch?: (request: Request) => Promise<Response>;
  readonly now?: () => number;
}): Promise<PhotoPublisher> {
  if (!/^[a-z0-9._]{1,30}$/.test(options.username) || !/^[1-9]\d{0,63}$/.test(options.browserUserId) ||
    !/^[0-9a-f]{64}$/.test(options.imageSha256) || !options.caption.trim() ||
    typeof options.onDispatch !== "function") throw new ApiPhotoError("invalid_options");
  const onDispatch = options.onDispatch, now = settings.now ?? Date.now;
  const session = await loadThreadsSession(settings.sessionPath,
    { webId: options.browserUserId, username: options.username }, now());
  const http = createThreadsWebHttp(session, settings);
  const reader = createApiOriginalReader(http, session.account, now);
  let closed = false, used = false, preparationStarted = false, prepared = false;

  function canonicalPhoto(post: WebPost, dispatch: PhotoDispatch): PhotoReceipt | null {
    if (!apiOriginalMatches(post, session.account, options.caption, dispatch.attemptedAt, now()) ||
      post.candidate.id !== dispatch.postId || post.candidate.permalink !== dispatch.permalink ||
      post.candidate.evidence.mediaType !== 1 || post.photo === undefined) return null;
    return { id: dispatch.postId, permalink: dispatch.permalink, authorId: options.browserUserId,
      takenAt: post.candidate.evidence.publishedAt, imageUrl: post.photo.imageUrl };
  }

  async function ownerVerified(): Promise<boolean> {
    const profile = await http.read(`/@${options.username}`);
    // read() already required its single server-rendered viewer to be this account; the GraphQL viewer query is unused.
    return profile.status === "ok" && !closed && profile.value.viewer?.webId === options.browserUserId;
  }

  return {
    async prepare() {
      if (closed || used || preparationStarted) throw new ApiPhotoError("publisher_used");
      preparationStarted = true;
      if (await readApiPhoto(options.imagePath, options.imageSha256) === null) throw new ApiPhotoError("media_unverified");
      if (!await ownerVerified() || closed) throw new ApiPhotoError("identity_unverified");
      prepared = true;
    },
    async submit(attemptedAt) {
      if (closed || used || !prepared) throw new ApiPhotoError("publisher_used");
      // Set before any asynchronous work, including reads, so concurrent or failed calls cannot resend.
      used = true;
      const at = now();
      if (!Number.isSafeInteger(attemptedAt) || attemptedAt <= 0 || !Number.isSafeInteger(at) || at < attemptedAt) return null;
      const photo = await readApiPhoto(options.imagePath, options.imageSha256);
      if (photo === null || closed || !await ownerVerified() || closed) return null;
      const uploadAt = Math.max(now(), lastUploadAt + 1);
      if (!Number.isSafeInteger(uploadAt) || uploadAt <= 0) return null;
      lastUploadAt = uploadAt;
      const uploadId = String(uploadAt);
      const uploaded = await http.uploadPhoto(uploadId, photo.bytes, photo.mimeType,
        { width: photo.width, height: photo.height });
      if (closed || uploaded.status !== "ok" || !object(uploaded.value) ||
        uploaded.value.status !== "ok" || uploaded.value.upload_id !== uploadId) return null;
      const configured = await http.rest("POST", "/api/v1/media/configure_text_post_app_feed/",
        apiPhotoConfigure(options.caption, uploadId));
      if (configured.status !== "ok") return null;
      const dispatch = configuredPhoto(configured.value, options, attemptedAt);
      if (dispatch === null) return null;
      // A persistence failure must escape as unresolved, and must never trigger a canonical read or resend.
      await onDispatch(dispatch);
      if (closed) return null;
      const canonical = await reader.post(dispatch.permalink);
      return canonical.status === "ok" ? canonicalPhoto(canonical.value, dispatch) : null;
    },
    async close() { closed = true; },
  };
}
