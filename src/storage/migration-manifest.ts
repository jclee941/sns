import { closeSync, constants, fstatSync, fsyncSync, lstatSync, openSync, readFileSync, readdirSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { legacyDraft } from "../content/normal-posts";
import { parseJournal } from "../engagement/reciprocity-journal";
import type { CoreDraft, CoreImport, CoreJournal, CoreJournalKey, CoreManifest } from "./core-storage";
import { isRecord as object } from "../config/record";

export class MigrationError extends Error {
  constructor(readonly code: "arguments" | "path" | "source" | "manifest" | "ledger" | "lease" | "authority" | "database") {
    super(`storage_migration_${code}`); this.name = "MigrationError";
  }
}
export { object };
export const sha256 = (raw: Uint8Array): string => new Bun.CryptoHasher("sha256").update(raw).digest("hex");
export function present(path: string): boolean {
  try { lstatSync(path); return true; } catch (e) {
    if (e instanceof Error && "code" in e && e.code === "ENOENT") return false;
    throw e;
  }
}
export function safePath(path: string, directory = false, privateMode = false): void {
  const s = lstatSync(path);
  if (realpathSync(path) !== resolve(path) || privateMode && s.uid !== process.getuid?.() || s.isSymbolicLink() ||
    (directory ? !s.isDirectory() : !s.isFile() || s.nlink !== 1) ||
    (privateMode ? (s.mode & 0o777) !== (directory ? 0o700 : 0o600) : (s.mode & 0o022) !== 0))
    throw new MigrationError("path");
}
export function syncPath(path: string): void {
  const fd = openSync(path, "r"); try { fsyncSync(fd); } finally { closeSync(fd); }
}
export function writePrivate(path: string, raw: Uint8Array): void {
  safePath(dirname(path), true, true);
  const fd = openSync(path, "wx", 0o600);
  try { writeFileSync(fd, raw); fsyncSync(fd); } finally { closeSync(fd); }
  syncPath(dirname(path));
}
function readStable(path: string): Uint8Array {
  safePath(path);
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const before = fstatSync(fd, { bigint: true }), raw = readFileSync(fd), after = lstatSync(path, { bigint: true });
    if (["dev", "ino", "mode", "nlink", "size", "mtimeNs", "ctimeNs"].some(key =>
      Reflect.get(before, key) !== Reflect.get(after, key))) throw new MigrationError("source");
    return new Uint8Array(raw);
  } finally { closeSync(fd); }
}
export function journalKey(value: string): CoreJournalKey {
  const parts = /^(app|browser):([1-9]\d{0,63})$/.exec(value);
  if (!parts || (parts[1] !== "app" && parts[1] !== "browser") || !parts[2]) throw new MigrationError("arguments");
  return { namespace: parts[1], accountId: parts[2] };
}
type Preserved = {
  readonly path: string; readonly dev: string; readonly ino: string; readonly mode: number;
  readonly kind: "file" | "directory"; readonly sha256: string | null; readonly byteLength: number;
  readonly mtimeNs: string; readonly ctimeNs: string;
};
export type MigrationManifest = CoreManifest & {
  readonly dataDir: string; readonly preserved: readonly Preserved[];
};
/** Hash every retained file, including opaque sidecars, account locks and private media; never export their bodies. */
export function inventorySources(dataDir: string, keys: readonly CoreJournalKey[]) {
  safePath(dataDir, true);
  if (!keys.length || new Set(keys.map(k => `${k.namespace}:${k.accountId}`)).size !== keys.length) throw new MigrationError("manifest");
  for (const key of keys) journalKey(`${key.namespace}:${key.accountId}`);
  const preserved: Preserved[] = [], rawFiles = new Map<string, Uint8Array>();
  function walk(directory: string): void {
    for (const name of readdirSync(directory).sort()) {
      if (directory === dataDir && name === ".storage") continue;
      const path = join(directory, name), stat = lstatSync(path, { bigint: true }), file = relative(dataDir, path);
      safePath(path, stat.isDirectory());
      const raw = stat.isDirectory() ? null : readStable(path);
      preserved.push({ path: file, dev: String(stat.dev), ino: String(stat.ino), mode: Number(stat.mode & 0o777n),
        kind: stat.isDirectory() ? "directory" : "file", sha256: raw === null ? null : sha256(raw), byteLength: raw?.byteLength ?? 0,
        mtimeNs: String(stat.mtimeNs), ctimeNs: String(stat.ctimeNs) });
      if (raw === null) walk(path); else rawFiles.set(file, raw);
    }
  }
  walk(dataDir);
  const journals: CoreJournal[] = [], drafts: CoreDraft[] = [];
  const journalSources: CoreManifest["journals"][number][] = [];
  for (const key of [...keys].sort((a, b) => a.namespace.localeCompare(b.namespace) || a.accountId.localeCompare(b.accountId))) {
    const filename = `reciprocity-${key.namespace === "browser" ? "browser-" : ""}${key.accountId}.json`;
    const raw = rawFiles.get(filename) ?? null;
    if (raw !== null) {
      const parsed = parseJournal(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(raw)), key.accountId);
      if (parsed.nativeExchange !== undefined && parsed.nativeExchange.binding.accountNamespace !== key.namespace) throw new MigrationError("source");
    }
    journals.push({ ...key, raw });
    journalSources.push({ ...key, source: raw === null ? null : { filename, sha256: sha256(raw), byteLength: raw.byteLength } });
  }
  for (const [path, raw] of rawFiles) {
    if (/^reciprocity-[^/]*\.json$/.test(path) && !journalSources.some(row => row.source?.filename === path)) throw new MigrationError("manifest");
    if (!path.startsWith("drafts/") || !path.endsWith(".json")) continue;
    const filename = path.slice(7), value: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(raw));
    if (!object(value) || !legacyDraft(value) || filename !== `${value.id}.json`) throw new MigrationError("source");
    drafts.push({ filename, id: value.id, raw });
  }
  if (new Set(drafts.map(row => row.id)).size !== drafts.length) throw new MigrationError("manifest");
  const manifest: MigrationManifest = { version: 1, dataDir, journals: journalSources, drafts: drafts.map(row => ({
    filename: row.filename, id: row.id, sha256: sha256(row.raw), byteLength: row.raw.byteLength,
  })), preserved };
  return { manifest, journals, drafts };
}
export function loadImport(dataDir: string, importId: string, path: string): CoreImport {
  safePath(path, false, true);
  const manifestRaw = readStable(path), value: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(manifestRaw));
  if (!object(value) || !Array.isArray(value.journals)) throw new MigrationError("manifest");
  const keys = value.journals.map((row: unknown) => {
    if (!object(row) || typeof row.namespace !== "string" || typeof row.accountId !== "string") throw new MigrationError("manifest");
    return journalKey(`${row.namespace}:${row.accountId}`);
  });
  const current = inventorySources(dataDir, keys);
  if (!isDeepStrictEqual(value, current.manifest)) throw new MigrationError("source");
  return { importId, manifestRaw, journals: current.journals, drafts: current.drafts };
}
export type MigrationLease = {
  readonly importId: string; readonly dataDir: string; readonly ledger: string; readonly publishLock: string;
};
/** The host owns drain evidence. This boundary verifies the private ledger and actual inherited kernel lease, never an environment assertion. */
export function assertMigrationLease(lease: MigrationLease, keys: readonly CoreJournalKey[] = [], admission = false): void {
  safePath(lease.ledger, false, true); safePath(dirname(lease.ledger), true, true);
  const ledger: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(readStable(lease.ledger)));
  if (!object(ledger) || ledger.version !== 1 || ledger.importId !== lease.importId || ledger.dataDir !== lease.dataDir ||
    (ledger.phase !== "drained" && (!admission || ledger.phase !== "admissions-closed")) ||
    !object(ledger.publishLock) || ledger.publishLock.path !== lease.publishLock ||
    !Array.isArray(ledger.accountLocks) || !object(ledger.gates)) throw new MigrationError("ledger");
  const gates = ledger.gates;
  const early = ledger.phase === "admissions-closed";
  if (["filesystem", "inventory", "bridge"].some(gate => gates[gate] !== true) ||
    gates.drain !== !early) throw new MigrationError("ledger");
  const accounts = new Set(keys.map(k => k.accountId));
  if (early) {
    if (!ledger.accountLocks.length) throw new MigrationError("ledger");
    for (const row of ledger.accountLocks) {
      if (!object(row) || typeof row.accountId !== "string" || !/^[1-9]\d{0,63}$/.test(row.accountId) ||
        row.createdBy !== lease.importId) throw new MigrationError("ledger");
      accounts.add(row.accountId);
    }
  }
  safePath(lease.publishLock);
  const expected = lstatSync(lease.publishLock);
  if (ledger.publishLock.dev !== String(expected.dev) || ledger.publishLock.ino !== String(expected.ino)) throw new MigrationError("lease");
  let inherited = false;
  for (const fd of readdirSync("/proc/self/fd")) {
    try {
      const actual = fstatSync(Number(fd)), info = readFileSync(`/proc/self/fdinfo/${fd}`, "utf8");
      if (actual.dev === expected.dev && actual.ino === expected.ino && /^lock:\s+\d+: FLOCK\s+ADVISORY\s+WRITE\s+/m.test(info))
        inherited = true;
    } catch (e) {
      if (!(e instanceof Error && "code" in e && (e.code === "ENOENT" || e.code === "EBADF"))) throw e;
    }
  }
  if (!inherited) throw new MigrationError("lease");
  for (const accountId of accounts) {
    const path = join(lease.dataDir, `reciprocity-${accountId}.json.lock`);
    safePath(path, true, true);
    // An offline ledger leases its own empty mkdir fence, never a runtime owner's directory.
    if (readdirSync(path).length !== 0) throw new MigrationError("lease");
    const actual = lstatSync(path), rows = ledger.accountLocks.filter((v: unknown) => object(v) && v.accountId === accountId);
    const row: unknown = rows[0];
    if (rows.length !== 1 || !object(row) || row.dev !== String(actual.dev) || row.ino !== String(actual.ino)) throw new MigrationError("lease");
  }
}
export function outsideDataDir(dataDir: string, path: string): void {
  const rel = relative(dataDir, path);
  if (!isAbsolute(path) || resolve(path) !== path || rel !== ".." && !rel.startsWith("../"))
    throw new MigrationError("path");
}
