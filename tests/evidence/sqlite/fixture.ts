import { Database } from "bun:sqlite";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { activateCoreDatabase, prepareCoreDatabase, registerJsonAuthority, writeCoreAuthority } from "../../../src/storage/core-storage";
import type { CoreAuthority, CoreDraft, CoreJournal, CoreManifest } from "../../../src/storage/core-storage";

export const bytes = (text: string): Uint8Array => new TextEncoder().encode(text);
export const sha256 = (raw: Uint8Array): string => new Bun.CryptoHasher("sha256").update(raw).digest("hex");
export function createCoreFixture(active = true) {
  const dataDir = mkdtempSync(join(tmpdir(), "sns-sqlite-"));
  chmodSync(dataDir, 0o700);
  const importId = crypto.randomUUID(), directory = join(dataDir, ".storage"), path = join(directory, "core.sqlite");
  const journals: readonly CoreJournal[] = [
    { namespace: "app", accountId: "123", raw: bytes('{\n "version":1, "accountId":"123", "updatedAt":0, "entries":[]\n}\n') },
    { namespace: "browser", accountId: "123", raw: null },
  ];
  const drafts: readonly CoreDraft[] = [
    { filename: "draft-a.json", id: "draft-a", raw: bytes('{"id":"draft-a", "kind":"normal", "createdAt":"2026-11-01T00:00:00.000Z", "topic":"fixture", "topicTag":"fixture", "main":"retained bytes", "reply":"", "links":[], "images":[], "status":"draft"}\n') },
    { filename: "legacy-b.json", id: "legacy-b", raw: bytes('{\n"id":"legacy-b","createdAt":"2026-11-01T00:00:00.000Z","topic":"fixture","topicTag":"fixture","main":"ad or legacy","reply":"","links":[],"images":[],"status":"published","mainId":"987"\n}\n') },
  ];
  const manifest: CoreManifest = {
    version: 1,
    journals: journals.map(row => ({ namespace: row.namespace, accountId: row.accountId, source: row.raw === null ? null : {
      filename: `reciprocity-${row.namespace === "browser" ? "browser-" : ""}${row.accountId}.json`,
      byteLength: row.raw.byteLength, sha256: sha256(row.raw),
    } })),
    drafts: drafts.map(row => ({ filename: row.filename, id: row.id, byteLength: row.raw.byteLength, sha256: sha256(row.raw) })),
  };
  mkdirSync(join(dataDir, "drafts"), { mode: 0o700 });
  for (const row of journals) if (row.raw !== null) writeFileSync(join(dataDir,
    `reciprocity-${row.namespace === "browser" ? "browser-" : ""}${row.accountId}.json`), row.raw, { mode: 0o600 });
  for (const row of drafts) writeFileSync(join(dataDir, "drafts", row.filename), row.raw, { mode: 0o600 });
  registerJsonAuthority(dataDir);
  const maintenance: CoreAuthority = { version: 1, mode: "maintenance", previous: "json", importId };
  writeCoreAuthority(dataDir, maintenance, { version: 1, mode: "json" });
  const manifestRaw = bytes(JSON.stringify(manifest, null, 2) + "\n");
  const input = { importId, manifestRaw, journals, drafts }, binding = prepareCoreDatabase(path, input);
  if (active) activateCoreDatabase(dataDir, binding);
  return { dataDir, directory, path, input, binding, maintenance, journals, drafts,
    [Symbol.dispose]() { rmSync(dataDir, { recursive: true, force: true }); },
  };
}

// This child driver uses IPC barriers; a held SQL transaction never waits on a timer.
if (import.meta.main) {
  const mode = process.argv[2], path = process.argv[3];
  if (!path) throw new TypeError("fixture database path required");
  if (!process.send || !process.disconnect) throw new TypeError("fixture requires IPC");
  const send = process.send.bind(process), disconnect = process.disconnect.bind(process);
  const db = new Database(path, { create: false, readwrite: true, strict: true });
  db.run("PRAGMA synchronous=EXTRA; PRAGMA busy_timeout=1000");
  if (mode === "hold") {
    db.run("BEGIN IMMEDIATE");
    process.on("message", message => {
      if (message !== "release") throw new TypeError("unexpected fixture IPC");
      db.run("ROLLBACK"); db.close(true); send({ event: "released" }); disconnect();
    });
    send({ event: "locked" });
  } else if (mode === "crash") {
    db.run("PRAGMA cache_size=1; BEGIN IMMEDIATE");
    db.query("UPDATE drafts SET raw_json=randomblob(?) WHERE filename=?").run(4 * 1024 * 1024, "draft-a.json");
    send({ event: "dirty" });
    process.on("message", () => { throw new TypeError("crash fixture must be killed"); });
  } else if (mode === "full") {
    const before = sha256(readFileSync(path));
    const pages = db.query<{ page_count: number }, []>("PRAGMA page_count").get();
    if (!pages) throw new TypeError("missing disk page count");
    db.run(`PRAGMA max_page_count=${pages.page_count}`);
    let code: unknown;
    try {
      db.transaction(() => db.query("UPDATE drafts SET raw_json=randomblob(?) WHERE filename=?")
        .run(4 * 1024 * 1024, "draft-a.json")).immediate();
    } catch (e) {
      if (!(e instanceof Error) || !("code" in e)) throw e;
      code = e.code;
    }
    db.close(true);
    send({ event: "full", code, before, after: sha256(readFileSync(path)) });
    disconnect();
  } else { db.close(true); throw new TypeError("unexpected fixture mode"); }
}
