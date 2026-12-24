import { runInNewContext } from "node:vm";
import type { NativeApiContext } from "../../../src/engagement/native-api-types";
import type { NativeReadInput } from "../../../src/engagement/native-api-read-page";
import type { Page } from "../../../src/engagement/browser";
import type { NativeRequestRoute, NativeRoutingSdk } from "../../../src/engagement/native-api-request-filter";
export type { NativeRoutingSdk } from "../../../src/engagement/native-api-request-filter";

export function requestRoutes() {
  const pages: Page[] = [], entries: { match: RegExp; handler: (route: NativeRequestRoute) => Promise<void> }[] = [];
  const sdk: NativeRoutingSdk = {
    createRoutes: page => {
      pages.push(page);
      return {
        route: async (match, handler) => { entries.push({ match, handler }); },
        dispose: async () => { entries.length = 0; },
      };
    },
  };
  return { ...sdk, pages, entries, dispatch: async (request: NativeRequestRoute["request"], url = "https://www.threads.com/api/graphql") => {
    const effects: string[] = [];
    const route: NativeRequestRoute = { request, abort: async () => { effects.push("abort"); },
      continue: async () => { effects.push("continue"); } };
    const entry = entries.find(entry => entry.match.test(url));
    if (entry) await entry.handler(route);
    else await route.continue();
    return effects;
  } };
}

export const account = { webId: "100", username: "owner" };
export const now = 1_800_000_000_000;
export function user(pk = "200", username = "actor") {
  return { pk, username, friendship_status: { followed_by: true, following: false, outgoing_request: false } };
}
export function media(pk = "64", author = user(), level: number | null = 0) {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
  let n = BigInt(pk), code = "";
  while (n > 0) { code = alphabet[Number(n % 64n)] + code; n /= 64n; }
  return { fbid: `9${pk}`, pk, id: `${pk}_${author.pk}`, code, user: author, caption: { text: "hello" } as { text: string } | null,
    has_liked: false, taken_at: now / 1000 - 100, media_type: 19, carousel_media: null,
    sharing_friction_info: { should_have_sharing_friction: false },
    text_post_app_info: { is_reply: level !== 0, reply_level: level, reply_to_author: level === 0 ? null : { username: "owner" },
      can_reply: true, has_viewer_replied: false, text_fragments: { fragments: [] },
      share_info: { reposted_post: null, quoted_post: null as unknown, quoted_attachment_post: null, is_reposted_by_viewer: false, can_repost: true } } };
}
export function connection(nodes: unknown[], more = false, after: string | null = null) {
  return { edges: nodes.map(node => ({ node })), page_info: { has_next_page: more, end_cursor: after } };
}
export function keyed(child: ReturnType<typeof media>, ancestors: unknown[], ids: string[], level = 1) {
  return { pk: child.pk, id: child.id, code: child.code, user: child.user,
    text_post_app_info: { is_reply: true, reply_level: level,
      containing_thread: { posts: connection(ancestors), post_ids: { edges: ids.map(pk => ({ node: { pk } })) } } } };
}
export type ReadHarnessOptions = {
  readonly scripts?: readonly unknown[];
  readonly byPath?: Readonly<Record<string, readonly unknown[]>>;
  readonly payloads?: Readonly<Record<string, readonly unknown[]>>;
  readonly missing?: readonly string[];
  readonly delayedModules?: readonly string[];
  readonly missingExecutionMethod?: "getRequest" | "createOperationDescriptor" | "execute";
  readonly viewer?: unknown;
  readonly late?: boolean;
  readonly lateOnNavigation?: boolean;
  readonly nativeModules?: Readonly<Record<string, unknown>>;
  /** Keep read descriptor overrides separate from the effect modules used by composed fixtures. */
  readonly queryRuntime?: Readonly<Record<string, unknown>>;
  readonly loader?: boolean;
  readonly cleanupFailure?: boolean;
  readonly redirects?: Readonly<Record<string, string>>;
  readonly origin?: string;
  readonly readiness?: {
    readonly event: "DOMContentLoaded" | "DOMContentLoadedThenMutation" | "DOMContentLoadedThenTimeout" |
      "mutation" | "timeout" | "registration" | "timeline";
    readonly steps?: readonly { readonly at: number; readonly event: "mutation" | "DOMContentLoaded" | "readystatechange" | "checkpoint";
      readonly arrive?: boolean; readonly replaceDocument?: boolean; readonly epoch?: number }[];
    readonly initialReadyState?: "loading" | "interactive" | "complete";
    readonly scripts: readonly unknown[];
    readonly viewer?: unknown;
    readonly path?: string;
    readonly origin?: string;
  };
};
/** Provider-shaped fixture boundary: execute the actual serialized page function in a new realm.
 * Throws on every DOM selector except inert JSON; no action/control or arbitrary operation can pass. */
export function harness(options: ReadHarnessOptions = {}) {
  const executions: { name: string; variables: Record<string, unknown> }[] = [], navigations: string[] = [], loaded: string[][] = [];
  const waits: (number | undefined)[] = [], counters = { runs: 0, unsubscribe: 0, observers: 0 };
  const pending = { observers: 0, listeners: 0, timers: 0 }, deadlines: number[] = [];
  const lifecycle: { event: string; at: number; readyState: string }[] = [];
  let path = "/@owner", scripts: readonly unknown[] = options.scripts ?? [], late = options.late === true;
  const payloadIndexes = new Map<string, number>();
  const names: Record<string, string[]> = {
    BarcelonaPostPageUpwardQuery: ["postID"],
    BarcelonaRepostMenuPopoverQuery: ["mediaID"],
    BarcelonaPostPageDirectRepliesRefetchQuery: ["postID", "first", "after", "filterType", "sortOrder"],
    BarcelonaProfilePageDirectQuery: ["userID", "showLinkedIGStats"],
    BarcelonaFriendshipsFollowersTabQuery: ["userID", "first", "after"],
    BarcelonaProfileThreadsTabDirectQuery: ["userID", "first", "after", "allow_page_info_for_lox_user"],
    // Shipped entrypoint parameters (initial load): no `first`.
    BarcelonaSearchResultsQuery: ["query", "after", "before", "meta_place_id", "tagID", "search_surface", "serp_session_id",
      "power_search_info", "trend_fbid", "recent", "pinned_ids", "requested_subtab"],
    // Refetch (pagination) parameters.
    BarcelonaSearchResultsRefetchableQuery: ["query", "first", "recent", "search_surface", "after"],
    BarcelonaActivityFeedV2ListPaginationQuery: ["first", "after", "selected_filters"],
    // Older fixtures have no captured inline artifact. Opt in by supplying its payload queue.
    ...(options.payloads && "BarcelonaPostPageThreadViewSectionInlineExpansionQuery" in options.payloads
      ? { BarcelonaPostPageThreadViewSectionInlineExpansionQuery: ["after", "permalinkPostID", "postID"] } : {}),
  };
  const resolved = new Set<string>();
  const context: NativeApiContext = {
    account, now: () => now, uncertain: new Set(),
    run: async work => { counters.runs++; return work(); },
    navigate: async next => {
      path = options.redirects?.[next] ?? next; navigations.push(next); scripts = options.byPath?.[next] ?? options.scripts ?? [];
      if (options.lateOnNavigation) late = true;
    },
    onRateLimit: async retryAt => { waits.push(retryAt); },
    page: {
      goto: async () => { throw new Error("unowned_navigation"); },
      evaluate: async (fn, arg) => {
        const input = arg as NativeReadInput;
        const observers = new Set<() => void>(), listeners = new Map<string, Set<() => void>>();
        const timers = new Map<number, { at: number; fire(): void }>();
        let timerId = 0, elapsed = 0, currentViewer = options.viewer ?? { id: account.webId, username: account.username };
        let executionModulesReady = options.delayedModules === undefined;
        const modules: Record<string, unknown> = {
          RelayRuntime: Object.assign({
            getRequest: (artifact: unknown) => artifact,
            createOperationDescriptor: (artifact: { params: { name: string } }, variables: Record<string, unknown>) =>
              ({ name: artifact.params.name, variables: { ...variables, nativeProvided: true } }),
          }, options.queryRuntime,
          options.missingExecutionMethod === "getRequest" ? { getRequest: undefined } :
            options.missingExecutionMethod === "createOperationDescriptor" ? { createOperationDescriptor: undefined } : {}),
          BarcelonaRelayEnvironment: {
            execute: ({ operation }: { operation: { name: string; variables: Record<string, unknown> } }) => {
              if (!names[operation.name]) throw new Error("unapproved_operation");
              executions.push(operation);
              const index = payloadIndexes.get(operation.name) ?? 0;
              payloadIndexes.set(operation.name, index + 1);
              const payload = options.payloads?.[operation.name]?.[index];
              return { subscribe(observer: { next(v: unknown): void; error(v: unknown): void; complete(): void }) {
                if (payload && typeof payload === "object" && "throw" in payload) observer.error(Reflect.get(payload, "throw"));
                else { if (payload !== undefined) observer.next(payload); observer.complete(); }
                return { unsubscribe() { counters.unsubscribe++; if (options.cleanupFailure) throw new Error("cleanup_failed"); } };
              } };
            },
            ...(options.nativeModules?.BarcelonaRelayEnvironment as Record<string, unknown> | undefined),
            ...(options.missingExecutionMethod === "execute" ? { execute: undefined } : {}),
          },
        };
        if (options.loader) modules.JSResourceForInteraction = (root: string) => ({ load() {
          loaded.push([root]);
          const queries = root === "BarcelonaFriendshipsDialog.react" ? ["BarcelonaFriendshipsFollowersTabQuery"] :
            root === "BarcelonaRepostMenuPopover.react" ? ["BarcelonaRepostMenuPopoverQuery"] :
            root === "BarcelonaSearchResultsColumn.react" ? ["BarcelonaSearchResultsQuery", "BarcelonaSearchResultsRefetchableQuery"] : [];
          if (queries.length === 0) throw new Error("unapproved_resource");
          for (const query of queries) { resolved.add(`${query}.graphql`); resolved.add(`${query}.threads.graphql`); }
          return Promise.resolve();
        } });
        const window = { require(module: string): unknown {
          if (module === "BarcelonaSharedData") return late ? undefined : { viewer: currentViewer };
          if (options.missing?.includes(module)) throw new Error("module_unavailable");
          if (!executionModulesReady && options.delayedModules?.includes(module)) return undefined;
          if (module in modules) return modules[module];
          if (options.nativeModules && module in options.nativeModules) return options.nativeModules[module];
          const name = module.replace(/\.(threads\.)?graphql$/, "");
          if (!names[name] || options.missing?.includes(name) || options.loader && !resolved.has(module)) throw new Error("module_unavailable");
          return { kind: "Request", params: { id: "123456789", name, operationKind: "query", providedVariables: { nativeProvided: { get: () => true } } },
            operation: { argumentDefinitions: names[name]?.map(name => ({ kind: "LocalArgument", name })) } };
        } };
        const location = { origin: options.origin ?? "https://www.threads.com", pathname: path };
        const document = { readyState: options.readiness?.initialReadyState ?? (options.readiness ? "loading" : "complete"),
          addEventListener(event: string, callback: () => void) {
            if (event !== "DOMContentLoaded" && event !== "readystatechange") throw new Error(`forbidden_event:${event}`);
            const callbacks = listeners.get(event) ?? new Set<() => void>();
            callbacks.add(callback); listeners.set(event, callbacks);
            pending.listeners = [...listeners.values()].reduce((sum, set) => sum + set.size, 0);
          },
          removeEventListener(event: string, callback: () => void) {
            listeners.get(event)?.delete(callback);
            pending.listeners = [...listeners.values()].reduce((sum, set) => sum + set.size, 0);
          },
          querySelectorAll(selector: string) {
            if (selector !== 'script[type="application/json"]') throw new Error(`forbidden_selector:${selector}`);
            return scripts.map(value => ({ textContent: JSON.stringify(value) }));
          } };
        const arrive = () => {
          scripts = options.readiness?.scripts ?? scripts;
          currentViewer = options.readiness?.viewer ?? currentViewer;
          location.pathname = options.readiness?.path ?? location.pathname;
          location.origin = options.readiness?.origin ?? location.origin;
          executionModulesReady = true;
          late = false;
        };
        const realm = {
          window, URL, location, document, performance: { timeOrigin: now, now: () => elapsed },
          MutationObserver: class {
            constructor(readonly cb: () => void) { counters.observers++; }
            observe() {
              observers.add(this.cb); pending.observers = observers.size;
              if (late && !options.readiness) { late = false; this.cb(); }
              if (options.readiness?.event === "registration") arrive();
            }
            disconnect() { observers.delete(this.cb); pending.observers = observers.size; }
          },
          setTimeout(callback: () => void, delay: number) {
            if (!options.readiness) return setTimeout(callback, 0);
            const handle = ++timerId;
            const at = elapsed + delay;
            timers.set(handle, { at, fire() { elapsed = at; timers.delete(handle); pending.timers = timers.size;
              lifecycle.push({ event: "timer", at, readyState: document.readyState }); callback(); } });
            deadlines.push(delay); pending.timers = timers.size;
            return handle;
          },
          clearTimeout(handle: number | ReturnType<typeof setTimeout>) {
            if (typeof handle !== "number") { clearTimeout(handle); return; }
            timers.delete(handle); pending.timers = timers.size;
          },
        };
        const result = runInNewContext(`(${fn.toString()})`, realm)(input);
        void result.then(() => lifecycle.push({ event: "settled", at: elapsed, readyState: document.readyState }));
        if (options.readiness?.event === "timeline") {
          await new Promise<void>(resolve => setImmediate(resolve));
          for (const step of options.readiness.steps ?? []) {
            for (;;) {
              const next = [...timers.values()].filter(timer => timer.at <= step.at).sort((a, b) => a.at - b.at)[0];
              if (!next) break;
              next.fire();
              // A task boundary drains the reader's timer continuation BEFORE the next lifecycle event.
              await new Promise<void>(resolve => setImmediate(resolve));
            }
            elapsed = step.at;
            if (step.arrive) arrive();
            if (step.replaceDocument) realm.document = { ...document };
            if (step.epoch !== undefined) realm.performance.timeOrigin = step.epoch;
            if (step.event === "DOMContentLoaded" || step.event === "readystatechange") document.readyState = "interactive";
            lifecycle.push({ event: step.event, at: elapsed, readyState: document.readyState });
            for (const callback of [...(step.event === "mutation" ? observers : listeners.get(step.event) ?? [])]) callback();
            await new Promise<void>(resolve => setImmediate(resolve));
          }
          return await result;
        }
        if (options.readiness) queueMicrotask(() => {
          const event = options.readiness?.event;
          if (event === "registration") return;
          if (event === "DOMContentLoadedThenMutation") {
            document.readyState = "interactive";
            for (const callback of [...(listeners.get("DOMContentLoaded") ?? [])]) callback();
            queueMicrotask(() => {
              arrive();
              for (const callback of [...observers]) callback();
            });
            return;
          }
          if (event === "DOMContentLoadedThenTimeout") {
            arrive();
            document.readyState = "interactive";
            for (const callback of [...(listeners.get("DOMContentLoaded") ?? [])]) callback();
            for (const timer of [...timers.values()]) timer.fire();
            return;
          }
          arrive();
          switch (event) {
            case "DOMContentLoaded":
              document.readyState = "interactive";
              for (const callback of [...(listeners.get("DOMContentLoaded") ?? [])]) callback();
              break;
            case "mutation": for (const callback of [...observers]) callback(); break;
            case "timeout": for (const timer of [...timers.values()]) timer.fire(); break;
            case "timeline": break;
            case undefined: break;
            default: { const exhaustive: never = event; throw new Error(`Unexpected readiness: ${exhaustive}`); }
          }
        });
        return await result;
      },
    },
  };
  return { context, executions, navigations, loaded, waits, counters, pending, deadlines, lifecycle };
}
