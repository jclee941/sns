import { Database } from "bun:sqlite";
import { closeSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { CORE_SCHEMA, CoreStorageError } from "./core-storage-types";
import type { CoreAuthority, CoreBinding, CoreDraft, CoreImport, CoreJournal, CoreJournalKey, CoreManifest, CoreSnapshot, CoreSource } from "./core-storage-types";
import { isRecord as object } from "../config/record";
export type { CoreAuthority, CoreBinding, CoreDraft, CoreImport, CoreJournal, CoreJournalKey, CoreManifest, CoreSnapshot, CoreSource } from "./core-storage-types";
export { CoreStorageError } from "./core-storage-types";

const hash = (raw: Uint8Array): string => new Bun.CryptoHasher("sha256").update(raw).digest("hex");
const uuid = (v: unknown): v is string => typeof v === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v);
const digest = (v: unknown): v is string => typeof v === "string" && /^[0-9a-f]{64}$/.test(v);
const keyValid = (v: unknown): v is CoreJournalKey => object(v) && (v.namespace === "app" || v.namespace === "browser") &&
  typeof v.accountId === "string" && /^[1-9]\d{0,63}$/.test(v.accountId);
const draftKey = (v: unknown): v is { readonly filename: string; readonly id: string } => object(v) &&
  typeof v.id === "string" && /^[\w-]+$/.test(v.id) && v.filename === `${v.id}.json`;
const source = (v: unknown): v is CoreSource => object(v) && typeof v.filename === "string" &&
  /^[\w-]+\.json$/.test(v.filename) && digest(v.sha256) && Number.isSafeInteger(v.byteLength) && typeof v.byteLength === "number" && v.byteLength >= 0;
const journalSource = (v: unknown): v is CoreJournalKey & { readonly source: CoreSource | null } =>
  object(v) && (v.source === null || source(v.source) &&
    v.source.filename === `reciprocity-${v.namespace === "browser" ? "browser-" : ""}${v.accountId}.json`) && keyValid(v);
function manifest(raw: Uint8Array): CoreManifest {
  const v: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(raw));
  if (!object(v) || v.version !== 1 || !Array.isArray(v.journals) || !Array.isArray(v.drafts) ||
    !v.journals.every(journalSource) ||
    !v.drafts.every((r: unknown) => draftKey(r) && source(r))) throw new CoreStorageError("manifest");
  const journals = v.journals.filter(journalSource);
  const drafts = v.drafts.filter((r: unknown): r is CoreSource & { readonly id: string } => draftKey(r) && source(r));
  if (new Set(journals.map(r => `${r.namespace}:${r.accountId}`)).size !== journals.length ||
    new Set(drafts.map(r => r.filename)).size !== drafts.length) throw new CoreStorageError("manifest");
  return { version: 1, journals, drafts };
}
function privatePath(path: string, directory = false): void {
  const stat = lstatSync(path);
  if ((directory ? !stat.isDirectory() : !stat.isFile()) || stat.isSymbolicLink() ||
    (stat.mode & 0o777) !== (directory ? 0o700 : 0o600)) throw new CoreStorageError("path");
}
function absent(path: string): boolean {
  try { lstatSync(path); return false; } catch (e) {
    if (e instanceof Error && "code" in e && e.code === "ENOENT") return true;
    throw e;
  }
}
function syncPath(path: string): void {
  const fd = openSync(path, "r"); try { fsyncSync(fd); } finally { closeSync(fd); }
}
function authority(dataDir: string): CoreAuthority | null {
  const dir = join(dataDir, ".storage"), path = join(dir, "authority.json");
  if (absent(dir)) return null;
  privatePath(dir, true); privatePath(path);
  const v: unknown = JSON.parse(readFileSync(path, "utf8"));
  if (!object(v) || v.version !== 1) throw new CoreStorageError("authority");
  switch (v.mode) {
    case "json":
      if (readdirSync(dir).some(name => name !== "authority.json")) throw new CoreStorageError("authority");
      return { version: 1, mode: "json" };
    case "maintenance":
      if (v.previous !== "json" || !uuid(v.importId)) throw new CoreStorageError("authority");
      return { version: 1, mode: "maintenance", previous: "json", importId: v.importId };
    case "sqlite":
      if (!uuid(v.importId) || !digest(v.manifestSha256)) throw new CoreStorageError("authority");
      return { version: 1, mode: "sqlite", importId: v.importId, manifestSha256: v.manifestSha256 };
    default: throw new CoreStorageError("authority");
  }
}
function openDatabase(path: string, writable: boolean): Database {
  privatePath(dirname(path), true); privatePath(path);
  for (const suffix of ["-journal", "-wal", "-shm"]) {
    if (!absent(path + suffix)) { privatePath(path + suffix); if (suffix !== "-journal") throw new CoreStorageError("schema"); }
  }
  const db = new Database(path, { create: false, readwrite: writable, readonly: !writable, strict: true });
  try {
    db.run("PRAGMA busy_timeout=1000");
    if (db.query<{ journal_mode: string }, []>("PRAGMA journal_mode").get()?.journal_mode !== "delete") throw new CoreStorageError("schema");
    if (writable) {
      db.run("PRAGMA synchronous=EXTRA");
      if (db.query<{ synchronous: number }, []>("PRAGMA synchronous").get()?.synchronous !== 3) throw new CoreStorageError("schema");
    }
    return db;
  } catch (e) { db.close(true); throw e; }
}
function snapshot(db: Database, binding: CoreBinding, phase: "prepared" | "active"): CoreSnapshot {
  if (!uuid(binding.importId) || !digest(binding.manifestSha256)) throw new CoreStorageError("binding");
  const schema = db.query<{ sql: string | null }, []>("SELECT sql FROM sqlite_schema WHERE name NOT LIKE 'sqlite_autoindex_%' ORDER BY name").all();
  if (!isDeepStrictEqual(schema.map(r => r.sql), [CORE_SCHEMA[2], CORE_SCHEMA[1], CORE_SCHEMA[0]])) throw new CoreStorageError("schema");
  const rows = db.query<{ version: number; import_id: string; phase: string; manifest_sha256: string; manifest_json: Uint8Array }, []>("SELECT * FROM storage_meta").all();
  const meta = rows[0];
  if (rows.length !== 1 || !meta || meta.version !== 1 || meta.import_id !== binding.importId ||
    meta.manifest_sha256 !== binding.manifestSha256 || !(meta.manifest_json instanceof Uint8Array) ||
    hash(meta.manifest_json) !== binding.manifestSha256) throw new CoreStorageError("binding");
  if (meta.phase !== phase) throw new CoreStorageError("phase");
  const expected = manifest(meta.manifest_json);
  const journals = db.query<CoreJournal, []>("SELECT namespace,account_id AS accountId,raw_json AS raw FROM journals ORDER BY namespace,account_id").all();
  const drafts = db.query<CoreDraft, []>("SELECT filename,id,raw_json AS raw FROM drafts ORDER BY filename").all();
  const journalMap = new Map<string, CoreJournal>();
  for (const r of journals) {
    if (!keyValid(r) || r.raw !== null && !(r.raw instanceof Uint8Array)) throw new CoreStorageError("rows");
    journalMap.set(`${r.namespace}:${r.accountId}`, r);
  }
  if (journals.length !== expected.journals.length) throw new CoreStorageError("rows");
  for (const e of expected.journals) {
    const row = journalMap.get(`${e.namespace}:${e.accountId}`);
    if (!row || e.source !== null && row.raw === null) throw new CoreStorageError("rows");
  }
  const draftMap = new Map<string, CoreDraft>();
  for (const r of drafts) {
    if (!draftKey(r) || !(r.raw instanceof Uint8Array)) throw new CoreStorageError("rows");
    draftMap.set(r.filename, r);
  }
  for (const e of expected.drafts) {
    const row = draftMap.get(e.filename);
    if (!row || row.id !== e.id) throw new CoreStorageError("rows");
  }
  if (phase === "prepared") {
    const matches = (raw: Uint8Array | null, src: CoreSource | null): boolean =>
      src === null ? raw === null : raw !== null && raw.byteLength === src.byteLength && hash(raw) === src.sha256;
    if (drafts.length !== expected.drafts.length ||
      expected.journals.some(e => !matches(journalMap.get(`${e.namespace}:${e.accountId}`)?.raw ?? null, e.source)) ||
      expected.drafts.some(e => !matches(draftMap.get(e.filename)?.raw ?? null, e))) throw new CoreStorageError("rows");
  }
  return { phase, manifest: expected, journals, drafts };
}
export function readCoreAuthorityMode(dataDir: string): CoreAuthority | null {
  return authority(dataDir);
}
export function verifyCoreDatabase(path: string, binding: CoreBinding, phase: "prepared" | "active"): CoreSnapshot {
  using db = openDatabase(path, false);
  return db.transaction(() => {
    if (JSON.stringify(db.query("PRAGMA integrity_check").values()) !== '[["ok"]]') throw new CoreStorageError("schema");
    return snapshot(db, binding, phase);
  })();
}
export function resolveCoreAuthority(dataDir: string): CoreAuthority | null {
  const selected = authority(dataDir);
  if (selected?.mode === "sqlite") verifyCoreDatabase(join(dataDir, ".storage/core.sqlite"), selected, "active");
  return selected;
}
export function writeCoreAuthority(dataDir: string, next: CoreAuthority, expected: CoreAuthority | null): void {
  const current = authority(dataDir), dir = join(dataDir, ".storage");
  if (!isDeepStrictEqual(current, expected) || current?.mode === "sqlite") throw new CoreStorageError("authority");
  switch (next.mode) {
    case "json":
      if (current?.mode === "maintenance" && readdirSync(dir).some(name => name !== "authority.json")) throw new CoreStorageError("authority");
      break;
    case "maintenance":
      if (current?.mode !== "json" || next.previous !== "json" || !uuid(next.importId)) throw new CoreStorageError("authority");
      break;
    case "sqlite":
      if (current?.mode !== "maintenance" || current.importId !== next.importId) throw new CoreStorageError("authority");
      verifyCoreDatabase(join(dir, "core.sqlite"), next, "active"); break;
    default: throw new CoreStorageError("authority");
  }
  if (current === null) mkdirSync(dir, { mode: 0o700 });
  const temp = join(dir, `authority-${crypto.randomUUID()}.tmp`), fd = openSync(temp, "wx", 0o600);
  try { writeFileSync(fd, JSON.stringify(next) + "\n"); fsyncSync(fd); } finally { closeSync(fd); }
  renameSync(temp, join(dir, "authority.json")); syncPath(dir); syncPath(dataDir);
}
export function registerJsonAuthority(dataDir: string): void {
  if (resolveCoreAuthority(dataDir) === null) writeCoreAuthority(dataDir, { version: 1, mode: "json" }, null);
}
export function prepareCoreDatabase(path: string, input: CoreImport): CoreBinding {
  if (!uuid(input.importId)) throw new CoreStorageError("binding");
  manifest(input.manifestRaw);
  const binding = { importId: input.importId, manifestSha256: hash(input.manifestRaw) };
  if (!absent(path)) {
    const found = verifyCoreDatabase(path, binding, "prepared");
    if (!isDeepStrictEqual(found.journals, input.journals.toSorted((a, b) =>
      a.namespace.localeCompare(b.namespace) || a.accountId.localeCompare(b.accountId))) ||
      !isDeepStrictEqual(found.drafts, input.drafts.toSorted((a, b) => a.filename < b.filename ? -1 : a.filename > b.filename ? 1 : 0)))
      throw new CoreStorageError("rows");
    return binding;
  }
  privatePath(dirname(path), true);
  const fd = openSync(path, "wx", 0o600); closeSync(fd);
  using db = openDatabase(path, true);
  db.transaction(() => {
    for (const sql of CORE_SCHEMA) db.run(sql);
    db.query("INSERT INTO storage_meta VALUES (1,1,?,'prepared',?,?)").run(input.importId, binding.manifestSha256, input.manifestRaw);
    for (const row of input.journals) {
      if (!keyValid(row)) throw new CoreStorageError("rows");
      db.query("INSERT INTO journals VALUES (?,?,?)").run(row.namespace, row.accountId, row.raw);
    }
    for (const row of input.drafts) {
      if (!draftKey(row)) throw new CoreStorageError("rows");
      db.query("INSERT INTO drafts VALUES (?,?,?)").run(row.filename, row.id, row.raw);
    }
    snapshot(db, binding, "prepared");
  }).immediate();
  return binding;
}
export function activateCoreDatabase(dataDir: string, binding: CoreBinding): void {
  const current = authority(dataDir);
  if (current?.mode !== "maintenance" || current.importId !== binding.importId) throw new CoreStorageError("authority");
  {
    using db = openDatabase(join(dataDir, ".storage/core.sqlite"), true);
    db.transaction(() => {
      const phase = db.query<{ phase: "prepared" | "active" }, []>("SELECT phase FROM storage_meta WHERE id=1").get()?.phase;
      if (phase !== "prepared" && phase !== "active") throw new CoreStorageError("phase");
      snapshot(db, binding, phase);
      db.query("UPDATE storage_meta SET phase='active' WHERE id=1").run();
    }).immediate();
  }
  writeCoreAuthority(dataDir, { version: 1, mode: "sqlite", ...binding }, current);
}
function selected<T>(dataDir: string, writable: boolean, operation: (db: Database, state: CoreSnapshot) => T): T {
  const marker = authority(dataDir);
  if (marker?.mode !== "sqlite") throw new CoreStorageError("authority");
  using db = openDatabase(join(dataDir, ".storage/core.sqlite"), writable);
  const transaction = db.transaction(() => operation(db, snapshot(db, marker, "active")));
  return writable ? transaction.immediate() : transaction();
}
export function readCoreJournal(dataDir: string, key: CoreJournalKey): Uint8Array | null {
  return selected(dataDir, false, (_db, state) => {
    const row = state.journals.find(r => r.namespace === key.namespace && r.accountId === key.accountId);
    if (!row) throw new CoreStorageError("rows");
    return row.raw;
  });
}
export function readCoreDrafts(dataDir: string): readonly CoreDraft[] {
  return selected(dataDir, false, (_db, state) => state.drafts);
}
export function saveCoreJournal(dataDir: string, row: CoreJournal, validate: (current: Uint8Array | null) => undefined): void {
  selected(dataDir, true, (db, state) => {
    const current = state.journals.find(r => r.namespace === row.namespace && r.accountId === row.accountId);
    if (!current || !(row.raw instanceof Uint8Array)) throw new CoreStorageError("rows");
    validate(current.raw);
    db.query("UPDATE journals SET raw_json=? WHERE namespace=? AND account_id=?").run(row.raw, row.namespace, row.accountId);
  });
}
export function saveCoreDraft(dataDir: string, row: CoreDraft, validate: (current: Uint8Array | null) => undefined): void {
  selected(dataDir, true, (db, state) => {
    if (!draftKey(row) || !(row.raw instanceof Uint8Array)) throw new CoreStorageError("rows");
    const current = state.drafts.find(r => r.filename === row.filename);
    validate(current?.raw ?? null);
    if (current) db.query("UPDATE drafts SET raw_json=? WHERE filename=? AND id=?").run(row.raw, row.filename, row.id);
    else db.query("INSERT INTO drafts VALUES (?,?,?)").run(row.filename, row.id, row.raw);
  });
}
