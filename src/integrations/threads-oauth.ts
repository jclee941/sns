import { exchangeOAuthIdentity, OAuthFailure } from "./threads-oauth-provider";
import type { AppConfig, OAuthCategory, OAuthOperation, OAuthTransport } from "./threads-oauth-provider";
import { publicBaseUrl } from "../config/served-models";
import { applyEnvUpdates, parseEnv, readEnvText, replaceEnvFile } from "../config/env";
import { PersonaConfigError, personaUsername, resolveBrowserAccount } from "../config/personas";
import type { PersonaId } from "../config/personas";
import {
  accountBinding, CANDIDATE, CANDIDATE_EXPIRY, credentialRevision,
  STATE as REFRESH_STATE, type RenewalState,
} from "./threads-token-refresh-state";

const AUTHORIZE_URL = "https://threads.com/oauth/authorize";
const SCOPES = "threads_basic,threads_content_publish,threads_manage_replies,threads_manage_insights,threads_read_replies,threads_delete";
const STATE_TTL_MS = 15 * 60 * 1000;
const CALLBACK_PATH = "/threads/callback";
const NUMERIC_ID = /^[1-9]\d{0,63}$/;
const STATE = /^[A-Za-z0-9_-]{16,128}$/;
const PRINTABLE = /^[\x21-\x7e]{1,4096}$/;

const restartDetail = (): string => `${publicBaseUrl()}/threads/login 에서 다시 시작해 주세요.`;
const FAILURES: Record<OAuthCategory, { readonly status: number; readonly title: string; readonly detail: string }> = {
  invalid_request: { status: 400, title: "요청이 맞지 않습니다", detail: "" },
  expired_state: { status: 400, title: "요청이 맞지 않습니다", detail: "" },
  denied: { status: 400, title: "승인되지 않았습니다", detail: "Threads 승인이 취소되었거나 거부되었습니다." },
  configuration: { status: 500, title: "설정 누락", detail: "Threads 앱 설정이 올바르지 않습니다." },
  binding: { status: 409, title: "계정 설정 확인 필요", detail: "계정 바인딩 설정을 확인해 주세요. 기존 연결은 변경하지 않았습니다." },
  provider_error: { status: 502, title: "Threads 요청 실패", detail: "Threads가 요청을 거부했습니다." },
  malformed_response: { status: 502, title: "Threads 응답 오류", detail: "Threads 응답을 확인하지 못했습니다." },
  network: { status: 502, title: "Threads 연결 실패", detail: "Threads에 연결하지 못했습니다." },
  timeout: { status: 504, title: "Threads 응답 지연", detail: "Threads 응답 시간이 초과되었습니다." },
  account_mismatch: { status: 403, title: "계정이 다릅니다", detail: "선택한 스레드 계정으로 다시 승인해 주세요. 기존 연결은 변경하지 않았습니다." },
  storage: { status: 500, title: "저장 실패", detail: "연결 정보를 저장하지 못했습니다. 기존 연결은 변경하지 않았습니다." },
  internal: { status: 500, title: "내부 오류", detail: "요청을 처리하지 못했습니다. 서버 로그의 분류를 확인해 주세요." },
};

const HTML_ESCAPES: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" };

function page(status: number, title: string, detail = ""): Response {
  const esc = (s: string) => s.replace(/[&<>"]/g, (c) => HTML_ESCAPES[c] ?? c);
  const html = `<!doctype html><html lang="ko"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(title)}</title></head><body style="font-family:system-ui,sans-serif;max-width:32rem;margin:3rem auto;padding:0 1rem;line-height:1.6"><h1 style="font-size:1.3rem">${esc(title)}</h1><p>${esc(detail)}</p></body></html>`;
  return new Response(html, { status, headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" } });
}

function failurePage(failure: OAuthFailure): Response {
  const info = FAILURES[failure.category];
  const baseDetail = failure.category === "invalid_request" || failure.category === "expired_state"
    ? restartDetail()
    : info.detail;
  const http = failure.httpCode === undefined ? "" : ` HTTP ${failure.httpCode}`;
  const provider = failure.providerCode === undefined ? "" : ` code ${failure.providerCode}`;
  return page(info.status, info.title, `${baseDetail} (${failure.operation}/${failure.category}${http}${provider})`);
}

/** HTTP boundary: every failure becomes a sanitized page; unexpected errors log only operation and error class. */
async function guarded(operation: OAuthOperation, run: () => Promise<Response>): Promise<Response> {
  try {
    return await run();
  } catch (error) { // no-excuse-ok: catch
    if (error instanceof OAuthFailure) {
      console.error(JSON.stringify({ event: "threads_oauth_failure", operation: error.operation, category: error.category,
        httpCode: error.httpCode, providerCode: error.providerCode }));
      return failurePage(error);
    }
    if (!(error instanceof Error)) throw error;
    console.error(JSON.stringify({ event: "threads_oauth_failure", operation, category: "internal" }));
    return failurePage(new OAuthFailure(operation, "internal"));
  }
}

function assertNever(value: never): never {
  throw new Error(`Unhandled persona: ${String(value)}`);
}

export interface OAuthPaths {
  /** Primary app config and Eunji credentials. */
  readonly primary: string;
  /** Jieun browser-only binding; read, never written. */
  readonly jieunBrowser: string;
  /** Jieun official API credentials; the only file Jieun's login writes. */
  readonly jieunApi: string;
}
export interface OAuthFiles {
  readonly read: (path: string) => Promise<string | null>;
  readonly replace: (path: string, text: string, expectedText: string | null) => Promise<void>;
}
export interface OAuthDeps extends OAuthTransport {
  readonly clock: () => number;
  readonly randomState: () => string;
  readonly files: OAuthFiles;
}
export interface OAuthHandlers {
  readonly login: (req: Request) => Promise<Response>;
  readonly callback: (req: Request) => Promise<Response>;
}

export function systemOAuthDeps(): OAuthDeps {
  return {
    clock: () => Date.now(),
    randomState: () => Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64url"),
    fetch: (url, init) => fetch(url, init),
    files: { read: readEnvText, replace: (path, text, expectedText) => replaceEnvFile(path, text, { expectedText }) },
  };
}

interface Source { readonly path: string; readonly text: string; readonly env: Readonly<Record<string, string>>; readonly app: AppConfig }
interface Plan {
  readonly username: string;
  readonly targetPath: string;
  readonly targetText: string | null;
  readonly priorUserId: string | null;
  readonly foreignUserId: string | null;
  readonly binding: Readonly<Record<string, string>>;
  readonly app: AppConfig;
}
interface Pending {
  readonly persona: PersonaId; readonly username: string; readonly targetPath: string; readonly startedAt: number;
  readonly appId: string; readonly redirectUri: string;
}

const bindingFailure = () => new OAuthFailure("binding", "binding");
const normalize = (username: string) => username.replace(/^@/, "").toLowerCase();

function optionalId(value: string | undefined): string | null {
  if (!value) return null;
  if (!NUMERIC_ID.test(value)) throw bindingFailure();
  return value;
}

function parseApp(env: Readonly<Record<string, string>>): AppConfig {
  const { THREADS_APP_ID: id, THREADS_APP_SECRET: secret, THREADS_REDIRECT_URI: redirectUri } = env;
  if (!id || !NUMERIC_ID.test(id) || !secret || !redirectUri || !URL.canParse(redirectUri)) throw new OAuthFailure("binding", "configuration");
  const url = new URL(redirectUri);
  if (url.protocol !== "https:" || url.pathname !== CALLBACK_PATH || url.search || url.hash || url.username || url.password) {
    throw new OAuthFailure("binding", "configuration");
  }
  return { id, secret, redirectUri };
}

function eunjiPlan(source: Source): Plan {
  if (source.env.SNS_PERSONA && source.env.SNS_PERSONA !== "eunji") throw bindingFailure();
  const username = personaUsername("eunji", source.env);
  const recorded = source.env.THREADS_USERNAME;
  if (!username || (recorded && normalize(recorded) !== username)) throw bindingFailure();
  return {
    username, targetPath: source.path, targetText: source.text, app: source.app,
    priorUserId: optionalId(source.env.THREADS_USER_ID), foreignUserId: null, binding: {},
  };
}

async function jieunPlan(paths: OAuthPaths, files: OAuthFiles, source: Source): Promise<Plan> {
  const browserText = await files.read(paths.jieunBrowser);
  if (browserText === null) throw bindingFailure();
  const account = resolveBrowserAccount(parseEnv(browserText));
  if (account.accountNamespace !== "browser") throw bindingFailure();
  const apiText = await files.read(paths.jieunApi);
  const api = parseEnv(apiText ?? "");
  const priorUserId = optionalId(api.THREADS_USER_ID);
  const foreignUserId = optionalId(source.env.THREADS_USER_ID);
  const wrongPersona = api.SNS_PERSONA !== undefined && api.SNS_PERSONA !== "jieun";
  const wrongName = api.THREADS_USERNAME !== undefined && normalize(api.THREADS_USERNAME) !== account.username;
  if (wrongPersona || wrongName || (api.SNS_ACCOUNT_NAMESPACE !== undefined && api.SNS_ACCOUNT_NAMESPACE !== "app") ||
    "SNS_BROWSER_ACCOUNT_ID" in api || (priorUserId !== null && priorUserId === foreignUserId)) throw bindingFailure();
  return {
    username: account.username, targetPath: paths.jieunApi, targetText: apiText, app: source.app, priorUserId, foreignUserId,
    binding: { SNS_PERSONA: "jieun", SNS_JIEUN_THREADS_USERNAME: account.username, SNS_ACCOUNT_NAMESPACE: "app" },
  };
}

async function resolvePlan(paths: OAuthPaths, files: OAuthFiles, persona: PersonaId): Promise<Plan> {
  const text = await files.read(paths.primary);
  if (text === null) throw new OAuthFailure("binding", "configuration");
  const env = parseEnv(text);
  const source: Source = { path: paths.primary, text, env, app: parseApp(env) };
  try {
    switch (persona) {
      case "eunji": return eunjiPlan(source);
      case "jieun": return await jieunPlan(paths, files, source);
      default: return assertNever(persona);
    }
  } catch (error) {
    if (error instanceof PersonaConfigError) throw bindingFailure();
    throw error;
  }
}

function requireGet(req: Request, operation: OAuthOperation): URLSearchParams {
  if (req.method !== "GET") throw new OAuthFailure(operation, "invalid_request");
  return new URL(req.url).searchParams;
}

function single(params: URLSearchParams, key: string): string | undefined {
  const values = params.getAll(key);
  return values.length === 1 ? values[0] : undefined;
}

function parsePersona(values: readonly string[]): PersonaId {
  if (values.length > 1) throw new OAuthFailure("login", "invalid_request");
  switch (values[0]) {
    case undefined: case "eunji": return "eunji";
    case "jieun": return "jieun";
    default: throw new OAuthFailure("login", "invalid_request");
  }
}

export function createOAuthHandlers(paths: OAuthPaths, deps: OAuthDeps): OAuthHandlers {
  if (new Set([paths.primary, paths.jieunBrowser, paths.jieunApi]).size !== 3) throw new OAuthFailure("binding", "configuration");
  const pending = new Map<string, Pending>();
  const purge = (now: number) => {
    for (const [state, entry] of pending) if (now - entry.startedAt > STATE_TTL_MS) pending.delete(state);
  };
  const resolveBound = async (entry: Pending): Promise<Plan> => {
    const plan = await resolvePlan(paths, deps.files, entry.persona);
    if (plan.username !== entry.username || plan.targetPath !== entry.targetPath ||
      plan.app.id !== entry.appId || plan.app.redirectUri !== entry.redirectUri) throw bindingFailure();
    return plan;
  };

  const login = (req: Request) => guarded("login", async () => {
    const params = requireGet(req, "login");
    const persona = parsePersona(params.getAll("persona"));
    const plan = await resolvePlan(paths, deps.files, persona);
    const now = deps.clock();
    purge(now);
    const state = deps.randomState();
    if (!STATE.test(state) || pending.has(state)) throw new OAuthFailure("login", "configuration");
    pending.set(state, { persona, username: plan.username, targetPath: plan.targetPath, startedAt: now,
      appId: plan.app.id, redirectUri: plan.app.redirectUri });
    const url = new URL(AUTHORIZE_URL);
    url.search = new URLSearchParams({
      client_id: plan.app.id,
      redirect_uri: plan.app.redirectUri,
      scope: params.get("engagement") === "1" ? `${SCOPES},threads_keyword_search` : SCOPES,
      response_type: "code",
      state,
    }).toString();
    return new Response(null, { status: 302, headers: { Location: url.toString(), "Cache-Control": "no-store" } });
  });

  const callback = (req: Request) => guarded("callback", async () => {
    const params = requireGet(req, "callback");
    const state = single(params, "state");
    if (state === undefined || !STATE.test(state)) throw new OAuthFailure("callback", "invalid_request");
    const entry = pending.get(state);
    pending.delete(state);
    const now = deps.clock();
    purge(now);
    if (entry === undefined) throw new OAuthFailure("callback", "invalid_request");
    if (now < entry.startedAt || now - entry.startedAt > STATE_TTL_MS) throw new OAuthFailure("callback", "expired_state");
    if (params.has("error")) throw new OAuthFailure("callback", "denied");
    const code = single(params, "code");
    if (code === undefined || !PRINTABLE.test(code)) throw new OAuthFailure("callback", "invalid_request");

    const { app } = await resolveBound(entry);
    const me = await exchangeOAuthIdentity(deps, app, code);

    const plan = await resolveBound(entry);
    if (me.username.toLowerCase() !== plan.username || me.id === plan.foreignUserId || (plan.priorUserId !== null && me.id !== plan.priorUserId)) {
      throw new OAuthFailure("identity", "account_mismatch");
    }
    const issuedAt = deps.clock();
    const expiresAt = new Date(issuedAt + me.expiresIn * 1000).toISOString();
    const baseUpdates = {
      ...plan.binding,
      THREADS_ACCESS_TOKEN: me.token,
      THREADS_USER_ID: me.id,
      THREADS_USERNAME: me.username,
      THREADS_TOKEN_EXPIRES_AT: expiresAt,
    };
    const existing = parseEnv(plan.targetText ?? "");
    const nextEnv = { ...existing, ...baseUpdates };
    const refreshUpdates: Record<string, string> = {};
    if (entry.persona === "eunji") {
      // Reconcile token-refresh metadata with the newly verified OAuth credential inside the same atomic write.
      const observed: RenewalState = {
        version: 1,
        binding: accountBinding(nextEnv),
        revision: credentialRevision(nextEnv),
        observedAt: issuedAt,
        phase: "observed",
      };
      refreshUpdates[REFRESH_STATE] = JSON.stringify(observed);
    } else if (REFRESH_STATE in existing) {
      refreshUpdates[REFRESH_STATE] = "";
    }
    if (CANDIDATE in existing) refreshUpdates[CANDIDATE] = "";
    if (CANDIDATE_EXPIRY in existing) refreshUpdates[CANDIDATE_EXPIRY] = "";
    const updates = { ...baseUpdates, ...refreshUpdates };
    try {
      await deps.files.replace(plan.targetPath, applyEnvUpdates(plan.targetText ?? "", updates), plan.targetText);
    } catch (error) {
      if (!(error instanceof Error)) throw error;
      throw new OAuthFailure("credential_write", "storage");
    }
    return page(200, `연결 완료: @${me.username}`, `토큰 만료 예정일 ${expiresAt.slice(0, 10)} (갱신 가능)`);
  });

  return { login, callback };
}
