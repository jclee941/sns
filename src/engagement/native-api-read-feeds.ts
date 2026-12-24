import type { BrowserResult, DiscoveryFilter } from "./browser";
import { readFailureScope, scopedReadFailure } from "./browser";
import type { NativeApiContext, NativeApiPost } from "./native-api-types";
import type { NativeReadInput, NativeReadValue } from "./native-api-read-page";
import { WEB_USERNAME, sameWebPost, webBlocked } from "./web-api-contracts";

const ok = <T>(value: T): BrowserResult<T> => ({ status: "ok", value });
const missing = (detail: string) => webBlocked("missing_data", `native_read_${detail}`);

/** Internal feed collection only; the owning reader retains its stopped state and request closure. */
export function createNativeApiReadFeeds(
  account: NativeApiContext["account"],
  read: (path: string, mode: "posts" | "search", extra: Pick<NativeReadInput, "after" | "query" | "exactPostId" | "exactPrior">) => Promise<BrowserResult<NativeReadValue>>,
  post: (permalink: string) => Promise<BrowserResult<NativeApiPost>>,
  observe?: (posts: readonly NativeApiPost[]) => void,
) {
  /** Without `enough` the whole history must end (reconciliation). With it, collection stops at the first page whose accumulated rows satisfy it; the page limit is only a scan budget. */
  async function posts(username: string, enough?: (rows: readonly NativeApiPost[]) => boolean, exactPostId?: string): Promise<BrowserResult<readonly NativeApiPost[]>> {
    if (!WEB_USERNAME.test(username)) return webBlocked("invalid_input", "native_read_username");
    const result: NativeApiPost[] = [], cursors = new Set<string>();
    let after: string | null = null;
    for (let page = 0; page < 5; page++) {
      const found = await read(`/@${username}`, "posts", { after, ...(exactPostId === undefined ? {} : {
        exactPostId, exactPrior: result.map(p => ({ fbid: p.candidate.id, pk: p.mediaId, providerId: p.providerId,
          code: p.code, authorId: p.user.id, username: p.user.username })),
      }) });
      if (found.status === "blocked") return found;
      observe?.(found.value.rows);
      result.push(...found.value.rows);
      if (!found.value.more || enough?.(result)) return ok(result);
      if (!found.value.after || cursors.has(found.value.after)) return missing("posts_pagination");
      cursors.add(found.value.after); after = found.value.after;
    }
    return scopedReadFailure(missing("posts_incomplete"), "target");
  }
  async function search(query: string, limit: number, include?: DiscoveryFilter, recent?: (id: string) => boolean,
    canProbe?: () => boolean) {
    if (!query.trim() || query.length > 200 || !Number.isInteger(limit) || limit < 1 || limit > 50) return webBlocked("invalid_input", "native_read_search");
    const included = ({ candidate }: NativeApiPost) => include?.({ ...candidate, searchText: candidate.text }) !== false;
    const candidates = new Map<string, NativeApiPost>(), cursors = new Set<string>();
    let after: string | null = null;
    for (let page = 0; page < 5; page++) {
      if (canProbe?.() === false) break;
      const found = await read("/search", "search", { query, after });
      if (found.status === "blocked") return found;
      observe?.(found.value.rows);
      for (const p of found.value.rows) {
        if (p.isReply || p.candidate.evidence.quoted || p.user.username === account.username) continue;
        const prior = candidates.get(p.candidate.id);
        if (prior && !sameWebPost(prior, p)) return missing("search_conflict");
        candidates.set(p.candidate.id, p);
      }
      // Hint consumers decide actor admission after each canonical read. Leave room for distinct actors
      // on later pages without discarding alternate posts, whose eligibility may differ.
      const countable = [...candidates.values()].filter(p => included(p) && !recent?.(p.candidate.id));
      if (!found.value.more || (recent === undefined ? countable.length : new Set(countable.map(p => p.user.id)).size) >= limit) break;
      if (!found.value.after || cursors.has(found.value.after)) return missing("search_pagination");
      cursors.add(found.value.after); after = found.value.after;
    }
    return ok([...candidates.values()].filter(included));
  }
  async function verify(p: NativeApiPost) {
    const fresh = await post(p.candidate.permalink);
    if (fresh.status === "blocked") return fresh;
    return sameWebPost(p, fresh.value) && !fresh.value.candidate.evidence.quoted && !fresh.value.isReply
      ? ok(fresh.value.candidate) : scopedReadFailure(missing("search_changed"), "target");
  }
  async function discover(query: string, limit: number, include?: DiscoveryFilter) {
    const found = await search(query, limit, include);
    if (found.status === "blocked") return found;
    const result: NativeApiPost["candidate"][] = [];
    let changed = false;
    for (const p of found.value) {
      if (include && !include({ ...p.candidate, searchText: p.candidate.text })) continue;
      const fresh = await verify(p);
      if (fresh.status === "blocked") {
        if (fresh.reason !== "missing_data" || readFailureScope(fresh) !== "target") return fresh;
        changed ||= fresh.detail === "native_read_search_changed";
        continue;
      }
      result.push(fresh.value);
      if (result.length === limit) break;
    }
    return result.length === 0 && changed ? scopedReadFailure(missing("search_changed"), "target") : ok(result);
  }
  return { posts, discover, search, verify };
}
