import { createWebApiActivity } from "./web-api-activity";
import { createWebApiViewer } from "./web-api-viewer";
import { isRecord as object } from "../config/record";
import type { BrowserResult, DiscoveryFilter } from "./browser";
import { webPerson, canonicalWebPost, webConnection } from "./web-api-data";
import type { WebPerson, WebPost } from "./web-api-data";
import { WEB_ID, WEB_OPERATIONS, WEB_USERNAME, featureVariables,
  postReference, postVariables, profileVariables, searchVariables, webBlocked, webFailure } from "./web-api-contracts";
import type { createThreadsWebHttp } from "../integrations/threads-web-http";
import type { WebAccount } from "../integrations/threads-session";
import { unavailablePostImages } from "../content/post-images";

const ok = <T>(value: T): BrowserResult<T> => ({ status: "ok", value });
const missing = (detail: string) => webBlocked("missing_data", detail);
export { canonicalWebPost } from "./web-api-data";
export { parseWebNotifications } from "./web-api-activity";
export { webBlocked, webFailure } from "./web-api-contracts";

type ReadHttp = Pick<ReturnType<typeof createThreadsWebHttp>, "read" | "graphql" | "identityVersion">;

/** Reads share one backend viewer proof within this HTTP session. Public writes use freshIdentity instead.
 * `post(permalink)` accepts the exact HTTPS permalink and returns a fresh WebPost; no HTML/DOM fallback. */
export function createWebApiReader(http: ReadHttp, account: WebAccount, now: () => number = Date.now) {
  const { identity, freshIdentity, viewerMatches } = createWebApiViewer(http, account);
  async function user(username: string): Promise<BrowserResult<WebPerson>> {
    if (!WEB_USERNAME.test(username)) return webBlocked("invalid_input", "web_username");
    const verified = await identity();
    if (verified.status === "blocked") return verified;
    const found = await http.graphql(WEB_OPERATIONS.user, {
      username, ...featureVariables(["IsLoggedIn", "ShouldShowFediverseM1Features"]),
    });
    if (found.status !== "ok") return webFailure(found, "user");
    const person = object(found.value) ? webPerson(found.value.user) : null;
    if (person === null || person.username !== username) return missing("web_user_association");
    return ok(person);
  }
  async function profile(target: { readonly id: string; readonly username: string }): Promise<BrowserResult<WebPerson>> {
    if (!WEB_ID.test(target.id) || !WEB_USERNAME.test(target.username)) return webBlocked("invalid_input", "web_profile");
    const verified = await identity();
    if (verified.status === "blocked") return verified;
    const found = await http.graphql(WEB_OPERATIONS.profile, {
      userID: target.id, canSeeFeedsTab: false, showLinkedIGStats: false, ...profileVariables(),
    });
    if (found.status !== "ok") return webFailure(found, "profile");
    const person = object(found.value) ? webPerson(found.value.user) : null;
    return person !== null && person.id === target.id && person.username === target.username
      ? ok(person) : missing("web_profile_association");
  }
  async function post(permalink: string): Promise<BrowserResult<WebPost>> {
    const ref = postReference(permalink);
    if (ref === null) return webBlocked("invalid_input", "web_permalink");
    const verified = await identity();
    if (verified.status === "blocked") return verified;
    const result = await http.graphql(WEB_OPERATIONS.target, { postID: ref.mediaId, ...postVariables() });
    if (result.status !== "ok") return webFailure(result, "post");
    if (!viewerMatches(result.value)) return webBlocked("identity_mismatch", "web_post_viewer");
    const found = object(result.value) ? canonicalWebPost(result.value.media) : null;
    if (found === null || found.mediaId !== ref.mediaId || found.candidate.permalink !== permalink) return missing("web_post_association");
    return ok(found.candidate.evidence.textOnly ? found : { ...found, candidate: { ...found.candidate,
      imageContext: unavailablePostImages({ source: "threads-web-graphql", observerWebId: account.webId,
        observerUsername: account.username, authorWebId: found.user.id, authorUsername: found.user.username,
        permalink, observedAt: now() }, "unsupported_media") } });
  }
  async function parent(child: WebPost): Promise<BrowserResult<WebPost & { readonly childReplyLevel: number }>> {
    if (!child.isReply || child.replyToUsername === null) return missing("web_not_a_reply");
    const verified = await identity();
    if (verified.status === "blocked") return verified;
    const found = await http.graphql(WEB_OPERATIONS.upward, { postID: child.mediaId, ...postVariables("upward") });
    if (found.status !== "ok") return webFailure(found, "parent");
    if (!viewerMatches(found.value)) return webBlocked("identity_mismatch", "web_parent_viewer");
    const media = object(found.value) ? found.value.media : null;
    const info = object(media) ? media.text_post_app_info : null;
    if (!object(media) || media.id !== child.providerId || !object(media.user) || media.user.pk !== child.user.id ||
      !object(info) || info.is_reply !== true || typeof info.reply_level !== "number" ||
      !Number.isSafeInteger(info.reply_level) || info.reply_level < 1 || !object(info.containing_thread)) {
      return missing("web_parent_child_association");
    }
    const level = info.reply_level, chain = info.containing_thread, posts = webConnection(chain.posts);
    if (posts === null || posts.more || !object(chain.post_ids) || !Array.isArray(chain.post_ids.edges)) return missing("web_parent_incomplete");
    const ancestors = posts.edges.map(edge => object(edge) ? canonicalWebPost(edge.node) : null);
    const ids = chain.post_ids.edges.map(edge => object(edge) && object(edge.node) ? edge.node.pk : null);
    if (ancestors.some(item => item === null) || ancestors.length !== ids.length ||
      new Set(ids).size !== ids.length || ancestors.some(item => !ids.includes(item?.mediaId))) return missing("web_parent_shape");
    // reply_level is a provider field on the child and every containing-thread post. Do not infer parent from visual/list order.
    const parents = ancestors.filter(item => item !== null && item.replyLevel === level - 1);
    const ancestor = parents.length === 1 ? parents[0] : null;
    if (!ancestor || ancestor.candidate.username !== child.replyToUsername ||
      ancestor.candidate.evidence.publishedAt > child.candidate.evidence.publishedAt) return missing("web_parent_level");
    const fresh = await post(ancestor.candidate.permalink);
    return fresh.status === "blocked" ? fresh :
      fresh.value.mediaId === ancestor.mediaId && fresh.value.candidate.id === ancestor.candidate.id &&
      fresh.value.candidate.text === ancestor.candidate.text
        ? ok({ ...fresh.value, childReplyLevel: level }) : missing("web_parent_changed");
  }
  async function posts(username: string, first = 12): Promise<BrowserResult<readonly WebPost[]>> {
    const person = await user(username);
    if (person.status === "blocked") return person;
    const found = await http.graphql(WEB_OPERATIONS.posts, {
      first, userID: person.value.id, allow_page_info_for_lox_user: false, ...postVariables("posts"),
    });
    if (found.status !== "ok") return webFailure(found, "profile_posts");
    if (!viewerMatches(found.value)) return webBlocked("identity_mismatch", "web_profile_posts_viewer");
    const data = object(found.value) ? found.value : null;
    const feed = data === null ? null : webConnection(data.mediaData);
    // 2026-11-27 live read: profile feeds may return `mediaData` and `viewer` without `xdt_text_app_user`.
    // When `xdt_text_app_user` is present, its ID must still match; when omitted, a page containing only foreign
    // authors' posts is rejected rather than treated as an empty profile.
    const owner = data?.xdt_text_app_user;
    if (feed === null || (owner !== undefined && (!object(owner) || owner.id !== person.value.id))) {
      return missing("web_profile_posts_association");
    }
    const result: WebPost[] = [];
    let foreign = false;
    for (const edge of feed.edges) {
      const node = object(edge) ? edge.node : null;
      if (!object(node) || !Array.isArray(node.thread_items)) return missing("web_profile_threads_shape");
      for (const item of node.thread_items) {
        if (!object(item) || !object(item.post)) return missing("web_profile_post_shape");
        const parsed = canonicalWebPost(item.post);
        // Explicit repost wrappers never become originals. Other malformed media are not silently an empty feed.
        if (parsed === null) {
          const info = item.post.text_post_app_info;
          if (object(info) && object(info.share_info) && object(info.share_info.reposted_post)) continue;
          return missing("web_profile_post_shape");
        }
        if (parsed.user.id !== person.value.id || parsed.user.username !== username) { foreign = true; continue; }
        result.push(parsed);
      }
    }
    if (owner === undefined && foreign && result.length === 0) return missing("web_profile_posts_association");
    return ok(result);
  }
  async function replies(target: WebPost, maxPages = 20): Promise<BrowserResult<readonly WebPost[]>> {
    const verified = await identity();
    if (verified.status === "blocked") return verified;
    const result: WebPost[] = [], cursors = new Set<string>();
    let after: string | null = null;
    for (let page = 0; page < maxPages; page++) {
      const found = await http.graphql(WEB_OPERATIONS.downward, {
        postID: target.mediaId, first: 20, after, filterType: "all", sortOrder: "recent", ...postVariables("downward"),
      });
      if (found.status !== "ok") return webFailure(found, "replies");
      const media = object(found.value) ? found.value.media : null;
      if (!object(media) || media.id !== target.providerId || !object(media.text_post_app_info)) return missing("web_replies_parent");
      const feed = webConnection(media.text_post_app_info.direct_replies);
      if (feed === null) return missing("web_replies_shape");
      for (const edge of feed.edges) {
        const thread = object(edge) ? edge.node : null;
        const items = object(thread) ? webConnection(thread.posts) : null;
        if (items === null || items.edges.length === 0) return missing("web_reply_thread_shape");
        const first = items.edges[0], child = object(first) ? canonicalWebPost(first.node) : null;
        if (child === null || !child.isReply) return missing("web_reply_post_shape");
        result.push(child);
      }
      if (!feed.more) return ok(result);
      if (feed.after === null || cursors.has(feed.after)) return missing("web_replies_pagination");
      cursors.add(feed.after); after = feed.after;
    }
    return missing("web_replies_incomplete");
  }
  /** One independently verified page, for resumable discovery only. */
  async function incomingRepliesPage(permalink: string, after: string | null): Promise<BrowserResult<{
    readonly rows: readonly WebPost[]; readonly owned: boolean; readonly after: string | null;
  }>> {
    if (after !== null && !/^[\x21-\x7e]{1,4096}$/.test(after)) return webBlocked("invalid_input", "web_replies_cursor");
    const root = await post(permalink);
    if (root.status === "blocked") return root;
    const owned = root.value.user.id === account.webId && root.value.user.username === account.username;
    if (!owned && !root.value.isReply) return missing("web_replies_owner_root");
    const found = await http.graphql(WEB_OPERATIONS.downward, {
      postID: root.value.mediaId, first: 20, after, filterType: "all", sortOrder: "recent", ...postVariables("downward"),
    });
    if (found.status !== "ok") return webFailure(found, "replies");
    const media = object(found.value) ? found.value.media : null;
    if (!object(media) || media.id !== root.value.providerId || !object(media.text_post_app_info)) return missing("web_replies_parent");
    const feed = webConnection(media.text_post_app_info.direct_replies);
    if (feed === null || (feed.more && (feed.after === null || feed.after === after ||
      !/^[\x21-\x7e]{1,4096}$/.test(feed.after)))) return missing("web_replies_pagination");
    const rows: WebPost[] = [];
    for (const edge of feed.edges) {
      const thread = object(edge) ? edge.node : null;
      const items = object(thread) ? webConnection(thread.posts) : null;
      const first = items?.edges[0], child = object(first) ? canonicalWebPost(first.node) : null;
      if (child === null || !child.isReply || child.replyToUsername !== root.value.user.username ||
        child.candidate.id === root.value.candidate.id || child.candidate.evidence.publishedAt < root.value.candidate.evidence.publishedAt)
        return missing("web_reply_post_shape");
      rows.push(child);
    }
    return ok({ rows, owned, after: feed.more ? feed.after : null });
  }
  async function repostState(target: WebPost): Promise<BrowserResult<"ready" | "already">> {
    const verified = await identity();
    if (verified.status === "blocked") return verified;
    const found = await http.graphql(WEB_OPERATIONS.repostMenu, { mediaID: target.mediaId,
      ...featureVariables(["PostMediaReuseEnabled", "HasDearAlgoProduction"]),
    });
    if (found.status !== "ok") return webFailure(found, "repost_permission");
    const media = object(found.value) ? found.value.media : null;
    const info = object(media) ? media.text_post_app_info : null;
    const share = object(info) ? info.share_info : null;
    if (!object(media) || media.pk !== target.mediaId || media.id !== target.providerId ||
      !object(media.user) || media.user.pk !== target.user.id || !object(share) ||
      typeof share.can_repost !== "boolean" || typeof share.is_reposted_by_viewer !== "boolean") {
      return missing("web_repost_permission_association");
    }
    if (share.is_reposted_by_viewer) return ok("already");
    if (!share.can_repost) return missing("web_repost_restricted");
    if (!object(media.sharing_friction_info) || media.sharing_friction_info.should_have_sharing_friction !== false) {
      return missing("web_repost_sharing_friction");
    }
    return ok("ready");
  }
  async function search(query: string, limit: number, include?: DiscoveryFilter): Promise<BrowserResult<readonly WebPost[]>> {
    if (!query.trim() || !Number.isInteger(limit) || limit < 1 || limit > 50) return webBlocked("invalid_input", "search");
    const verified = await identity();
    if (verified.status === "blocked") return verified;
    const variables = searchVariables(query);
    const candidates = new Map<string, WebPost>(), cursors = new Set<string>();
    let after: string | null = null;
    for (let page = 0; page < 5; page++) {
      const found = await http.graphql(WEB_OPERATIONS.search, { ...variables, after });
      if (found.status !== "ok") return webFailure(found, "search");
      const feed = object(found.value) ? webConnection(found.value.searchResults) : null;
      if (feed === null) return missing("web_search_connection");
      for (const edge of feed.edges) {
        const node = object(edge) ? edge.node : null;
        if (!object(node) || !object(node.thread) || !Array.isArray(node.thread.thread_items)) return missing("web_search_thread");
        for (const item of node.thread.thread_items) {
          if (!object(item) || !object(item.post)) return missing("web_search_post");
          const parsed = canonicalWebPost(item.post);
          if (parsed === null) {
            const info = item.post.text_post_app_info;
            if (object(info) && (info.is_post_unavailable === true ||
              object(info.share_info) && object(info.share_info.reposted_post))) continue;
            return missing("web_search_post");
          }
          if (parsed.isReply || parsed.candidate.evidence?.quoted !== false || parsed.candidate.username === account.username) continue;
          const previous = candidates.get(parsed.candidate.id);
          if (previous !== undefined && (previous.mediaId !== parsed.mediaId || previous.user.id !== parsed.user.id ||
            previous.candidate.permalink !== parsed.candidate.permalink || previous.candidate.text !== parsed.candidate.text)) {
            return missing("web_search_conflict");
          }
          candidates.set(parsed.candidate.id, parsed);
        }
      }
      if (!feed.more || candidates.size >= limit) break;
      if (feed.after === null || cursors.has(feed.after)) return missing("web_search_pagination");
      cursors.add(feed.after); after = feed.after;
    }
    const originals: WebPost[] = [];
    for (const candidate of [...candidates.values()].slice(0, limit)) {
      if (include?.(candidate.candidate) === false) continue;
      const fresh = await post(candidate.candidate.permalink);
      if (fresh.status === "blocked") return fresh;
      if (fresh.value.isReply || fresh.value.candidate.evidence?.quoted !== false || fresh.value.mediaId !== candidate.mediaId ||
        fresh.value.user.id !== candidate.user.id || fresh.value.candidate.id !== candidate.candidate.id ||
        fresh.value.candidate.text !== candidate.candidate.text) return missing("web_search_original_changed");
      originals.push(fresh.value);
    }
    return ok(originals);
  }
  return { identity, freshIdentity, user, profile, post, parent, posts, replies, incomingRepliesPage, repostState, search,
    ...createWebApiActivity(http, account, identity, now) };
}
