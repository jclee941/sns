/// <reference lib="dom" />
import type { NativeApiPageInput } from "./native-api-types";
import type { NativeEffectFailure } from "./native-api-mutation-page";

export type NativeReplyInput = NativeApiPageInput & {
  readonly mediaId: string;
  readonly text: string;
  readonly timeoutMs: number;
};
export type NativeReplyReceipt = {
  readonly status: "accepted"; readonly pk: string; readonly code: string; readonly permalink: string;
};

/** One native form POST only, restricted to a text reply to an exact media PK. */
export async function executeNativeReply(input: NativeReplyInput): Promise<NativeReplyReceipt | NativeEffectFailure> {
  const field = (v: unknown, k: string): unknown =>
    v !== null && (typeof v === "object" || typeof v === "function") ? Reflect.get(v, k) : undefined;
  const call = (v: unknown, k: string, args: unknown[]): unknown => {
    const fn = field(v, k);
    if (typeof fn !== "function") throw new Error("context");
    return Reflect.apply(fn, v, args);
  };
  let dispatched = false, retryAt: number | undefined, diagnostic: NativeEffectFailure["providerDiagnostic"];
  const deadline = (value: unknown): number | undefined => {
    const seconds = typeof value === "number" ? value :
      typeof value === "string" && /^\d+(?:\.\d+)?$/.test(value) ? Number(value) : NaN;
    const at = Number.isFinite(seconds) ? input.now + Math.ceil(seconds * 1000) :
      typeof value === "string" && value.length <= 128 ? Date.parse(value) : NaN;
    return Number.isSafeInteger(at) && at > input.now ? at : undefined;
  };
  const fail = (reason: NativeEffectFailure["reason"], rateLimited = false,
    identity?: NativeEffectFailure["identity"]): NativeEffectFailure =>
    ({ status: "failed", reason, dispatched,
      ...(rateLimited ? { rateLimited: true, ...(retryAt === undefined ? {} : { retryAt }) } : {}),
      ...(identity === undefined ? {} : { identity }), ...(diagnostic === undefined ? {} : { providerDiagnostic: diagnostic }) });
  try {
    if (location.origin !== "https://www.threads.com" || location.pathname !== input.path ||
      !/^\/@[a-z0-9._]{1,30}\/post\/[A-Za-z0-9_-]{1,11}$/.test(input.path) ||
      !/^[1-9]\d{0,63}$/.test(input.mediaId) || !input.text.trim() || input.text.length > 500) return fail("context");
    const loader: unknown = Reflect.get(window, "require");
    if (typeof loader !== "function") return fail("context");
    const load = (name: string): unknown => {
      const value: unknown = Reflect.apply(loader, window, [name]);
      return field(value, "default") ?? value;
    };
    const viewer = field(load("BarcelonaSharedData"), "viewer");
    const viewerId = field(viewer, "id");
    if (viewerId !== input.account.webId) return fail("identity", false,
      { field: "id", actualType: typeof viewerId });
    const viewerUsername = field(viewer, "username");
    if (viewerUsername !== input.account.username) return fail("identity", false, {
      field: "username", actualType: typeof viewerUsername,
      ...(typeof viewerUsername === "string" ?
        { caseFoldMatch: viewerUsername.toLowerCase() === input.account.username.toLowerCase() } : {}),
    });
    const network = load("BarcelonaNetworkUtils");
    if (typeof field(network, "post") !== "function") return fail("context");
    const upload = call(load("BarcelonaComposerUploadID"), "createUploadID", []);
    const session = call(load("WebSession"), "getId", []);
    const chain = call(load("IGNavChain"), "getInstance", []);
    const nav = chain == null ? undefined : call(chain, "getNavChainForSend", []);
    const last = chain == null ? undefined : call(chain, "last", []), container = field(last, "pageID");
    if (typeof upload !== "string" || !/^[1-9]\d{0,63}$/.test(upload) ||
      typeof session !== "string" || !session || (nav != null && typeof nav !== "string") ||
      (container != null && typeof container !== "string")) return fail("context");
    const gates = load("gkx");
    if (typeof gates !== "function") return fail("context");
    // A gate the current bundle no longer defines throws an invariant; it is treated as off, so its optional field
    // stays omitted, exactly as when the gate is present and false.
    const gate = (id: string): unknown => { try { return Reflect.apply(gates, undefined, [id]); } catch { return false; } };
    const sourceReply = gate("28143"), override = gate("3504");
    const fediverse = call(load("MetaConfig"), "_", ["92"]);
    if (typeof sourceReply !== "boolean" || typeof override !== "boolean" || typeof fediverse !== "boolean") return fail("context");
    // No quote, entity, media, location, AI-disclosure, ghost, draft or chain inputs exist in this fixed reply surface.
    // Omitted optional context remains omitted, matching the shipped helper's conditional construction.
    const body = {
      audience: "default", ...(sourceReply ? { barcelona_source_reply_id: input.mediaId } : {}),
      caption: input.text, ...(container ? { container_module: container } : {}),
      creator_geo_gating_info: "{}", internal_features: "", music_failures_supported: "1",
      ...(override ? { is_upload_type_override_allowed: "1" } : {}), ...(nav ? { nav_chain: nav } : {}),
      publish_mode: "text_post", should_include_permalink: true,
      text_post_app_info: JSON.stringify({ excluded_inline_media_ids: "[]", fediverse_composer_enabled: fediverse,
        is_genai_invocation_post: false, is_reply_approval_enabled: false, reply_control: 0, reply_id: input.mediaId,
        tag_header: null, text_with_entities: { entities: [], text: input.text } }),
      upload_id: upload, web_session_id: session,
    };
    if (input.sendBy !== undefined && Date.now() >= input.sendBy) return fail("timeout");
    const response = await new Promise<unknown>(resolve => {
      let settled = false;
      const finish = (value: unknown) => { if (!settled) { settled = true; clearTimeout(timer); resolve(value); } };
      const timer = setTimeout(() => finish(null), input.timeoutMs);
      dispatched = true;
      const reject = (error: unknown) => {
        const headers = field(error, "headers"), get = field(headers, "get");
        const retryAfter = typeof get === "function" ? Reflect.apply(get, headers, ["retry-after"]) :
          field(headers, "retry-after") ?? field(headers, "Retry-After");
        finish({ status: field(error, "statusCode"), json: field(error, "responseObject"), retryAfter });
      };
      try {
        Promise.resolve(call(network, "post", ["/api/v1/media/configure_text_only_post/", body]))
          .then(finish, reject);
      } catch (error) { reject(error); }
    });
    if (response === null) return fail("timeout");
    const json = field(response, "json"), httpStatus = field(response, "status");
    const errors = field(json, "errors");
    const supplied = [field(response, "retryAfter"), field(json, "retry_after")];
    if (Array.isArray(errors)) for (const error of errors) {
      supplied.push(field(error, "retry_after"), field(field(error, "extensions"), "retry_after"));
    }
    for (const value of supplied) {
      const at = deadline(value);
      if (at !== undefined) retryAt = Math.max(retryAt ?? at, at);
    }
    // Structural facts of a refused POST only; no message text, ids or URLs.
    if (typeof httpStatus !== "number" || httpStatus < 200 || httpStatus >= 300 || field(json, "status") !== "ok" ||
      (Array.isArray(errors) && errors.length > 0)) {
      const integer = (value: unknown, min: number, max: number): number | undefined =>
        typeof value === "number" && Number.isInteger(value) && value >= min && value <= max ? value : undefined;
      const first = Array.isArray(errors) ? errors[0] : undefined, level: unknown = field(first, "severity");
      const path: unknown = field(first, "path"), head: unknown = Array.isArray(path) ? path[0] : undefined;
      const code = integer(field(json, "error_code"), 0, 2_147_483_647) ?? integer(field(first, "code"), 0, 2_147_483_647);
      const subcode = integer(field(json, "error_subcode"), 0, 2_147_483_647) ?? integer(field(first, "error_subcode"), 0, 2_147_483_647);
      const status = integer(httpStatus, 100, 599);
      diagnostic = { origin: json === undefined || json === null ? "subscription_error" : "payload_errors",
        ...(status === undefined ? {} : { httpStatus: status }), ...(code === undefined ? {} : { code }),
        ...(subcode === undefined ? {} : { errorSubcode: subcode }),
        ...(Array.isArray(errors) ? { errors: Math.min(errors.length, 1_000) } : {}),
        dataPresent: field(json, "media") != null,
        ...(level === "ERROR" ? { severity: "error" as const } : level === "WARNING" ? { severity: "warning" as const } :
          level === "CRITICAL" ? { severity: "critical" as const } : {}),
        ...(typeof head === "string" && /^[a-z_]{1,40}$/.test(head) ? { pathHead: head } : {}) };
    }
    if (httpStatus === 429 || Number(field(json, "error_code")) === 1675004 ||
      (Array.isArray(errors) && errors.some(error => [1675004, 429].includes(Number(field(error, "code")))))) return fail("provider", true);
    if (typeof httpStatus !== "number" || httpStatus < 200 || httpStatus >= 300 || httpStatus === 202 ||
      field(json, "status") !== "ok" || (errors != null &&
        !(Array.isArray(errors) && errors.length === 0))) return fail("response");
    const media = field(json, "media"), pk = field(media, "pk"), code = field(media, "code"), permalink = field(media, "permalink");
    if (typeof pk !== "string" || !/^[1-9]\d{0,18}$/.test(pk) || pk === input.mediaId ||
      typeof code !== "string" || !/^[A-Za-z0-9_-]{1,11}$/.test(code) ||
      permalink !== `https://www.threads.com/@${input.account.username}/post/${code}`) return fail("response");
    let encoded = "", remaining = BigInt(pk);
    const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
    while (remaining > 0n) { encoded = alphabet[Number(remaining % 64n)] + encoded; remaining /= 64n; }
    return encoded === code ? { status: "accepted", pk, code, permalink } : fail("response");
  } catch (error) {
    return { ...fail(dispatched ? "response" : "context"), errorKind: error instanceof Error ? "exception" : "non_error" };
  }
}
