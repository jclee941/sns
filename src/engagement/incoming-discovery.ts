import { readFile } from "node:fs/promises";
import { writeFileAtomic } from "../config/atomic-file";
import { join } from "node:path";
import type { BrowserBlocked } from "./browser";
import { officialPermalink } from "./official-incoming";
import type { OfficialIncoming } from "./official-incoming";
import { isRecord as record } from "../config/record";

/** A Graph-discovered incoming comment: its Graph ID, canonical permalink path and author. Not an action record. */
export type DiscoveryRow = { readonly id: string; readonly path: string; readonly commenter: string };
/** The official traversal checkpoint. It never holds an effect: the reciprocity journal remains the only action store. */
export type DiscoveryState = {
  readonly version: 1;
  readonly accountId: string;
  /** Own-posts cursor of the current cycle; null starts the next cycle from the newest post. */
  readonly posts: string | null;
  /** Roots from the last own-posts page whose conversations are still unread. */
  readonly roots: readonly string[];
  /** The conversation being read, oldest first, with the owner reply IDs already seen in it. */
  readonly root: { readonly id: string; readonly after: string | null; readonly owners: readonly string[] } | null;
  /** Rows the cursor has read past that no journal record tracks yet; always saved together with the cursor. */
  readonly pending: readonly DiscoveryRow[];
  /** Comments whose own state refused the remaining effect (owner reply exists, unreadable, foreign parent): rechecked later. */
  readonly deferred: readonly { readonly path: string; readonly until: number }[];
};
export class DiscoveryStateError extends Error {
  constructor(readonly reason: "invalid_discovery" | "io") { super(`Incoming discovery state failure: ${reason}`); }
}
export const PENDING_CAP = 200;
const ID = /^[1-9]\d{0,63}$/, PATH = /^\/@[a-z0-9._]{1,30}\/post\/[A-Za-z0-9_-]{1,64}$/, USER = /^[a-z0-9._]{1,30}$/;
const CURSOR = /^[\x21-\x7e]{1,4096}$/;

const keys = (value: Record<string, unknown>, names: readonly string[]) =>
  Object.keys(value).length === names.length && names.every(name => Object.hasOwn(value, name));
const cursor = (value: unknown): value is string | null => value === null || (typeof value === "string" && CURSOR.test(value));
const ids = (value: unknown, max: number): value is string[] => Array.isArray(value) && value.length <= max &&
  value.every(item => typeof item === "string" && ID.test(item));

function parse(value: unknown, accountId: string): DiscoveryState {
  const fail = (): never => { throw new DiscoveryStateError("invalid_discovery"); };
  if (!record(value) || !keys(value, ["version", "accountId", "posts", "roots", "root", "pending", "deferred"]) ||
    value["version"] !== 1 || value["accountId"] !== accountId) return fail();
  const { posts, roots, root, pending, deferred } = value;
  if (!cursor(posts) || !ids(roots, 100) || !Array.isArray(pending) || pending.length > PENDING_CAP ||
    !Array.isArray(deferred) || deferred.length > 5000) return fail();
  if (root !== null && (!record(root) || !keys(root, ["id", "after", "owners"]) || typeof root["id"] !== "string" ||
    !ID.test(root["id"]) || !cursor(root["after"]) || !ids(root["owners"], 10_000))) return fail();
  const rows = pending.map((item: unknown): DiscoveryRow => record(item) && keys(item, ["id", "path", "commenter"]) &&
    typeof item["id"] === "string" && ID.test(item["id"]) && typeof item["path"] === "string" && PATH.test(item["path"]) &&
    typeof item["commenter"] === "string" && USER.test(item["commenter"])
    ? { id: item["id"], path: item["path"], commenter: item["commenter"] } : fail());
  const waits = deferred.map((item: unknown) => record(item) && keys(item, ["path", "until"]) && typeof item["path"] === "string" &&
    PATH.test(item["path"]) && typeof item["until"] === "number" && Number.isSafeInteger(item["until"]) && item["until"] > 0
    ? { path: item["path"], until: item["until"] } : fail());
  const current = record(root) && typeof root["id"] === "string" && cursor(root["after"]) && ids(root["owners"], 10_000)
    ? { id: root["id"], after: root["after"], owners: [...root["owners"]] } : null;
  return { version: 1, accountId, posts, roots: [...roots], root: current, pending: rows, deferred: waits };
}

/** Atomic, synced replacement. The caller holds the account journal lock while saving. */
export function createDiscoveryStore(dataDir: string, accountId: string) {
  if (!ID.test(accountId)) throw new DiscoveryStateError("invalid_discovery");
  const path = join(dataDir, `incoming-discovery-${accountId}.json`);
  return {
    async read(): Promise<DiscoveryState> {
      let raw: string;
      try { raw = await readFile(path, "utf8"); }
      catch (error) {
        if (error instanceof Error && "code" in error && error.code === "ENOENT") {
          return { version: 1, accountId, posts: null, roots: [], root: null, pending: [], deferred: [] };
        }
        if (!(error instanceof Error)) throw error;
        throw new DiscoveryStateError("io");
      }
      try { return parse(JSON.parse(raw), accountId); }
      catch (error) { if (error instanceof SyntaxError) throw new DiscoveryStateError("invalid_discovery"); throw error; }
    },
    async save(state: DiscoveryState): Promise<void> {
      const next = parse(state, accountId);
      try {
        await writeFileAtomic(path, JSON.stringify(next) + "\n", { sync: "file+dir", syncDirectory: dataDir });
      } catch (error) {
        if (!(error instanceof Error)) throw error;
        throw new DiscoveryStateError("io");
      }
    },
  };
}
export type DiscoveryStore = ReturnType<typeof createDiscoveryStore>;

/** At most `pages` provider reads. Rows come back with the advanced state; the caller saves the state only together with every
 * returned row it did not settle. A conversation the provider refuses or cannot shape is passed, not retried forever. */
export async function traverse(official: Pick<OfficialIncoming, "ownPosts" | "conversation">, owner: string,
  start: DiscoveryState, pages: number, canStart = () => true): Promise<{ readonly state: DiscoveryState; readonly rows: readonly DiscoveryRow[];
    readonly passed: number; readonly blocked?: BrowserBlocked }> {
  let state = start, passed = 0;
  const rows: DiscoveryRow[] = [];
  for (let reads = 0; reads < pages && canStart();) {
    const queued = state.roots[0];
    if (state.root === null && queued !== undefined) {
      state = { ...state, root: { id: queued, after: null, owners: [] }, roots: state.roots.slice(1) };
      continue;
    }
    reads++;
    if (state.root !== null) {
      const root = state.root, found = await official.conversation(root.id, root.after);
      if (found.status === "blocked") {
        if (found.reason !== "missing_data") return { state, rows, passed, blocked: found };
        passed++; state = { ...state, root: null }; continue;
      }
      const owners = new Set([...root.owners, ...found.value.rows.filter(row => row.username?.toLowerCase() === owner).map(row => row.id)]);
      for (const row of found.value.rows) {
        const permalink = officialPermalink(row), commenter = row.username?.toLowerCase(), parent = row.replied_to?.id;
        // A private author has no username or permalink here; the web transport may still find and verify that comment.
        if (permalink === null || commenter === undefined || commenter === owner || parent === undefined) continue;
        if (parent === root.id || owners.has(parent)) rows.push({ id: row.id, path: new URL(permalink).pathname, commenter });
      }
      const after = found.value.rows.length > 0 ? found.value.after : null;
      state = { ...state, root: after === null ? null : { id: root.id, after, owners: [...owners] } };
      continue;
    }
    const found = await official.ownPosts(state.posts);
    if (found.status === "blocked") return { state, rows, passed, blocked: found };
    const roots = found.value.rows.filter(row => row.username?.toLowerCase() === owner && row.is_reply === false &&
      row.media_type !== "REPOST_FACADE").map(row => row.id);
    const after = found.value.rows.length > 0 ? found.value.after : null;
    state = { ...state, posts: after, roots };
    if (after === null && roots.length === 0) break;
  }
  return { state, rows, passed };
}
