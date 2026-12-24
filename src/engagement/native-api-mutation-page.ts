/// <reference lib="dom" />
import type { NativeApiPageInput } from "./native-api-types";
import type { NativeUnfollowContract } from "./native-unfollow-contract";

export type NativeMutationInput = NativeApiPageInput & {
  readonly action: "follow" | "unfollow" | "like" | "repost";
  readonly unfollowContract?: NativeUnfollowContract | null;
  readonly mediaId?: string;
  readonly providerId?: string;
  readonly targetId?: string;
  readonly timeoutMs: number;
};
export type NativeMutationReceipt =
  | { readonly status: "accepted"; readonly action: "follow"; readonly id: string; readonly following: boolean; readonly requested: boolean }
  | { readonly status: "accepted"; readonly action: "unfollow"; readonly id: string; readonly following: false; readonly requested: false; readonly operationId: string }
  | { readonly status: "accepted"; readonly action: "like"; readonly id: string; readonly operationId: string }
  | { readonly status: "accepted"; readonly action: "repost"; readonly id: string; readonly wrapperId: string; readonly operationId: string };
type NativeProviderFieldType = "absent" | "accessor" | "uninspectable" | "null" |
  "undefined" | "object" | "boolean" | "number" | "bigint" | "string" | "symbol" | "function";
export type NativeEffectFailure = {
  readonly status: "failed";
  readonly reason: "context" | "identity" | "contract" | "response" | "provider" | "timeout" | "cleanup";
  readonly dispatched: boolean;
  readonly identity?: {
    readonly field: "id" | "username";
    readonly actualType: "undefined" | "object" | "boolean" | "number" | "bigint" | "string" | "symbol" | "function";
    readonly caseFoldMatch?: boolean;
  };
  readonly rateLimited?: boolean;
  readonly retryAt?: number;
  readonly errorKind?: "exception" | "non_error";
  readonly providerDiagnostic?: {
    readonly origin: "payload_errors" | "subscription_error";
    readonly httpStatus?: number;
    readonly code?: number;
    readonly errorSubcode?: number;
    readonly errorCode?: number;
    readonly transient?: boolean;
    readonly requiresReauth?: boolean;
    readonly isSilent?: boolean;
    readonly fieldException?: true;
    readonly childCodes?: readonly number[];
    readonly sourceDetails?: {
      readonly debugInfo: NativeProviderFieldType;
      readonly exception: NativeProviderFieldType;
      readonly exceptionMessage: NativeProviderFieldType;
    };
    readonly fieldExceptionSources?: readonly (
      "envelope_description" | "envelope_summary" | "envelope_message" |
      "source_description" | "source_summary" | "source_message" | "source_debug_info" | "source_exception_message" |
      "child_description" | "child_summary" | "child_message"
    )[];
    readonly followErrorPath?: "absent" | "unsupported" | "root" | "user" | "user_id" |
      "friendship_status" | "following" | "outgoing_request";
    readonly debugInfoLength?: number;
    readonly descriptionLength?: number;
    readonly summaryLength?: number;
    readonly messageLength?: number;
    readonly summaryText?: string;
    readonly descriptionText?: string;
    readonly messageText?: string;
    readonly exceptionMessageLength?: number;
    readonly textSignals?: readonly (
      "feedback_required" | "action_blocked" | "sentry_block" | "login_required" | "checkpoint_required" |
      "challenge_required" | "rate_limit" | "activity_restricted" | "frequency_limited" | "try_again_later" |
      "cannot_follow" | "user_not_found" | "invalid_parameter" | "invalid_variable"
    )[];
    readonly checkpointPresent?: true;
    readonly challengePresent?: true;
    /** GraphQL error structure only: error count, whether usable data came along, one severity token and the first path segment. */
    readonly errors?: number;
    readonly dataPresent?: boolean;
    readonly severity?: "error" | "warning" | "critical";
    readonly pathHead?: string;
  };
};
/** Serialized fixed executor. Only operation-selected receipt facts cross the page boundary.
 * SIZE_OK: this page-serialized state machine keeps viewer, native operation, dispatch and receipt in one document;
 * imported executable helpers are unavailable inside page.evaluate.
 * The native mutation network retains setSkipRetry(true); no optimistic fields are supplied. */
export async function executeNativeMutation(input: NativeMutationInput): Promise<NativeMutationReceipt | NativeEffectFailure> {
  const field = (v: unknown, k: string): unknown =>
    v !== null && (typeof v === "object" || typeof v === "function") ? Reflect.get(v, k) : undefined;
  const record = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v);
  const call = (v: unknown, k: string, args: unknown[]): unknown => {
    const fn = field(v, k);
    if (typeof fn !== "function") throw new Error("contract");
    return Reflect.apply(fn, v, args);
  };
  let dispatched = false, rateLimited = false, retryAt: number | undefined, dataUsable = false;
  let errorKind: NativeEffectFailure["errorKind"];
  let providerDiagnostic: NativeEffectFailure["providerDiagnostic"];
  const diagnose = (origin: NonNullable<NativeEffectFailure["providerDiagnostic"]>["origin"], value: unknown,
    surface: "envelope" | "source" | "child" = "envelope"): void => {
    providerDiagnostic = { ...providerDiagnostic, origin };
    // Read only own data properties; only the three bounded 1675030 source texts may cross this boundary.
    const own = (v: unknown, key: string): { readonly type: NativeProviderFieldType; readonly value?: unknown } => {
      // Diagnostic inspection must not change the outcome if a provider record rejects inspection.
      try {
        const descriptor = v !== null && typeof v === "object" ? Object.getOwnPropertyDescriptor(v, key) : undefined;
        if (descriptor === undefined) return { type: "absent" };
        if (!("value" in descriptor)) return { type: "accessor" };
        const value: unknown = descriptor.value;
        return { type: value === null ? "null" : typeof value, value };
      } catch { return { type: "uninspectable" }; }
    };
    const source = own(value, "source")?.value;
    for (const v of [value, source]) {
      const code: unknown = own(v, "error")?.value;
      if (providerDiagnostic.errorCode === undefined && typeof code === "number" &&
        Number.isInteger(code) && code >= 0 && code <= 2_147_483_647)
        providerDiagnostic = { ...providerDiagnostic, errorCode: code };
      // Structure only, never text: one severity token (critical wins) and a valid first path segment.
      const level: unknown = own(v, "severity")?.value;
      if (level === "CRITICAL") providerDiagnostic = { ...providerDiagnostic, severity: "critical" };
      else if (providerDiagnostic.severity === undefined && (level === "ERROR" || level === "WARNING"))
        providerDiagnostic = { ...providerDiagnostic, severity: level === "ERROR" ? "error" : "warning" };
      const path: unknown = own(v, "path")?.value, head: unknown = Array.isArray(path) ? own(path, "0")?.value : undefined;
      if (providerDiagnostic.pathHead === undefined && typeof head === "string" && /^[a-z_]{1,40}$/.test(head))
        providerDiagnostic = { ...providerDiagnostic, pathHead: head };
      for (const [key, output] of [
        ["transient", "transient"], ["is_transient", "transient"],
        ["requires_reauth", "requiresReauth"], ["is_silent", "isSilent"],
      ] as const) {
        const flag: unknown = own(v, key)?.value;
        if (providerDiagnostic[output] === undefined && typeof flag === "boolean")
          providerDiagnostic = { ...providerDiagnostic, [output]: flag };
      }
    }
    for (const v of [value, own(value, "extensions")?.value, source, own(source, "extensions")?.value]) {
      // First valid value wins across multipart errors. Codes are unsigned 31-bit integers; HTTP is 100-599.
      for (const [key, output, min, max] of [
        ["status", "httpStatus", 100, 599], ["statusCode", "httpStatus", 100, 599],
        ["code", "code", 0, 2_147_483_647], ["error_subcode", "errorSubcode", 0, 2_147_483_647],
      ] as const) {
        const n: unknown = own(v, key)?.value;
        if (providerDiagnostic[output] === undefined && typeof n === "number" && Number.isInteger(n) && n >= min && n <= max)
          providerDiagnostic = { ...providerDiagnostic, [output]: n };
      }
      if (["checkpoint", "checkpoint_url", "checkpoint_required"].some(key => {
        const descriptor = own(v, key);
        return descriptor !== undefined && "value" in descriptor;
      }))
        providerDiagnostic = { ...providerDiagnostic, checkpointPresent: true };
      if (["challenge", "challenge_url", "challenge_required"].some(key => {
        const descriptor = own(v, key);
        return descriptor !== undefined && "value" in descriptor;
      }))
        providerDiagnostic = { ...providerDiagnostic, challengePresent: true };
    }
    const debug = own(source, "debug_info"), exception = own(source, "exception");
    const exceptionMessage = own(exception.value, "message");
    if (providerDiagnostic.code === 1675030 || providerDiagnostic.errorCode === 1675030) {
      if (surface === "envelope" && providerDiagnostic.sourceDetails === undefined)
        providerDiagnostic = { ...providerDiagnostic, sourceDetails: {
          debugInfo: debug.type, exception: exception.type, exceptionMessage: exceptionMessage.type,
        } };
      const textSource = surface === "source" ? value : source;
      for (const [key, output] of [
        ["summary", "summaryText"], ["errorSummary", "summaryText"],
        ["description", "descriptionText"], ["errorDescription", "descriptionText"], ["message", "messageText"],
      ] as const) {
        const text = own(textSource, key).value;
        if (providerDiagnostic[output] === undefined && typeof text === "string")
          providerDiagnostic = { ...providerDiagnostic, [output]: text.slice(0, 200) };
      }
      if (surface === "child") for (const child of [
        value, own(value, "extensions").value, source, own(source, "extensions").value,
      ]) for (const code of [own(child, "code").value, own(child, "error").value]) {
        if (typeof code === "number" && Number.isInteger(code) && code >= 0 && code <= 2_147_483_647 &&
          (providerDiagnostic.childCodes?.length ?? 0) < 4 && !providerDiagnostic.childCodes?.includes(code))
          providerDiagnostic = { ...providerDiagnostic, childCodes: [...(providerDiagnostic.childCodes ?? []), code] };
      }
      if (input.action === "follow" &&
        (providerDiagnostic.followErrorPath === undefined || providerDiagnostic.followErrorPath === "absent")) {
        const path = own(surface === "envelope" && source !== undefined ? source : value, "path");
        let state: NonNullable<NonNullable<NativeEffectFailure["providerDiagnostic"]>["followErrorPath"]> =
          path.type === "absent" ? "absent" : "unsupported";
        // Only the response selections required by followContract below can produce a known path.
        try {
          if (Array.isArray(path.value)) {
            const size = own(path.value, "length").value, root = own(path.value, "0").value;
            const user = own(path.value, "1").value, member = own(path.value, "2").value;
            const relation = own(path.value, "3").value;
            if (root === "data" || root === "xdt_text_app_follow_user") {
              if (size === 1) state = "root";
              else if (user === "user") {
                if (size === 2) state = "user";
                else if (size === 3 && member === "id") state = "user_id";
                else if (member === "friendship_status") {
                  if (size === 3) state = "friendship_status";
                  else if (size === 4 && relation === "following") state = "following";
                  else if (size === 4 && relation === "outgoing_request") state = "outgoing_request";
                }
              }
            }
          }
        } catch { /* Revoked proxies are unsupported diagnostic paths, never a different effect outcome. */ }
        providerDiagnostic = { ...providerDiagnostic, followErrorPath: state };
      }
    }
    const descriptionSurface = `${surface}_description` as const, summarySurface = `${surface}_summary` as const;
    const messageSurface = `${surface}_message` as const;
    // Text signals are cause-collection facts only; they never classify provider waits or effects.
    for (const [v, key, length, provenance] of [
      [value, "description", "descriptionLength", descriptionSurface], [value, "errorDescription", "descriptionLength", descriptionSurface],
      [value, "summary", "summaryLength", summarySurface], [value, "errorSummary", "summaryLength", summarySurface],
      [value, "message", "messageLength", messageSurface],
      [source, "description", "descriptionLength", "source_description"], [source, "errorDescription", "descriptionLength", "source_description"],
      [source, "summary", "summaryLength", "source_summary"], [source, "errorSummary", "summaryLength", "source_summary"],
      [source, "message", "messageLength", "source_message"], [source, "debug_info", "debugInfoLength", "source_debug_info"],
      [exception.value, "message", "exceptionMessageLength", "source_exception_message"],
    ] as const) {
      const text: unknown = own(v, key)?.value;
      if (typeof text !== "string") continue;
      const prefix = text.slice(0, 4096);
      if (prefix.includes("field_exception")) {
        providerDiagnostic = { ...providerDiagnostic, fieldException: true };
        if (!providerDiagnostic.fieldExceptionSources?.includes(provenance))
          providerDiagnostic = { ...providerDiagnostic,
            fieldExceptionSources: [...(providerDiagnostic.fieldExceptionSources ?? []), provenance] };
      }
      if (providerDiagnostic.code !== 1675030 && providerDiagnostic.errorCode !== 1675030) continue;
      providerDiagnostic = { ...providerDiagnostic,
        [length]: Math.max(providerDiagnostic[length] ?? 0, Math.min(text.length, 4096)) };
      const lower = prefix.toLowerCase();
      for (const [signal, pattern] of [
        ["feedback_required", /feedback_required/], ["action_blocked", /action_blocked/], ["sentry_block", /sentry_block/],
        ["login_required", /login_required/], ["checkpoint_required", /checkpoint_required/],
        ["challenge_required", /challenge_required/], ["rate_limit", /rate_limit/],
        ["activity_restricted", /we restrict certain activity/], ["frequency_limited", /we limit how often/],
        ["try_again_later", /try again later/], ["cannot_follow", /cannot follow|can't follow/],
        ["user_not_found", /user not found/], ["invalid_parameter", /invalid[_ -]parameter/],
        ["invalid_variable", /invalid[_ -]variable/],
      ] as const) {
        if (pattern.test(lower) && !providerDiagnostic.textSignals?.includes(signal))
          providerDiagnostic = { ...providerDiagnostic, textSignals: [...(providerDiagnostic.textSignals ?? []), signal] };
      }
    }
  };
  const deadline = (value: unknown): number | undefined => {
    const seconds = typeof value === "number" ? value :
      typeof value === "string" && /^\d+(?:\.\d+)?$/.test(value) ? Number(value) : NaN;
    const at = Number.isFinite(seconds) ? input.now + Math.ceil(seconds * 1000) :
      typeof value === "string" && value.length <= 128 ? Date.parse(value) : NaN;
    return Number.isSafeInteger(at) && at > input.now ? at : undefined;
  };
  // One known transport/error record: numeric status, rate codes and supplied deadlines (JSON or Retry-After header).
  const evidence = (v: unknown): void => {
    const extensions = field(v, "extensions"), headers = field(v, "headers"), get = field(headers, "get");
    if (field(v, "status") === 429 || field(v, "statusCode") === 429 ||
      [1675004, 429].includes(Number(field(v, "code"))) ||
      [1675004, 429].includes(Number(field(extensions, "code")))) rateLimited = true;
    for (const supplied of [field(v, "retry_after"), field(extensions, "retry_after"),
      typeof get === "function" ? Reflect.apply(get, headers, ["retry-after"]) :
        field(headers, "retry-after") ?? field(headers, "Retry-After")]) {
      const at = deadline(supplied);
      if (at !== undefined) retryAt = Math.max(retryAt ?? at, at);
    }
  };
  const fail = (reason: NativeEffectFailure["reason"], identity?: NativeEffectFailure["identity"]): NativeEffectFailure => ({
    status: "failed", reason, dispatched, ...(rateLimited ? { rateLimited: true, ...(retryAt === undefined ? {} : { retryAt }) } : {}),
    ...(identity === undefined ? {} : { identity }),
    ...(errorKind === undefined ? {} : { errorKind }),
    ...(providerDiagnostic === undefined ? {} : { providerDiagnostic: { ...providerDiagnostic, dataPresent: dataUsable } }),
  });
  const caught = (reason: NativeEffectFailure["reason"], error: unknown): NativeEffectFailure => {
    errorKind = error instanceof Error ? "exception" : "non_error";
    return fail(reason);
  };
  try {
    // A missing observed contract must never load or dispatch a guessed counterpart.
    const removal = input.action === "unfollow" ? input.unfollowContract : undefined;
    if (input.action === "unfollow" && !removal) return fail("contract");
    if (location.origin !== "https://www.threads.com" || location.pathname !== input.path ||
      !/^\/@[a-z0-9._]{1,30}(?:\/post\/[A-Za-z0-9_-]{1,11})?$/.test(input.path)) return fail("context");
    const loader: unknown = Reflect.get(window, "require");
    if (typeof loader !== "function") return fail("context");
    const load = (name: string): unknown => {
      const value: unknown = Reflect.apply(loader, window, [name]);
      return field(value, "default") ?? value;
    };
    const viewer = field(load("BarcelonaSharedData"), "viewer");
    const viewerId = field(viewer, "id");
    if (viewerId !== input.account.webId) return fail("identity", { field: "id", actualType: typeof viewerId });
    const viewerUsername = field(viewer, "username");
    if (viewerUsername !== input.account.username) return fail("identity", {
      field: "username", actualType: typeof viewerUsername,
      ...(typeof viewerUsername === "string" ? { caseFoldMatch: viewerUsername.toLowerCase() === input.account.username.toLowerCase() } : {}),
    });
    // Follow's persisted ID rotates with deployments: accept only a strict numeric ID on the exact
    // operation plus the operation's selected path data(xdt_text_app_follow_user) -> user{id,
    // friendship_status{following,outgoing_request}} that the receipt reads. The fragment may omit user.id.
    const pick = (nodes: unknown, kind: string, key: string, name: string): unknown =>
      Array.isArray(nodes) ? nodes.find(node => field(node, "kind") === kind &&
        (field(node, "alias") ?? field(node, "name")) === key && field(node, "name") === name) : undefined;
    const followContract = (request: unknown, navigationArgs?: readonly string[]): boolean => {
      const id = field(field(request, "params"), "id");
      if (typeof id !== "string" || !/^[1-9]\d{0,31}$/.test(id)) return false;
      const response = pick(field(field(request, "operation"), "selections"), "LinkedField", "data", "xdt_text_app_follow_user");
      // The 2026-12-17 operation adds nav_chain. Verify all eight observed bindings, especially user_id,
      // before allowing a navigation value to enter that operation. Keep the original seven-argument route intact.
      if (navigationArgs !== undefined) {
        const bindings = field(response, "args");
        if (!Array.isArray(bindings) || bindings.length !== navigationArgs.length ||
          !navigationArgs.every(variable => bindings.some(arg => field(arg, "kind") === "Variable" &&
            field(arg, "variableName") === variable && field(arg, "name") === (variable === "target_user_id" ? "user_id" : variable)))) return false;
      }
      const user = pick(field(response, "selections"), "LinkedField", "user", "user");
      const relation = pick(field(user, "selections"), "LinkedField", "friendship_status", "friendship_status");
      return pick(field(user, "selections"), "ScalarField", "id", "id") !== undefined &&
        pick(field(relation, "selections"), "ScalarField", "following", "following") !== undefined &&
        pick(field(relation, "selections"), "ScalarField", "outgoing_request", "outgoing_request") !== undefined;
    };
    // Like and repost persisted IDs rotate with deployments too (owner 2026-11-21, "스레드 ID 변경 자동 대응"): accept a strict
    // numeric ID on the exact operation only while its selections still carry every field the receipt below reads.
    const keyed = (nodes: unknown, kind: string, key: string): unknown => {
      if (!Array.isArray(nodes)) return undefined;
      for (const node of nodes) {
        const nodeKind = field(node, "kind");
        if (nodeKind === kind && (field(node, "alias") ?? field(node, "name")) === key) return node;
        if (nodeKind !== "LinkedField" && nodeKind !== "ScalarField") {
          const inner = keyed(field(node, "selections"), kind, key);
          if (inner !== undefined) return inner;
        }
      }
      return undefined;
    };
    const selects = (request: unknown, links: readonly string[], scalar: string): boolean => {
      let node: unknown = field(request, "operation");
      for (const link of links) {
        node = keyed(field(node, "selections"), "LinkedField", link);
        if (node === undefined) return false;
      }
      return keyed(field(node, "selections"), "ScalarField", scalar) !== undefined;
    };
    const effectContract = (request: unknown): boolean => {
      const id = field(field(request, "params"), "id");
      if (typeof id !== "string" || !/^[1-9]\d{0,31}$/.test(id)) return false;
      const original = ["record", "repost", "text_post_app_info", "share_info", "reposted_post"];
      return input.action === "like"
        ? selects(request, ["record", "media"], "id") && selects(request, ["record", "media"], "has_liked")
        : selects(request, ["record", "repost"], "id") && selects(request, original, "id") &&
          selects(request, [...original, "text_post_app_info", "share_info"], "is_reposted_by_viewer");
    };
    const unfollowContract = (request: unknown): boolean => {
      const id = field(field(request, "params"), "id");
      if (typeof id !== "string" || !/^[1-9]\d{0,31}$/.test(id)) return false;
      if (!removal || !/^[A-Za-z]\w{0,127}$/.test(removal.name) || !/^[1-9]\d{0,31}$/.test(removal.id) ||
        removal.targetArgument === removal.containerArgument ||
        !removal.argumentNames.includes(removal.targetArgument) || !removal.argumentNames.includes(removal.containerArgument) ||
        new Set(removal.argumentNames).size !== removal.argumentNames.length ||
        removal.argumentNames.some(name => !/^[A-Za-z_]\w{0,127}$/.test(name))) return false;
      const r = removal.response;
      if (Object.values(r).some(s => !/^[A-Za-z_]\w{0,127}$/.test(s.name) || !/^[A-Za-z_]\w{0,127}$/.test(s.key))) return false;
      const root = pick(field(field(request, "operation"), "selections"), "LinkedField", r.root.key, r.root.name);
      const user = pick(field(root, "selections"), "LinkedField", r.user.key, r.user.name);
      const relation = pick(field(user, "selections"), "LinkedField", r.relation.key, r.relation.name);
      return pick(field(user, "selections"), "ScalarField", r.id.key, r.id.name) !== undefined &&
        pick(field(relation, "selections"), "ScalarField", r.following.key, r.following.name) !== undefined &&
        pick(field(relation, "selections"), "ScalarField", r.requested.key, r.requested.name) !== undefined;
    };
    const spec: { name: string; id?: string; args: string[] } = input.action === "follow"
      ? { name: "useTHFollowMutationFollowMutation",
        args: ["target_user_id", "media_id_attribution", "container_module", "ranking_info_token",
          "barcelona_source_quote_post_id", "barcelona_source_reply_id", "canonical_supp_nav_chain_with_topic_tag_media_id"] }
      : input.action === "unfollow" && removal
        ? { name: removal.name, id: removal.id, args: [...removal.argumentNames] }
      : input.action === "like"
        ? { name: "useTHLikeMutationLikeMutation", args: ["mediaID", "requestData"] }
        : { name: "useTHCreateRepostMutation", args: ["mediaID", "containerModule"] };
    if (input.action === "follow" || input.action === "unfollow" ? !/^[1-9]\d{0,63}$/.test(input.targetId ?? "") :
      !/^[1-9]\d{0,63}$/.test(input.mediaId ?? "") || !input.providerId) return fail("contract");
    const runtime = load("RelayRuntime"), environment = load("BarcelonaRelayEnvironment");
    const request = call(runtime, "getRequest", [load(`${spec.name}.threads.graphql`)]);
    const params = field(request, "params"), operationDefinition = field(request, "operation");
    const args = field(operationDefinition, "argumentDefinitions");
    const followNavigation = input.action === "follow" && Array.isArray(args) && args.some(arg => field(arg, "name") === "nav_chain");
    const expectedArgs = followNavigation ? [...spec.args, "nav_chain"] : spec.args;
    if (field(request, "kind") !== "Request" || field(params, "operationKind") !== "mutation" ||
      field(params, "name") !== spec.name ||
      (input.action === "follow" ? !followContract(request, followNavigation ? expectedArgs : undefined) : input.action === "unfollow" ? !unfollowContract(request) :
        !effectContract(request)) ||
      !Array.isArray(args) || args.length !== expectedArgs.length ||
      (input.action === "unfollow" || followNavigation) && args.some(arg => field(arg, "defaultValue") !== null) ||
      !expectedArgs.every(name => args.some(arg => field(arg, "kind") === "LocalArgument" && field(arg, "name") === name))) return fail("contract");
    const mapper = load("barcelonaEntityToContainerModuleMap");
    const map = typeof mapper === "function" ? mapper : field(mapper, "default");
    if (typeof map !== "function") return fail("context");
    const container = Reflect.apply(map, undefined, [input.path.includes("/post/") ? "postPage" : "profilePage", input.path]);
    if (typeof container !== "string" || !container) return fail("context");
    let nav: unknown;
    if (followNavigation || input.action === "like") {
      const chain = call(load("IGNavChain"), "getInstance", []);
      nav = chain == null ? undefined : call(chain, "getNavChainForSend", []);
      if (nav != null && typeof nav !== "string" || followNavigation && !nav) return fail("context");
    }
    let variables: Record<string, unknown>;
    if (input.action === "follow") {
      variables = { target_user_id: input.targetId, container_module: container,
        ...(followNavigation ? { nav_chain: nav } : {}),
        ...(input.mediaId === undefined ? {} : { media_id_attribution: input.mediaId }) };
      const module = load("BarcelonaTopicTagSuppNavChain"), helper = field(module, "default") ?? module;
      const chain = call(helper, "getSuppNavChainWithTopicTagMediaID", []);
      if (chain != null) {
        if (!Array.isArray(chain) || chain.some(item => typeof item !== "string")) return fail("context");
        variables.canonical_supp_nav_chain_with_topic_tag_media_id = JSON.stringify(chain);
      }
    } else if (input.action === "unfollow" && removal) {
      variables = { ...Object.fromEntries(removal.argumentNames.map(name => [name, null])),
        [removal.targetArgument]: input.targetId, [removal.containerArgument]: container };
    } else if (input.action === "like") {
      variables = { mediaID: input.mediaId, requestData: {
        container_module: container, ...(nav ? { nav_chain: nav } : {}),
      } };
    } else variables = { mediaID: input.mediaId, containerModule: container };
    const operation = call(runtime, "createOperationDescriptor", [request, variables, { force: true }]);
    if (input.sendBy !== undefined && Date.now() >= input.sendBy) return fail("timeout");
    return await new Promise<NativeMutationReceipt | NativeEffectFailure>(resolve => {
      let settled = false, subscription: unknown, subscribing = true, pending: NativeMutationReceipt | NativeEffectFailure | undefined;
      let data: Record<string, unknown> = {}, invalid = false, providerError = false, seen = false;
      const merge = (into: Record<string, unknown>, part: Record<string, unknown>, depth = 0): void => {
        if (depth > 12) { invalid = true; return; }
        for (const [key, value] of Object.entries(part)) {
          if (key === "__proto__" || key === "constructor" || key === "prototype") { invalid = true; continue; }
          if (record(value)) {
            if (into[key] === undefined) into[key] = {};
            if (!record(into[key])) { invalid = true; continue; }
            merge(into[key], value, depth + 1);
          } else if (into[key] === undefined) into[key] = value;
          else if (into[key] !== value) invalid = true;
        }
      };
      const errors = (value: unknown, origin: NonNullable<NativeEffectFailure["providerDiagnostic"]>["origin"] = "payload_errors",
        surface: "envelope" | "source" | "child" = "envelope"): void => {
        if (value == null || (Array.isArray(value) && value.length === 0)) return;
        providerError = true;
        for (const error of Array.isArray(value) ? value : [value]) {
          evidence(error); diagnose(origin, error, surface);
          providerDiagnostic = providerDiagnostic && { ...providerDiagnostic, errors: Math.min((providerDiagnostic.errors ?? 0) + 1, 1_000) };
        }
      };
      const consume = (payload: unknown): void => {
        if (Array.isArray(payload)) { for (const part of payload) consume(part); return; }
        if (!record(payload)) { invalid = true; return; }
        errors(payload.errors);
        if (record(payload.data) && Object.values(payload.data).some(item => item !== null && item !== undefined)) dataUsable = true;
        if (payload.isOptimistic === true || field(payload.extensions, "isOptimistic") === true) invalid = true;
        if (payload.data !== undefined) {
          if (!record(payload.data)) invalid = true;
          else if (payload.path !== undefined) {
            if (!Array.isArray(payload.path) || payload.path.length > 10 ||
              payload.path.some(k => typeof k !== "string" || !/^[a-zA-Z_]\w*$/.test(k) || ["__proto__", "constructor", "prototype"].includes(k))) invalid = true;
            else {
              let wrapped: Record<string, unknown> = payload.data;
              for (const key of [...payload.path].reverse()) wrapped = { [String(key)]: wrapped };
              merge(data, wrapped); seen = true;
            }
          } else { merge(data, payload.data); seen = true; }
        }
        if (payload.incremental !== undefined) {
          if (!Array.isArray(payload.incremental)) invalid = true;
          else for (const part of payload.incremental) consume(part);
        }
      };
      const receipt = (): NativeMutationReceipt | NativeEffectFailure => {
        if (providerError) return fail("provider");
        if (invalid || !seen) return fail("response");
        if (input.action === "follow") {
          const user = field(data.data, "user"), relation = field(user, "friendship_status");
          const id = field(user, "id"), following = field(relation, "following"), requested = field(relation, "outgoing_request");
          return typeof id === "string" && id === input.targetId && typeof following === "boolean" && typeof requested === "boolean" &&
            following !== requested ? { status: "accepted", action: "follow", id, following, requested } : fail("response");
        }
        if (input.action === "unfollow" && removal) {
          const r = removal.response;
          const user = field(field(data, r.root.key), r.user.key), relation = field(user, r.relation.key);
          const id = field(user, r.id.key);
          return typeof id === "string" && id === input.targetId &&
            field(relation, r.following.key) === false && field(relation, r.requested.key) === false
            ? { status: "accepted", action: "unfollow", id, following: false, requested: false, operationId: String(field(params, "id")) } : fail("response");
        }
        if (input.action === "like") {
          const media = field(data.record, "media"), id = field(media, "id");
          return typeof id === "string" && id === input.providerId && field(media, "has_liked") === true
            ? { status: "accepted", action: "like", id, operationId: String(field(params, "id")) } : fail("response");
        }
        const wrapper = field(data.record, "repost"), share = field(field(wrapper, "text_post_app_info"), "share_info");
        const original = field(share, "reposted_post"), originalShare = field(field(original, "text_post_app_info"), "share_info");
        const id = field(wrapper, "id"), originalId = field(original, "id");
        return typeof id === "string" && /^[1-9]\d*(?:_[1-9]\d*)?$/.test(id) && id !== input.providerId &&
          typeof originalId === "string" && originalId === input.providerId && field(originalShare, "is_reposted_by_viewer") === true
          ? { status: "accepted", action: "repost", id: originalId, wrapperId: id, operationId: String(field(params, "id")) }
          : fail("response");
      };
      const release = (result: NativeMutationReceipt | NativeEffectFailure): void => {
        let outcome = result;
        // For budgeted exchanges a receipt timeout is not a cancellation of a provider mutation.
        try { if (subscription !== undefined && !(input.sendBy !== undefined && result.status === "failed" &&
          result.reason === "timeout")) call(subscription, "unsubscribe", []); }
        catch (error) { outcome = caught("cleanup", error); }
        resolve(outcome);
      };
      const finish = (result: NativeMutationReceipt | NativeEffectFailure): void => {
        if (settled) return;
        settled = true; clearTimeout(timer);
        if (subscribing) pending = result;
        else release(result);
      };
      const timer = setTimeout(() => finish(fail("timeout")), input.timeoutMs);
      try {
        dispatched = true;
        const observable = call(environment, "executeMutation", [{ operation }]);
        const returned = call(observable, "subscribe", [{
          start: (value: unknown) => { subscription = value; },
          next: (value: unknown) => {
            if (!settled) {
              try { consume(value); }
              catch (error) { errorKind = error instanceof Error ? "exception" : "non_error"; invalid = true; }
            }
          },
          error: (error: unknown) => {
            const source = field(error, "source");
            evidence(error); evidence(source); // outer transport status/headers survive nested Graph errors
            diagnose("subscription_error", error);
            const children = field(source, "errors") ?? field(error, "errors");
            errors(children ?? source ?? error, "subscription_error",
              children != null ? "child" : source != null ? "source" : "envelope");
            finish(fail("provider"));
          },
          complete: () => finish(receipt()),
        }]);
        subscription ??= returned;
      } catch (error) {
        if (settled) pending = caught("contract", error);
        else finish(caught("contract", error));
      }
      finally { subscribing = false; if (pending !== undefined) release(pending); }
    });
  } catch (error) { return caught(dispatched ? "response" : "context", error); }
}
