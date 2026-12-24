/// <reference lib="dom" />
/// <reference lib="dom.iterable" />
import type { BrowserAccountBinding } from "../config/personas";
import type { Sdk } from "./browser";
import { loadOmowrightSdk, openOwnedTab } from "./browser-session";

const ORIGIN = "https://www.threads.com";
const SOURCE = "threads-web-graphql";
const OPERATION = "BarcelonaProfilePageDirectQuery";
const idPattern = /^[1-9]\d{0,63}$/;
const usernamePattern = /^[a-z0-9._]{1,30}$/;
const UNAVAILABLE = ["module_unavailable", "query_contract", "navigation", "empty_response", "malformed_response",
  "missing_counter", "invalid_counter", "browser_error", "closed"] as const;
const PROVIDER = ["graphql_errors", "request_failed", "timeout"] as const;
const MISMATCH = ["viewer", "returned_user"] as const;

export type ApiFailure =
  | { readonly status: "unavailable"; readonly reason: (typeof UNAVAILABLE)[number] }
  | { readonly status: "auth_required" }
  | { readonly status: "identity_mismatch"; readonly reason: (typeof MISMATCH)[number] }
  | { readonly status: "provider_error"; readonly reason: (typeof PROVIDER)[number] };
export type ApiOutcome<T> = { readonly status: "ok"; readonly value: T } | ApiFailure | { readonly status: "busy" };
/** `browserUserId` is the web-app viewer ID, distinct from the official Graph `appThreadsUserId`. */
export type ApiIdentity = {
  readonly source: typeof SOURCE | "threads-web-http"; readonly browserUserId: string; readonly username: string; readonly capturedAt: number;
};
type BrowserApiIdentity = ApiIdentity & { readonly source: typeof SOURCE };
export type ApiFollowers = BrowserApiIdentity & { readonly operation: typeof OPERATION; readonly followers: number };
export interface IdentityReader {
  status(): Promise<ApiOutcome<ApiIdentity>>;
  close(): Promise<void>;
}
export interface ThreadsBrowserApi extends IdentityReader {
  status(): Promise<ApiOutcome<BrowserApiIdentity>>;
  read(): Promise<ApiOutcome<ApiFollowers>>;
  close(): Promise<void>;
}
export type BrowserApiOptions = {
  readonly sessionPath?: string;
  readonly cdpUrl: string;
  readonly loaderPath: string;
  readonly expectedUsername: string;
  readonly expectedBrowserId: string | null;
  readonly timeoutMs?: number;
  readonly now?: () => number;
};
type ProbeInput = {
  readonly origin: string; readonly username: string; readonly browserId: string | null;
  readonly mode: "status" | "read"; readonly timeoutMs: number;
};
type PageOutcome = ApiFailure | { readonly status: "ok"; readonly id: string; readonly username: string; readonly followers: number | null };
type ApiSdk = Pick<Sdk, "connect" | "createAgentTabs">;

/**
 * Serialized into the owned page; self-contained. It reads only BarcelonaSharedData.viewer.id/username, verifies the
 * owner BEFORE the one fixed query is executed, and returns primitives only (never module, request or provider data).
 */
async function probeThreadsApi(input: ProbeInput): Promise<PageOutcome> {
  const fail = (reason: (typeof UNAVAILABLE)[number]): PageOutcome => ({ status: "unavailable", reason });
  const field = (value: unknown, key: string): unknown =>
    (typeof value === "object" && value !== null) || typeof value === "function" ? Reflect.get(value, key) : undefined;
  const call = (target: unknown, key: string, args: readonly unknown[]): unknown => {
    const fn = field(target, key);
    if (typeof fn !== "function") throw new TypeError("module_contract");
    return Reflect.apply(fn, target, [...args]);
  };
  const onProfile = () => location.origin === input.origin && location.pathname.replace(/\/$/, "").toLowerCase() === `/@${input.username}`;
  const load = (name: string): unknown => {
    const loader: unknown = onProfile() ? Reflect.get(window, "require") : undefined;
    if (typeof loader !== "function") return undefined;
    try { return Reflect.apply(loader, window, [name]); } catch { return undefined; }
  };
  const viewer = () => {
    const shared = load("BarcelonaSharedData"), owner = field(shared, "viewer");
    const id = field(owner, "id"), username = field(owner, "username");
    return { loaded: shared !== undefined && shared !== null, present: owner !== undefined && owner !== null,
      id: typeof id === "string" && /^[1-9]\d{0,63}$/.test(id) ? id : null, username: typeof username === "string" ? username : null };
  };
  const modules = () => ({ runtime: load("RelayRuntime"), environment: load("BarcelonaRelayEnvironment"), query: load("BarcelonaProfilePageDirectQuery.graphql") });
  const ready = () => {
    const owner = viewer();
    if (owner.id === null || owner.username === null) return false;
    if (input.mode === "status") return true;
    const found = modules();
    return Boolean(found.runtime) && Boolean(found.environment) && Boolean(found.query);
  };
  // Exact condition: expected profile on the expected origin AND the app modules resolvable; DOM mutations re-test it.
  await new Promise<void>(resolve => {
    const finish = () => { observer.disconnect(); clearTimeout(timer); resolve(); };
    const observer = new MutationObserver(() => { if (!onProfile() || ready()) finish(); });
    const timer = setTimeout(finish, input.timeoutMs);
    if (!onProfile() || ready()) { finish(); return; }
    observer.observe(document, { subtree: true, childList: true, attributes: true, characterData: true });
  });
  if (!onProfile()) return /^\/(?:accounts\/)?login/.test(location.pathname) ? { status: "auth_required" } : fail("navigation");
  const owner = viewer();
  if (!owner.loaded) return fail("module_unavailable");
  if (!owner.present) return { status: "auth_required" };
  if (owner.id === null || owner.username === null) return fail("malformed_response");
  if (owner.username.toLowerCase() !== input.username || (input.browserId !== null && owner.id !== input.browserId)) {
    return { status: "identity_mismatch", reason: "viewer" };
  }
  const verified = { id: owner.id, username: owner.username.toLowerCase() };
  if (input.mode === "status") return { status: "ok", ...verified, followers: null };
  const { runtime, environment, query } = modules();
  if (!runtime || !environment || !query) return fail("module_unavailable");
  const params = field(query, "params");
  const hasRoot = (node: unknown, depth: number): boolean => {
    const selections = field(node, "selections");
    return depth < 8 && Array.isArray(selections) && selections.some(item =>
      (field(item, "kind") === "LinkedField" && field(item, "name") === "xdt_text_app_user" && field(item, "alias") === "user") || hasRoot(item, depth + 1));
  };
  if (field(params, "name") !== "BarcelonaProfilePageDirectQuery" || field(params, "operationKind") !== "query" ||
    !(hasRoot(field(query, "operation"), 0) || hasRoot(field(query, "fragment"), 0))) return fail("query_contract");
  let observable: unknown;
  try {
    const request = call(runtime, "getRequest", [query]);
    const operation = call(runtime, "createOperationDescriptor", [request, { userID: verified.id, canSeeFeedsTab: false, showLinkedIGStats: false }, { force: true }]);
    observable = call(environment, "execute", [{ operation }]);
  } catch { return fail("query_contract"); }
  const classify = (payload: unknown): PageOutcome => {
    const errors = field(payload, "errors");
    if (errors !== undefined && errors !== null && !(Array.isArray(errors) && errors.length === 0)) return { status: "provider_error", reason: "graphql_errors" };
    if (typeof payload !== "object" || payload === null) return fail("malformed_response");
    const data = field(payload, "data");
    if (data === undefined || data === null) return fail("empty_response");
    const user = field(data, "user");
    if (user === undefined || user === null) return fail("empty_response");
    const id = field(user, "id"), pk = field(user, "pk"), username = field(user, "username"), count = field(user, "follower_count");
    if (typeof id !== "string" || typeof pk !== "string" || typeof username !== "string") return fail("malformed_response");
    if (id !== verified.id || pk !== verified.id || username.toLowerCase() !== verified.username) return { status: "identity_mismatch", reason: "returned_user" };
    if (count === undefined || count === null) return fail("missing_counter");
    if (typeof count !== "number" || !Number.isSafeInteger(count) || count < 0) return fail("invalid_counter");
    return { status: "ok", ...verified, followers: count };
  };
  return new Promise<PageOutcome>(resolve => {
    let settled = false, subscribing = true, subscription: unknown = null, pending: PageOutcome = fail("empty_response");
    const release = () => {
      if (!settled || subscribing) return;
      try { call(subscription, "unsubscribe", []); }
      catch { pending = fail("browser_error"); }
      resolve(pending);
    };
    const finish = (outcome: PageOutcome) => {
      if (settled) return;
      settled = true; pending = outcome; clearTimeout(timer); release();
    };
    const timer = setTimeout(() => finish({ status: "provider_error", reason: "timeout" }), input.timeoutMs);
    try {
      const returned = call(observable, "subscribe", [{
        start: (started: unknown) => { subscription = started; },
        next: (payload: unknown) => finish(classify(payload)),
        error: () => finish({ status: "provider_error", reason: "request_failed" }),
        complete: () => finish(fail("empty_response")),
      }]);
      if (subscription === null) subscription = returned;
    } catch { finish({ status: "provider_error", reason: "request_failed" }); }
    subscribing = false;
    if (settled) release(); // completion may have run synchronously, before the subscription handle existed
  });
}

function parsePage(raw: unknown, mode: ProbeInput["mode"]): PageOutcome {
  const malformed: PageOutcome = { status: "unavailable", reason: "malformed_response" };
  if (typeof raw !== "object" || raw === null || !("status" in raw)) return malformed;
  const reason = "reason" in raw ? raw.reason : undefined;
  switch (raw.status) {
    case "auth_required": return { status: "auth_required" };
    case "unavailable": return { status: "unavailable", reason: UNAVAILABLE.find(item => item === reason) ?? "malformed_response" };
    case "identity_mismatch": return { status: "identity_mismatch", reason: MISMATCH.find(item => item === reason) ?? "viewer" };
    case "provider_error": return { status: "provider_error", reason: PROVIDER.find(item => item === reason) ?? "request_failed" };
    case "ok": {
      const id = "id" in raw ? raw.id : undefined, username = "username" in raw ? raw.username : undefined;
      const followers = "followers" in raw ? raw.followers : undefined;
      if (typeof id !== "string" || !idPattern.test(id) || typeof username !== "string" || !usernamePattern.test(username)) return malformed;
      if (mode === "status") return { status: "ok", id, username, followers: null };
      return typeof followers === "number" && Number.isSafeInteger(followers) && followers >= 0 ? { status: "ok", id, username, followers } : malformed;
    }
    default: return malformed;
  }
}

/** A read-only owned tab; exposes exactly two fixed operations, never an arbitrary query, mutation or retry. */
export async function createThreadsBrowserApi(options: BrowserApiOptions, runtime?: ApiSdk): Promise<ThreadsBrowserApi> {
  const owner = options.expectedUsername.toLowerCase(), now = options.now ?? Date.now, timeoutMs = options.timeoutMs ?? 15_000;
  if (!usernamePattern.test(owner)) throw new TypeError("Invalid expected owner");
  if (options.expectedBrowserId !== null && !idPattern.test(options.expectedBrowserId)) throw new TypeError("Invalid expected browser account");
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 60_000) throw new TypeError("Invalid timeout");
  const sdk = runtime ?? await loadOmowrightSdk<ApiSdk>(options.loaderPath);
  const tab = await openOwnedTab(sdk, options.cdpUrl);
  let closed = false, busy = false;
  async function probe(mode: ProbeInput["mode"]): Promise<ApiOutcome<{ id: string; username: string; followers: number | null; capturedAt: number }>> {
    if (closed) return { status: "unavailable", reason: "closed" };
    if (busy) return { status: "busy" };
    busy = true;
    try {
      await tab.page.goto(`${ORIGIN}/@${owner}`, { waitUntil: "load" });
      const found = parsePage(await tab.page.evaluate(probeThreadsApi,
        { origin: ORIGIN, username: owner, browserId: options.expectedBrowserId, mode, timeoutMs }), mode);
      return found.status === "ok" ? { status: "ok", value: { id: found.id, username: found.username, followers: found.followers, capturedAt: now() } } : found;
    } catch (error) {
      if (!(error instanceof Error)) throw error;
      return { status: "unavailable", reason: "browser_error" };
    } finally { busy = false; }
  }
  return {
    async status() {
      const found = await probe("status");
      return found.status === "ok" ? { status: "ok", value: { source: SOURCE, browserUserId: found.value.id, username: found.value.username, capturedAt: found.value.capturedAt } } : found;
    },
    async read() {
      const found = await probe("read");
      if (found.status !== "ok") return found;
      const { id, username, followers, capturedAt } = found.value;
      return followers === null ? { status: "unavailable", reason: "malformed_response" } :
        { status: "ok", value: { source: SOURCE, operation: OPERATION, browserUserId: id, username, followers, capturedAt } };
    },
    async close() {
      if (closed) return;
      if (busy) throw new TypeError("Cannot close an active reader");
      closed = true;
      await tab.close();
    },
  };
}

export type BrowserIdentityFactory = (options: BrowserApiOptions) => Promise<IdentityReader>;

/** Read the logged-in numeric viewer in an owned tab and close it before any downstream operation. */
export async function verifyBrowserAccount(
  account: Extract<BrowserAccountBinding, { readonly accountNamespace: "browser" }>,
  connection: Pick<BrowserApiOptions, "cdpUrl" | "loaderPath">,
  create: BrowserIdentityFactory = createThreadsBrowserApi,
): Promise<ApiOutcome<ApiIdentity>> {
  try {
    const api = await create({ ...connection, expectedUsername: account.username, expectedBrowserId: account.accountId });
    try {
      const outcome = await api.status();
      switch (outcome.status) {
        case "ok":
          return outcome.value.browserUserId === account.accountId && outcome.value.username === account.username
            ? outcome : { status: "identity_mismatch", reason: "viewer" };
        case "auth_required": case "identity_mismatch": case "unavailable": case "provider_error": case "busy": return outcome;
        default: { const impossible: never = outcome; return impossible; }
      }
    } finally { await api.close(); }
  } catch (error) {
    if (!(error instanceof Error)) throw error;
    return { status: "unavailable", reason: "browser_error" };
  }
}
