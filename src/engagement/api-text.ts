import { loadThreadsSession } from "../integrations/threads-session";
import type { WebAccount } from "../integrations/threads-session";
import { createThreadsWebHttp } from "../integrations/threads-web-http";
import { isRecord as object } from "../config/record";
import { postReference, WEB_ID, WEB_OPERATIONS, WEB_USERNAME, webBlocked } from "./web-api-contracts";
import { webConnection } from "./web-api-data";
import type { WebPost } from "./web-api-data";
import { createWebApiReader } from "./web-api-read";

export interface ApiReviewSettings {
  readonly sessionPath: string;
  readonly fetch?: (request: Request) => Promise<Response>;
  readonly now?: () => number;
}
export type ApiTextResult =
  | { readonly status: "published"; readonly id: string; readonly permalink: string }
  | { readonly status: "uncertain" }
  | ReturnType<typeof webBlocked>;
export interface ApiTextPublisher {
  publish(text: string): Promise<ApiTextResult>;
  close(): Promise<void>;
}
type ConfiguredText = { readonly mediaId: string; readonly permalink: string };
let lastUploadAt = 0;

/** The general reader also supports replies and partial feeds; review receipts require explicit originals and uniqueness. */
export function createApiOriginalReader(http: ReturnType<typeof createThreadsWebHttp>, account: WebAccount, now: () => number) {
  const guarded: Pick<ReturnType<typeof createThreadsWebHttp>, "read" | "graphql" | "identityVersion"> = {
    read: http.read,
    identityVersion: http.identityVersion,
    async graphql(operation, variables) {
      const result = await http.graphql(operation, variables);
      if (result.status !== "ok") return result;
      if (operation.id === WEB_OPERATIONS.target.id) {
        const media = object(result.value) ? result.value.media : null;
        const info = object(media) ? media.text_post_app_info : null;
        const share = object(info) ? info.share_info : null;
        if (!object(media) || media.carousel_media !== null || media.video_versions != null ||
          !object(info) || info.is_reply !== false || info.reply_to_author !== null ||
          info.reply_level !== undefined && info.reply_level !== 0 || !object(share) ||
          share.reposted_post !== null || share.quoted_post !== null || share.quoted_attachment_post !== null) {
          return { status: "invalid_response" };
        }
      }
      if (operation.id === WEB_OPERATIONS.posts.id) {
        const feed = object(result.value) ? webConnection(result.value.mediaData) : null;
        if (feed === null || feed.more) return { status: "invalid_response" };
      }
      return result;
    },
  };
  return createWebApiReader(guarded, account, now);
}

/** Shared public observation only; neither owner approval nor selected-image byte evidence. */
export function apiOriginalMatches(post: WebPost, account: WebAccount, text: string, attemptedAt: number, now: number): boolean {
  const { candidate, user } = post, evidence = candidate.evidence;
  return Number.isSafeInteger(attemptedAt) && attemptedAt > 0 && Number.isSafeInteger(now) && now >= attemptedAt &&
    user.id === account.webId && user.username === account.username && candidate.username === account.username &&
    candidate.text === text && !post.isReply && post.replyToUsername === null &&
    (post.replyLevel === null || post.replyLevel === 0) && evidence.quoted === false &&
    Number.isSafeInteger(evidence.publishedAt) && evidence.publishedAt >= attemptedAt - 1000 && evidence.publishedAt <= now + 1000;
}

/** BarcelonaComposerAPI's synchronous response names a media PK, not a journal FBID or a Relay ID. */
function configuredText(raw: unknown, username: string): ConfiguredText | null {
  if (!object(raw) || raw.status !== "ok" || !object(raw.media)) return null;
  const { pk, code, permalink } = raw.media;
  if (typeof pk !== "string" || typeof code !== "string" || typeof permalink !== "string") return null;
  const ref = postReference(permalink);
  return ref !== null && ref.username === username && ref.mediaId === pk && ref.code === code ? { mediaId: pk, permalink } : null;
}

/** One standalone text configure, never a reply, quote, repost, media upload or asynchronous/backoff submission. */
function textConfigure(text: string, uploadId: string): Readonly<Record<string, string>> {
  return {
    audience: "default", caption: text, upload_id: uploadId, publish_mode: "text_post", should_include_permalink: "true",
    creator_geo_gating_info: JSON.stringify({ whitelist_country_codes: [] }), internal_features: "",
    text_post_app_info: JSON.stringify({
      excluded_inline_media_ids: "[]", gif_media_id: null, is_genai_invocation_post: false,
      is_reply_approval_enabled: false, is_spoiler_media: false, reply_control: 0, snippet_attachment: null,
      tag_header: null, text_with_entities: { entities: [], text },
    }),
  };
}

/** Internal transport only: the controller must reserve its exact approved intent before calling publish. */
export async function createApiTextPublisher(options: {
  readonly expectedUsername: string;
  readonly browserUserId: string;
}, settings: ApiReviewSettings): Promise<ApiTextPublisher> {
  const account = { webId: options.browserUserId, username: options.expectedUsername.toLowerCase() };
  if (!WEB_ID.test(account.webId) || !WEB_USERNAME.test(account.username)) throw new TypeError("Invalid API text account");
  const now = settings.now ?? Date.now;
  const session = await loadThreadsSession(settings.sessionPath, account, now());
  const http = createThreadsWebHttp(session, settings), reader = createApiOriginalReader(http, account, now);
  let closed = false, busy = false, used = false, sent = false;
  return {
    async publish(text) {
      if (closed || used) return sent ? { status: "uncertain" } : webBlocked("closed", "api_text_publisher_used");
      if (!text.trim() || [...text].length > 500) return webBlocked("invalid_input", "api_post_text");
      used = true; busy = true;
      try {
        const identity = await reader.freshIdentity();
        if (identity.status !== "ok") return identity;
        const attemptedAt = now(), uploadAt = Math.max(attemptedAt, lastUploadAt + 1);
        if (!Number.isSafeInteger(attemptedAt) || attemptedAt <= 0 || !Number.isSafeInteger(uploadAt)) {
          return webBlocked("invalid_input", "api_post_time");
        }
        lastUploadAt = uploadAt;
        // A possible send permanently consumes this publisher, even if its response/readback is lost.
        sent = true;
        const result = await http.rest("POST", "/api/v1/media/configure_text_only_post/", textConfigure(text, String(uploadAt)));
        const configured = result.status === "ok" ? configuredText(result.value, account.username) : null;
        if (configured === null) return { status: "uncertain" };
        const fresh = await reader.post(configured.permalink);
        if (fresh.status !== "ok" || fresh.value.mediaId !== configured.mediaId ||
          !apiOriginalMatches(fresh.value, account, text, attemptedAt, now()) ||
          fresh.value.candidate.evidence.textOnly !== true) return { status: "uncertain" };
        return { status: "published", id: fresh.value.candidate.id, permalink: fresh.value.candidate.permalink };
      } finally { busy = false; }
    },
    async close() {
      if (busy) throw new TypeError("Cannot close an active API text publisher");
      closed = true;
    },
  };
}
