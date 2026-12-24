import { observeMutation } from "./browser-network";
import type { NetworkPage, NetworkSdk } from "./browser-network";
import { loadOmowrightSdk, openOwnedTab } from "./browser-session";
import { inspect } from "./browser-dom";
import { dispatchRepost, locateOwnReply, ownReplyParentCode, replyToPost, verifyComment } from "./browser-post-actions";
import { dispatchPostAction } from "./browser-repost";
import { createFollowBackPort } from "./browser-followers";
import type { FollowBackPort, FollowBackResult, FollowBackTarget } from "./browser-followers";
import { searchOriginalPaths } from "./browser-search";
import { commenterEvidence, incomingCommentCheck, readReplyCards, readReplyPage, replyParentPath } from "./browser-comments";
import type { CommenterEvidence, IncomingComment, ReplyCard } from "./browser-comments";
import { validAcknowledgementText } from "./reciprocity-comment";
import { classifyActivity, followEvidence, parentEvidence, readActivityCards, readFollowFact } from "./browser-reactions";
import type { ActivityScan, ReactionCard, ReactionEvidence } from "./browser-reactions";
import type { BrowserCandidate, Inspection, InspectInput } from "./browser-dom";
import { createNativeIncomingPort } from "./browser-incoming";
import type { IncomingWeb } from "./incoming-comment-types";
import { recentOwnPosts, RECENT_OWN_LIMIT, type RecentOwnPosts } from "./recent-own-posts";
export type { BrowserCandidate } from "./browser-dom";
export type { FollowBackPort, FollowBackResult, FollowBackTarget, FollowerMember, FollowerRelation, FollowerScan, ProfileFollowState } from "./browser-followers";
export type { CommenterEvidence, CommenterProof, IncomingComment, ReplyCard } from "./browser-comments";
export type { ActivityScan, ReactionCard, ReactionEvidence, ReactionProof } from "./browser-reactions";
export type BrowserBlocked = {
  readonly status: "blocked";
  readonly reason: "identity_mismatch" | "missing_data" | "invalid_input" | "browser_error" | "closed" | "rate_limit";
  readonly detail: string;
  readonly retryAt?: number;
  /** Explicit native read provenance. Absence is unscoped and cannot authorize target-local recovery. */
  readonly nativeScope?: "target" | "instance";
};
export type BrowserResult<T> = { readonly status: "ok"; readonly value: T } | BrowserBlocked;
const readFailureScopes = new WeakMap<object, "target" | "instance">();
/** Keep trusted read provenance through in-process ports without changing serialized public failure contracts. */
export function scopedReadFailure<T extends BrowserBlocked>(failure: T, scope: "target" | "instance"): T {
  readFailureScopes.set(failure, scope);
  return failure;
}
export function readFailureScope(failure: object): "target" | "instance" | undefined {
  return "nativeScope" in failure && (failure.nativeScope === "target" || failure.nativeScope === "instance")
    ? failure.nativeScope : readFailureScopes.get(failure);
}
/** Read the author's exact original by journal FBID, never a provider media PK. */
export type OriginalPostReader = (input: { readonly username: string; readonly postId: string }) =>
  Promise<BrowserResult<BrowserCandidate>>;
export type BrowserActionResult = { readonly status: "done" | "already" | "uncertain" } | BrowserBlocked;
export type UnfollowResult = { readonly status: "done"; readonly proof: import("./unfollow-state").RelationshipProof } |
  { readonly status: "uncertain" } | BrowserBlocked;
export type BrowserCommentResult = { readonly status: "done" | "already"; readonly permalink: string } |
  { readonly status: "uncertain" } | BrowserBlocked;
/** Rejection-only selection from list evidence; an included result still requires canonical verification. */
export type DiscoveryFilter = (candidate: Pick<BrowserCandidate, "id" | "username" | "webActorId"> &
  { readonly searchText?: string }) => boolean;
export type DiscoveryHint = Pick<BrowserCandidate, "id" | "username" | "webActorId"> & {
  /** The search list's post text: untrusted list evidence that may only order hints, never qualify one. */
  readonly searchText?: string;
  /** Fresh canonical association; list evidence alone never qualifies a target. */
  verify(): Promise<BrowserResult<BrowserCandidate>>;
};
type ControlState = "ready" | "already";
/** The follow-back members are optional so adapters and fakes that predate the post-independent path keep working;
 * a runner treats their absence as an unsupported capability, never as an empty follower list. */
export interface ThreadsBrowser extends Partial<FollowBackPort> {
  /** Optional bounded author metadata read. It never supplies action or relationship admission. */
  accountQualityEvidence?(target: import("./account-quality").QualityTarget):
    Promise<BrowserResult<import("./account-quality").AccountQualityEvidence>>;
  /** Fresh exact native profile relation, bound to this adapter's verified viewer. */
  relationship?(target: FollowBackTarget): Promise<BrowserResult<{
    readonly ownerId: string; readonly ownerUsername: string; readonly observedAt: number;
    readonly targetId: string; readonly targetUsername: string; readonly relation: import("./browser-followers").FollowerRelation;
  }>>;
  unfollow?(target: FollowBackTarget): Promise<UnfollowResult>;
  identity(): Promise<BrowserResult<string>>;
  discover(query: string, limit: number, include?: DiscoveryFilter): Promise<BrowserResult<readonly BrowserCandidate[]>>;
  discoverHints?(query: string, limit: number, include: DiscoveryFilter, recent: (id: string) => boolean, canProbe: () => boolean):
    Promise<BrowserResult<readonly DiscoveryHint[]>>;
  inboundAuthors(limit: number): Promise<BrowserResult<readonly string[]>>;
  /** Activity cards whose only post link is the actor's own permalink; reaction/follow/recommendation cards never qualify. */
  replyCards(limit: number): Promise<BrowserResult<readonly ReplyCard[]>>;
  /** Canonical reply page + separately read own parent; read-only. */
  commenterProof(card: ReplyCard, options?: { readonly includeOwnReplies?: boolean }): Promise<BrowserResult<CommenterEvidence>>;
  incomingComment(card: ReplyCard): Promise<BrowserResult<IncomingComment>>;
  replyToComment(comment: IncomingComment, text: string): Promise<BrowserCommentResult>;
  likeComment?(comment: IncomingComment): Promise<BrowserActionResult>;
  /** Read-only canonical incoming evidence and the current viewer's positive like observation. */
  observeCommentLike?(card: ReplyCard): Promise<BrowserResult<{
    readonly evidence: CommenterEvidence; readonly liked: boolean;
    readonly owner: { readonly webId: string; readonly username: string };
  }>>;
  /** Typed incoming reply/like/repost/follow activity cards; recommendations, quotes and ambiguous cards are reported as ignored. */
  activityCards(limit: number): Promise<BrowserResult<ActivityScan>>;
  /** Like/repost: a separately read owner-authored post or reply; follow: the actor's own profile relation. */
  reactionEvidence(card: ReactionCard): Promise<BrowserResult<ReactionEvidence>>;
  latestPost(username: string): Promise<BrowserResult<BrowserCandidate>>;
  /** One bounded live own timeline snapshot; no draft store and no publication receipt. */
  recentOwnPosts?(): Promise<BrowserResult<RecentOwnPosts>>;
  /** Comment-first admission also proves current reply permission and complete own-reply absence when supported. */
  plan(candidate: BrowserCandidate, intent?: { readonly reply: "comment-first" }):
    Promise<BrowserResult<{ readonly follow: ControlState; readonly like: ControlState;
      readonly followOrigin?: import("./browser-followers").FollowOrigin }>>;
  planRepost(candidate: BrowserCandidate): Promise<BrowserResult<ControlState>>;
  follow(candidate: BrowserCandidate): Promise<FollowBackResult>;
  like(candidate: BrowserCandidate): Promise<BrowserActionResult>;
  repost(candidate: BrowserCandidate): Promise<BrowserActionResult>;
  reply(candidate: BrowserCandidate, text: string): Promise<BrowserCommentResult>;
  /** Read-only: prove the own reply's owner, body, time and canonical parent before returning the fresh original.
   * A stored permalink lets capable adapters verify the exact child without discovery. */
  persistedReply?(input: { readonly parentUsername: string; readonly parentId: string; readonly text: string;
    readonly since: number; readonly permalink?: string }):
    Promise<BrowserResult<{ readonly permalink: string; readonly parent: BrowserCandidate }>>;
  close(): Promise<void>;
}
type Locator = {
  waitFor(options: { readonly state: "attached"; readonly timeout: number }): Promise<void>;
  first(): Locator;
  fill(text: string): Promise<void>;
};
export type Page = NetworkPage & {
  goto(url: string, options?: { readonly waitUntil: "load" | "commit" }): Promise<unknown>;
  evaluate<T, A>(fn: (arg: A) => T, arg: A): Promise<T>;
  locator(selector: string): Locator;
};
type Connection = { readonly cdp: { close(): Promise<void> } };
type Tabs = {
  create(url: string): Promise<{ readonly targetId: string; readonly page: Page }>;
  close(id: string): Promise<void>;
  dispose(options: { readonly closeOwned: false }): Promise<void>;
};
export type Sdk = NetworkSdk & {
  connect(url: string, options?: { readonly client?: { readonly commandTimeoutMs?: number } }): Promise<Connection>;
  createAgentTabs(connection: Connection): Tabs;
};
const ORIGIN = "https://www.threads.com";
const PROFILE = 'a:has(svg[aria-label="Profile"]),a:has(svg[aria-label="프로필"])';
const usernamePattern = /^[a-z0-9._]{1,30}$/i;
const blocked = (reason: BrowserBlocked["reason"], detail: string): BrowserBlocked => ({ status: "blocked", reason, detail });
/** Serialized into the page: distinct timed post links of one author. */
function postAnchors(input: { readonly username: string }): string[] {
  return [...new Set([...document.querySelectorAll(`a[href^="/@${input.username}/post/"]`)]
    .filter(a => a.querySelector("time") !== null).map(a => a.getAttribute("href") ?? "")
    .filter(href => /^\/@[\w.]+\/post\/[\w-]+$/.test(href)))];
}
/** A bare class name ("Error") cannot say which read failed; keep a bounded message without URL queries or fragments. */
function failureDetail(error: Error): string {
  const message = error.message.replace(/[?#]\S*/g, "").replace(/\s+/g, " ").trim().slice(0, 160);
  return message === "" ? error.name : `${error.name}: ${message}`;
}

export async function createThreadsBrowser(options: {
  readonly cdpUrl: string;
  readonly loaderPath: string;
  readonly expectedUsername: string;
  /** Independent web viewer ID; binds follower lists and the explicitly selected native incoming workflow. */
  readonly expectedBrowserId?: string;
  readonly now?: () => number;
  readonly incomingComments?: { readonly now?: () => number; readonly onRateLimit?: (retryAt: number) => Promise<void> };
}): Promise<IncomingWeb> {
  const expected = options.expectedUsername.toLowerCase();
  const clock = options.now ?? options.incomingComments?.now ?? Date.now;
  if (!usernamePattern.test(expected)) throw new TypeError("Invalid expectedUsername");
  if (options.incomingComments && !/^[1-9]\d{0,63}$/.test(options.expectedBrowserId ?? "")) throw new TypeError("Invalid browser account");
  const omowright = await loadOmowrightSdk<Sdk>(options.loaderPath);
  const tab = await openOwnedTab(omowright, options.cdpUrl);
  const page = tab.page;
  let closed = false, busy = false;
  const uncertain = new Set<string>(); // Retain dispatch uncertainty for this adapter's lifetime.
  const snapshot = (permalink = "", action: InspectInput["action"] = null, dispatch = false, candidateId = "", includeOwnReplies = false) =>
    page.evaluate(inspect, { owner: expected, permalink, action, dispatch, candidateId, includeOwnReplies });
  const identityFailure = (s: Inspection) => s.owner === expected ? null : blocked("identity_mismatch", s.owner ?? "navigation_profile_unavailable");
  async function navigate(url: string, selector = PROFILE): Promise<void> {
    await page.goto(url);
    await page.locator(selector).first().waitFor({ state: "attached", timeout: 15_000 });
  }
  async function run<T>(work: () => Promise<BrowserResult<T>>): Promise<BrowserResult<T>> {
    if (closed) return blocked("closed", "owned_page_closed");
    if (busy) return blocked("browser_error", "concurrent_operation");
    busy = true;
    try { return await work(); }
    catch (error) {
      if (!(error instanceof Error)) throw error;
      return blocked("browser_error", failureDetail(error));
    } finally { busy = false; }
  }
  async function readPost(permalink: string, includeOwnReplies = false): Promise<BrowserResult<BrowserCandidate>> {
    await navigate(permalink, 'a[href*="/post/"]');
    const s = await snapshot(permalink, null, false, "", includeOwnReplies), failure = identityFailure(s);
    return failure ?? (s.candidate ? { status: "ok", value: s.candidate } :
      blocked("missing_data", s.original === false ? "non_original_post" : "matching_original_post_fbid"));
  }
  async function readComment(card: ReplyCard, includeOwnReplies: boolean): Promise<BrowserResult<IncomingComment>> {
    const code = /^\/@([a-z0-9._]{1,30})\/post\/([\w-]+)$/.exec(card.replyPath);
    if (!code || code[1] !== card.commenter || card.commenter === expected) return blocked("invalid_input", "reply_card");
    await navigate(`${ORIGIN}${card.replyPath}`, 'a[href*="/post/"]');
    const reading = await page.evaluate(readReplyPage, { path: card.replyPath, code: code[2] ?? "", waitMs: 10_000 });
    const proved = replyParentPath(expected, card, reading);
    if (proved.status === "rejected") {
      return blocked(proved.reason === "identity_mismatch" ? "identity_mismatch" : "missing_data", proved.reason);
    }
    const parent = await readPost(`${ORIGIN}${proved.parentPath}`, includeOwnReplies);
    if (parent.status === "blocked") return parent;
    const evidence = commenterEvidence(expected, card, { fact: proved.fact, parentPath: proved.parentPath, parent: parent.value });
    return "status" in evidence ? blocked("missing_data", evidence.reason) :
      { status: "ok", value: { evidence, body: proved.fact.text, parentText: parent.value.text,
        ...(proved.fact.replyLevel === undefined ? {} : { replyLevel: proved.fact.replyLevel }) } };
  }
  async function checkedPost(candidate: BrowserCandidate): Promise<BrowserResult<BrowserCandidate>> {
    if (!usernamePattern.test(candidate.username) || candidate.username.toLowerCase() === expected ||
      !/^[1-9]\d{0,63}$/.test(candidate.id) ||
      !new RegExp(`^https://www\\.threads\\.com/@${candidate.username.replaceAll(".", "\\.")}/post/[\\w-]+$`).test(candidate.permalink)) {
      return blocked("invalid_input", "candidate");
    }
    const post = await readPost(candidate.permalink);
    if (post.status === "blocked") return post;
    if (post.value.id !== candidate.id || post.value.text !== candidate.text ||
      candidate.webActorId !== undefined && post.value.webActorId !== candidate.webActorId) return blocked("missing_data", "post_id_association");
    return post;
  }
  async function inspectAction(candidate: BrowserCandidate, kind: "follow" | "like" | "repost"): Promise<BrowserResult<ControlState>> {
    const post = await checkedPost(candidate);
    if (post.status === "blocked") return post;
    const before = await snapshot(candidate.permalink, kind, false, candidate.id), failure = identityFailure(before);
    if (failure) return failure;
    if (!before.candidate || before.candidate.id !== candidate.id ||
      candidate.webActorId !== undefined && before.candidate.webActorId !== candidate.webActorId) return blocked("missing_data", "action_post_association");
    if (before.state === "missing") {
      const c = before.control;
      return blocked("missing_data", c === null ? "unambiguous_action_control" :
        `unambiguous_action_control action=${c.action} count=${c.count} disabled=${c.disabled} ` +
        `labels=${JSON.stringify(c.labels)} at=${c.at}ms document=${c.documentState}`);
    }
    return { status: "ok", value: before.state };
  }
  function persisted(read: BrowserCandidate | null, kind: "follow" | "like" | "repost"): boolean {
    switch (kind) {
      case "follow": return read?.evidence?.following === true;
      case "repost": return read?.evidence?.reposted === true;
      case "like": return read?.evidence?.liked === true;
      default: { const impossible: never = kind; throw new TypeError(`Unexpected action: ${typeof impossible}`); }
    }
  }
  async function action(candidate: BrowserCandidate, kind: "follow" | "like" | "repost"): Promise<BrowserActionResult> {
    const key = `${kind}:${kind === "follow" ? candidate.username : candidate.id}`;
    if (uncertain.has(key)) return { status: "uncertain" };
    let attempted = false;
    const result = await run(async (): Promise<BrowserResult<"done" | "already" | "uncertain">> => {
      const before = await inspectAction(candidate, kind);
      if (before.status === "blocked") return before;
      if (before.value === "already") return { status: "ok", value: "already" };
      using receipt = await observeMutation(omowright, page, kind);
      attempted = true;
      uncertain.add(key);
      const dispatch = kind === "repost"
        ? await dispatchRepost(page, { owner: expected, candidate })
        : await dispatchPostAction(page, { owner: expected, candidate, action: kind });
      if (dispatch.status === "blocked") {
        attempted = false;
        uncertain.delete(key);
        return dispatch;
      }
      if (dispatch.status === "uncertain") return { status: "ok", value: "uncertain" };
      // A rejected response is a failed dispatch; a missing one proves nothing, so read the relation back either way.
      const ack = await receipt.outcome;
      if (ack === "rejected") return { status: "ok", value: "uncertain" };
      await navigate(candidate.permalink);
      const after = await snapshot(candidate.permalink, kind);
      if (after.owner !== expected || after.candidate?.id !== candidate.id ||
        candidate.webActorId !== undefined && after.candidate.webActorId !== candidate.webActorId)
        return { status: "ok", value: "uncertain" };
      // Without a response only provider-persisted viewer state settles, and then only as observed, never as our new effect.
      const settled = ack === "accepted" ? after.state === "already" : persisted(after.candidate, kind);
      if (!settled) return { status: "ok", value: "uncertain" };
      uncertain.delete(key);
      return { status: "ok", value: ack === "accepted" ? "done" : "already" };
    });
    return result.status === "ok" ? { status: result.value } : attempted ? { status: "uncertain" } : result;
  }
  const followBack = createFollowBackPort({ page, sdk: omowright, expected, expectedBrowserId: options.expectedBrowserId ?? null,
    origin: ORIGIN, navigate, run, uncertain });
  const nativeIncoming = options.incomingComments && options.expectedBrowserId !== undefined
    ? createNativeIncomingPort({ page, sdk: omowright, owner: expected, browserId: options.expectedBrowserId, navigate, run, uncertain,
      now: options.incomingComments.now ?? Date.now, onRateLimit: options.incomingComments.onRateLimit }) : null;
  return {
    ...followBack,
    identity: () => run(async () => {
      await navigate(`${ORIGIN}/`);
      const s = await snapshot();
      return identityFailure(s) ?? { status: "ok", value: expected };
    }),
    discover: (query, limit, include) => run(async () => {
      if (!query.trim() || !Number.isInteger(limit) || limit < 1 || limit > 50) return blocked("invalid_input", "search");
      const found = await searchOriginalPaths(page, { owner: expected, query, limit });
      if (found.status === "blocked") return found;
      const candidates: BrowserCandidate[] = [];
      for (const path of found.value) {
        const post = await readPost(`${ORIGIN}${path}`);
        if (post.status === "blocked") {
          if (post.reason === "missing_data" && post.detail === "non_original_post") continue;
          return post;
        }
        if (post.value.username !== expected && include?.(post.value) !== false) candidates.push(post.value);
      }
      return { status: "ok", value: candidates };
    }),
    inboundAuthors: limit => run(async () => {
      if (!Number.isInteger(limit) || limit < 1 || limit > 50) return blocked("invalid_input", "limit");
      await navigate(`${ORIGIN}/activity`, 'a[href^="/@"]:not(:has(svg))');
      const s = await snapshot();
      return identityFailure(s) ?? { status: "ok", value: s.authors.filter(u => u !== expected).slice(0, limit) };
    }),
    replyCards: limit => run(async () => {
      if (!Number.isInteger(limit) || limit < 1 || limit > 50) return blocked("invalid_input", "limit");
      await navigate(`${ORIGIN}/activity`, 'a[href^="/@"]:not(:has(svg))');
      const reading = await page.evaluate(readReplyCards, { owner: expected });
      if (reading.owner !== expected) return blocked("identity_mismatch", reading.owner ?? "navigation_profile_unavailable");
      if (reading.cards === 0) return blocked("missing_data", "activity_cards_unavailable");
      return { status: "ok", value: reading.replies.slice(0, limit) };
    }),
    activityCards: limit => run(async () => {
      if (!Number.isInteger(limit) || limit < 1 || limit > 50) return blocked("invalid_input", "limit");
      await navigate(`${ORIGIN}/activity`, 'a[href^="/@"]:not(:has(svg))');
      const reading = await page.evaluate(readActivityCards, { owner: expected });
      if (reading.owner !== expected) return blocked("identity_mismatch", reading.owner ?? "navigation_profile_unavailable");
      if (reading.cards.length === 0) return blocked("missing_data", "activity_cards_unavailable");
      const scan = classifyActivity(expected, reading.cards);
      return { status: "ok", value: { ...scan, items: scan.items.slice(0, limit) } };
    }),
    reactionEvidence: card => run(async () => {
      if (!usernamePattern.test(card.actor) || card.actor === expected) return blocked("invalid_input", "reaction_card");
      switch (card.kind) {
        case "reply": return blocked("invalid_input", "reply_uses_commenter_proof");
        case "like": case "repost": {
          const parent = await readPost(`${ORIGIN}${card.parentPath}`, true);
          if (parent.status === "blocked") return parent;
          const evidence = parentEvidence(expected, card, parent.value);
          return "status" in evidence ? blocked("missing_data", evidence.reason) : { status: "ok", value: evidence };
        }
        case "follow": {
          await navigate(`${ORIGIN}/@${card.actor}`);
          const evidence = followEvidence(expected, card, await page.evaluate(readFollowFact, { actor: card.actor }));
          if (!("status" in evidence)) return { status: "ok", value: evidence };
          return blocked(evidence.reason === "identity_mismatch" ? "identity_mismatch" : "missing_data", evidence.reason);
        }
        default: { const impossible: never = card; throw new TypeError(`Unexpected reaction: ${typeof impossible}`); }
      }
    }),
    commenterProof: (card, options) => run(async () => {
      const found = await readComment(card, options?.includeOwnReplies === true);
      return found.status === "blocked" ? found : { status: "ok", value: found.value.evidence };
    }),
    incomingComment: card => run(() => readComment(card, true)),
    recentOwnPosts: async () => {
      if (nativeIncoming !== null) {
        const identity = await nativeIncoming.identity();
        if (identity.status === "blocked") return identity;
      }
      return run(async () => {
        await navigate(`${ORIGIN}/@${expected}`);
        const timeline = await snapshot(), failure = identityFailure(timeline);
        if (failure) return failure;
        const rows: Parameters<typeof recentOwnPosts>[3][number][] = [];
        for (const path of [...new Set(timeline.links)].filter(path => path.startsWith(`/@${expected}/post/`)).slice(0, RECENT_OWN_LIMIT)) {
          const found = await readPost(`${ORIGIN}${path}`);
          if (found.status === "blocked") {
            if (found.reason === "missing_data" && found.detail === "non_original_post") continue;
            return found;
          }
          const post = found.value;
          rows.push({ id: post.id, username: post.username, permalink: post.permalink, text: post.text,
            publishedAt: post.evidence?.publishedAt ?? null, original: post.evidence?.quoted === false });
        }
        return { status: "ok", value: recentOwnPosts(expected, "threads-browser", clock(), rows) };
      });
    },
    replyToComment: async (comment, text) => {
      if (!validAcknowledgementText(text)) return blocked("invalid_input", "acknowledgement_text");
      const key = `reply:${comment.evidence.replyId}`;
      if (uncertain.has(key)) return { status: "uncertain" };
      let attempted = false;
      const result = await run(async (): Promise<BrowserResult<BrowserCommentResult>> => {
        const evidence = comment.evidence, path = new URL(evidence.replyPermalink).pathname;
        const fresh = await readComment({ commenter: evidence.commenter, replyPath: path, cardAt: evidence.repliedAt }, true);
        if (fresh.status === "blocked") return fresh;
        const actual = fresh.value.evidence;
        if (actual.replyId !== evidence.replyId || actual.parentId !== evidence.parentId ||
          actual.parentPermalink !== evidence.parentPermalink || actual.replyPermalink !== evidence.replyPermalink ||
          actual.repliedAt !== evidence.repliedAt || fresh.value.body !== comment.body ||
          comment.parentText !== undefined && fresh.value.parentText !== comment.parentText) {
          return blocked("missing_data", "incoming_comment_changed");
        }
        await navigate(evidence.replyPermalink, 'a[href*="/post/"]');
        const reading = await page.evaluate(readReplyPage, { path, code: path.split("/").at(-1) ?? "",
          parent: new URL(evidence.parentPermalink).pathname, waitMs: 10_000 });
        const checked = incomingCommentCheck(expected, comment, reading);
        if (checked.status === "rejected") return blocked(checked.reason === "identity_mismatch" ? "identity_mismatch" : "missing_data", checked.reason);
        attempted = true;
        uncertain.add(key);
        const value = await replyToPost(page, omowright, { owner: expected, text,
          candidate: { id: evidence.replyId, username: evidence.commenter, text: comment.body, permalink: evidence.replyPermalink },
          ancestors: checked.ancestors, incoming: comment }, clock);
        if (value.status !== "uncertain") uncertain.delete(key);
        return { status: "ok", value };
      });
      return result.status === "ok" ? result.value : attempted ? { status: "uncertain" } : result;
    },
    latestPost: username => run(async () => {
      if (!usernamePattern.test(username)) return blocked("invalid_input", "username");
      await navigate(`${ORIGIN}/@${username}`, 'a[href*="/post/"]');
      const s = await snapshot(), failure = identityFailure(s);
      if (failure) return failure;
      for (const path of s.links.filter(p => p.split("/")[1]?.toLowerCase() === `@${username.toLowerCase()}`)) {
        const post = await readPost(`${ORIGIN}${path}`);
        if (post.status === "ok" || post.detail !== "non_original_post") return post;
      }
      return blocked("missing_data", "matching_original_post_fbid");
    }),
    plan: candidate => run(async () => {
      const follow = await inspectAction(candidate, "follow");
      if (follow.status === "blocked") return follow;
      const like = await inspectAction(candidate, "like");
      return like.status === "blocked" ? like : { status: "ok", value: { follow: follow.value, like: like.value } };
    }),
    follow: candidate => action(candidate, "follow"),
    like: candidate => action(candidate, "like"),
    planRepost: candidate => run(() => inspectAction(candidate, "repost")),
    repost: candidate => action(candidate, "repost"),
    reply: async (candidate, text) => {
      if (!text.trim() || text.length > 500) return blocked("invalid_input", "reply_text");
      const key = `reply:${candidate.id}`;
      if (uncertain.has(key)) return { status: "uncertain" };
      let attempted = false;
      const result = await run(async (): Promise<BrowserResult<BrowserCommentResult>> => {
        const post = await checkedPost(candidate);
        switch (post.status) {
          case "blocked": return post;
          case "ok": break;
          default: { const impossible: never = post; throw new TypeError(`Unexpected browser outcome: ${typeof impossible}`); }
        }
        if (!post.value.evidence?.canReply || post.value.evidence.replied) return blocked("missing_data", "reply_unavailable_or_already_sent");
        attempted = true;
        uncertain.add(key);
        const value = await replyToPost(page, omowright, { owner: expected, candidate, text }, clock);
        switch (value.status) {
          case "done": case "already": case "blocked": uncertain.delete(key); break;
          case "uncertain": break;
          default: { const impossible: never = value; throw new TypeError(`Unexpected comment outcome: ${typeof impossible}`); }
        }
        return { status: "ok", value };
      });
      switch (result.status) {
        case "ok": return result.value;
        case "blocked": return attempted ? { status: "uncertain" } : result;
        default: { const impossible: never = result; throw new TypeError(`Unexpected browser outcome: ${typeof impossible}`); }
      }
    },
    persistedReply: input => run(async () => {
      const parentUsername = input.parentUsername.toLowerCase();
      if (!usernamePattern.test(parentUsername) || parentUsername === expected || !/^[1-9]\d{0,63}$/.test(input.parentId) ||
        !input.text.trim() || !Number.isSafeInteger(input.since)) return blocked("invalid_input", "persisted_reply");
      const context = { owner: expected, text: input.text,
        candidate: { id: input.parentId, username: parentUsername, text: "", permalink: `${ORIGIN}/@${parentUsername}` } };
      await navigate(`${ORIGIN}/@${expected}/replies`, 'a[href*="/post/"]');
      const own = await page.evaluate(locateOwnReply, context);
      if (own === null) return blocked("missing_data", "own_reply_absent");
      const permalink = `${ORIGIN}${own}`;
      // The thread's parent section renders after the child itself and sometimes misses a whole load; this read may load once more.
      const parentLink = `a[href^="/@${parentUsername}/post/"]:has(time)`;
      let linked = true;
      try { await navigate(permalink, parentLink); }
      catch (error) {
        if (!(error instanceof Error)) throw error;
        try { await navigate(permalink, parentLink); }
        catch (again) { if (!(again instanceof Error)) throw again; linked = false; }
      }
      if (!linked) {
        const code = await page.evaluate(ownReplyParentCode, { code: own.split("/").at(-1) ?? "", owner: expected, text: input.text,
          parentUsername, parentId: input.parentId, since: input.since });
        if (code === null) return blocked("missing_data", "own_reply_parent");
        const read = await readPost(`${ORIGIN}/@${parentUsername}/post/${code}`);
        if (read.status === "blocked") return read;
        return read.value.id === input.parentId && read.value.username.toLowerCase() === parentUsername
          ? { status: "ok", value: { permalink, parent: read.value } } : blocked("missing_data", "own_reply_parent_id");
      }
      const parents = await page.evaluate(postAnchors, { username: parentUsername });
      const first = parents[0];
      if (first === undefined || parents.length > 3) return blocked("missing_data", "own_reply_parent");
      if (!(await page.evaluate(verifyComment, { ...context, candidate: { ...context.candidate, permalink: `${ORIGIN}${first}` }, permalink,
        since: input.since }))) return blocked("missing_data", "own_reply_unverified");
      const matches: BrowserCandidate[] = [];
      for (const path of parents) {
        const read = await readPost(`${ORIGIN}${path}`);
        if (read.status === "blocked" && read.reason === "identity_mismatch") return read;
        if (read.status === "ok" && read.value.id === input.parentId && read.value.username.toLowerCase() === parentUsername) matches.push(read.value);
      }
      const parent = matches.length === 1 ? matches[0] : undefined;
      return parent === undefined ? blocked("missing_data", "own_reply_parent_id") : { status: "ok", value: { permalink, parent } };
    }),
    ...(nativeIncoming ?? {}),
    close: async () => {
      if (closed) return;
      if (busy) throw new TypeError("Cannot close during an adapter operation");
      closed = true;
      await tab.close();
    },
  };
}
