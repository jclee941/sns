import { readFile } from "node:fs/promises";
import { writeFileAtomic } from "../config/atomic-file";
import { join } from "node:path";
import type { BrowserBlocked, BrowserResult } from "./browser";
import { officialPermalink } from "./official-incoming";
import type { OfficialIncoming } from "./official-incoming";
import type { DiscoveryRow } from "./incoming-discovery";
import { isRecord as record } from "../config/record";

export type WebDiscoveryState = {
  readonly version: 1; readonly accountId: string; readonly owner: string;
  readonly posts: string | null; readonly postCursors: readonly string[]; readonly complete: boolean;
  readonly roots: readonly string[];
  readonly root: { readonly permalink: string; readonly after: string | null; readonly cursors: readonly string[] } | null;
  readonly pending: readonly DiscoveryRow[];
};
type Page = { readonly rows: readonly DiscoveryRow[]; readonly branches: readonly string[]; readonly after: string | null };
type Web = { incomingRepliesPage(permalink: string, after: string | null): Promise<BrowserResult<Page>> };
const ID = /^[1-9]\d{0,63}$/, USER = /^[a-z0-9._]{1,30}$/, CURSOR = /^[\x21-\x7e]{1,4096}$/;
const PATH = /^\/@([a-z0-9._]{1,30})\/post\/[A-Za-z0-9_-]{1,64}$/;
const cursor = (x: unknown): x is string | null => x === null || typeof x === "string" && CURSOR.test(x);
const cursors = (x: unknown): x is string[] => Array.isArray(x) && x.every(v => typeof v === "string" && CURSOR.test(v)) && new Set(x).size === x.length;
const permalink = (x: unknown, owner?: string): x is string => typeof x === "string" &&
  x.startsWith("https://www.threads.com") && PATH.test(x.slice("https://www.threads.com".length)) &&
  (owner === undefined || PATH.exec(x.slice("https://www.threads.com".length))?.[1] === owner);
const row = (x: unknown): x is DiscoveryRow => record(x) && typeof x.id === "string" && ID.test(x.id) &&
  typeof x.path === "string" && typeof x.commenter === "string" && PATH.exec(x.path)?.[1] === x.commenter && USER.test(x.commenter);
export class WebDiscoveryStateError extends Error {
  constructor() { super("invalid_web_discovery"); }
}
const invalid = (): never => { throw new WebDiscoveryStateError(); };

function parse(x: unknown, accountId: string, owner: string): WebDiscoveryState {
  if (!record(x) || x.version !== 1 || x.accountId !== accountId || x.owner !== owner ||
    !cursor(x.posts) || !cursors(x.postCursors) || typeof x.complete !== "boolean" ||
    !Array.isArray(x.roots) || !x.roots.every(v => permalink(v)) ||
    !Array.isArray(x.pending) || !x.pending.every(v => row(v) && v.commenter !== owner)) return invalid();
  const root = x.root;
  const current = record(root) && permalink(root.permalink) && cursor(root.after) && cursors(root.cursors)
    ? { permalink: root.permalink, after: root.after, cursors: root.cursors } : null;
  if (root !== null && current === null) return invalid();
  return { version: 1, accountId, owner, posts: x.posts, postCursors: x.postCursors, complete: x.complete,
    roots: x.roots, pending: x.pending, root: current };
}
export type WebDiscoveryStore = ReturnType<typeof createWebDiscoveryStore>;

/** Caller must hold the shared account journal lock through read, traverse and save. */
export function createWebDiscoveryStore(dataDir: string, accountId: string, owner: string) {
  if (!ID.test(accountId) || !USER.test(owner)) return invalid();
  const path = join(dataDir, `incoming-web-discovery-${accountId}.json`);
  return {
    async read(): Promise<WebDiscoveryState> {
      let raw: string;
      try { raw = await readFile(path, "utf8"); }
      catch (error) {
        if (error instanceof Error && "code" in error && error.code === "ENOENT")
          return { version: 1, accountId, owner, posts: null, postCursors: [], complete: false, roots: [], root: null, pending: [] };
        throw error;
      }
      return parse(JSON.parse(raw), accountId, owner);
    },
    async save(state: WebDiscoveryState): Promise<void> {
      const next = parse(state, accountId, owner);
      await writeFileAtomic(path, JSON.stringify(next) + "\n", { sync: "file+dir", syncDirectory: dataDir });
    },
  };
}

/** Each call reads at most two inventory/reply pages. Save returned state before acting on its rows.
 * Remove pending paths only when the account journal tracks or settles them. */
export async function traverseWebDiscovery(official: Pick<OfficialIncoming, "ownPosts"> | null, web: Web,
  start: WebDiscoveryState, tracked: ReadonlySet<string>, limit: number, canStart = () => true,
  closed: (row: DiscoveryRow) => boolean = () => false): Promise<{
    readonly state: WebDiscoveryState; readonly rows: readonly DiscoveryRow[]; readonly blocked?: BrowserBlocked; readonly provider?: "web" | "graph";
  }> {
  let state = parse(start, start.accountId, start.owner);
  if (!Number.isSafeInteger(limit) || limit < 0) return invalid();
  // A renamed author's permalink may change. Both exact effects must be closed by the journal before dropping
  // a different path for the same provider ID. A like alone still leaves the reply reachable.
  const known = (row: DiscoveryRow) => tracked.has(row.path) || closed(row);
  state = { ...state, pending: state.pending.filter(item => !known(item)) };
  const result = (blocked?: BrowserBlocked, provider: "web" | "graph" = "web") =>
    ({ state, rows: state.pending.slice(0, limit), ...(blocked ? { blocked, provider } : {}) });
  const bad = (detail: string): BrowserBlocked => ({ status: "blocked", reason: "missing_data", detail });
  // Pending rows are never dropped merely because this execution has a smaller effect budget.
  if (state.pending.length >= limit || limit === 0) return result();
  if (state.complete && state.root === null && state.roots.length === 0)
    state = { ...state, posts: null, postCursors: [], complete: false };
  for (let reads = 0; reads < 2 && canStart();) {
    const queued = state.roots[0];
    if (state.root === null && queued !== undefined) {
      state = { ...state, root: { permalink: queued, after: null, cursors: [] }, roots: state.roots.slice(1) };
    }
    if (state.root !== null) {
      const root = state.root, found = await web.incomingRepliesPage(root.permalink, root.after);
      reads++;
      if (found.status === "blocked") {
        if (found.reason === "missing_data") state = { ...state, root: null };
        return result(found, "web");
      }
      if (!cursor(found.value.after) || found.value.after !== null && root.cursors.includes(found.value.after) ||
        !found.value.rows.every(item => row(item) && item.commenter !== state.owner) ||
        !found.value.branches.every(link => permalink(link) && link !== root.permalink))
        return result(bad("web_discovery_page"), "web");
      const pending = new Map(state.pending.map(item => [item.path, item]));
      for (const item of found.value.rows) if (!known(item)) {
        const previous = pending.get(item.path);
        if (previous && (previous.id !== item.id || previous.commenter !== item.commenter)) return result(bad("web_discovery_conflict"), "web");
        pending.set(item.path, item);
      }
      state = { ...state, roots: [...new Set([...state.roots, ...found.value.branches])],
        pending: [...pending.values()], root: found.value.after === null ? null :
        { ...root, after: found.value.after, cursors: [...root.cursors, found.value.after] } };
      if (state.pending.length >= limit) return result();
      continue;
    }
    if (state.complete || official === null) break;
    const found = await official.ownPosts(state.posts);
    reads++;
    if (found.status === "blocked") return result(found, "graph");
    if (!cursor(found.value.after) || found.value.after !== null && state.postCursors.includes(found.value.after))
      return result(bad("web_discovery_posts_cursor"), "graph");
    const roots: string[] = [];
    for (const post of found.value.rows) {
      if (post.username?.toLowerCase() !== state.owner || post.is_reply !== false || post.media_type === "REPOST_FACADE") continue;
      const link = officialPermalink(post);
      if (link === null) return result(bad("web_discovery_root"), "graph");
      roots.push(link);
    }
    state = { ...state, roots, posts: found.value.after, complete: found.value.after === null,
      postCursors: found.value.after === null ? state.postCursors : [...state.postCursors, found.value.after] };
  }
  return result();
}
