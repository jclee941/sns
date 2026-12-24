import type { BrowserCandidate, BrowserResult, CommenterEvidence, IncomingComment, ReactionEvidence, ReplyCard, ThreadsBrowser } from "./browser";
import { scopedReadFailure } from "./browser";
import type { IncomingCommentState } from "./browser-comments";
import { WEB_REACTION_SOURCE, reactionCardKey } from "./browser-reactions";
import { createWebApiReader, webBlocked } from "./web-api-read";
import type { WebPost } from "./web-api-data";
import { WEB_ID, WEB_ORIGIN, WEB_USERNAME, graphFailure, postReference, sameWebPost } from "./web-api-contracts";
import { GRAPH_RESTRICTED, officialPermalink } from "./official-incoming";
import { createWebApiActions } from "./web-api-actions";
import { createThreadsWebHttp } from "../integrations/threads-web-http";
import { loadThreadsSession } from "../integrations/threads-session";
import type { WebAccount } from "../integrations/threads-session";
import { createThreadsHttp } from "../integrations/threads-http";
import type { ThreadsHttpResult } from "../integrations/threads-http";
import { recentOwnPosts, RECENT_OWN_LIMIT } from "./recent-own-posts";

const ok = <T>(value: T): BrowserResult<T> => ({ status: "ok", value });
const missing = (detail: string) => webBlocked("missing_data", detail);

export async function createThreadsWebApi(options: {
  readonly sessionPath: string;
  readonly account: WebAccount;
  /** This independent app-scoped identity is used ONLY for official readback, never for an effect. */
  readonly official?: { readonly token: string; readonly userId: string };
  /** The caller's official Graph repost; reposts use it instead of the web mutation, and the web keeps reads and what the API cannot do. */
  readonly officialRepost?: (postId: string) => Promise<ThreadsHttpResult<{ readonly id: string }>>;
  readonly officialReply?: ReturnType<typeof createThreadsHttp>["replyText"];
  readonly officialSearch?: ReturnType<typeof createThreadsHttp>["keywordSearch"];
  readonly now?: () => number;
  readonly onRateLimit?: (retryAt: number) => Promise<void>;
}): Promise<ThreadsBrowser & {
  readonly incomingCommentState: (card: ReplyCard) => Promise<BrowserResult<IncomingCommentState>>;
  readonly incomingRepliesPage: (permalink: string, after: string | null) => Promise<BrowserResult<{
    readonly rows: readonly { readonly id: string; readonly path: string; readonly commenter: string }[];
    readonly branches: readonly string[]; readonly after: string | null;
  }>>;
}> {
  const now = options.now ?? Date.now, account = options.account;
  if (!WEB_ID.test(account.webId) || !WEB_USERNAME.test(account.username)) throw new TypeError("Invalid web account");
  const session = await loadThreadsSession(options.sessionPath, account, now());
  const http = createThreadsWebHttp(session, { now, onRateLimit: options.onRateLimit }), reader = createWebApiReader(http, account, now);
  const official = options.official === undefined ? null : createThreadsHttp({
    token: options.official.token, expectedAppId: options.official.userId, expectedUsername: account.username, now,
  });
  let closed = false, busy = false;
  const observed = new Map<string, string>();
  async function run<T>(work: () => Promise<T>): Promise<T | ReturnType<typeof webBlocked>> {
    if (closed) return webBlocked("closed", "web_api_closed");
    if (busy) return webBlocked("browser_error", "concurrent_operation");
    busy = true;
    try { return await work(); }
    catch (error) {
      if (!(error instanceof Error)) throw error;
      // Provider data, request URLs, headers and exception messages never escape this boundary.
      return webBlocked("browser_error", "web_api_exception");
    } finally { busy = false; }
  }
  async function checked(candidate: BrowserCandidate, allowReply = false): Promise<BrowserResult<WebPost>> {
    if (!WEB_ID.test(candidate.id) || !WEB_USERNAME.test(candidate.username) || candidate.username === account.username ||
      postReference(candidate.permalink)?.username !== candidate.username) return webBlocked("invalid_input", "candidate");
    const found = await reader.post(candidate.permalink);
    if (found.status === "blocked") return found;
    if (found.value.candidate.id !== candidate.id || found.value.candidate.text !== candidate.text ||
      candidate.webActorId !== undefined && found.value.user.id !== candidate.webActorId) return missing("web_candidate_changed");
    if ((!allowReply && found.value.isReply) || found.value.candidate.evidence?.quoted !== false) return missing("non_original_post");
    return found;
  }
  async function readComment(card: ReplyCard, includeOwnReplies: boolean): Promise<BrowserResult<{
    readonly child: WebPost; readonly comment: IncomingComment; readonly replyLevel: number;
  }>> {
    if (!WEB_USERNAME.test(card.commenter) || card.commenter === account.username ||
      postReference(WEB_ORIGIN + card.replyPath)?.username !== card.commenter) return webBlocked("invalid_input", "reply_card");
    const child = await reader.post(WEB_ORIGIN + card.replyPath);
    if (child.status === "blocked") return child;
    if (!child.value.isReply || child.value.replyToUsername !== account.username) return missing("not_reply_to_owner");
    const parent = await reader.parent(child.value);
    if (parent.status === "blocked") return parent;
    if (parent.value.user.id !== account.webId || parent.value.candidate.username !== account.username ||
      (!includeOwnReplies && parent.value.isReply) || parent.value.candidate.id === child.value.candidate.id ||
      parent.value.candidate.evidence.publishedAt > child.value.candidate.evidence.publishedAt) return missing("web_comment_parent");
    const evidence: CommenterEvidence = {
      commenter: card.commenter, commenterWebId: child.value.user.id,
      parentId: parent.value.candidate.id, parentPermalink: parent.value.candidate.permalink,
      replyId: child.value.candidate.id, replyPermalink: child.value.candidate.permalink,
      repliedAt: child.value.candidate.evidence.publishedAt,
    };
    return ok({ child: child.value, comment: { evidence, body: child.value.candidate.text, parentText: parent.value.candidate.text,
      replyLevel: parent.value.childReplyLevel }, replyLevel: parent.value.childReplyLevel });
  }
  async function replyReceipt(permalink: string, parent: WebPost, text: string, since: number): Promise<BrowserResult<WebPost>> {
    const child = await reader.post(permalink);
    if (child.status === "blocked") return child;
    const post = child.value;
    if (!post.isReply || post.user.id !== account.webId || post.candidate.username !== account.username ||
      post.candidate.text !== text || post.candidate.id === parent.candidate.id ||
      post.candidate.evidence.publishedAt < since || post.candidate.evidence.publishedAt > now()) return missing("web_own_reply_association");
    const direct = await reader.parent(post);
    return direct.status === "blocked" ? direct : sameWebPost(direct.value, parent) ? child : missing("web_own_reply_parent");
  }
  async function scan(limit: number) {
    const found = await reader.activity(limit);
    if (found.status === "ok") for (const card of found.value.items) {
      observed.set(`${reactionCardKey(card)}:${card.cardAt}`, JSON.stringify(card));
    }
    return found;
  }
  const actions = createWebApiActions({ http, reader, account, now, run, checked, readComment, replyReceipt,
    ...(options.officialRepost === undefined ? {} : { officialRepost: options.officialRepost }),
    ...(options.officialReply === undefined ? {} : { officialReply: options.officialReply }) });
  return {
    ...actions,
    identity: () => run(() => reader.identity()),
    recentOwnPosts: () => run(async () => {
      const identity = await reader.identity();
      if (identity.status === "blocked") return identity;
      const found = await reader.posts(account.username, RECENT_OWN_LIMIT);
      return found.status === "blocked" ? found : ok(recentOwnPosts(account.username, "threads-web-graphql", now(),
        found.value.filter(post => post.user.id === account.webId).map(post => ({
          id: post.candidate.id, username: post.user.username, permalink: post.candidate.permalink,
          text: post.candidate.text, publishedAt: post.candidate.evidence.publishedAt,
          original: !post.isReply && !post.candidate.evidence.quoted,
        }))));
    }),
    followers: maxPages => run(() => reader.followers(maxPages)),
    activityCards: limit => run(() => scan(limit)),
    inboundAuthors: limit => run(async () => {
      const found = await scan(limit);
      return found.status === "blocked" ? found : ok([...new Set(found.value.items.map(card => card.actor))].slice(0, limit));
    }),
    replyCards: limit => run(async () => {
      const found = await scan(limit);
      return found.status === "blocked" ? found : ok(found.value.items.flatMap(card => card.kind === "reply"
        ? [{ commenter: card.actor, replyPath: card.replyPath, cardAt: card.cardAt }] : []));
    }),
    commenterProof: (card, settings) => run(async () => {
      const found = await readComment(card, settings?.includeOwnReplies === true);
      return found.status === "blocked" ? found : ok(found.value.comment.evidence);
    }),
    incomingComment: card => run(async () => {
      const found = await readComment(card, true);
      return found.status === "blocked" ? found : ok(found.value.comment);
    }),
    incomingCommentState: (card: ReplyCard) => run(async (): Promise<BrowserResult<IncomingCommentState>> => {
      const found = await readComment(card, true);
      if (found.status === "blocked") return found;
      const evidence = found.value.child.candidate.evidence;
      return ok({ comment: found.value.comment, replyable: evidence.canReply && !evidence.replied,
        replyLevel: found.value.replyLevel });
    }),
    incomingRepliesPage: (permalink, after) => run(async () => {
      const found = await reader.incomingRepliesPage(permalink, after);
      return found.status === "blocked" ? found : ok({ after: found.value.after,
        branches: found.value.rows.map(post => post.candidate.permalink),
        rows: found.value.rows.filter(post => found.value.owned && post.user.username !== account.username).map(post => ({
          id: post.candidate.id, path: new URL(post.candidate.permalink).pathname, commenter: post.user.username,
        })) });
    }),
    reactionEvidence: card => run(async (): Promise<BrowserResult<ReactionEvidence>> => {
      if (observed.get(`${reactionCardKey(card)}:${card.cardAt}`) !== JSON.stringify(card)) return missing("web_notification_not_observed");
      if (card.kind === "reply") return webBlocked("invalid_input", "reply_uses_commenter_proof");
      if (card.kind === "follow") {
        const person = await reader.user(card.actor);
        if (person.status === "blocked") return person;
        const fresh = await reader.profile(person.value);
        if (fresh.status === "blocked") return fresh;
        return fresh.value.relation?.followedBy === true
          ? ok({ source: WEB_REACTION_SOURCE, kind: "follow", actor: card.actor, cardAt: card.cardAt, followedBy: true })
          : scopedReadFailure(missing("web_not_a_follower"), "target");
      }
      const parent = await reader.post(WEB_ORIGIN + card.parentPath);
      if (parent.status === "blocked") return parent;
      if (parent.value.user.id !== account.webId || parent.value.candidate.username !== account.username ||
        parent.value.candidate.evidence.publishedAt > card.cardAt) return missing("web_reaction_parent");
      return ok({ source: WEB_REACTION_SOURCE, kind: card.kind, actor: card.actor, cardAt: card.cardAt,
        parentId: parent.value.candidate.id, parentPermalink: parent.value.candidate.permalink });
    }),
    latestPost: username => run(async () => {
      if (!WEB_USERNAME.test(username)) return webBlocked("invalid_input", "username");
      const found = await reader.posts(username);
      if (found.status === "blocked") return found;
      const originals = found.value.filter(post => !post.isReply && post.candidate.evidence?.quoted === false)
        .sort((a, b) => b.candidate.evidence.publishedAt - a.candidate.evidence.publishedAt);
      const latest = originals[0];
      if (!latest) return scopedReadFailure(missing("web_original_unavailable"), "target");
      const fresh = await reader.post(latest.candidate.permalink);
      return fresh.status === "blocked" ? fresh : sameWebPost(latest, fresh.value) ? ok(fresh.value.candidate) :
        scopedReadFailure(missing("web_latest_changed"), "target");
    }),
    persistedReply: input => run(async () => {
      if (!WEB_USERNAME.test(input.parentUsername) || input.parentUsername === account.username || !WEB_ID.test(input.parentId) ||
        !input.text.trim() || input.text.length > 500 || !Number.isSafeInteger(input.since) || input.since < 0 || input.since > now()) {
        return webBlocked("invalid_input", "persisted_reply");
      }
      let permalink: string | undefined;
      if (official !== null) {
        const identity = await official.identity();
        if (identity.status === "ok") {
          const parent = await official.post(input.parentId);
          if (parent.status === "ok" && parent.value.id === input.parentId && parent.value.username === input.parentUsername &&
            parent.value.is_reply === false) permalink = parent.value.permalink;
        }
      }
      if (permalink === undefined) {
        const posts = await reader.posts(input.parentUsername);
        if (posts.status === "blocked") return posts;
        const parents = posts.value.filter(post => post.candidate.id === input.parentId && !post.isReply);
        if (parents.length !== 1) return missing("web_persisted_reply_parent");
        permalink = parents[0].candidate.permalink;
      }
      const parent = await reader.post(permalink);
      if (parent.status === "blocked") return parent;
      if (parent.value.candidate.id !== input.parentId || parent.value.candidate.username !== input.parentUsername || parent.value.isReply) {
        return missing("web_persisted_reply_parent");
      }
      const replies = await reader.replies(parent.value);
      if (replies.status === "blocked") return replies;
      const matches = replies.value.filter(post => post.user.id === account.webId && post.candidate.username === account.username &&
        post.candidate.text === input.text && post.candidate.evidence.publishedAt >= input.since);
      if (matches.length !== 1) return missing("web_persisted_reply_ambiguous_or_absent");
      const child = await replyReceipt(matches[0].candidate.permalink, parent.value, input.text, input.since);
      return child.status === "blocked" ? child : ok({ permalink: child.value.candidate.permalink, parent: parent.value.candidate });
    }),
    discover: (query, limit, include) => run(async () => {
      if (!query.trim() || query.length > 200 || !Number.isInteger(limit) || limit < 1 || limit > 50) {
        return webBlocked("invalid_input", "search");
      }
      if (options.officialSearch !== undefined) {
        const found = await options.officialSearch(query, limit);
        if (found.status === "ok") {
          const candidates: BrowserCandidate[] = [], seen = new Set<string>();
          let excluded = false;
          for (const post of found.value.data.slice(0, limit)) {
            if (post.username?.toLowerCase() === account.username || post.is_reply !== false ||
              post.is_quote_post !== false || seen.has(post.id)) continue;
            const permalink = officialPermalink(post);
            if (permalink === null || post.username === undefined) return missing("graph_search_permalink");
            seen.add(post.id);
            if (include?.({ id: post.id, username: post.username.toLowerCase() }) === false) { excluded = true; continue; }
            const fresh = await reader.post(permalink);
            if (fresh.status === "blocked") return fresh;
            const candidate = fresh.value.candidate;
            if (candidate.id !== post.id || candidate.username !== post.username?.toLowerCase() ||
              candidate.text !== (post.text ?? "") || fresh.value.isReply || candidate.evidence?.quoted !== false) {
              return missing("graph_search_original_changed");
            }
            candidates.push(candidate);
          }
          if (candidates.length > 0 || excluded) return ok(candidates);
          // Empty or own-only API results do not prove public-search access; retain web discovery.
        } else {
          const failure = graphFailure(found, "search", now());
          if (failure.reason === "identity_mismatch" || failure.reason === "rate_limit" || failure.detail === GRAPH_RESTRICTED) {
            return failure;
          }
        }
      }
      const found = await reader.search(query, limit, include);
      return found.status === "blocked" ? found : ok(found.value.map(post => post.candidate));
    }),
    close: async () => {
      if (busy) throw new TypeError("Cannot close during an adapter operation");
      closed = true;
    },
  };
}
