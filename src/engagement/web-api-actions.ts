import { isRecord as object } from "../config/record";
import type { BrowserActionResult, BrowserCandidate, BrowserCommentResult, BrowserResult, IncomingComment, ReplyCard, ThreadsBrowser } from "./browser";
import type { WebPost } from "./web-api-data";
import type { createWebApiReader } from "./web-api-read";
import type { createThreadsWebHttp } from "../integrations/threads-web-http";
import type { WebAccount } from "../integrations/threads-session";
import type { createThreadsHttp, ThreadsHttpResult } from "../integrations/threads-http";
import { GRAPH_RESTRICTED } from "./official-incoming";
import { validAcknowledgementText } from "./reciprocity-comment";
import { WEB_OPERATIONS, graphFailure, postReference, sameWebPost, sameIncomingComment, webBlocked } from "./web-api-contracts";
import { createWebApiFollow } from "./web-api-follow";

export function createWebApiActions(context: {
  readonly http: ReturnType<typeof createThreadsWebHttp>; readonly reader: ReturnType<typeof createWebApiReader>;
  readonly account: WebAccount; readonly now: () => number;
  readonly run: <T>(work: () => Promise<T>) => Promise<T | ReturnType<typeof webBlocked>>;
  readonly checked: (candidate: BrowserCandidate, allowReply?: boolean) => Promise<BrowserResult<WebPost>>;
  readonly readComment: (card: ReplyCard, includeOwnReplies: boolean) => Promise<BrowserResult<{ readonly child: WebPost; readonly comment: IncomingComment }>>;
  readonly replyReceipt: (permalink: string, parent: WebPost, text: string, since: number) => Promise<BrowserResult<WebPost>>;
  /** The official Graph repost of a journal post ID; when present it performs reposts instead of the web mutation. */
  readonly officialRepost?: (postId: string) => Promise<ThreadsHttpResult<{ readonly id: string }>>;
  readonly officialReply?: ReturnType<typeof createThreadsHttp>["replyText"];
}): Pick<ThreadsBrowser, "plan" | "planRepost" | "planFollowBack" | "followBack" | "follow" | "like" | "likeComment" | "reply" | "replyToComment" | "repost"> {
  const { http, reader, account, now, run, checked, readComment, replyReceipt, officialRepost, officialReply } = context;
  const ok = <T>(value: T): BrowserResult<T> => ({ status: "ok", value });
  const missing = (detail: string) => webBlocked("missing_data", detail);
  const uncertain = new Set<string>();
  let lastUpload = 0;
  const { profileState, followTarget } = createWebApiFollow({ http, reader, account, uncertain, run });
  async function likePost(candidate: BrowserCandidate, incoming?: IncomingComment): Promise<BrowserActionResult> {
    const key = `like:${candidate.id}`;
    if (uncertain.has(key)) return { status: "uncertain" };
    let attempted = false;
    const result = await run(async (): Promise<BrowserActionResult> => {
      let before: BrowserResult<WebPost>;
      if (incoming) {
        const fresh = await readComment({ commenter: incoming.evidence.commenter,
          replyPath: new URL(incoming.evidence.replyPermalink).pathname, cardAt: incoming.evidence.repliedAt }, true);
        if (fresh.status === "blocked") return fresh;
        if (!sameIncomingComment(fresh.value.comment, incoming)) return missing("incoming_comment_changed");
        before = ok(fresh.value.child);
      } else before = await checked(candidate);
      if (before.status === "blocked") return before;
      if (before.value.candidate.evidence?.liked === true) return { status: "already" };
      const viewer = await reader.freshIdentity();
      if (viewer.status === "blocked") return viewer;
      attempted = true; uncertain.add(key);
      const response = await http.graphql(WEB_OPERATIONS.like, { mediaID: before.value.mediaId, requestData: {} });
      if (response.status !== "ok") return { status: "uncertain" };
      const media = object(response.value) && object(response.value.record) ? response.value.record.media : null;
      if (!object(media) || media.id !== before.value.providerId || media.has_liked !== true) return { status: "uncertain" };
      const after = await reader.post(candidate.permalink);
      if (after.status === "blocked" || !sameWebPost(before.value, after.value) || after.value.candidate.evidence?.liked !== true) {
        return { status: "uncertain" };
      }
      uncertain.delete(key);
      return { status: "done" };
    });
    return attempted && result.status === "blocked" ? { status: "uncertain" } : result;
  }
  async function repost(candidate: BrowserCandidate): Promise<BrowserActionResult> {
    const key = `repost:${candidate.id}`;
    if (uncertain.has(key)) return { status: "uncertain" };
    let attempted = false;
    const result = await run(async (): Promise<BrowserActionResult> => {
      const before = await checked(candidate);
      if (before.status === "blocked") return before;
      const permission = await reader.repostState(before.value);
      if (permission.status === "blocked") return permission;
      if (permission.value === "already") return { status: "already" };
      const viewer = await reader.freshIdentity();
      if (viewer.status === "blocked") return viewer;
      attempted = true; uncertain.add(key);
      const readBack = async (): Promise<BrowserActionResult> => {
        const viewer = await reader.freshIdentity();
        if (viewer.status === "blocked") return { status: "uncertain" };
        const after = await reader.post(candidate.permalink);
        if (after.status === "blocked" || !sameWebPost(before.value, after.value) || after.value.candidate.evidence?.reposted !== true) {
          return { status: "uncertain" };
        }
        uncertain.delete(key);
        return { status: "done" };
      };
      if (officialRepost !== undefined) {
        // The official API performs the repost and the same canonical web read-back proves it. Only a definite refusal (an API
        // error or rejected input) that a fresh read shows had no effect falls through to the web mutation; anything else stays
        // with the read-back, so an unknown official outcome is never sent again through the web.
        const official = await officialRepost(candidate.id);
        if (official.status === "account_mismatch") {
          attempted = false; uncertain.delete(key);
          return graphFailure(official, "repost", now());
        }
        if (official.status !== "api_error" && official.status !== "invalid_input") return await readBack();
        const failure = graphFailure(official, "repost", now());
        if (failure.reason === "rate_limit" || failure.detail === GRAPH_RESTRICTED) {
          attempted = false; uncertain.delete(key);
          return failure;
        }
        const recheck = await reader.repostState(before.value);
        if (recheck.status === "blocked") return { status: "uncertain" };
        if (recheck.value === "already") return await readBack();
        attempted = false; uncertain.delete(key);
        const fallbackViewer = await reader.freshIdentity();
        if (fallbackViewer.status === "blocked") return fallbackViewer;
        attempted = true; uncertain.add(key);
      }
      const response = await http.graphql(WEB_OPERATIONS.repost, { mediaID: before.value.mediaId, containerModule: null });
      if (response.status !== "ok") return { status: "uncertain" };
      const wrapper = object(response.value) && object(response.value.record) ? response.value.record.repost : null;
      const info = object(wrapper) ? wrapper.text_post_app_info : null;
      const share = object(info) ? info.share_info : null;
      const original = object(share) ? share.reposted_post : null;
      const originalInfo = object(original) ? original.text_post_app_info : null;
      const originalShare = object(originalInfo) ? originalInfo.share_info : null;
      if (!object(wrapper) || typeof wrapper.id !== "string" || !wrapper.id || wrapper.id.startsWith("temp-") ||
        wrapper.id === before.value.providerId || !object(original) || original.id !== before.value.providerId ||
        !object(originalShare) || originalShare.is_reposted_by_viewer !== true) return { status: "uncertain" };
      return await readBack();
    });
    return attempted && result.status === "blocked" ? { status: "uncertain" } : result;
  }
  async function dispatchReply(parent: WebPost, text: string): Promise<BrowserCommentResult> {
    const key = `reply:${parent.candidate.id}`;
    if (uncertain.has(key)) return { status: "uncertain" };
    if (parent.candidate.evidence?.canReply !== true || parent.candidate.evidence.replied !== false) {
      return missing("reply_unavailable_or_already_sent");
    }
    const viewer = await reader.freshIdentity();
    if (viewer.status === "blocked") return viewer;
    const since = Math.floor(now() / 1000) * 1000;
    lastUpload = Math.max(now(), lastUpload + 1);
    uncertain.add(key);
    try {
      if (officialReply !== undefined) {
        const sent = await officialReply({ text, replyTo: parent.candidate.id });
        if (sent.status === "account_mismatch") return graphFailure(sent, "reply", now());
        if (sent.status !== "api_error" && sent.status !== "invalid_input") {
          const viewer = await reader.freshIdentity();
          if (viewer.status === "blocked") return { status: "uncertain" };
          const replies = await reader.replies(parent);
          if (replies.status === "blocked") return { status: "uncertain" };
          const matches = replies.value.filter(post => post.user.id === account.webId &&
            post.candidate.username === account.username && post.candidate.text === text &&
            post.candidate.evidence.publishedAt >= since && post.candidate.evidence.publishedAt <= now());
          if (matches.length !== 1 || matches[0] === undefined) return { status: "uncertain" };
          const permalink = matches[0].candidate.permalink;
          const receipt = await replyReceipt(permalink, parent, text, since);
          if (receipt.status === "blocked") return { status: "uncertain" };
          uncertain.delete(key);
          return { status: "done", permalink };
        }
        const failure = graphFailure(sent, "reply", now());
        if (failure.reason === "rate_limit" || failure.detail === GRAPH_RESTRICTED) {
          uncertain.delete(key);
          return failure;
        }
        const fresh = await reader.post(parent.candidate.permalink);
        if (fresh.status === "blocked" || !sameWebPost(parent, fresh.value) ||
          fresh.value.candidate.evidence.replied !== false || !fresh.value.candidate.evidence.canReply) {
          return { status: "uncertain" };
        }
        uncertain.delete(key);
        const fallbackViewer = await reader.freshIdentity();
        if (fallbackViewer.status === "blocked") return fallbackViewer;
        uncertain.add(key);
      }
      const response = await http.rest("POST", "/api/v1/media/configure_text_only_post/", {
        caption: text, upload_id: String(lastUpload), publish_mode: "text_post", should_include_permalink: "true",
        audience: "default", text_post_app_info: JSON.stringify({
          reply_id: parent.mediaId, reply_control: 0, is_reply_approval_enabled: false,
          text_with_entities: { entities: [], text }, excluded_inline_media_ids: "[]",
        }),
      });
      if (response.status !== "ok" || !object(response.value) || response.value.status !== "ok" ||
        !object(response.value.media)) return { status: "uncertain" };
      const media = response.value.media;
      if (typeof media.permalink !== "string" || typeof media.pk !== "string" ||
        postReference(media.permalink)?.username !== account.username ||
        postReference(media.permalink)?.mediaId !== media.pk || typeof media.code !== "string" ||
        !media.permalink.endsWith(`/post/${media.code}`)) return { status: "uncertain" };
      const receipt = await replyReceipt(media.permalink, parent, text, since);
      if (receipt.status === "blocked" || receipt.value.mediaId !== media.pk) return { status: "uncertain" };
      uncertain.delete(key);
      return { status: "done", permalink: receipt.value.candidate.permalink };
    } catch (error) {
      if (!(error instanceof Error)) throw error;
      return { status: "uncertain" };
    }
  }
  return {
    planFollowBack: target => run(() => profileState(target, true)),
    followBack: target => followTarget(target, true),
    plan: candidate => run(async () => {
      const post = await checked(candidate);
      if (post.status === "blocked") return post;
      const follow = await profileState(post.value.user, false);
      return follow.status === "blocked" ? follow : follow.value === "requested" ? missing("follow_request_pending") :
        ok({ follow: follow.value, like: post.value.candidate.evidence?.liked === true ? "already" : "ready" });
    }),
    planRepost: candidate => run(async () => {
      const post = await checked(candidate);
      return post.status === "blocked" ? post : reader.repostState(post.value);
    }),
    follow: async candidate => {
      if (uncertain.has(`follow-name:${candidate.username}`)) return { status: "uncertain" };
      const fresh = await run(() => checked(candidate));
      if (fresh.status === "blocked") return fresh;
      const result = await followTarget(fresh.value.user, false, fresh.value.mediaId);
      return result.status === "blocked" ? result :
        { status: result.status === "requested" ? "uncertain" : result.status };
    },
    like: candidate => likePost(candidate),
    likeComment: comment => likePost({
      id: comment.evidence.replyId, username: comment.evidence.commenter, text: comment.body, permalink: comment.evidence.replyPermalink,
    }, comment),
    reply: (candidate, text) => run(async () => {
      if (uncertain.has(`reply:${candidate.id}`)) return { status: "uncertain" };
      if (!text.trim() || text.length > 500) return webBlocked("invalid_input", "reply_text");
      const parent = await checked(candidate);
      return parent.status === "blocked" ? parent : dispatchReply(parent.value, text);
    }),
    replyToComment: (comment, text) => run(async () => {
      if (uncertain.has(`reply:${comment.evidence.replyId}`)) return { status: "uncertain" };
      if (!validAcknowledgementText(text)) return webBlocked("invalid_input", "acknowledgement_text");
      const fresh = await readComment({ commenter: comment.evidence.commenter,
        replyPath: new URL(comment.evidence.replyPermalink).pathname, cardAt: comment.evidence.repliedAt }, true);
      if (fresh.status === "blocked") return fresh;
      return sameIncomingComment(fresh.value.comment, comment) ? dispatchReply(fresh.value.child, text) : missing("incoming_comment_changed");
    }),
    repost,
  };
}
