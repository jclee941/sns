import { isRecord as record, threadsId as id } from "../config/record";
import { BodySizeLimitError, parseRetryAfterMs, readBoundedBytes } from "./http-utils";

export const GRAPH_RATE_CODES: readonly number[] = [4, 17, 32, 613];
export const GRAPH_WAIT_MS = 900_000;
export type GraphStop = { readonly kind: "rate_limit"; readonly retryAt: number } | { readonly kind: "restricted" };

/** Graph's account restriction and rate-limit answers, shared across publishers, incoming adapters and account runtime. */
export function graphStop(failure: ThreadsHttpFailure, now: number): GraphStop | null {
  if (failure.status !== "api_error") return null;
  if (failure.apiSubcode === 2207051) return { kind: "restricted" };
  return failure.httpStatus === 429 || (failure.apiCode !== null && GRAPH_RATE_CODES.includes(failure.apiCode))
    ? { kind: "rate_limit", retryAt: failure.retryAt ?? now + GRAPH_WAIT_MS } : null;
}
export type ThreadsHttpFailure =
  | { readonly status: "invalid_input" | "account_mismatch" | "missing_data" | "invalid_response" | "network" }
  | { readonly status: "api_error"; readonly httpStatus: number; readonly apiCode: number | null; readonly apiSubcode: number | null; readonly retryAt?: number }
  | { readonly status: "uncertain"; readonly reason: "network" | "server" | "invalid_response" };
export type ThreadsHttpResult<T> = { readonly status: "ok"; readonly value: T } | ThreadsHttpFailure;
export interface ThreadsHttpOptions {
  readonly token: string;
  /** Threads app-scoped user ID, not the Meta application ID. */
  readonly expectedAppId: string;
  readonly expectedUsername: string;
  readonly timeoutMs?: number;
  readonly fetch?: (request: Request) => Promise<Response>;
  readonly now?: () => number;
}
export interface ThreadsIdentity { readonly id: string; readonly username: string }
export interface ThreadsPost {
  readonly id: string;
  readonly username?: string;
  readonly text?: string;
  readonly permalink?: string;
  readonly timestamp?: string;
  readonly media_type?: string;
  readonly is_reply?: boolean;
  readonly is_quote_post?: boolean;
  readonly replied_to?: { readonly id: string };
  readonly root_post?: { readonly id: string };
  readonly hide_status?: string;
  readonly children?: readonly { readonly id: string; readonly media_type: string }[];
}
export interface ThreadsPage { readonly data: readonly ThreadsPost[]; readonly after?: string }
export interface ThreadsContainer {
  readonly status: "FINISHED" | "IN_PROGRESS" | "ERROR" | "EXPIRED" | "PUBLISHED";
  readonly media_id?: string;
}
export interface ThreadsFollowers {
  readonly source: "threads_graph_insights";
  readonly observedAt: number;
  readonly account: ThreadsIdentity;
  readonly count: number;
}

const BASE = "https://graph.threads.com/v1.0/";
const MAX_BYTES = 1_048_576;
const FIELDS = "id,username,text,permalink,timestamp,media_type,is_reply,replied_to,root_post";
/** Opaque provider paging cursor: printable, bounded, never a URL. */
const CURSOR = /^[\x21-\x7e]{1,4096}$/;
const TOPIC_TAG = /^[^.&\p{Cc}]{1,50}$/u;
const ok = <T>(value: T): ThreadsHttpResult<T> => ({ status: "ok", value });
const missing = (): ThreadsHttpFailure => ({ status: "missing_data" });

function retryDeadline(response: Response, now: number): number | undefined {
  const delay = parseRetryAfterMs(response.headers.get("retry-after"), now);
  if (delay === null) return undefined;
  const deadline = now + Math.max(1000, delay);
  return Number.isSafeInteger(deadline) && deadline >= 0 ? deadline : undefined;
}

function parsePost(x: unknown): ThreadsPost | null {
  if (!record(x) || !id(x.id)) return null;
  for (const k of ["username", "text", "permalink", "timestamp", "media_type", "hide_status"] as const) {
    if (x[k] !== undefined && typeof x[k] !== "string") return null;
  }
  if (x.is_reply !== undefined && typeof x.is_reply !== "boolean") return null;
  if (x.is_quote_post !== undefined && typeof x.is_quote_post !== "boolean") return null;
  if (x.children !== undefined && (!record(x.children) || !Array.isArray(x.children.data) ||
    x.children.data.some(child => !record(child) || !id(child.id) || typeof child.media_type !== "string"))) return null;
  for (const k of ["replied_to", "root_post"] as const) {
    if (x[k] !== undefined && x[k] !== null && (!record(x[k]) || !id(x[k].id))) return null;
  }
  return {
    id: x.id,
    ...(typeof x.username === "string" ? { username: x.username } : {}),
    ...(typeof x.text === "string" ? { text: x.text } : {}),
    ...(typeof x.permalink === "string" ? { permalink: x.permalink } : {}),
    ...(typeof x.timestamp === "string" ? { timestamp: x.timestamp } : {}),
    ...(typeof x.media_type === "string" ? { media_type: x.media_type } : {}),
    ...(typeof x.hide_status === "string" ? { hide_status: x.hide_status } : {}),
    ...(typeof x.is_reply === "boolean" ? { is_reply: x.is_reply } : {}),
    ...(typeof x.is_quote_post === "boolean" ? { is_quote_post: x.is_quote_post } : {}),
    ...(record(x.replied_to) && id(x.replied_to.id) ? { replied_to: { id: x.replied_to.id } } : {}),
    ...(record(x.root_post) && id(x.root_post.id) ? { root_post: { id: x.root_post.id } } : {}),
    ...(record(x.children) && Array.isArray(x.children.data) ? { children: x.children.data.map(child => ({ id: child.id, media_type: child.media_type })) } : {}),
  };
}

export function createThreadsHttp(options: ThreadsHttpOptions) {
  const fetcher = options.fetch ?? ((request: Request) => fetch(request));
  const now = options.now ?? Date.now;
  const timeout = options.timeoutMs ?? 30_000;
  const configValid = id(options.expectedAppId) && !!options.expectedUsername.trim() && !!options.token
    && Number.isSafeInteger(timeout) && timeout > 0 && timeout <= 2_147_483_647;

  async function request(method: "GET" | "POST", path: string, params: Record<string, string> = {}): Promise<ThreadsHttpResult<unknown>> {
    if (!configValid) return { status: "invalid_input" };
    const write = method === "POST";
    const url = new URL(path, BASE);
    if (!write) url.search = new URLSearchParams(params).toString();
    let response: Response;
    let body: unknown;
    try {
      const req = new Request(url, {
        method, headers: { Authorization: `Bearer ${options.token}` }, redirect: "error",
        signal: AbortSignal.timeout(timeout), ...(write ? { body: new URLSearchParams(params) } : {}),
      });
      response = await fetcher(req);
      let bytes: Uint8Array;
      try {
        bytes = await readBoundedBytes(response, MAX_BYTES);
      } catch (error) {
        if (error instanceof BodySizeLimitError) {
          return write ? { status: "uncertain", reason: "invalid_response" } : { status: "invalid_response" };
        }
        throw error;
      }
      try { body = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)); }
      catch (error) {
        if (!(error instanceof SyntaxError) && !(error instanceof TypeError)) throw error;
        return write ? { status: "uncertain", reason: "invalid_response" } : { status: "invalid_response" };
      }
    } catch (error) {
      if (!(error instanceof Error)) throw error;
      return write ? { status: "uncertain", reason: "network" } : { status: "network" };
    }
    const error = record(body) && record(body.error) ? body.error : null;
    if (write && (response.status >= 500 || response.status === 408 || error?.is_transient === true))
      return { status: "uncertain", reason: "server" };
    if (!response.ok || error) {
      if (write && !error) return { status: "uncertain", reason: "invalid_response" };
      const retryAt = retryDeadline(response, now());
      return { status: "api_error", httpStatus: response.status,
        apiCode: typeof error?.code === "number" && Number.isSafeInteger(error.code) ? error.code : null,
        apiSubcode: typeof error?.error_subcode === "number" && Number.isSafeInteger(error.error_subcode) ? error.error_subcode : null,
        ...(retryAt === undefined ? {} : { retryAt }) };
    }
    return ok(body);
  }

  async function identity(): Promise<ThreadsHttpResult<ThreadsIdentity>> {
    const res = await request("GET", "me", { fields: "id,username" });
    if (res.status !== "ok") return res;
    if (!record(res.value) || !id(res.value.id) || typeof res.value.username !== "string" || !res.value.username.trim()) return missing();
    if (res.value.id !== options.expectedAppId || res.value.username.toLowerCase() !== options.expectedUsername.toLowerCase()) return { status: "account_mismatch" };
    return ok({ id: res.value.id, username: res.value.username });
  }
  async function post(postId: string): Promise<ThreadsHttpResult<ThreadsPost>> {
    if (!id(postId)) return { status: "invalid_input" };
    const res = await request("GET", postId, { fields: FIELDS });
    if (res.status !== "ok") return res;
    const value = parsePost(res.value);
    return value && value.id === postId ? ok(value) : missing();
  }
  async function page(path: string, limit: number, from?: string, extra: Readonly<Record<string, string>> = {}, fields = FIELDS): Promise<ThreadsHttpResult<ThreadsPage>> {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100 || (from !== undefined && !CURSOR.test(from))) return { status: "invalid_input" };
    const res = await request("GET", path, { ...extra, fields, limit: String(limit), ...(from === undefined ? {} : { after: from }) });
    if (res.status !== "ok") return res;
    if (!record(res.value) || !Array.isArray(res.value.data)) return missing();
    const posts = res.value.data.map(parsePost);
    if (posts.some(x => x === null)) return missing();
    const paging = res.value.paging;
    if (paging !== undefined && !record(paging)) return { status: "invalid_response" };
    const cursors = record(paging) ? paging.cursors : undefined;
    if (cursors !== undefined && !record(cursors)) return { status: "invalid_response" };
    const after = record(cursors) ? cursors.after : undefined;
    if (after !== undefined && typeof after !== "string") return { status: "invalid_response" };
    return ok({ data: posts.filter((post): post is ThreadsPost => post !== null),
      ...(typeof after === "string" ? { after } : {}) });
  }
  async function writeId(path: string, params: Record<string, string>): Promise<ThreadsHttpResult<{ readonly id: string }>> {
    const res = await request("POST", path, params);
    if (res.status !== "ok") return res;
    return record(res.value) && id(res.value.id) ? ok({ id: res.value.id }) : { status: "uncertain", reason: "invalid_response" };
  }
  return {
    identity, post,
    carouselPost: async (postId: string): Promise<ThreadsHttpResult<ThreadsPost>> => {
      if (!id(postId)) return { status: "invalid_input" };
      const result = await request("GET", postId, { fields: `${FIELDS},children{id,media_type}` });
      if (result.status !== "ok") return result;
      const value = parsePost(result.value);
      return value && value.id === postId ? ok(value) : missing();
    },
    permissions: async (): Promise<ThreadsHttpResult<readonly string[]>> => {
      const res = await request("GET", "debug_token", { input_token: options.token });
      if (res.status !== "ok") return res;
      if (!record(res.value) || !record(res.value.data) || res.value.data.is_valid !== true || !id(res.value.data.user_id) || !Array.isArray(res.value.data.scopes) ||
        !res.value.data.scopes.every((scope: unknown) => typeof scope === "string")) return missing();
      if (res.value.data.user_id !== options.expectedAppId) return { status: "account_mismatch" };
      return ok(res.value.data.scopes);
    },
    keywordSearch: (query: string, limit: number, after?: string): Promise<ThreadsHttpResult<ThreadsPage>> =>
      typeof query === "string" && !!query.trim() && query.length <= 200 ? page("keyword_search", limit, after,
        { q: query.trim(), search_type: "RECENT", search_mode: "KEYWORD" }, `${FIELDS},is_quote_post`) : Promise.resolve({ status: "invalid_input" }),
    ownPosts: (limit: number, after?: string) => page(`${options.expectedAppId}/threads`, limit, after),
    /** Direct replies with their moderation state; used only for the owner's daily-life posts (`ai-comment-hides.ts`). */
    moderationReplies: (parentId: string, limit: number, after?: string): Promise<ThreadsHttpResult<ThreadsPage>> =>
      id(parentId) ? page(`${parentId}/replies`, limit, after, {}, `${FIELDS},hide_status`) : Promise.resolve({ status: "invalid_input" }),
    hideStatus: async (replyId: string): Promise<ThreadsHttpResult<string>> => {
      if (!id(replyId)) return { status: "invalid_input" };
      const res = await request("GET", replyId, { fields: "hide_status" });
      if (res.status !== "ok") return res;
      return record(res.value) && typeof res.value.hide_status === "string" && res.value.hide_status.length > 0
        ? ok(res.value.hide_status) : missing();
    },
    /** Hides (never deletes) one reply on an owned post. */
    hideReply: async (replyId: string): Promise<ThreadsHttpResult<true>> => {
      if (!id(replyId)) return { status: "invalid_input" };
      const res = await request("POST", `${replyId}/manage_reply`, { hide: "true" });
      if (res.status !== "ok") return res;
      return record(res.value) && res.value.success === true ? ok(true) : { status: "uncertain", reason: "invalid_response" };
    },
    replies: (parentId: string, limit: number, after?: string): Promise<ThreadsHttpResult<ThreadsPage>> =>
      id(parentId) ? page(`${parentId}/replies`, limit, after) : Promise.resolve({ status: "invalid_input" }),
    /** Every direct and nested reply under one root, oldest first, so a saved cursor resumes where the last read stopped. */
    conversation: (rootId: string, limit: number, after?: string): Promise<ThreadsHttpResult<ThreadsPage>> =>
      id(rootId) ? page(`${rootId}/conversation`, limit, after, { reverse: "false" }) : Promise.resolve({ status: "invalid_input" }),
    /** The documented single-write text reply: `auto_publish_text` publishes it without a separate container publish call.
     * The returned ID is not proof of publication; callers read the canonical reply back. */
    replyText: (input: { readonly text: string; readonly replyTo: string }): Promise<ThreadsHttpResult<{ readonly id: string }>> =>
      typeof input.text === "string" && !!input.text.trim() && id(input.replyTo)
        ? writeId(`${options.expectedAppId}/threads`, { media_type: "TEXT", text: input.text, reply_to_id: input.replyTo, auto_publish_text: "true" })
        : Promise.resolve({ status: "invalid_input" }),
    createText: (input: { readonly text: string; readonly replyTo?: string; readonly topicTag?: string }): Promise<ThreadsHttpResult<{ readonly id: string }>> =>
      typeof input.text === "string" && !!input.text.trim() && (input.replyTo === undefined || id(input.replyTo)) &&
        (input.topicTag === undefined || input.replyTo === undefined && typeof input.topicTag === "string" &&
          input.topicTag === input.topicTag.trim() && TOPIC_TAG.test(input.topicTag))
        ? writeId(`${options.expectedAppId}/threads`, { media_type: "TEXT", text: input.text,
          ...(input.replyTo ? { reply_to_id: input.replyTo } : {}),
          ...(input.topicTag === undefined ? {} : { topic_tag: input.topicTag }) })
        : Promise.resolve({ status: "invalid_input" }),
    createImage: (input: { readonly text: string; readonly imageUrl: string; readonly carouselItem?: boolean }): Promise<ThreadsHttpResult<{ readonly id: string }>> => {
      let validUrl = false;
      try { const url = new URL(input.imageUrl); validUrl = url.protocol === "https:" && !url.username && !url.password; }
      catch (error) { if (!(error instanceof TypeError)) throw error; }
      return typeof input.text === "string" && validUrl
        ? writeId(`${options.expectedAppId}/threads`, { media_type: "IMAGE", text: input.text, image_url: input.imageUrl,
          ...(input.carouselItem === true ? { is_carousel_item: "true" } : {}) })
        : Promise.resolve({ status: "invalid_input" });
    },
    createCarousel: ({ text, children, topicTag }: { readonly text: string; readonly children: readonly string[];
      readonly topicTag?: string }): Promise<ThreadsHttpResult<{ readonly id: string }>> =>
      typeof text === "string" && !!text.trim() && children.length >= 3 && children.length <= 7 &&
        children.every(id) && new Set(children).size === children.length &&
        (topicTag === undefined || typeof topicTag === "string" && topicTag === topicTag.trim() && TOPIC_TAG.test(topicTag))
        ? writeId(`${options.expectedAppId}/threads`, { media_type: "CAROUSEL", text, children: children.join(","),
          ...(topicTag === undefined ? {} : { topic_tag: topicTag }) })
        : Promise.resolve({ status: "invalid_input" }),
    container: async (containerId: string): Promise<ThreadsHttpResult<ThreadsContainer>> => {
      if (!id(containerId)) return { status: "invalid_input" };
      const res = await request("GET", containerId, { fields: "status" });
      if (res.status !== "ok") return res;
      if (!record(res.value)) return missing();
      const status = res.value.status;
      if (status !== "FINISHED" && status !== "IN_PROGRESS" && status !== "ERROR" &&
        status !== "EXPIRED" && status !== "PUBLISHED") return missing();
      if (res.value.media_id !== undefined && !id(res.value.media_id)) return missing();
      return ok({ status, ...(id(res.value.media_id) ? { media_id: res.value.media_id } : {}) });
    },
    publish: (containerId: string): Promise<ThreadsHttpResult<{ readonly id: string }>> =>
      id(containerId) ? writeId(`${options.expectedAppId}/threads_publish`, { creation_id: containerId }) : Promise.resolve({ status: "invalid_input" }),
    repost: (postId: string): Promise<ThreadsHttpResult<{ readonly id: string }>> =>
      id(postId) ? writeId(`${postId}/repost`, {}) : Promise.resolve({ status: "invalid_input" }),
    followers: async (): Promise<ThreadsHttpResult<ThreadsFollowers>> => {
      const account = await identity();
      if (account.status !== "ok") return account;
      const res = await request("GET", `${account.value.id}/threads_insights`, { metric: "followers_count" });
      if (res.status !== "ok") return res;
      if (!record(res.value) || !Array.isArray(res.value.data)) return missing();
      const entries = res.value.data.filter((x: unknown) => record(x) && x.name === "followers_count");
      if (entries.length !== 1 || !record(entries[0]) || !record(entries[0].total_value)) return missing();
      const count = entries[0].total_value.value;
      if (typeof count !== "number" || !Number.isSafeInteger(count) || count < 0) return missing();
      return ok({ source: "threads_graph_insights", observedAt: now(), account: account.value, count });
    },
  };
}
