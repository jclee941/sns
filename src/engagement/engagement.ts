import { DEFAULT_DATA_DIR, readEnv } from "../config/env";
import { isRecord as object, threadsId } from "../config/record";
import { createApi, EngagementConfigError, integer } from "./api";
import type { EngagementFailure, EngagementFetch } from "./api";
import { createJournalStore, EngagementStateError, evaluateRepost } from "./journal";
import type { JournalEntry, RepostPlan } from "./journal";

export { EngagementConfigError, EngagementStateError };
export type { EngagementFailure, EngagementFetch, JournalEntry, RepostPlan };

const REQUIRED = {
  keywordSearch: ["threads_basic", "threads_keyword_search"],
  repost: ["threads_basic", "threads_content_publish"],
} as const;

export interface ScopeCheck {
  readonly status: "scope_ready" | "missing_permissions";
  readonly missingScopes: readonly string[];
}

export function checkEngagementCapabilities(grantedScopes: readonly string[]) {
  const check = (required: readonly string[]): ScopeCheck => {
    const missingScopes = required.filter((scope) => !grantedScopes.includes(scope));
    return { status: missingScopes.length ? "missing_permissions" : "scope_ready", missingScopes };
  };
  return {
    keywordSearch: check(REQUIRED.keywordSearch),
    repost: check(REQUIRED.repost),
    publicDiscovery: "unverified",
    follow: "unsupported",
    like: "unsupported",
  } as const;
}

export interface EngagementOptions {
  /** Actual granted scopes from the parent's OAuth/debug-token flow; never requested scopes. */
  readonly grantedScopes: readonly string[];
  /** Omit to use readEnv() (SNS_ENV_PATH). No credential writes or refreshes occur here. */
  readonly account?: { readonly id: string; readonly token: string };
  readonly dataDir?: string;
  readonly dailyRepostCap?: number;
  readonly timeoutMs?: number;
  readonly fetch?: EngagementFetch;
  readonly now?: () => number;
}

export interface KeywordCandidate {
  readonly id: string;
  readonly username: string;
  readonly text: string;
  readonly permalink: string;
}

export type CandidateLookup =
  | { readonly status: "candidates"; readonly publicAccess: "observed"; readonly candidates: readonly KeywordCandidate[] }
  | { readonly status: "no_candidates"; readonly publicAccess: "unverified"; readonly reason: "empty" | "own_only"; readonly candidates: readonly [] }
  | EngagementFailure;

export type RepostResult = Exclude<RepostPlan, { readonly status: "planned" }> |
  { readonly status: "reposted"; readonly accountId: string; readonly postId: string; readonly repostId: string };

export interface ThreadsEngagement {
  readonly accountId: string;
  readonly capabilities: ReturnType<typeof checkEngagementCapabilities>;
  readonly findKeywordCandidates: (query: string, limit?: number) => Promise<CandidateLookup>;
  readonly planRepost: (postId: string) => Promise<RepostPlan>;
  /** The only public-write function. Never called by discovery, planning, or module import. */
  readonly executeRepost: (postId: string) => Promise<RepostResult>;
}

export async function createThreadsEngagement(options: EngagementOptions): Promise<ThreadsEngagement> {
  const env = options.account ? undefined : await readEnv();
  const account = options.account ?? { id: env?.THREADS_USER_ID ?? "", token: env?.THREADS_ACCESS_TOKEN ?? "" };
  if (!threadsId(account.id) || !account.token.trim()) throw new EngagementConfigError("account");
  const accountId = account.id;
  const cap = integer(options.dailyRepostCap ?? 3, "dailyRepostCap", 3, 0);
  const now = options.now ?? Date.now;
  const api = createApi({ token: account.token, timeoutMs: integer(options.timeoutMs ?? 10_000, "timeoutMs", 30_000), fetch: options.fetch ?? fetch, now });
  const capabilities = checkEngagementCapabilities([...options.grantedScopes]);
  const store = createJournalStore(options.dataDir ?? process.env.SNS_DATA_DIR ?? DEFAULT_DATA_DIR, accountId);
  const permission = (check: ScopeCheck): EngagementFailure | undefined =>
    check.status === "missing_permissions" ? { status: "missing_permissions", source: "scope_check", missingScopes: check.missingScopes } : undefined;
  const validatePostId = (postId: string) => {
    if (!threadsId(postId)) throw new EngagementConfigError("postId");
  };
  const identity = async () => {
    const result = await api("GET", "me", { fields: "id,username" });
    if (result.status !== "ok") return result;
    if (!object(result.body) || !threadsId(result.body.id) || typeof result.body.username !== "string" || !result.body.username.trim()) {
      return { status: "invalid_response" } as const;
    }
    if (result.body.id !== accountId) return { status: "account_mismatch" } as const;
    return { status: "ok", username: result.body.username.toLowerCase() } as const;
  };
  return {
    accountId,
    capabilities,
    async findKeywordCandidates(query, limit = 10) {
      if (!query.trim() || query.length > 200) throw new EngagementConfigError("query");
      integer(limit, "limit", 25);
      const denied = permission(capabilities.keywordSearch);
      if (denied) return denied;
      const me = await identity();
      if (me.status !== "ok") return me;
      const result = await api("GET", "keyword_search", { q: query.trim(), search_type: "RECENT", search_mode: "KEYWORD", media_type: "TEXT", fields: "id,username,text,permalink", limit: String(limit) });
      if (result.status !== "ok") return result;
      if (!object(result.body) || !Array.isArray(result.body.data)) return { status: "invalid_response" };
      const candidates: KeywordCandidate[] = [];
      const seen = new Set<string>();
      for (const item of result.body.data.slice(0, limit)) {
        if (!object(item) || !threadsId(item.id) || typeof item.username !== "string" || !item.username.trim() ||
          typeof item.permalink !== "string" || !/^https:\/\/(?:www\.)?threads\.(?:com|net)\//.test(item.permalink) ||
          (item.text !== undefined && typeof item.text !== "string")) return { status: "invalid_response" };
        if (item.username.toLowerCase() === me.username || seen.has(item.id)) continue;
        seen.add(item.id);
        candidates.push({ id: item.id, username: item.username, text: item.text ?? "", permalink: item.permalink });
      }
      return candidates.length
        ? { status: "candidates", publicAccess: "observed", candidates }
        : { status: "no_candidates", publicAccess: "unverified", reason: result.body.data.length ? "own_only" : "empty", candidates: [] };
    },
    async planRepost(postId) {
      validatePostId(postId);
      const denied = permission(capabilities.repost);
      return denied ?? evaluateRepost(await store.read(), { postId, now: now(), cap });
    },
    async executeRepost(postId) {
      validatePostId(postId);
      const denied = permission(capabilities.repost);
      if (denied) return denied;
      if (!(await store.lock())) return { status: "wait", reason: "journal_busy", retryAt: now() + 1000 };
      try {
        const journal = await store.read();
        const plan = evaluateRepost(journal, { postId, now: now(), cap });
        if (plan.status !== "planned") return plan;
        const me = await identity();
        if (me.status !== "ok") return me;
        const attemptedAt = now();
        if (attemptedAt < journal.updatedAt) return { status: "wait", reason: "clock_rollback", retryAt: journal.updatedAt };
        const intent: JournalEntry = { status: "intent", postId, attemptedAt };
        await store.save({ ...journal, updatedAt: attemptedAt, entries: [...journal.entries, intent] });
        const result = await api("POST", `${postId}/repost`);
        const repostId = result.status === "ok" && object(result.body) && threadsId(result.body.id) ? result.body.id : undefined;
        const outcome = result.status === "ok" && repostId === undefined
          ? { status: "uncertain", reason: "invalid_response" } as const : result;
        const completedAt = Math.max(attemptedAt, now());
        const entry: JournalEntry = repostId !== undefined
          ? { status: "succeeded", postId, attemptedAt, completedAt, repostId }
          : { status: outcome.status === "uncertain" ? "uncertain" : "rejected", postId, attemptedAt };
        try {
          await store.save({ ...journal, updatedAt: completedAt, entries: [...journal.entries, entry] });
        } catch (error) {
          if (!(error instanceof EngagementStateError)) throw error;
          return { status: "uncertain", reason: "journal_write", postId };
        }
        if (repostId !== undefined) return { status: "reposted", accountId, postId, repostId };
        if (outcome.status === "ok") return { status: "uncertain", reason: "invalid_response", postId };
        return outcome;
      } finally {
        await store.unlock();
      }
    },
  };
}
