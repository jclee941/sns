import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { chmodSync, copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { activateCoreDatabase, CoreStorageError, prepareCoreDatabase, readCoreDrafts, readCoreJournal, registerJsonAuthority,
  resolveCoreAuthority, saveCoreDraft, saveCoreJournal, verifyCoreDatabase, writeCoreAuthority } from "../../../src/storage/core-storage";
import { bytes, createCoreFixture, sha256 } from "./fixture";

function driver(mode: "hold" | "crash" | "full", path: string) {
  const pending: ((message: unknown) => void)[] = [], messages: unknown[] = [];
  const process = Bun.spawn([globalThis.process.execPath, join(import.meta.dir, "fixture.ts"), mode, path], {
    env: { ...globalThis.process.env, SNS_ENV_PATH: undefined, SNS_DATA_DIR: undefined },
    stdin: "ignore", stdout: "pipe", stderr: "pipe",
    ipc(message) {
      const consume = pending.shift();
      if (consume) consume(message); else messages.push(message);
    },
  });
  return { process, next(): Promise<unknown> {
    if (messages.length) return Promise.resolve(messages.shift());
    return new Promise(resolve => pending.push(resolve));
  } };
}
const noValidation = (): undefined => undefined;

test("disk import reopens exact raw BLOB bytes and explicit absent journal with private DELETE/EXTRA storage", () => {
  using f = createCoreFixture();
  expect(resolveCoreAuthority(f.dataDir)).toEqual({ version: 1, mode: "sqlite", ...f.binding });
  expect(readCoreDrafts(f.dataDir)).toEqual(f.drafts);
  expect(readCoreJournal(f.dataDir, { namespace: "app", accountId: "123" })).toEqual(f.journals[0]?.raw);
  expect(readCoreJournal(f.dataDir, { namespace: "browser", accountId: "123" })).toBeNull();
  expect(lstatSync(f.directory).mode & 0o777).toBe(0o700);
  expect(lstatSync(f.path).mode & 0o777).toBe(0o600);
  expect(lstatSync(join(f.directory, "authority.json")).mode & 0o777).toBe(0o600);
  using db = new Database(f.path, { create: false, readonly: true, strict: true });
  expect(db.query("PRAGMA journal_mode").values()).toEqual([["delete"]]);
  expect(db.query("PRAGMA integrity_check").values()).toEqual([["ok"]]);
  expect(db.query("SELECT name FROM sqlite_schema WHERE type='table' ORDER BY name").values())
    .toEqual([["drafts"], ["journals"], ["storage_meta"]]);
});

test("active SQL mutations retain historical JSON and untouched BLOBs while permitting new drafts", () => {
  using f = createCoreFixture();
  const before = readFileSync(join(f.dataDir, "drafts/draft-a.json"));
  saveCoreDraft(f.dataDir, { filename: "new-c.json", id: "new-c", raw: bytes('{"id":"new-c"}\n') }, current => { expect(current).toBeNull(); });
  saveCoreJournal(f.dataDir, { namespace: "browser", accountId: "123", raw: bytes('{"saved":true}\n') },
    current => { expect(current).toBeNull(); });
  expect(readCoreDrafts(f.dataDir).map(r => r.filename)).toEqual(["draft-a.json", "legacy-b.json", "new-c.json"]);
  expect(readCoreDrafts(f.dataDir)[0]?.raw).toEqual(before);
  expect(readFileSync(join(f.dataDir, "drafts/draft-a.json"))).toEqual(before);
  writeFileSync(join(f.dataDir, "drafts/draft-a.json"), "stale historical JSON");
  expect(readCoreDrafts(f.dataDir)[0]?.raw).toEqual(before);
  expect(readCoreJournal(f.dataDir, { namespace: "browser", accountId: "123" })).toEqual(bytes('{"saved":true}\n'));
});

test("synchronous domain errors escape and roll back the immediate transaction without replacing bytes", () => {
  using f = createCoreFixture();
  const before = sha256(readFileSync(f.path)), failure = new RangeError("domain conflict");
  expect(() => saveCoreDraft(f.dataDir, { filename: "draft-a.json", id: "draft-a", raw: bytes("{}") }, () => { throw failure; })).toThrow(failure);
  expect(sha256(readFileSync(f.path))).toBe(before);
  expect(readCoreDrafts(f.dataDir)).toEqual(f.drafts);
});

test("prepared import is byte-checked, idempotent, and unavailable until the matching activation", () => {
  using f = createCoreFixture(false);
  expect(prepareCoreDatabase(f.path, f.input)).toEqual(f.binding);
  expect(verifyCoreDatabase(f.path, f.binding, "prepared").drafts).toEqual(f.drafts);
  expect(() => readCoreDrafts(f.dataDir)).toThrow(CoreStorageError);
  expect(() => activateCoreDatabase(f.dataDir, { ...f.binding, importId: crypto.randomUUID() })).toThrow(CoreStorageError);
  activateCoreDatabase(f.dataDir, f.binding);
  expect(readCoreDrafts(f.dataDir)).toEqual(f.drafts);
});

test("prepared idempotency refuses changed input bytes and initial import rolls back a wrong source hash", () => {
  using f = createCoreFixture(false);
  const changed = { ...f.input, drafts: f.input.drafts.map(row => ({ ...row, raw: bytes('{"changed":true}') })) };
  expect(() => prepareCoreDatabase(f.path, changed)).toThrow(CoreStorageError);
  const fresh = join(f.directory, "rejected.sqlite");
  expect(() => prepareCoreDatabase(fresh, changed)).toThrow(CoreStorageError);
  { using db = new Database(fresh, { readonly: true, create: false });
    expect(db.query("SELECT name FROM sqlite_schema").values()).toEqual([]); }
  expect(verifyCoreDatabase(f.path, f.binding, "prepared").drafts).toEqual(f.drafts);
});

test("never-registered JSON roots remain distinct from incomplete registered roots", () => {
  const root = mkdtempSync(join(tmpdir(), "sns-sqlite-authority-"));
  try {
    expect(resolveCoreAuthority(root)).toBeNull();
    mkdirSync(join(root, ".storage"), { mode: 0o700 });
    expect(() => resolveCoreAuthority(root)).toThrow();
    expect(() => registerJsonAuthority(root)).toThrow();
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test.each(["missing-marker", "invalid-marker", "missing-db", "wide-db-mode", "db-symlink", "marker-symlink", "storage-symlink"] as const)(
  "registered authority refuses %s without reading historical JSON", kind => {
    using f = createCoreFixture();
    const marker = join(f.directory, "authority.json");
    switch (kind) {
      case "missing-marker": unlinkSync(marker); break;
      case "invalid-marker": writeFileSync(marker, '{"version":4,"mode":"sqlite"}'); break;
      case "missing-db": unlinkSync(f.path); break;
      case "wide-db-mode": chmodSync(f.path, 0o644); break;
      case "db-symlink": renameSync(f.path, f.path + ".original"); symlinkSync(f.path + ".original", f.path); break;
      case "marker-symlink": renameSync(marker, marker + ".original"); symlinkSync(marker + ".original", marker); break;
      case "storage-symlink": renameSync(f.directory, f.directory + ".original"); symlinkSync(f.directory + ".original", f.directory); break;
      default: kind satisfies never;
    }
    expect(() => resolveCoreAuthority(f.dataDir)).toThrow();
    expect(() => readCoreDrafts(f.dataDir)).toThrow();
    expect(existsSync(f.path)).toBe(kind !== "missing-db");
  });

test.each([
  "DELETE FROM journals WHERE namespace='browser'",
  "UPDATE journals SET raw_json=NULL WHERE namespace='app'",
  "DELETE FROM drafts WHERE filename='draft-a.json'",
  "INSERT INTO journals VALUES ('app','999',NULL)",
  "CREATE TABLE foreign_table(id INTEGER)",
  "CREATE TRIGGER foreign_trigger AFTER UPDATE ON drafts BEGIN SELECT 1; END",
  "UPDATE storage_meta SET import_id='foreign'",
  "UPDATE storage_meta SET manifest_json=x'7b7d'",
  "PRAGMA ignore_check_constraints=ON; UPDATE storage_meta SET version=2",
] as const)("active bindings reject corrupted schema, metadata or expected rows: %s", sql => {
  using f = createCoreFixture();
  { using db = new Database(f.path, { create: false, readwrite: true }); db.run(sql); }
  expect(() => readCoreDrafts(f.dataDir)).toThrow(CoreStorageError);
});

test("json registration refuses prepared artifacts and active authority cannot revert to JSON", () => {
  using f = createCoreFixture();
  expect(() => writeCoreAuthority(f.dataDir, { version: 1, mode: "json" }, { version: 1, mode: "sqlite", ...f.binding })).toThrow(CoreStorageError);
  writeFileSync(join(f.directory, "authority.json"), '{"version":1,"mode":"json"}\n');
  expect(() => resolveCoreAuthority(f.dataDir)).toThrow(CoreStorageError);
});

test("unregistered journal identities cannot create SQL rows", () => {
  using f = createCoreFixture();
  expect(() => readCoreJournal(f.dataDir, { namespace: "browser", accountId: "456" })).toThrow(CoreStorageError);
  expect(() => saveCoreJournal(f.dataDir, { namespace: "browser", accountId: "456", raw: bytes("{}") }, noValidation)).toThrow(CoreStorageError);
  expect(verifyCoreDatabase(f.path, f.binding, "active").journals).toEqual(f.journals);
});

test("read-only operations never create a missing database or accept foreign WAL mode", () => {
  using f = createCoreFixture();
  { using db = new Database(f.path, { create: false, readwrite: true }); expect(db.query("PRAGMA journal_mode=WAL").values()).toEqual([["wal"]]); }
  expect(() => readCoreDrafts(f.dataDir)).toThrow(CoreStorageError);
  expect(() => saveCoreDraft(f.dataDir, { filename: "new.json", id: "new", raw: bytes("{}") }, noValidation)).toThrow(CoreStorageError);
});

test("read-only connections reject writes and preserve the exact on-disk database", () => {
  using f = createCoreFixture();
  const before = sha256(readFileSync(f.path));
  { using db = new Database(f.path, { readonly: true, create: false }); expect(() => db.run("DELETE FROM drafts")).toThrow("readonly"); }
  expect(readCoreDrafts(f.dataDir)).toEqual(f.drafts);
  expect(sha256(readFileSync(f.path))).toBe(before);
});

test("another process holds IMMEDIATE ownership and SQL contention ends at the bounded busy timeout", async () => {
  using f = createCoreFixture();
  const child = driver("hold", f.path);
  try {
    expect(await child.next()).toEqual({ event: "locked" });
    const started = performance.now();
    expect(() => saveCoreDraft(f.dataDir, { filename: "new.json", id: "new", raw: bytes("{}") }, noValidation)).toThrow("locked");
    expect(performance.now() - started).toBeGreaterThanOrEqual(900);
    expect(performance.now() - started).toBeLessThan(2500);
    expect(readCoreDrafts(f.dataDir)).toEqual(f.drafts);
    child.process.send("release");
    expect(await child.next()).toEqual({ event: "released" });
    expect(await child.process.exited).toBe(0);
  } finally { child.process.kill(); await child.process.exited; }
});

test("SQLITE_FULL on a real disk transaction rolls back to byte-identical durable records", async () => {
  using f = createCoreFixture();
  const child = driver("full", f.path);
  try {
    const outcome = await child.next();
    expect(outcome).toEqual({ event: "full", code: "SQLITE_FULL", before: sha256(readFileSync(f.path)), after: sha256(readFileSync(f.path)) });
    expect(await child.process.exited).toBe(0);
    expect(readCoreDrafts(f.dataDir)).toEqual(f.drafts);
  } finally { child.process.kill(); await child.process.exited; }
});

test("readonly hot-journal reads fail closed and admitted SQLite recovery restores the original disk bytes", async () => {
  using f = createCoreFixture();
  const child = driver("crash", f.path);
  try {
    expect(await child.next()).toEqual({ event: "dirty" });
    child.process.kill("SIGKILL"); await child.process.exited;
    expect(existsSync(f.path + "-journal")).toBe(true);
    const journalHash = sha256(readFileSync(f.path + "-journal"));
    expect(() => readCoreDrafts(f.dataDir)).toThrow("readonly");
    expect(sha256(readFileSync(f.path + "-journal"))).toBe(journalHash);
    const original = f.drafts[0];
    if (!original) throw new TypeError("fixture requires its original draft");
    saveCoreDraft(f.dataDir, original, current => { expect(current).toEqual(original.raw); });
    expect(readCoreDrafts(f.dataDir)).toEqual(f.drafts);
    expect(existsSync(f.path + "-journal")).toBe(false);
  } finally { child.process.kill(); await child.process.exited; }
});

test("a closed disk backup restores in an isolated private directory with the same binding and raw bytes", () => {
  using f = createCoreFixture();
  const restored = join(f.dataDir, "backup-proof"); mkdirSync(restored, { mode: 0o700 });
  const path = join(restored, "restored.sqlite");
  copyFileSync(f.path, path); chmodSync(path, 0o600);
  expect(verifyCoreDatabase(path, f.binding, "active").drafts).toEqual(f.drafts);
  expect(sha256(readFileSync(path))).toBe(sha256(readFileSync(f.path)));
});
