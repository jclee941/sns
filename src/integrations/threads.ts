import { publicBaseUrl } from "../config/served-models";
import { readEnv, upsertEnv } from "../config/env";

const GRAPH = "https://graph.threads.com";

export class ThreadsError extends Error {
  constructor(message: string, readonly status: number, readonly details: {
    readonly code?: number;
    readonly subcode?: number;
    readonly operation?: string;
  } = {}) {
    super(`${message} (HTTP ${status}, code ${details.code ?? "-"}, subcode ${details.subcode ?? "-"}, ${details.operation ?? "Threads"})`);
  }
}

async function auth(): Promise<{ token: string; userId: string }> {
  const env = await readEnv();
  if (!env.THREADS_ACCESS_TOKEN || !env.THREADS_USER_ID) {
    throw new Error(`~/.env에 THREADS_ACCESS_TOKEN/THREADS_USER_ID가 없습니다. ${publicBaseUrl()}/threads/login 으로 먼저 연결하세요.`);
  }
  return { token: env.THREADS_ACCESS_TOKEN, userId: env.THREADS_USER_ID };
}

async function graph<T>(method: "GET" | "POST", path: string, params: Record<string, string>, token: string): Promise<T> {
  const query = new URLSearchParams(params);
  const url = `${GRAPH}/${path}`;
  const signal = AbortSignal.timeout(30_000);
  const headers = { Authorization: `Bearer ${token}` };
  const res = method === "GET"
    ? await fetch(query.size > 0 ? `${url}?${query}` : url, { headers, signal, redirect: "error" })
    : await fetch(url, { method, headers, body: query, signal, redirect: "error" });
  const json = (await res.json()) as T & { error?: { message?: string; code?: number; error_subcode?: number } };
  if (!res.ok || json.error) {
    if (json.error?.error_subcode === 2207051) {
      await upsertEnv({ SNS_WRITES_PAUSED_REASON: "meta_activity_restriction_2207051" });
    }
    throw new ThreadsError(json.error?.message ?? `HTTP ${res.status}`, res.status, {
      code: json.error?.code,
      subcode: json.error?.error_subcode,
      operation: `${method} ${path}`,
    });
  }
  return json;
}

interface PublishingLimits {
  readonly quota_usage: number;
  readonly config: { readonly quota_total: number };
  readonly reply_quota_usage: number;
  readonly reply_config: { readonly quota_total: number };
}

export async function getPublishingLimits(): Promise<PublishingLimits> {
  const { token, userId } = await auth();
  const response = await graph<{ data: PublishingLimits[] }>(
    "GET",
    `v1.0/${userId}/threads_publishing_limit`,
    { fields: "quota_usage,config,reply_quota_usage,reply_config" },
    token,
  );
  const limits = response.data[0];
  if (!limits) throw new ThreadsError("게시 한도를 조회하지 못했습니다.", 502);
  return limits;
}

export async function getGrantedScopes(): Promise<readonly string[]> {
  const { token } = await auth();
  const response = await graph<{ data?: { is_valid?: boolean; scopes?: unknown } }>(
    "GET", "v1.0/debug_token", { input_token: token }, token,
  );
  const scopes = response.data?.scopes;
  if (response.data?.is_valid !== true || !Array.isArray(scopes)
    || !scopes.every(scope => typeof scope === "string")) {
    throw new ThreadsError("현재 토큰의 유효한 권한을 확인하지 못했습니다.", 401);
  }
  return scopes;
}

export async function getThreadsIdentity(): Promise<{ readonly id: string; readonly username: string }> {
  const { token, userId } = await auth();
  const me = await graph<unknown>("GET", "v1.0/me", { fields: "id,username" }, token);
  if (typeof me !== "object" || me === null || !("id" in me) || !("username" in me)
    || typeof me.id !== "string" || typeof me.username !== "string" || !me.username.trim()) {
    throw new ThreadsError("연결 계정 정보를 확인하지 못했습니다.", 502);
  }
  if (me.id !== userId) throw new ThreadsError("토큰과 설정의 계정이 일치하지 않습니다.", 409);
  return { id: me.id, username: me.username };
}

export async function refreshToken(force: boolean): Promise<{ refreshed: boolean; expiresAt: string }> {
  const { runThreadsTokenRefresh } = await import("./threads-token-refresh");
  const result = await runThreadsTokenRefresh({ command: "run", force });
  if (result.status === "blocked") throw new ThreadsError(`Token refresh blocked: ${result.reason}`, 409);
  return { refreshed: result.refreshed, expiresAt: result.expiresAt };
}
