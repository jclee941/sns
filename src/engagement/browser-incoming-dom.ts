/// <reference lib="dom" />
/// <reference lib="dom.iterable" />
import type { BrowserBlocked, BrowserResult } from "./browser";

export type NativePost = {
  readonly id: string; readonly mediaId: string; readonly providerId: string; readonly userId: string;
  readonly username: string; readonly permalink: string; readonly text: string; readonly publishedAt: number;
  readonly isReply: boolean; readonly replyTo: string | null; readonly level: number | null;
  readonly replyable: boolean; readonly liked: boolean;
};
type IncomingPage = { readonly rows: readonly { readonly id: string; readonly path: string; readonly commenter: string }[];
  readonly branches: readonly string[]; readonly after: string | null };
export type NativeReading = { readonly username: string; readonly post: NativePost | null; readonly parent: NativePost | null;
  readonly page: IncomingPage | null };
export type Probe = { readonly owner: string; readonly browserId: string; readonly path: string;
  readonly mode: "identity" | "post" | "replies"; readonly after: string | null; readonly now: number };
/** Serialized into the owned page. Only selected media facts leave this boundary. The native Relay environment owns
 * authentication; no cookie, token, request-header or credential module is inspected. */
export async function probeNativeIncoming(input: Probe): Promise<BrowserResult<NativeReading>> {
  const blocked = (detail: string): BrowserBlocked => ({ status: "blocked", reason: "missing_data", detail });
  const record = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
  const id = (v: unknown): v is string => typeof v === "string" && /^[1-9]\d{0,63}$/.test(v);
  const name = (v: unknown): v is string => typeof v === "string" && /^[a-z0-9._]{1,30}$/.test(v);
  const field = (v: unknown, key: string): unknown => record(v) || typeof v === "function" ? Reflect.get(v, key) : undefined;
  const call = (v: unknown, key: string, args: unknown[]): unknown => {
    const fn = field(v, key);
    if (typeof fn !== "function") throw new TypeError("native_contract");
    return Reflect.apply(fn, v, args);
  };
  const load = (module: string): unknown => {
    try {
      const require = Reflect.get(window, "require");
      return typeof require === "function" ? Reflect.apply(require, window, [module]) : undefined;
    } catch (error) {
      if (error instanceof Error) return undefined;
      throw new TypeError("native_module_failure");
    }
  };
  const viewer = field(load("BarcelonaSharedData"), "viewer");
  if (location.origin !== "https://www.threads.com" || location.pathname.replace(/\/$/, "") !== input.path)
    return blocked("native_incoming_navigation");
  if (!record(viewer) || !name(viewer.username) || !id(viewer.id)) return blocked("native_incoming_viewer_unavailable");
  if (viewer.username !== input.owner || viewer.id !== input.browserId) {
    return { status: "blocked", reason: "identity_mismatch", detail: "native_incoming_viewer" };
  }
  const ok = (post: NativePost | null, parent: NativePost | null, page: IncomingPage | null): BrowserResult<NativeReading> =>
    ({ status: "ok", value: { username: input.owner, post, parent, page } });
  if (input.mode === "identity") return ok(null, null, null);
  const parse = (raw: unknown): NativePost | null => {
    if (!record(raw) || !id(raw.fbid) || !id(raw.pk) || typeof raw.id !== "string" ||
      typeof raw.code !== "string" || !/^[\w-]+$/.test(raw.code) || !record(raw.user) ||
      !id(raw.user.pk) || !name(raw.user.username) || !record(raw.text_post_app_info)) return null;
    const info = raw.text_post_app_info, share = info.share_info;
    if (!record(share) || share.reposted_post !== null || info.is_post_unavailable === true ||
      typeof info.is_reply !== "boolean" || typeof info.can_reply !== "boolean" ||
      typeof info.has_viewer_replied !== "boolean" || typeof raw.has_liked !== "boolean" ||
      typeof raw.taken_at !== "number" || !Number.isSafeInteger(raw.taken_at * 1000) || raw.taken_at <= 0) return null;
    const text = record(raw.caption) && typeof raw.caption.text === "string" ? raw.caption.text :
      raw.caption === null && [1, 2, 8].includes(Number(raw.media_type)) && record(info.text_fragments) &&
        Array.isArray(info.text_fragments.fragments) && info.text_fragments.fragments.length === 0 ? "" : null;
    const author = info.reply_to_author;
    if (text === null || (info.is_reply && (!record(author) || !name(author.username)))) return null;
    return { id: raw.fbid, mediaId: raw.pk, providerId: raw.id, userId: raw.user.pk, username: raw.user.username,
      permalink: `https://www.threads.com/@${raw.user.username}/post/${raw.code}`, text, publishedAt: raw.taken_at * 1000,
      isReply: info.is_reply, replyTo: record(author) && name(author.username) ? author.username : null,
      level: typeof info.reply_level === "number" && Number.isSafeInteger(info.reply_level) && info.reply_level >= 0
        ? info.reply_level : info.is_reply ? null : 0,
      replyable: info.can_reply && !info.has_viewer_replied, liked: raw.has_liked };
  };
  const roots: { raw: Record<string, unknown>; post: NativePost }[] = [];
  const linked: Record<string, unknown>[] = [];
  const visit = (value: unknown, depth = 0): void => {
    if (depth > 80 || value === null || typeof value !== "object") return;
    if (Array.isArray(value)) { for (const item of value) visit(item, depth + 1); return; }
    if (!record(value)) return;
    if (record(value.text_post_app_info) && record(value.text_post_app_info.containing_thread)) linked.push(value);
    const post = parse(value);
    if (post?.permalink === `https://www.threads.com${input.path}`) roots.push({ raw: value, post });
    for (const [key, item] of Object.entries(value)) if (!/token|cookie|password|csrf|lsd|dtsg|secret/i.test(key)) visit(item, depth + 1);
  };
  for (const script of document.querySelectorAll('script[type="application/json"]')) {
    try { visit(JSON.parse(script.textContent ?? "")); } catch (error) { if (!(error instanceof SyntaxError)) throw error; }
  }
  const first = roots[0];
  if (!first || roots.some(other => JSON.stringify(other.post) !== JSON.stringify(first.post))) return blocked("native_post_association");
  const links = linked.filter(value => value.id === first.post.providerId && value.pk === first.post.mediaId && record(value.user) &&
    value.user.pk === first.post.userId);
  if (links.length > 1 && links.some(value => JSON.stringify(value) !== JSON.stringify(links[0]))) return blocked("native_parent_conflict");
  const info = field(links[0] ?? first.raw, "text_post_app_info");
  const level = field(info, "reply_level");
  if (links.length > 0 && (field(info, "is_reply") !== first.post.isReply ||
    first.post.level !== null && first.post.level !== level)) return blocked("native_parent_child_association");
  const root = { ...first, post: { ...first.post, level: typeof level === "number" && Number.isSafeInteger(level) &&
    level >= 0 ? level : first.post.level } };
  const connection = (raw: unknown) => {
    if (!record(raw) || !Array.isArray(raw.edges) || !record(raw.page_info) ||
      typeof raw.page_info.has_next_page !== "boolean" ||
      (raw.page_info.end_cursor !== null && typeof raw.page_info.end_cursor !== "string")) return null;
    return { edges: raw.edges, more: raw.page_info.has_next_page, after: raw.page_info.end_cursor };
  };
  let parent: NativePost | null = null;
  if (root.post.isReply) {
    const chain = record(info) ? info.containing_thread : null;
    const posts = record(chain) ? connection(chain.posts) : null;
    const ids = record(chain) && record(chain.post_ids) && Array.isArray(chain.post_ids.edges)
      ? chain.post_ids.edges.map(edge => record(edge) && record(edge.node) ? edge.node.pk : null) : [];
    if (posts !== null && !posts.more && ids.length === posts.edges.length && new Set(ids).size === ids.length) {
      const ancestors = posts.edges.map(edge => record(edge) ? parse(edge.node) : null);
      if (ancestors.every(item => item !== null && ids.includes(item.mediaId))) {
        const matches = ancestors.filter(item => item !== null && root.post.level !== null &&
          item.level === root.post.level - 1 && item.username === root.post.replyTo &&
          item.publishedAt <= root.post.publishedAt);
        if (matches.length === 1) parent = matches[0] ?? null;
      }
    }
  }
  if (input.mode === "post") return ok(root.post, parent, null);
  const owned = root.post.username === input.owner && root.post.userId === input.browserId;
  if (!owned && !root.post.isReply) return blocked("native_replies_owner_root");
  const runtime = load("RelayRuntime"), environment = load("BarcelonaRelayEnvironment");
  const query = load("BarcelonaPostPageDirectRepliesRefetchQuery.graphql"), params = field(query, "params");
  if (field(params, "name") !== "BarcelonaPostPageDirectRepliesRefetchQuery" || field(params, "operationKind") !== "query") {
    return blocked("native_replies_query_contract");
  }
  let observable: unknown;
  try {
    const request = call(runtime, "getRequest", [query]);
    const operation = call(runtime, "createOperationDescriptor", [request,
      { postID: root.post.mediaId, first: 20, after: input.after, filterType: "all", sortOrder: "recent" }, { force: true }]);
    observable = call(environment, "execute", [{ operation }]);
  } catch (error) { return blocked(error instanceof Error ? "native_replies_module" : "native_replies_contract"); }
  const failure = (payload: unknown): BrowserResult<never> => {
    const errors = field(payload, "errors");
    const rate = (v: unknown, depth = 0): boolean => depth < 8 && record(v) &&
      (v.code === 1675004 || v.code === 429 || v.error_subcode === 1675004 ||
        Object.values(v).some(item => Array.isArray(item) ? item.some(e => rate(e, depth + 1)) : rate(item, depth + 1)));
    const delay = (v: unknown, depth = 0): number => {
      if (depth >= 8 || !record(v)) return 0;
      const seconds = v.retry_after;
      return Math.max(typeof seconds === "number" && Number.isFinite(seconds) && seconds > 0 ? seconds * 1000 : 0,
        ...Object.values(v).map(item => Array.isArray(item) ? Math.max(0, ...item.map(e => delay(e, depth + 1))) : delay(item, depth + 1)));
    };
    return rate(payload) || Array.isArray(errors) && errors.some(item => rate(item))
      ? { status: "blocked", reason: "rate_limit", detail: "native_replies_rate_limit",
        retryAt: input.now + Math.ceil(delay(payload)) }
      : blocked("native_replies_provider");
  };
  const classify = (payload: unknown): BrowserResult<NativeReading> => {
    const errors = field(payload, "errors");
    if (errors != null && (!Array.isArray(errors) || errors.length > 0)) return failure(payload);
    const media = field(field(payload, "data"), "media");
    if (field(media, "id") !== root.post.providerId) return blocked("native_replies_parent");
    const feed = connection(field(field(media, "text_post_app_info"), "direct_replies"));
    if (feed === null || feed.more && (feed.after === null || feed.after === input.after || !/^[\x21-\x7e]{1,4096}$/.test(feed.after)))
      return blocked("native_replies_pagination");
    const children: NativePost[] = [];
    for (const edge of feed.edges) {
      const thread = field(edge, "node"), posts = connection(field(thread, "posts"));
      const rootLevel = root.post.level;
      if (posts === null || rootLevel === null) return blocked("native_reply_thread");
      // The connection supplies thread membership; reply_level supplies the direct child. List position supplies neither.
      const parsed = posts.edges.map(item => parse(field(item, "node")));
      if (parsed.some(post => post === null)) return blocked("native_reply_shape");
      const direct = parsed.filter(post => post !== null && post.level === rootLevel + 1);
      const child = direct.length === 1 ? direct[0] : null;
      if (!child || !child.isReply || child.replyTo !== root.post.username || child.id === root.post.id ||
        child.publishedAt < root.post.publishedAt) return blocked("native_reply_linkage");
      children.push(child);
    }
    return ok(root.post, parent, { after: feed.more ? feed.after : null,
      branches: children.map(post => post.permalink),
      rows: children.filter(post => owned && post.username !== input.owner).map(post => ({
        id: post.id, path: new URL(post.permalink).pathname, commenter: post.username,
      })) });
  };
  return new Promise(resolve => {
    let settled = false, subscribing = true, subscription: unknown;
    let result: BrowserResult<NativeReading> = blocked("native_replies_empty");
    const release = () => {
      if (!settled || subscribing) return;
      try { call(subscription, "unsubscribe", []); } catch (error) {
        resolve(blocked(error instanceof Error ? "native_replies_cleanup" : "native_replies_contract")); return;
      }
      resolve(result);
    };
    const finish = (value: BrowserResult<NativeReading>) => {
      if (settled) return;
      settled = true; result = value; clearTimeout(timer); release();
    };
    const timer = setTimeout(() => finish(blocked("native_replies_timeout")), 15_000);
    try {
      subscription = call(observable, "subscribe", [{
        next: (payload: unknown) => finish(classify(payload)), error: (error: unknown) => finish(failure(error)),
        complete: () => finish(blocked("native_replies_empty")),
      }]);
    } catch (error) { finish(blocked(error instanceof Error ? "native_replies_provider" : "native_replies_contract")); }
    subscribing = false; release();
  });
}
