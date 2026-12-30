import type { FollowerScan } from "./browser";
import { ReciprocityStateError } from "./reciprocity-state-error";
import { validFollowTarget } from "./follow-returns-state";
import { readFile } from "node:fs/promises";
import { writeFileAtomic } from "../config/atomic-file";
import { isRecord as object } from "../config/record";

export type FollowerSnapshot = {
  readonly ownerId: string; readonly ownerUsername: string; readonly observedAt: number;
  readonly members: readonly { readonly id: string; readonly firstSeen: number; readonly lastSeen: number;
    readonly disappearedAt?: number }[];
};
const time = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v >= 0;
function parseFollowerSnapshot(v: unknown): FollowerSnapshot {
  const invalid = (): never => { throw new ReciprocityStateError("invalid_journal"); };
  if (!object(v) || Object.keys(v).length !== 4 || !validFollowTarget(v.ownerUsername, v.ownerId) ||
    typeof v.ownerId !== "string" || typeof v.ownerUsername !== "string" || !time(v.observedAt) ||
    !Array.isArray(v.members) || v.members.length === 0) return invalid();
  const seen = new Set<string>();
  const observedAt = v.observedAt;
  const members = v.members.map((row: unknown) => {
    if (!object(row) || typeof row.id !== "string" || !/^[1-9]\d{0,63}$/.test(row.id) || seen.has(row.id) ||
      Object.keys(row).length !== 3 + Number("disappearedAt" in row) || !time(row.firstSeen) || !time(row.lastSeen) ||
      row.firstSeen > row.lastSeen || row.lastSeen > observedAt ||
      ("disappearedAt" in row ? !time(row.disappearedAt) || row.disappearedAt <= row.lastSeen ||
        row.disappearedAt > observedAt : row.lastSeen !== observedAt)) return invalid();
    seen.add(row.id);
    return { id: row.id, firstSeen: row.firstSeen, lastSeen: row.lastSeen,
      ...(typeof row.disappearedAt === "number" ? { disappearedAt: row.disappearedAt } : {}) };
  });
  return { ownerId: v.ownerId, ownerUsername: v.ownerUsername, observedAt: v.observedAt, members };
}
/** Only an exact complete connection with no dropped/conflicting members can prove absence. */
export function recordFollowerSnapshot(before: FollowerSnapshot | undefined, scan: FollowerScan, expected: {
  readonly ownerId: string; readonly ownerUsername: string; readonly now: number;
}): FollowerSnapshot | undefined {
  if (!scan.complete || scan.malformed !== 0 || scan.members.length === 0) return before;
  if (scan.ownerId !== expected.ownerId || scan.ownerUsername !== expected.ownerUsername ||
    !time(expected.now) || expected.now < (before?.observedAt ?? 0) ||
    scan.members.some(e => !validFollowTarget(e.username, e.id)) ||
    new Set(scan.members.map(e => e.id)).size !== scan.members.length ||
    new Set(scan.members.map(e => e.username)).size !== scan.members.length) throw new ReciprocityStateError("invalid_input");
  // The fresh scan must match the configured handle above; historical ownership follows the stable web ID.
  if (before && before.ownerId !== scan.ownerId)
    throw new ReciprocityStateError("account_mismatch");
  if (before?.observedAt === expected.now) return before;
  const current = new Set(scan.members.map(e => e.id));
  const previous = new Map((before?.members ?? []).map(e => [e.id, e]));
  const members: FollowerSnapshot["members"] = [
    ...scan.members.map(e => ({ id: e.id, firstSeen: previous.get(e.id)?.firstSeen ?? expected.now, lastSeen: expected.now })),
    ...(before?.members ?? []).filter(e => !current.has(e.id)).map(e => ({
      ...e, disappearedAt: e.disappearedAt ?? expected.now,
    })),
  ];
  return { ownerId: scan.ownerId, ownerUsername: scan.ownerUsername, observedAt: expected.now, members };
}
function preserveFollowerSnapshot(old: FollowerSnapshot | undefined, next: FollowerSnapshot): void {
  const invalid = (): never => { throw new ReciprocityStateError("history_conflict"); };
  if (old && (old.ownerId !== next.ownerId ||
    next.observedAt < old.observedAt)) return invalid();
  if (old?.observedAt === next.observedAt) {
    if (JSON.stringify(old) !== JSON.stringify(next)) return invalid();
    return;
  }
  const previous = new Map((old?.members ?? []).map(e => [e.id, e]));
  const nextIds = new Set(next.members.map(n => n.id));
  if (old?.members.some(e => !nextIds.has(e.id))) return invalid();
  for (const row of next.members) {
    const prior = previous.get(row.id);
    if (!prior) {
      if (row.firstSeen !== next.observedAt || row.lastSeen !== next.observedAt || row.disappearedAt !== undefined) return invalid();
    } else if (row.firstSeen !== prior.firstSeen || row.lastSeen < prior.lastSeen ||
      (row.disappearedAt !== undefined && (row.lastSeen !== prior.lastSeen ||
        row.disappearedAt !== (prior.disappearedAt ?? next.observedAt)))) return invalid();
  }
}
export type FollowerSnapshotStore = {
  read(): Promise<FollowerSnapshot | undefined>;
  save(snapshot: FollowerSnapshot): Promise<void>;
};
/** Compact read-side state, deliberately outside the immutable effect journal. */
export function createFollowerSnapshotFile(path: string, accountId: string): FollowerSnapshotStore {
  const read = async (): Promise<FollowerSnapshot | undefined> => {
    let text: string;
    try { text = await readFile(path, "utf8"); }
    catch (error) {
      if (error instanceof Error && "code" in error && error.code === "ENOENT") return undefined;
      throw error;
    }
    const value: unknown = JSON.parse(text);
    if (!object(value) || Object.keys(value).length !== 3 || value.version !== 1 || value.accountId !== accountId)
      throw new ReciprocityStateError("account_mismatch");
    return parseFollowerSnapshot(value.snapshot);
  };
  return {
    read,
    async save(value) {
      const snapshot = parseFollowerSnapshot(value);
      preserveFollowerSnapshot(await read(), snapshot);
      await writeFileAtomic(path, JSON.stringify({ version: 1, accountId, snapshot }) + "\n", { sync: "file+dir" });
    },
  };
}
