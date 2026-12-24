import { isRecord } from "../config/record";
const GRAPH = "https://graph.threads.com";
const REQUEST_TIMEOUT_MS = 15_000;
const MAX_EXPIRES_IN_SECONDS = 315_360_000;
const NUMERIC_ID = /^[1-9]\d{0,63}$/;
const USERNAME = /^[A-Za-z0-9._]{1,30}$/;
const PRINTABLE = /^[\x21-\x7e]{1,4096}$/;

export type OAuthOperation = "login" | "callback" | "binding" | "short_token" | "long_token" | "identity" | "credential_write";
export type OAuthCategory =
  | "invalid_request" | "expired_state" | "denied" | "configuration" | "binding"
  | "provider_error" | "malformed_response" | "network" | "timeout" | "account_mismatch" | "storage" | "internal";

/** Carries only operation/category and numeric codes, never provider text or URLs. */
export class OAuthFailure extends Error {
  constructor(
    readonly operation: OAuthOperation,
    readonly category: OAuthCategory,
    readonly httpCode?: number,
    readonly providerCode?: number,
  ) {
    super(`OAuth ${operation} failed: ${category}`);
  }
}

export interface AppConfig { readonly id: string; readonly secret: string; readonly redirectUri: string }
export interface OAuthTransport { readonly fetch: (url: string, init: RequestInit) => Promise<Response> }

function providerCodeOf(body: unknown): number | undefined {
  const code = isRecord(body) ? (isRecord(body.error) ? body.error.code : body.code) : undefined;
  return typeof code === "number" && Number.isSafeInteger(code) && code >= 0 && code < 1e9 ? code : undefined;
}

async function receive(deps: OAuthTransport, operation: OAuthOperation, url: URL, init: RequestInit) {
  try {
    const res = await deps.fetch(url.toString(), init);
    return { ok: res.ok, status: res.status, text: await res.text() };
  } catch (error) {
    if (!(error instanceof Error)) throw error;
    throw new OAuthFailure(operation, error.name === "TimeoutError" || error.name === "AbortError" ? "timeout" : "network");
  }
}

/** One bounded request, no retry. Returns the parsed success body or throws a sanitized failure. */
async function send(deps: OAuthTransport, operation: OAuthOperation, url: URL, body?: FormData): Promise<unknown> {
  const base = { redirect: "error", signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) } as const;
  const { ok, status, text } = await receive(deps, operation, url, body ? { ...base, method: "POST", body } : { ...base, method: "GET" });
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
  }
  const errored = isRecord(parsed) && ("error" in parsed || "error_type" in parsed || "error_message" in parsed);
  if (!ok || errored) throw new OAuthFailure(operation, "provider_error", status, providerCodeOf(parsed));
  return parsed;
}

function field(body: unknown, key: string): unknown {
  return isRecord(body) ? body[key] : undefined;
}

function tokenField(operation: OAuthOperation, body: unknown): string {
  const value = field(body, "access_token");
  if (typeof value !== "string" || !PRINTABLE.test(value)) throw new OAuthFailure(operation, "malformed_response");
  return value;
}

async function shortToken(deps: OAuthTransport, app: AppConfig, code: string): Promise<string> {
  const form = new FormData();
  form.set("client_id", app.id);
  form.set("client_secret", app.secret);
  form.set("grant_type", "authorization_code");
  form.set("redirect_uri", app.redirectUri);
  form.set("code", code);
  return tokenField("short_token", await send(deps, "short_token", new URL(`${GRAPH}/oauth/access_token`), form));
}

async function longToken(deps: OAuthTransport, app: AppConfig, short: string): Promise<{ token: string; expiresIn: number }> {
  const url = new URL(`${GRAPH}/access_token`);
  url.search = new URLSearchParams({ grant_type: "th_exchange_token", client_secret: app.secret, access_token: short }).toString();
  const body = await send(deps, "long_token", url);
  const expiresIn = field(body, "expires_in");
  if (typeof expiresIn !== "number" || !Number.isSafeInteger(expiresIn) || expiresIn <= 0 || expiresIn > MAX_EXPIRES_IN_SECONDS) {
    throw new OAuthFailure("long_token", "malformed_response");
  }
  return { token: tokenField("long_token", body), expiresIn };
}

async function identity(deps: OAuthTransport, token: string): Promise<{ id: string; username: string }> {
  const url = new URL(`${GRAPH}/v1.0/me`);
  url.search = new URLSearchParams({ fields: "id,username", access_token: token }).toString();
  const body = await send(deps, "identity", url);
  const id = field(body, "id");
  const username = field(body, "username");
  if (typeof id !== "string" || !NUMERIC_ID.test(id) || typeof username !== "string" || !USERNAME.test(username)) {
    throw new OAuthFailure("identity", "malformed_response");
  }
  return { id, username };
}


export async function exchangeOAuthIdentity(deps: OAuthTransport, app: AppConfig, code: string) {
  const long = await longToken(deps, app, await shortToken(deps, app, code));
  return { ...long, ...await identity(deps, long.token) };
}
