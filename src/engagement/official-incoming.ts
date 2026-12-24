import type { BrowserBlocked, BrowserCommentResult, BrowserResult, IncomingComment } from "./browser";
import { GRAPH_RATE_CODES, GRAPH_WAIT_MS, type createThreadsHttp, type ThreadsHttpFailure, type ThreadsHttpResult, type ThreadsPage, type ThreadsPost } from "../integrations/threads-http";
import { recentOwnPosts } from "./recent-own-posts";

type OfficialHttp = Pick<ReturnType<typeof createThreadsHttp>, "identity" | "post" | "ownPosts" | "replies" | "conversation" | "replyText"> &
  Partial<Pick<ReturnType<typeof createThreadsHttp>, "moderationReplies" | "hideStatus" | "hideReply">>;
/** A Graph-verified incoming comment. Its IDs are Graph media IDs; `rootId` is the top-level post of its reply tree. */
export type OfficialComment = { readonly comment: IncomingComment; readonly rootId: string };
export type OfficialPage = { readonly rows: readonly ThreadsPost[]; readonly after: string | null };
/** Detail of a Graph refusal for an account-level activity restriction (never a per-comment refusal). */
export const GRAPH_RESTRICTED = "graph_account_restricted";
const ORIGIN = "https://www.threads.com";
const REPLY_CLOCK_SKEW_MS = 5000;
/** Shared with the approved Graph publisher so both classify provider waits and timestamps identically. */
export { GRAPH_RATE_CODES, GRAPH_WAIT_MS, time as graphTime };
const PERMALINK = /^https:\/\/(?:www\.)?threads\.(?:com|net)\/@([a-z0-9._]{1,30})\/post\/([A-Za-z0-9_-]{1,64})\/?$/;

/** Graph permalinks may name either Threads host. The canonical form is the one every journal proof uses, bound to the author. */
export function officialPermalink(post: ThreadsPost): string | null {
  const match = PERMALINK.exec(post.permalink ?? "");
  return match?.[1] !== undefined && match[1] === post.username?.toLowerCase() ? `${ORIGIN}/@${match[1]}/post/${match[2]}` : null;
}
/** Reuses an account-bound ownPosts page; missing Graph text/date remain unknown. */
export const officialOwnPostContext = (owner: string, rows: readonly ThreadsPost[], observedAt: number) =>
  recentOwnPosts(owner, "threads-graph", observedAt, rows.map(post => ({
    id: post.id, username: post.username?.toLowerCase() ?? "", permalink: officialPermalink(post) ?? "",
    text: post.text ?? null, publishedAt: time(post.timestamp), original: post.is_reply === false && post.is_quote_post !== true,
  })));
function time(value: string | undefined): number | null {
  const parsed = value === undefined ? NaN : Date.parse(value.replace(/([+-]\d{2})(\d{2})$/, "$1:$2"));
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null;
}
const missing = (detail: string): BrowserBlocked => ({ status: "blocked", reason: "missing_data", detail });

/** Official reads and the single documented reply write. Graph likes do not exist, so this port never likes anything. */
export function createOfficialIncoming(http: OfficialHttp, account: string, now: () => number) {
  const owner = account.toLowerCase();
  /** A read refused by the provider names an object this transport cannot serve (private, deleted or unsupported):
   * `missing_data`, so callers may use the web transport. A refused write is a known no-effect refusal of the transport. */
  function blocked(failure: ThreadsHttpFailure, stage: string, write = false): BrowserBlocked {
    switch (failure.status) {
      case "api_error":
        if (failure.apiSubcode === 2207051) return { status: "blocked", reason: "browser_error", detail: GRAPH_RESTRICTED };
        if (failure.httpStatus === 429 || (failure.apiCode !== null && GRAPH_RATE_CODES.includes(failure.apiCode))) {
          return { status: "blocked", reason: "rate_limit", detail: `graph_${stage}_rate_limit`, retryAt: failure.retryAt ?? now() + GRAPH_WAIT_MS };
        }
        return write ? { status: "blocked", reason: "browser_error", detail: `graph_${stage}_refused` } : missing(`graph_${stage}_refused`);
      case "account_mismatch": return { status: "blocked", reason: "identity_mismatch", detail: `graph_${stage}_account` };
      case "invalid_input": return { status: "blocked", reason: "invalid_input", detail: `graph_${stage}_input` };
      case "missing_data": case "invalid_response": return missing(`graph_${stage}_${failure.status}`);
      case "network": case "uncertain": return { status: "blocked", reason: "browser_error", detail: `graph_${stage}_${failure.status}` };
      default: { const impossible: never = failure; return impossible; }
    }
  }
  async function page(result: Promise<ThreadsHttpResult<ThreadsPage>>, stage: string): Promise<BrowserResult<OfficialPage>> {
    const found = await result;
    return found.status === "ok" ? { status: "ok", value: { rows: found.value.data, after: found.value.after ?? null } } : blocked(found, stage);
  }
  /** The comment, its exact owner-authored direct parent and their shared root; a foreign parent is never relabeled. */
  async function comment(id: string): Promise<BrowserResult<OfficialComment>> {
    const child = await http.post(id);
    if (child.status !== "ok") return blocked(child, "comment");
    const reply = child.value, commenter = reply.username?.toLowerCase(), replyPermalink = officialPermalink(reply);
    const repliedAt = time(reply.timestamp), parentId = reply.replied_to?.id, rootId = reply.root_post?.id;
    if (reply.is_reply !== true || commenter === undefined || commenter === owner || replyPermalink === null ||
      repliedAt === null || parentId === undefined || rootId === undefined) return missing("graph_comment_shape");
    const parent = await http.post(parentId);
    if (parent.status !== "ok") return blocked(parent, "comment_parent");
    const direct = parent.value, parentPermalink = officialPermalink(direct), parentAt = time(direct.timestamp);
    if (direct.username?.toLowerCase() !== owner) return missing("graph_comment_foreign_parent");
    if (parentPermalink === null || parentAt === null || parentAt > repliedAt ||
      (direct.is_reply === true ? direct.root_post?.id !== rootId : direct.is_reply !== false || direct.id !== rootId)) {
      return missing("graph_comment_parent_association");
    }
    return { status: "ok", value: { rootId, comment: {
      evidence: { commenter, parentId, parentPermalink, replyId: reply.id, replyPermalink, repliedAt }, body: reply.text ?? "",
      ...(direct.text === undefined ? {} : { parentText: direct.text }),
    } } };
  }
  /** Every owner-authored direct child of one comment, across all reply pages. */
  async function ownChildren(commentId: string): Promise<BrowserResult<readonly ThreadsPost[]>> {
    const rows: ThreadsPost[] = [], cursors = new Set<string>();
    let after: string | undefined;
    for (let read = 0; read < 5; read++) {
      const found = await http.replies(commentId, 100, after);
      if (found.status !== "ok") return blocked(found, "replies");
      const own = found.value.data.filter(row => row.username?.toLowerCase() === owner);
      if (own.some(row => row.is_reply !== true || row.replied_to?.id !== commentId || officialPermalink(row) === null))
        return missing("graph_replies_parent_association");
      rows.push(...own);
      const next = found.value.after;
      if (found.value.data.length === 0 || next === undefined) return { status: "ok", value: rows };
      if (cursors.has(next)) return missing("graph_replies_pagination");
      cursors.add(next); after = next;
    }
    return missing("graph_replies_incomplete");
  }
  async function reply(target: OfficialComment, text: string, canDispatch: () => boolean = () => true): Promise<BrowserCommentResult> {
    const since = Math.floor(now() / 1000) * 1000, incomingId = target.comment.evidence.replyId;
    if (target.comment.parentText !== undefined) {
      const fresh = await comment(incomingId);
      if (fresh.status === "blocked") return fresh;
      // The web observer may attach its actor PK; Graph does not report that namespace.
      const { commenterWebId: _webActorId, ...graphEvidence } = target.comment.evidence;
      if (fresh.value.rootId !== target.rootId || fresh.value.comment.parentText !== target.comment.parentText ||
        fresh.value.comment.body !== target.comment.body ||
        Object.entries(graphEvidence).some(([key, value]) => Reflect.get(fresh.value.comment.evidence, key) !== value))
        return missing("graph_incoming_context_changed");
    }
    if (!canDispatch()) return missing("incoming_deadline");
    const receipt = (post: ThreadsPost): string | null => {
      const permalink = officialPermalink(post), at = time(post.timestamp);
      return permalink !== null && post.username?.toLowerCase() === owner && post.text === text && post.is_reply === true &&
        post.id !== incomingId && post.replied_to?.id === incomingId && post.root_post?.id === target.rootId &&
        at !== null && at >= since - REPLY_CLOCK_SKEW_MS && at <= now() + 60_000 ? permalink : null;
    };
    const sent = await http.replyText({ text, replyTo: incomingId });
    if (sent.status !== "ok" && sent.status !== "uncertain") return blocked(sent, "reply", true);
    if (sent.status === "ok") {
      const direct = await http.post(sent.value.id);
      const permalink = direct.status === "ok" ? receipt(direct.value) : null;
      if (permalink !== null) return { status: "done", permalink };
    }
    // The response ID may name the container, or the response was lost: only one exact fresh own child settles it.
    const children = await ownChildren(incomingId);
    const matches = children.status === "ok" ? children.value.flatMap(post => receipt(post) ?? []) : [];
    return matches.length === 1 && matches[0] !== undefined ? { status: "done", permalink: matches[0] } : { status: "uncertain" };
  }
  return {
    identity: async (): Promise<BrowserResult<string>> => {
      const found = await http.identity();
      return found.status === "ok" ? { status: "ok", value: found.value.username.toLowerCase() } : blocked(found, "identity");
    },
    comment,
    replyLevel: async (found: OfficialComment): Promise<BrowserResult<number>> => {
      let parent = found.comment.evidence.parentId, level = 1;
      const seen = new Set<string>();
      while (parent !== found.rootId) {
        if (seen.has(parent)) return missing("graph_ancestry_cycle");
        if (++level >= 8) return { status: "ok", value: 8 };
        seen.add(parent);
        const result = await http.post(parent);
        if (result.status !== "ok") return blocked(result, "ancestry");
        if (result.value.id !== parent || result.value.is_reply !== true ||
          result.value.root_post?.id !== found.rootId || result.value.replied_to?.id === undefined)
          return missing("graph_ancestry_shape");
        parent = result.value.replied_to.id;
      }
      return { status: "ok", value: level };
    },
    ownerReplied: async (commentId: string): Promise<BrowserResult<boolean>> => {
      const found = await ownChildren(commentId);
      return found.status === "ok" ? { status: "ok", value: found.value.length > 0 } : found;
    },
    reply,
    ownPosts: (after: string | null) => page(http.ownPosts(25, after ?? undefined), "posts"),
    conversation: (rootId: string, after: string | null) => page(http.conversation(rootId, 50, after ?? undefined), "conversation"),
    moderationReplies: (rootId: string, after: string | null): Promise<BrowserResult<OfficialPage>> =>
      http.moderationReplies === undefined ? Promise.resolve(missing("graph_moderation_unavailable"))
        : page(http.moderationReplies(rootId, 50, after ?? undefined), "moderation_replies"),
    hideStatus: async (id: string): Promise<BrowserResult<string>> => {
      if (http.hideStatus === undefined) return missing("graph_moderation_unavailable");
      const result = await http.hideStatus(id);
      return result.status === "ok" ? { status: "ok", value: result.value } : blocked(result, "hide_status");
    },
    hideReply: async (id: string): Promise<BrowserResult<true>> => {
      if (http.hideReply === undefined) return missing("graph_moderation_unavailable");
      const result = await http.hideReply(id);
      return result.status === "ok" ? { status: "ok", value: true } : blocked(result, "hide", true);
    },
  };
}
export type OfficialIncoming = ReturnType<typeof createOfficialIncoming>;
