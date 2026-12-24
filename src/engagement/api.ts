import { EngagementConfigError, isRecord as object, threadsId } from "../config/record";
import { parseRetryAfterMs } from "../integrations/http-utils";
export { EngagementConfigError, object, threadsId };

export type EngagementFetch = (request: Request) => Promise<Response>;

export type EngagementFailure =
  | { readonly status: "missing_permissions"; readonly source: "scope_check" | "api"; readonly missingScopes: readonly string[]; readonly httpStatus?: number; readonly apiCode?: number }
  | { readonly status: "wait"; readonly reason: "rate_limit" | "network" | "server" | "journal_busy" | "clock_rollback"; readonly retryAt: number }
  | { readonly status: "api_error"; readonly httpStatus: number; readonly apiCode: number | null }
  | { readonly status: "invalid_response" }
  | { readonly status: "account_mismatch" }
  | { readonly status: "account_restricted"; readonly httpStatus: number; readonly apiCode: number | null; readonly apiSubcode: number }
  | { readonly status: "uncertain"; readonly reason: "network" | "server" | "invalid_response" | "unresolved_journal" | "journal_write"; readonly postId?: string };

export interface ApiOptions {
  readonly token: string;
  readonly timeoutMs: number;
  readonly fetch: EngagementFetch;
  readonly now: () => number;
}

export function integer(value: number, field: string, maximum: number, minimum = 1): number {
  if (!Number.isInteger(value) || value < minimum || value > maximum) throw new EngagementConfigError(field);
  return value;
}

export function createApi(options: ApiOptions) {
  return async (method: "GET" | "POST", path: string, params: Record<string, string> = {}): Promise<
    { readonly status: "ok"; readonly body: unknown } | EngagementFailure
  > => {
    const url = new URL(`https://graph.threads.com/v1.0/${path}`);
    const query = new URLSearchParams(params);
    if (method === "GET") url.search = query.toString();
    let response: Response;
    let body: unknown;
    try {
      response = await options.fetch(new Request(url.toString(), {
        method,
        headers: { Authorization: `Bearer ${options.token}` },
        ...(method === "POST" ? { body: query } : {}),
        signal: AbortSignal.timeout(options.timeoutMs),
        redirect: "error",
      }));
      // Consume the body inside the timeout too. Never return raw provider errors or URLs.
      body = await response.json();
    } catch (error) {
      if (!(error instanceof Error)) throw error;
      if (error instanceof SyntaxError) {
        return method === "POST" ? { status: "uncertain", reason: "invalid_response" } : { status: "invalid_response" };
      }
      return method === "POST"
        ? { status: "uncertain", reason: "network" }
        : { status: "wait", reason: "network", retryAt: options.now() + 60_000 };
    }
    const graphError = object(body) && object(body.error) ? body.error : undefined;
    const code = typeof graphError?.code === "number" ? graphError.code : null;
    const subcode = typeof graphError?.error_subcode === "number" ? graphError.error_subcode : null;
    if (subcode === 2207051) {
      return { status: "account_restricted", httpStatus: response.status, apiCode: code, apiSubcode: subcode };
    }
    if (method === "POST" && (response.status >= 500 || response.status === 408 || graphError?.is_transient === true)) {
      return { status: "uncertain", reason: "server" };
    }
    if (response.status === 429 || (code !== null && [4, 17, 32, 613].includes(code))) {
      const delay = parseRetryAfterMs(response.headers.get("retry-after"), options.now());
      return { status: "wait", reason: "rate_limit", retryAt: options.now() + (delay !== null ? Math.max(1000, Math.min(delay, 86_400_000)) : 60_000) };
    }
    if (response.status === 403 || code === 10 || code === 200) {
      return { status: "missing_permissions", source: "api", missingScopes: [], httpStatus: response.status, ...(code === null ? {} : { apiCode: code }) };
    }
    if (!response.ok || graphError) {
      if (method === "POST" && !graphError) return { status: "uncertain", reason: "invalid_response" };
      if (response.status >= 500) return { status: "wait", reason: "server", retryAt: options.now() + 60_000 };
      return { status: "api_error", httpStatus: response.status, apiCode: code };
    }
    return { status: "ok", body };
  };
}

