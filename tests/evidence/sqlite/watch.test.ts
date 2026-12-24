import { expect, test } from "bun:test";
import { readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createNormalPostStore } from "../../../src/content/normal-posts";
import { approvalQueue, dispatchApproved } from "../../../src/review/approved-dispatch";
import { dispatchArgv } from "../../../src/review/approved-dispatch-cli";
import { resolveReviewRuntime } from "../../../src/review/review-publish";
import { readCoreDrafts } from "../../../src/storage/core-storage";
import { ACCOUNT, createApprovalFixture, NOW, record } from "./watch-process";
import { driver as accountDriver } from "./process";

async function start(f: ReturnType<typeof createApprovalFixture>) {
  const events: Record<string, unknown>[] = [];
  const waiting: { matches(event: Record<string, unknown>): boolean; resolve(event: Record<string, unknown>): void; reject(error: Error): void }[] = [];
  let sequence = 0;
  const child = Bun.spawn([process.execPath, join(import.meta.dir, "watch-process.ts"), "worker", f.root], {
    env: { ...process.env, SNS_ENV_PATH: join(f.root, "runtime.env"), SNS_DATA_DIR: f.dataDir },
    stdin: "ignore", stdout: "pipe", stderr: "pipe",
    ipc(message) {
      if (!record(message)) throw new Error("invalid driver event");
      events.push(message);
      for (const entry of [...waiting]) if (entry.matches(message)) {
        waiting.splice(waiting.indexOf(entry), 1); entry.resolve(message);
      }
    },
    onExit(_child, code) {
      for (const entry of waiting.splice(0)) entry.reject(new Error(`watch driver exited ${code}`));
    },
  });
  const output = Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text()]);
  function wait(event: string, token?: number) {
    const matches = (value: Record<string, unknown>) => value.event === event && (token === undefined || value.token === token);
    const previous = events.find(matches);
    if (previous) return Promise.resolve(previous);
    const pending = Promise.withResolvers<Record<string, unknown>>();
    waiting.push({ matches, resolve: pending.resolve, reject: pending.reject });
    return pending.promise;
  }
  function command(command: string, fields: Record<string, unknown> = {}) {
    const token = ++sequence;
    child.send({ command, token, ...fields });
    return token;
  }
  async function observe(directory: string, filename: string, settle = true) {
    const token = command("observe", { directory, filename, settle });
    await wait("armed", token);
    return { observed: () => wait("observed", token) };
  }
  async function stop() {
    const token = command("stop");
    await wait("stopped", token);
    expect(await child.exited).toBe(0);
    expect(await output).toEqual(["", ""]);
  }
  try { await wait("ready"); }
  catch (error) { child.kill("SIGKILL"); await child.exited; throw error; }
  return { events, child, wait, command, observe, stop,
    async [Symbol.asyncDispose]() {
      if (child.exitCode === null) {
        command("release");
        if (!events.some(event => event.event === "stopping")) command("stop");
        try { expect(await child.exited).toBe(0); expect(await output).toEqual(["", ""]); }
        finally { if (child.exitCode === null) { child.kill("SIGKILL"); await child.exited; } }
      }
      expect(await output).toEqual(["", ""]);
    },
  };
}

/** Registered-before-write filesystem barrier. The archived source bytes remain unchanged. */
function hint(path: string) {
  const temporary = `${path}.${crypto.randomUUID()}.tmp`;
  writeFileSync(temporary, readFileSync(path), { mode: 0o600 });
  renameSync(temporary, path);
}

test("SQLite approval saved while locked spawns nothing; only the same account unlock wakes the exact child", async () => {
  using f = createApprovalFixture();
  const older = await f.candidate("unselected"), selected = await f.candidate("selected"), archive = f.migrate();
  await using driver = await start(f);
  expect(driver.events.filter(event => event.event === "spawn")).toEqual([]);
  expect(await f.store.lock()).toBe(true);
  try {
    expect(await f.decide(selected, {}, true)).toMatchObject({ status: "approved", duplicate: false });
    expect(readCoreDrafts(f.dataDir).find(row => row.id === selected.id)?.raw).not.toEqual(
      archive.find(row => row.filename === `${selected.id}.json`)?.raw);
    const observed = await driver.observe(join(f.dataDir, "drafts"), `${selected.id}.json`);
    hint(join(f.dataDir, "drafts", `${selected.id}.json`));
    expect(await observed.observed()).toMatchObject({ count: 0, running: 0, accountLocked: true });
    const other = createNormalPostStore(f.dataDir, "999");
    expect(await other.lock()).toBe(true);
    const unrelated = await driver.observe(f.dataDir, "reciprocity-999.json.lock");
    await other.unlock();
    expect(await unrelated.observed()).toMatchObject({ count: 0, running: 0, accountLocked: true });
  } finally { await f.store.unlock(); }
  expect(await driver.wait("entered")).toMatchObject({ draftId: selected.id });
  const spawn = await driver.wait("spawn");
  expect(spawn.argv).toEqual(dispatchArgv(f.ports.paths.eunji.lockPath, selected.id));
  driver.command("release");
  expect(await driver.wait("outcome")).toMatchObject({ draftId: selected.id, result: { outcome: { status: "published" } } });
  const token = driver.command("idle");
  expect(await driver.wait("idle", token)).toMatchObject({ count: 1, running: 0, maximum: 1 });
  expect((await f.store.read()).drafts.find(draft => draft.id === older.id)?.ownerReview?.approval).toBeUndefined();
  for (const row of archive) expect(readFileSync(join(f.dataDir, "drafts", row.filename))).toEqual(row.raw);
  await driver.stop();
});

test("startup recovers migrated exact approval and coalesces real draft events to one owned child", async () => {
  using f = createApprovalFixture();
  await f.candidate("older-unapproved");
  const selected = await f.candidate("startup");
  await f.decide(selected);
  const archive = f.migrate();
  await using driver = await start(f);
  expect(await driver.wait("entered")).toMatchObject({ draftId: selected.id });
  for (let index = 0; index < 3; index++) {
    const observed = await driver.observe(join(f.dataDir, "drafts"), `${selected.id}.json`, false);
    hint(join(f.dataDir, "drafts", `${selected.id}.json`));
    expect(await observed.observed()).toMatchObject({ count: 1, running: 1, maximum: 1 });
  }
  driver.command("release");
  expect(await driver.wait("outcome")).toMatchObject({ result: { outcome: { status: "published" } } });
  const token = driver.command("idle");
  expect(await driver.wait("idle", token)).toMatchObject({ count: 1, running: 0, maximum: 1 });
  await driver.stop();
  await using recovered = await start(f);
  const idle = recovered.command("idle");
  expect(await recovered.wait("idle", idle)).toMatchObject({ count: 0, running: 0 });
  for (const row of archive) expect(readFileSync(join(f.dataDir, "drafts", row.filename))).toEqual(row.raw);
  await recovered.stop();
});

test("a dead account lock blocks startup; recovery and release wake only the exact approved draft", async () => {
  using f = createApprovalFixture();
  const unapproved = await f.candidate("unapproved"), selected = await f.candidate("approved");
  await f.decide(selected); f.migrate();
  await using old = accountDriver("normal", f.dataDir, ACCOUNT.id);
  expect(await old.next()).toEqual({ event: "account", held: true });
  old.child.kill("SIGKILL"); expect(await old.child.exited).toBe(137);
  await using watcher = await start(f);
  const idle = watcher.command("idle");
  expect(await watcher.wait("idle", idle)).toMatchObject({ count: 0, running: 0 });
  expect(await f.store.lock()).toBe(true);
  await f.store.unlock();
  expect(await watcher.wait("entered")).toMatchObject({ draftId: selected.id });
  watcher.command("release");
  expect(await watcher.wait("outcome")).toMatchObject({ draftId: selected.id, result: { outcome: { status: "published" } } });
  expect((await f.store.read()).drafts.find(draft => draft.id === unapproved.id)?.ownerReview?.approval).toBeUndefined();
  await watcher.stop();
});

test("graceful stop closes admission and drains the sole child while leaving the next SQLite approval queued", async () => {
  using f = createApprovalFixture();
  const first = await f.candidate("running"), second = await f.candidate("next");
  await f.decide(first); await f.decide(second); f.migrate();
  await using driver = await start(f);
  expect(await driver.wait("entered")).toMatchObject({ draftId: first.id });
  const token = driver.command("stop");
  expect(await driver.wait("stopping", token)).toMatchObject({ running: 1 });
  const inspect = driver.command("inspect");
  expect(await driver.wait("snapshot", inspect)).toMatchObject({ count: 1, running: 1, stopped: false });
  driver.command("release");
  expect(await driver.wait("stopped", token)).toMatchObject({ count: 1, running: 0, maximum: 1 });
  expect(await driver.child.exited).toBe(0);
  expect((await approvalQueue(await resolveReviewRuntime(f.ports), NOW)).pending).toEqual([second.id]);
  expect((await f.store.read()).drafts.find(draft => draft.id === second.id)?.mainAttemptedAt).toBeUndefined();
});

test("saved SQLite provider wait uses its exact deterministic deadline and shutdown cancels admission", async () => {
  using f = createApprovalFixture();
  const selected = await f.candidate("deadline");
  await f.decide(selected); f.migrate();
  const runtimePath = join(f.root, "runtime.env"), retryAt = NOW + 60_000;
  writeFileSync(runtimePath, readFileSync(runtimePath, "utf8").replace("SNS_WEB_RETRY_AT=0", `SNS_WEB_RETRY_AT=${retryAt}`));
  expect((await dispatchApproved(selected.id, f.ports)).outcome).toEqual({ status: "wait", retryAt });
  await using driver = await start(f);
  const stored = (await f.store.read()).drafts[0];
  expect(await driver.wait("deadline")).toMatchObject({ selection: { draftId: selected.id,
    approvalHash: stored?.ownerReview?.approval?.approvalHash, retryAt } });
  expect(driver.events.filter(event => event.event === "spawn")).toEqual([]);
  driver.command("fire", { draftId: selected.id, now: retryAt });
  expect(await driver.wait("entered")).toMatchObject({ draftId: selected.id });
  driver.command("release");
  expect(await driver.wait("outcome")).toMatchObject({ result: { outcome: { status: "published" } } });
  const token = driver.command("idle");
  expect(await driver.wait("idle", token)).toMatchObject({ count: 1, running: 0, maximum: 1 });
  await driver.stop();
  expect((await f.store.read()).drafts[0]?.status).toBe("published");
});

test("stopping a saved wait cancels the registered deadline and leaves its exact SQLite candidate pristine", async () => {
  using f = createApprovalFixture();
  const selected = await f.candidate("cancelled");
  await f.decide(selected); f.migrate();
  const path = join(f.root, "runtime.env"), retryAt = NOW + 60_000;
  writeFileSync(path, readFileSync(path, "utf8").replace("SNS_WEB_RETRY_AT=0", `SNS_WEB_RETRY_AT=${retryAt}`));
  expect((await dispatchApproved(selected.id, f.ports)).outcome.status).toBe("wait");
  await using driver = await start(f);
  await driver.wait("deadline");
  await driver.stop();
  expect(await driver.wait("cancelled")).toMatchObject({ draftId: selected.id });
  expect(driver.events.filter(event => event.event === "spawn")).toEqual([]);
  expect((await f.store.read()).drafts[0]?.mainAttemptedAt).toBeUndefined();
});
