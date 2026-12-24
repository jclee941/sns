import { unlinkSync } from "node:fs";
import { join } from "node:path";
import { createReciprocityStore, evaluateReciprocity } from "../../../src/engagement/reciprocity-journal";
import { createNormalPostStore } from "../../../src/content/normal-posts";
import { activateCoreDatabase, prepareCoreDatabase } from "../../../src/storage/core-storage";
import type { CoreJournal, CoreManifest } from "../../../src/storage/core-storage";
import { bytes, createCoreFixture, sha256 } from "./fixture";

export function createJournalFixture() {
  const f = createCoreFixture(false);
  unlinkSync(f.path);
  const journals: readonly CoreJournal[] = [...f.journals,
    { namespace: "app", accountId: "456", raw: null }, { namespace: "browser", accountId: "456", raw: null }];
  const manifest: CoreManifest = { version: 1, journals: journals.map(row => ({
    namespace: row.namespace, accountId: row.accountId, source: row.raw === null ? null : {
      filename: `reciprocity-${row.namespace === "browser" ? "browser-" : ""}${row.accountId}.json`,
      sha256: sha256(row.raw), byteLength: row.raw.byteLength,
    },
  })), drafts: f.drafts.map(row => ({ filename: row.filename, id: row.id, sha256: sha256(row.raw), byteLength: row.raw.byteLength })) };
  const binding = prepareCoreDatabase(f.path, { ...f.input, journals, manifestRaw: bytes(JSON.stringify(manifest)) });
  activateCoreDatabase(f.dataDir, binding);
  return { ...f, binding, journals };
}

export function driver(mode: "app" | "browser" | "normal" | "sql", dataDir: string, accountId = "123") {
  const queue: unknown[] = [], pending: ((message: unknown) => void)[] = [];
  const child = Bun.spawn([process.execPath, import.meta.path, mode, dataDir, accountId], {
    env: { ...process.env, SNS_ENV_PATH: undefined, SNS_DATA_DIR: undefined },
    stdin: "ignore", stdout: "pipe", stderr: "pipe",
    ipc(message) { const accept = pending.shift(); if (accept) accept(message); else queue.push(message); },
  });
  return { child, next(): Promise<unknown> {
    if (queue.length) return Promise.resolve(queue.shift());
    return new Promise(resolve => pending.push(resolve));
  }, async [Symbol.asyncDispose]() { child.kill("SIGKILL"); await child.exited; } };
}

if (import.meta.main) {
  const mode = process.argv[2], dataDir = process.argv[3], accountId = process.argv[4];
  if (!dataDir || !accountId || !process.send || !process.disconnect) throw new TypeError("isolated driver arguments and IPC required");
  const send = process.send.bind(process), disconnect = process.disconnect.bind(process);
  if (mode === "sql") {
    const { Database } = await import("bun:sqlite");
    const db = new Database(join(dataDir, ".storage/core.sqlite"), { create: false, readwrite: true, strict: true });
    db.run("BEGIN IMMEDIATE");
    process.on("message", message => {
      if (message !== "release") throw new TypeError("unexpected SQL driver command");
      db.run("ROLLBACK"); db.close(true); send({ event: "released" }); disconnect();
    });
    send({ event: "sql_locked" });
  } else {
    if (mode !== "app" && mode !== "browser" && mode !== "normal") throw new TypeError("unknown driver mode");
    const journal = createReciprocityStore(dataDir, accountId, { accountNamespace: mode === "browser" ? "browser" : "app" });
    const store = mode === "normal" ? createNormalPostStore(dataDir, accountId) : journal;
    const held = await store.lock();
    process.on("message", async message => {
      if (!held) throw new TypeError("driver does not hold account");
      if (message === "release") { await store.unlock(); send({ event: "released" }); disconnect(); return; }
      if (message !== "save" || mode === "normal") throw new TypeError("unexpected account driver command");
      const plan = evaluateReciprocity(await journal.read(), {
        accountId, source: "discovery", targetUsername: "driver_actor", postId: "999", now: 100, cap: null,
      });
      if (plan.status !== "planned") throw new TypeError("driver reservation expected");
      await journal.save(plan.journal, { cap: null });
      send({ event: "saved" });
    });
    send({ event: "account", held });
    if (!held) disconnect();
  }
}
