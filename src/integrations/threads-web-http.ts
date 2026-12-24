import { isRecord as object } from "../config/record";
import { parseWebDocument, type WebDocument } from "./threads-web-document";
import { parseRetryAfterMs } from "./http-utils";
import type { ThreadsSession } from "./threads-session";
import { readWebBootstrap } from "./threads-web-bootstrap";
import type { WebBootstrap } from "./threads-web-bootstrap";

export type WebHttpFailure =
  | { readonly status: "auth_required" | "identity_mismatch" | "network" | "invalid_response" }
  | { readonly status: "provider_error"; readonly httpStatus: number; readonly code: number | null; readonly message?: string }
  | { readonly status: "rate_limited"; readonly retryAt: number }
  | { readonly status: "uncertain" };
export type WebHttpResult<T> = { readonly status: "ok"; readonly value: T } | WebHttpFailure;
export type WebOperation = {
  readonly id: string;
  readonly name: string;
  readonly path: "/api/graphql" | "/graphql/query";
  readonly mutation: boolean;
};
/** Only a provider Retry-After creates a future deadline; an unspecified wait ends the current run. */
function rateLimited(response: Response, now: number): Extract<WebHttpFailure, { readonly status: "rate_limited" }> {
  const delay = parseRetryAfterMs(response.headers.get("retry-after"), now);
  const retryAt = delay === null ? NaN : now + delay;
  return { status: "rate_limited", retryAt: Number.isSafeInteger(retryAt) && retryAt > now ? retryAt : now };
}
async function readWireResponse(response: Response, mutation: boolean, now: number): Promise<WebHttpResult<unknown>> {
  if (response.status === 429) {
    await response.body?.cancel();
    return rateLimited(response, now);
  }
  if (response.status >= 300 && response.status < 400) {
    await response.body?.cancel();
    return mutation ? { status: "uncertain" } : { status: "provider_error", httpStatus: response.status, code: null };
  }
  const text = await response.text();
  if (text.length > 8_388_608) return { status: mutation ? "uncertain" : "invalid_response" };
  let body: unknown;
  try { body = JSON.parse(text.replace(/^for\s*\(;;\);/, "")); }
  catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    return { status: mutation ? "uncertain" : "invalid_response" };
  }
  const error = object(body) && Array.isArray(body.errors) && body.errors.length ? body.errors[0] : null;
  if (!response.ok || error !== null || object(body) && (typeof body.error === "number" || body.status === "fail")) {
    if (mutation && response.status >= 500) return { status: "uncertain" };
    if (object(error) && error.code === 1675004) return rateLimited(response, now);
    // A short provider message (never request data) explains HTTP-200 GraphQL errors that carry no numeric code.
    const raw = object(error) ? error.message ?? error.description ?? error.summary :
      object(body) ? body.message ?? body.errorDescription : undefined;
    const message = typeof raw === "string" ? raw.replace(/[\u0000-\u001f]/g, " ").replace(/https?:\/\/\S+/g, "<url>").trim().slice(0, 160) : "";
    return { status: "provider_error", httpStatus: response.status,
      code: object(error) && typeof error.code === "number" ? error.code :
        object(body) && typeof body.error === "number" ? body.error : null, ...(message ? { message } : {}) };
  }
  return { status: "ok", value: body };
}
export function createThreadsWebHttp(session: ThreadsSession, options: {
  readonly fetch?: (request: Request) => Promise<Response>;
  readonly now?: () => number;
  readonly timeoutMs?: number;
  readonly onRateLimit?: (retryAt: number) => Promise<void>;
} = {}) {
  const fetcher = options.fetch ?? ((request: Request) => fetch(request)), now = options.now ?? Date.now;
  const timeout = options.timeoutMs ?? 30_000, origin = "https://www.threads.com";
  const webSession = "::" + Math.floor(Math.random() * 36 ** 6).toString(36).padStart(6, "0");
  const cookies = new Map(session.cookie.split(/;\s*/).map(part => {
    const index = part.indexOf("=");
    return [part.slice(0, index), part.slice(index + 1)] as const;
  }));
  const headers = (csrf = cookies.get("csrftoken") ?? "") => ({
    Cookie: [...cookies].map(([name, value]) => `${name}=${value}`).join("; "),
    "User-Agent": "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/145.0.0.0 Safari/537.36",
    "X-IG-App-ID": "238260118697367", "X-ASBD-ID": "359341",
    "X-CSRFToken": csrf,
    "X-Web-Session-ID": webSession,
    "Cache-Control": "no-cache",
  });
  let bootstrap: WebBootstrap | null = null, sessionVersion = 0;
  const updateCookies = (response: Response): void => {
    for (const header of response.headers.getSetCookie()) {
      const pair = header.split(";")[0] ?? "", index = pair.indexOf("=");
      if (index <= 0) continue;
      const name = pair.slice(0, index), value = pair.slice(index + 1);
      if (["sessionid", "ds_user_id", "csrftoken"].includes(name) && cookies.get(name) !== value) {
        sessionVersion++;
        bootstrap = null;
      }
      cookies.set(name, value);
    }
  };
  let heldUntil = 0;
  let stoppedForRun = false;
  let requestId = 0;
  async function retain<T>(result: WebHttpResult<T>): Promise<WebHttpResult<T>> {
    if (result.status !== "ok") { sessionVersion++; bootstrap = null; }
    if (result.status === "rate_limited") {
      heldUntil = Math.max(heldUntil, result.retryAt);
      stoppedForRun = result.retryAt <= now();
      bootstrap = null;
      await options.onRateLimit?.(heldUntil);
    }
    return result;
  }
  async function read(path: string): Promise<WebHttpResult<WebDocument>> {
    if (!/^\/(?:@[a-z0-9._]{1,30}(?:\/post\/[\w-]+)?|activity|search(?:\?[^#]*)?)$/.test(path)) {
      return { status: "invalid_response" };
    }
    if (session.expiresAt <= now()) return { status: "auth_required" };
    if (stoppedForRun || heldUntil > now()) return { status: "rate_limited", retryAt: heldUntil };
    try {
      const response = await fetcher(new Request(origin + path, {
        headers: headers(), redirect: "manual", signal: AbortSignal.timeout(timeout),
      }));
      if (response.status === 401 || response.status === 302) return retain({ status: "auth_required" });
      if (response.status === 429) {
        await response.body?.cancel();
        return retain(rateLimited(response, now()));
      }
      if (!response.ok) return retain({ status: "provider_error", httpStatus: response.status, code: null });
      updateCookies(response);
      const html = await response.text();
      if (html.length > 8_388_608) return retain({ status: "invalid_response" });
      const document = parseWebDocument(html);
      if (document.viewer === null) return retain({ status: "auth_required" });
      if (document.viewer.webId !== session.account.webId || document.viewer.username !== session.account.username) {
        return retain({ status: "identity_mismatch" });
      }
      const fresh = readWebBootstrap(html);
      if (fresh === null || bootstrap !== null && (fresh.user !== bootstrap.user || fresh.actor !== bootstrap.actor)) sessionVersion++;
      bootstrap = fresh;
      return { status: "ok", value: document };
    } catch (error) {
      if (!(error instanceof Error)) throw error;
      return retain({ status: "network" });
    }
  }
  async function graphql(operation: WebOperation, variables: Readonly<Record<string, unknown>>): Promise<WebHttpResult<unknown>> {
    if (!/^\d{1,64}$/.test(operation.id) || !/^[A-Za-z][A-Za-z0-9_]+$/.test(operation.name)) return { status: "invalid_response" };
    if (session.expiresAt <= now()) return { status: "auth_required" };
    if (stoppedForRun || heldUntil > now()) return { status: "rate_limited", retryAt: heldUntil };
    if (bootstrap === null) {
      const identity = await read(`/@${session.account.username}`);
      if (identity.status !== "ok") return identity;
    }
    if (bootstrap === null) return { status: "auth_required" };
    const form = new URLSearchParams({
      ...bootstrap.context, __s: webSession, __req: (++requestId).toString(36), __a: "1",
      __user: bootstrap.user, av: bootstrap.actor,
      fb_dtsg: bootstrap.dtsg, lsd: bootstrap.lsd, fb_api_caller_class: "RelayModern", server_timestamps: "true",
      jazoest: bootstrap.numericPrefix + [...bootstrap.dtsg].reduce((sum, char) => sum + char.charCodeAt(0), 0),
      doc_id: operation.id, fb_api_req_friendly_name: operation.name, variables: JSON.stringify(variables),
    });
    try {
      if (operation.mutation) sessionVersion++;
      const response = await fetcher(new Request(origin + operation.path, {
        method: "POST", body: form, redirect: "manual", signal: AbortSignal.timeout(timeout),
        headers: { ...headers(bootstrap.csrf), Origin: origin, Referer: `${origin}/@${session.account.username}`,
          "Sec-Fetch-Dest": "empty", "Sec-Fetch-Mode": "cors", "Sec-Fetch-Site": "same-origin",
          "X-FB-LSD": bootstrap.lsd, "X-FB-Friendly-Name": operation.name },
      }));
      updateCookies(response);
      const parsed = await retain(await readWireResponse(response, operation.mutation, now()));
      if (parsed.status !== "ok") return parsed;
      const body = parsed.value;
      if (object(body) && object(body.extensions) && typeof body.extensions.dtsg_token === "string" &&
        body.extensions.dtsg_token && bootstrap !== null) {
        bootstrap = { ...bootstrap, dtsg: body.extensions.dtsg_token };
      }
      return object(body) && object(body.data) ? { status: "ok", value: body.data } :
        retain({ status: operation.mutation ? "uncertain" : "invalid_response" });
    } catch (error) {
      if (!(error instanceof Error)) throw error;
      return retain({ status: operation.mutation ? "uncertain" : "network" });
    }
  }
  async function rest(method: "GET" | "POST", path: string,
    params: Readonly<Record<string, string>> = {}): Promise<WebHttpResult<unknown>> {
    if (!/^\/api\/v1\/[a-zA-Z0-9_/-]+\/?$/.test(path)) return { status: "invalid_response" };
    if (session.expiresAt <= now()) return { status: "auth_required" };
    if (stoppedForRun || heldUntil > now()) return { status: "rate_limited", retryAt: heldUntil };
    if (bootstrap === null) {
      const identity = await read(`/@${session.account.username}`);
      if (identity.status !== "ok") return identity;
    }
    if (bootstrap === null) return { status: "auth_required" };
    const url = new URL(origin + path), form = new URLSearchParams(params);
    if (method === "GET") url.search = form.toString();
    if (method === "POST" && /^\/api\/v1\/media\/configure/.test(path)) {
      form.set("web_session_id", webSession);
      form.set("jazoest", "2" + [...(cookies.get("csrftoken") ?? "")].reduce((sum, char) => sum + char.charCodeAt(0), 0));
    }
    try {
      if (method === "POST") sessionVersion++;
      const response = await fetcher(new Request(url, {
        method, ...(method === "POST" ? { body: form } : {}),
        headers: { ...headers(), Origin: origin, Referer: `${origin}/@${session.account.username}` },
        redirect: "manual", signal: AbortSignal.timeout(timeout),
      }));
      updateCookies(response);
      return await retain(await readWireResponse(response, method === "POST", now()));
    } catch (error) {
      if (!(error instanceof Error)) throw error;
      return retain({ status: method === "POST" ? "uncertain" : "network" });
    }
  }
  async function uploadPhoto(uploadId: string, bytes: Uint8Array, mimeType: "image/png" | "image/jpeg",
    size: { readonly width: number; readonly height: number }): Promise<WebHttpResult<unknown>> {
    if (!/^[1-9]\d{0,63}$/.test(uploadId) || !Number.isSafeInteger(size.width) || !Number.isSafeInteger(size.height) ||
      size.width < 1 || size.height < 1 || bytes.length === 0 || bytes.length > 25 * 1024 * 1024) {
      return { status: "invalid_response" };
    }
    if (session.expiresAt <= now()) return { status: "auth_required" };
    if (stoppedForRun || heldUntil > now()) return { status: "rate_limited", retryAt: heldUntil };
    if (bootstrap === null) {
      const identity = await read(`/@${session.account.username}`);
      if (identity.status !== "ok") return identity;
    }
    if (bootstrap === null) return { status: "auth_required" };
    const entity = `fb_uploader_${uploadId}`;
    try {
      sessionVersion++;
      const response = await fetcher(new Request(`${origin}/rupload_igphoto/${entity}`, {
        method: "POST", redirect: "manual", signal: AbortSignal.timeout(60_000),
        body: new Blob([Uint8Array.from(bytes)], { type: mimeType }),
        headers: { ...headers(), Origin: origin, Referer: `${origin}/@${session.account.username}`, Offset: "0",
          "X-Entity-Length": String(bytes.byteLength), "X-Entity-Name": entity, "X-Entity-Type": mimeType,
          "X-Instagram-Rupload-Params": JSON.stringify({ is_sidecar: "0", is_threads: "1", media_type: 1,
            upload_id: uploadId, upload_media_height: size.height, upload_media_width: size.width }) },
      }));
      updateCookies(response);
      return await retain(await readWireResponse(response, true, now()));
    } catch (error) {
      if (!(error instanceof Error)) throw error;
      return retain({ status: "uncertain" });
    }
  }
  return { read, graphql, rest, uploadPhoto,
    /** Proof is local to this HTTP instance; mutations, credentials, failures, expiry and waits invalidate it. */
    identityVersion: (): number | null => bootstrap !== null && !stoppedForRun &&
      heldUntil <= now() && session.expiresAt > now() ? sessionVersion : null,
  };
}
