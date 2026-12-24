import { randomBytes } from "node:crypto";
import { ThreadsAccountError } from "./threads-account-runtime";
import type { ThreadsAccountRuntime } from "./threads-account-runtime";
import type { ThreadsIdentity, ThreadsPost } from "./threads-http";

export type ThreadsReadRequest =
  | { readonly tool: "whoami"; readonly args: Record<string, never> }
  | { readonly tool: "get_posts"; readonly args: { readonly limit?: number; readonly after?: string } }
  | { readonly tool: "get_post"; readonly args: { readonly post_id: string } }
  | { readonly tool: "get_replies"; readonly args: {
      readonly post_id: string; readonly limit?: number; readonly after?: string } };
export type ThreadsReadTool = ThreadsReadRequest["tool"];
export type ObservedPost = ThreadsPost & Required<Pick<ThreadsPost, "username" | "timestamp">>;
export type ThreadsReadData = {
  whoami: {
    readonly identity: ThreadsIdentity;
    readonly permissions: { readonly ownPosts: true; readonly ownPost: true; readonly directReplies: boolean };
  };
  get_posts: { readonly posts: readonly ObservedPost[] };
  get_post: { readonly post: ObservedPost };
  get_replies: { readonly parent: ObservedPost; readonly replies: readonly ObservedPost[] };
};
export type ThreadsReadSuccess = {
  [K in ThreadsReadTool]: {
    readonly status: "ok";
    readonly tool: K;
    readonly source: "threads_graph";
    readonly observedAt: number;
    readonly account: ThreadsIdentity & { readonly namespace: "app" };
    readonly data: ThreadsReadData[K];
    readonly coverage:
      | { readonly kind: "identity" | "canonical_resource" }
      | { readonly kind: "page"; readonly exhaustive: false; readonly limit: number; readonly after?: string };
  }
}[ThreadsReadTool];
export type ThreadsReadFailure = {
  readonly status: "blocked";
  readonly tool: ThreadsReadTool;
  readonly reason:
    | "busy" | "invalid_arguments" | "configuration" | "account_mismatch"
    | "paused" | "provider_wait" | "capability_unavailable"
    | "credential_expired" | "credential_changed" | "missing_data"
    | "invalid_response" | "network" | "timeout" | "cancelled" | "storage";
  readonly retryAt?: number;
  readonly httpStatus?: number;
  readonly apiCode?: number;
  readonly apiSubcode?: number;
};
export type ThreadsReadResult = ThreadsReadSuccess | ThreadsReadFailure;
export interface ThreadsCallContext { readonly signal: AbortSignal; readonly deadlineAt: number }
export interface ThreadsMcpRuntime {
  call(request: ThreadsReadRequest, context: ThreadsCallContext): Promise<ThreadsReadResult>;
  close(): Promise<void>;
}

const record = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value) &&
  [Object.prototype, null].includes(Object.getPrototypeOf(value));
const id = (value: unknown): value is string => typeof value === "string" && /^\d{1,64}$/.test(value);
const toolName = (value: unknown): value is ThreadsReadTool =>
  value === "whoami" || value === "get_posts" || value === "get_post" || value === "get_replies";
const keys = (value: Record<string, unknown>, allowed: readonly string[]) =>
  Reflect.ownKeys(value).every(key => typeof key === "string" && allowed.includes(key));
function validRequest(value: unknown): value is ThreadsReadRequest {
  if (!record(value) || !keys(value, ["tool", "args"]) || !toolName(value.tool) || !record(value.args)) return false;
  const args = value.args;
  if (value.tool === "whoami") return keys(args, []);
  if (value.tool === "get_post") return keys(args, ["post_id"]) && id(args.post_id);
  if (!keys(args, value.tool === "get_posts" ? ["limit", "after"] : ["post_id", "limit", "after"])) return false;
  return (value.tool !== "get_replies" || id(args.post_id)) &&
    (!("limit" in args) || typeof args.limit === "number" && Number.isSafeInteger(args.limit) && args.limit >= 1 && args.limit <= 20) &&
    (!("after" in args) || typeof args.after === "string" && /^[a-f0-9]{32}$/.test(args.after));
}
const refuse = (reason: ThreadsReadFailure["reason"]): never => {
  if (reason === "invalid_arguments") throw new InvalidArguments();
  throw new ThreadsAccountError({ status: "blocked", reason });
};
class InvalidArguments extends ThreadsAccountError {
  constructor() { super({ status: "blocked", reason: "invalid_response" }); }
}
function observed(post: ThreadsPost, owner?: string): ObservedPost {
  if (!id(post.id) || typeof post.username !== "string" || !/^[a-zA-Z0-9._]{1,64}$/.test(post.username) ||
    typeof post.timestamp !== "string" || !Number.isFinite(Date.parse(post.timestamp)) ||
    post.replied_to !== undefined && !id(post.replied_to.id) || post.root_post !== undefined && !id(post.root_post.id))
    return refuse("invalid_response");
  if (owner !== undefined && post.username !== owner) return refuse("account_mismatch");
  return { ...post, username: post.username, timestamp: post.timestamp };
}
interface Cursor {
  readonly provider: string;
  readonly revision: string;
  readonly tool: "get_posts" | "get_replies";
  readonly resource: string;
  readonly expiresAt: number;
}

/** Owns read interpretation and cursors; account runtime remains the admission/HTTP authority. */
export function createThreadsMcpRuntime(account: ThreadsAccountRuntime): ThreadsMcpRuntime {
  const cursors = new Map<string, Cursor>();
  let revision: string | undefined;
  let closed = false;
  let active: { readonly abort: AbortController; readonly done: Promise<void> } | null = null;
  const call: ThreadsMcpRuntime["call"] = async (request, context) => {
    const tool = record(request) && toolName(request.tool) ? request.tool : "whoami";
    const fail = (reason: ThreadsReadFailure["reason"]): ThreadsReadFailure => {
      cursors.clear();
      return { status: "blocked", tool, reason };
    };
    if (closed) return fail("cancelled");
    if (active !== null) return fail("busy");
    if (!validRequest(request)) return fail("invalid_arguments");
    const abort = new AbortController();
    let settled: () => void = () => undefined;
    const done = new Promise<void>(resolve => { settled = resolve; });
    active = { abort, done };
    try {
      const value = await account.withOperation({
        signal: AbortSignal.any([context.signal, abort.signal]),
        deadlineAt: Math.min(context.deadlineAt, account.now() + 20_000),
      }, async operation => {
        if (revision !== operation.revision) { cursors.clear(); revision = operation.revision; }
        for (const [handle, cursor] of cursors) if (cursor.expiresAt <= account.now()) cursors.delete(handle);
        const paged = request.tool === "get_posts" || request.tool === "get_replies";
        const resource = request.tool === "get_replies" ? request.args.post_id : operation.runtime.review.account.id;
        let after: string | undefined;
        if (paged && request.args.after !== undefined) {
          const cursor = cursors.get(request.args.after);
          cursors.delete(request.args.after);
          if (!cursor || cursor.revision !== operation.revision || cursor.tool !== request.tool || cursor.resource !== resource)
            return refuse("invalid_arguments");
          after = cursor.provider;
        }
        const identity = await operation.result(await operation.http.identity());
        const scopes = await operation.result(await operation.http.permissions());
        if (!scopes.includes("threads_basic")) return refuse("capability_unavailable");
        if (identity.id !== operation.runtime.review.account.id || identity.username !== operation.runtime.review.account.username)
          return refuse("account_mismatch");
        const common = { status: "ok", source: "threads_graph", observedAt: account.now(),
          account: { ...identity, namespace: "app" } } as const;
        if (!Number.isSafeInteger(common.observedAt) || common.observedAt < 0) return refuse("invalid_response");
        let result: ThreadsReadSuccess;
        if (request.tool === "whoami") {
          result = { ...common, tool: request.tool, data: { identity, permissions: {
            ownPosts: true, ownPost: true, directReplies: scopes.includes("threads_read_replies"),
          } }, coverage: { kind: "identity" } };
        } else if (request.tool === "get_post") {
          const post = observed(await operation.result(await operation.http.post(request.args.post_id)), identity.username);
          if (post.id !== request.args.post_id) return refuse("invalid_response");
          result = { ...common, tool: request.tool, data: { post }, coverage: { kind: "canonical_resource" } };
        } else {
          const limit = request.args.limit ?? 1;
          let parent: ObservedPost | undefined;
          if (request.tool === "get_replies") {
            if (!scopes.includes("threads_read_replies")) return refuse("capability_unavailable");
            parent = observed(await operation.result(await operation.http.post(request.args.post_id)), identity.username);
            if (parent.id !== request.args.post_id || parent.is_reply === true && !parent.root_post) return refuse("invalid_response");
          }
          const page = await operation.result(await (request.tool === "get_posts" ?
            operation.http.ownPosts(limit, after) : operation.http.replies(request.args.post_id, limit, after)));
          if (page.data.length > limit || new Set(page.data.map(row => row.id)).size !== page.data.length)
            return refuse("invalid_response");
          const rows = page.data.map(row => observed(row, request.tool === "get_posts" ? identity.username : undefined));
          if (parent !== undefined) {
            const root = parent.root_post?.id ?? parent.id;
            if (rows.some(row => row.id === parent.id || row.is_reply !== true || row.replied_to?.id !== parent.id ||
              row.root_post?.id !== root || Date.parse(row.timestamp) < Date.parse(parent.timestamp))) return refuse("invalid_response");
          }
          let handle: string | undefined;
          if (page.after !== undefined) {
            if (!/^[\x21-\x7e]{1,4096}$/.test(page.after) || /^(?:[a-z][a-z0-9+.-]*:|\/\/)/i.test(page.after))
              return refuse("invalid_response");
            if (cursors.size === 32) {
              const oldest = cursors.keys().next().value;
              if (oldest !== undefined) cursors.delete(oldest);
            }
            handle = randomBytes(16).toString("hex");
            cursors.set(handle, { provider: page.after, revision: operation.revision, tool: request.tool,
              resource, expiresAt: account.now() + 300_000 });
          }
          const coverage = { kind: "page", exhaustive: false, limit, ...(handle === undefined ? {} : { after: handle }) } as const;
          if (request.tool === "get_posts") result = { ...common, tool: request.tool, data: { posts: rows }, coverage };
          else if (parent !== undefined) result = { ...common, tool: request.tool, data: { parent, replies: rows }, coverage };
          else return refuse("invalid_response");
        }
        const token = operation.runtime.env["THREADS_ACCESS_TOKEN"];
        if (token && JSON.stringify(result).includes(token)) return refuse("invalid_response");
        return result;
      });
      return value;
    } catch (error) {
      cursors.clear();
      if (error instanceof InvalidArguments) return fail("invalid_arguments");
      if (!(error instanceof ThreadsAccountError)) return fail("invalid_response");
      const failure = error.failure;
      const numeric = (value: number | undefined) => value === undefined || Number.isSafeInteger(value) && value >= 0;
      if (![failure.retryAt, failure.httpStatus, failure.apiCode, failure.apiSubcode].every(numeric)) return fail("invalid_response");
      return { status: "blocked", tool, reason: failure.reason,
        ...(failure.retryAt === undefined ? {} : { retryAt: failure.retryAt }),
        ...(failure.httpStatus === undefined ? {} : { httpStatus: failure.httpStatus }),
        ...(failure.apiCode === undefined ? {} : { apiCode: failure.apiCode }),
        ...(failure.apiSubcode === undefined ? {} : { apiSubcode: failure.apiSubcode }) };
    } finally { active = null; settled(); }
  };
  return {
    call,
    close: async () => {
      closed = true;
      cursors.clear();
      const current = active;
      current?.abort.abort();
      await account.close();
      await current?.done;
    },
  };
}
