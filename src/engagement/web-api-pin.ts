import { isRecord as object } from "../config/record";
import { WEB_ID, WEB_OPERATIONS, postVariables } from "./web-api-contracts";
import { createWebApiViewer } from "./web-api-viewer";
import { createThreadsWebHttp } from "../integrations/threads-web-http";
import { loadThreadsSession, type WebAccount } from "../integrations/threads-session";

export type PinReplyResult =
  | { readonly status: "known_success" | "unknown" }
  | { readonly status: "known_refusal"; readonly reason: string }
  | { readonly status: "not_sent" | "no_effect"; readonly reason: string; readonly retryAt?: number };
export interface ReplyPin {
  pinReplyToParent(replyId: string): Promise<PinReplyResult>;
  pinnedToParent(replyId: string): Promise<boolean | null>;
}

/** The shipped web mutation, through the same protected session and fresh viewer proof as other web effects. */
export function createWebApiReplyPin(http: Pick<ReturnType<typeof createThreadsWebHttp>, "read" | "graphql" | "identityVersion">,
  account: WebAccount): ReplyPin {
  const viewer = createWebApiViewer(http, account);
  return {
    async pinReplyToParent(replyId) {
      if (!WEB_ID.test(replyId)) return { status: "not_sent", reason: "invalid_reply_id" };
      const identity = await viewer.freshIdentity();
      if (identity.status !== "ok") return { status: "not_sent", reason: identity.detail ?? identity.reason,
        ...(identity.retryAt === undefined ? {} : { retryAt: identity.retryAt }) };
      const result = await http.graphql({ id: "35549034021410458", name: "useTHPinReplyMutationPinMutation",
        path: "/api/graphql", mutation: true }, { post_id: replyId });
      if (result.status !== "ok") return result.status === "uncertain" || result.status === "network"
        ? { status: "unknown" } : { status: "no_effect", reason: result.status === "provider_error"
          ? `provider_error:${result.httpStatus}:${result.code ?? "none"}${result.message ? `:${result.message}` : ""}` : result.status,
          ...(result.status === "rate_limited" ? { retryAt: result.retryAt } : {}) };
      const response = object(result.value) ? result.value.data ?? result.value.xdt_api__v1__text_feed__pin_post_to_parent_post : null;
      if (object(response) && response.status === "fail") return { status: "known_refusal",
        reason: typeof response.message === "string" && response.message.trim()
          ? Array.from(response.message.trim()).slice(0, 256).join("") : "pin_post_to_parent_post_fail" };
      if (object(response) && object(response.pinned_post_info) &&
        response.pinned_post_info.is_pinned_to_parent_post === true) return { status: "known_success" };
      return { status: "unknown" };
    },
    async pinnedToParent(replyId) {
      if (!WEB_ID.test(replyId) || (await viewer.freshIdentity()).status !== "ok") return null;
      const result = await http.graphql(WEB_OPERATIONS.target, { postID: replyId, ...postVariables() });
      if (result.status !== "ok" || !viewer.viewerMatches(result.value)) return null;
      const media = object(result.value) ? result.value.media : null;
      const info = object(media) ? media.text_post_app_info : null;
      const pinned = object(info) ? object(info.pinned_post_info) &&
        typeof info.pinned_post_info.is_pinned_to_parent_post === "boolean"
        ? info.pinned_post_info.is_pinned_to_parent_post : info.is_pinned_to_parent_post : undefined;
      return object(media) && media.pk === replyId && object(media.user) && media.user.pk === account.webId &&
        media.user.username === account.username && object(info) && info.is_reply === true &&
        typeof pinned === "boolean" ? pinned : null;
    },
  };
}

export async function openWebApiReplyPin(options: {
  readonly sessionPath: string;
  readonly account: WebAccount;
  readonly now: () => number;
  readonly fetch?: (request: Request) => Promise<Response>;
  readonly onRateLimit?: (retryAt: number) => Promise<void>;
}): Promise<ReplyPin> {
  const session = await loadThreadsSession(options.sessionPath, options.account, options.now());
  return createWebApiReplyPin(createThreadsWebHttp(session, options), options.account);
}
