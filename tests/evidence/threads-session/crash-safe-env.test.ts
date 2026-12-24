import { afterEach, beforeEach, expect, test } from "bun:test";
import { lstat, mkdir, readFile, readdir, stat, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { applyEnvUpdates, EnvStateError, parseEnv, replaceEnvFile, upsertEnv } from "../../../src/config/env";
import { acquireFileLock, validateLockFd } from "../../../src/config/file-lock";
import { providerHolds, webHoldUpdates } from "../../../src/engagement/provider-holds";
import { createTempDir, removeTempDir } from "../shared/temp-dir";

let root: string, path: string;
const baseline = "# exact fixture bytes\nTHREADS_ACCESS_TOKEN=fixture-old\nUNRELATED=keep$&\n" +
  "SNS_ENGAGEMENT_RETRY_AT=9000\nSNS_WEB_RETRY_AT=4000\nSNS_GRAPH_RETRY_AT=12000\n" +
  "SNS_WRITES_PAUSED_REASON=fixture-pause\nSNS_EXCHANGE_PARALLEL_ENABLED=false\n";
const envModule = JSON.stringify(resolve(import.meta.dir, "../../../src/config/env.ts"));
const lockModule = JSON.stringify(resolve(import.meta.dir, "../../../src/config/file-lock.ts"));
const prelude = `
  import { upsertEnv, replaceEnvFile } from ${envModule};
  import { validateLockFd } from ${lockModule};
  import { rename } from "node:fs/promises";
  const messages = [];
  let receiver;
  process.on("message", message => {
    if (receiver) { const deliver = receiver; receiver = undefined; deliver(message); }
    else messages.push(message);
  });
  const receive = () => messages.length ? Promise.resolve(messages.shift()) :
    new Promise(resolve => { receiver = resolve; });
  const send = message => process.send(message);
  send({ event: "ready" });
`;
const writer = prelude + `
  const command = await receive();
  try {
    await upsertEnv(async fresh => {
      send({ event: "acquired", fresh });
      if (command.hold) await receive();
      return { [command.key]: command.value };
    }, command.path);
    send({ event: "done" });
  } catch (error) { send({ event: "failed", reason: error.reason ?? error.message }); }
  process.exit(0);
`;
const replacement = prelude + `
  const command = await receive();
  await replaceEnvFile(command.path, command.text, {
    expectedText: command.expectedText,
    move: async (from, to) => {
      if (command.phase === "before") { send({ event: "before" }); await receive(); }
      await rename(from, to);
      send({ event: "after" });
      await receive();
    },
  });
  process.exit(0);
`;
const inheritor = prelude + `
  const command = await receive();
  await validateLockFd(3, command.path, false);
  send({ event: "inherited" });
  await receive();
  process.exit(0);
`;

type Message = { event: string; reason?: string; fresh?: Record<string, string> };
function child(source: string, fd?: number) {
  const queued: Message[] = [];
  let waiter: ReturnType<typeof Promise.withResolvers<Message>> | undefined;
  let ended = false;
  const proc = Bun.spawn([process.execPath, "--no-env-file", "-e", source], {
    env: process.env,
    stdio: fd === undefined ? ["ignore", "ignore", "pipe"] : ["ignore", "ignore", "pipe", fd],
    ipc(message) {
      if (waiter) { const pending = waiter; waiter = undefined; pending.resolve(message as Message); }
      else queued.push(message as Message);
    },
    onExit(_proc, code, signal, error) {
      ended = true;
      waiter?.reject(error ?? new Error(`Child exited before IPC: ${code}/${signal}`));
      waiter = undefined;
    },
  });
  const next = async (): Promise<Message> => {
    if (queued.length) return queued.shift()!;
    if (ended) throw new Error(`Child already exited: ${await new Response(proc.stderr).text()}`);
    waiter = Promise.withResolvers<Message>();
    return waiter.promise;
  };
  const handle = { proc, next };
  children.push(proc);
  return handle;
}
const children: Bun.Subprocess[] = [];
beforeEach(async () => {
  root = await createTempDir("crash-safe-env-");
  path = join(root, "runtime.env");
  await writeFile(path, baseline, { mode: 0o600 });
});
afterEach(async () => {
  for (const proc of children.splice(0)) {
    if (proc.exitCode === null) proc.kill("SIGKILL");
    await proc.exited;
  }
  await removeTempDir(root);
});

test("simultaneous processes exclude a writer, then reacquire the same inode with a fresh read", async () => {
  const workers = [child(writer), child(writer)];
  expect(await Promise.all(workers.map(worker => worker.next()))).toEqual([{ event: "ready" }, { event: "ready" }]);
  workers.forEach((worker, index) => worker.proc.send({ path, key: `WRITER_${index}`, value: String(index), hold: true }));
  const results = await Promise.all(workers.map(worker => worker.next()));
  expect(results.map(result => result.event).sort()).toEqual(["acquired", "failed"]);
  const winnerIndex = results.findIndex(result => result.event === "acquired"), loserIndex = 1 - winnerIndex;
  expect(results[loserIndex]?.reason).toBe("busy");
  expect(await readFile(path, "utf8")).toBe(baseline);
  const inode = (await stat(path + ".flock")).ino;
  workers[winnerIndex]!.proc.send({ release: true });
  expect(await workers[winnerIndex]!.next()).toEqual({ event: "done" });
  expect(await Promise.all(workers.map(worker => worker.proc.exited))).toEqual([0, 0]);
  const next = child(writer);
  expect(await next.next()).toEqual({ event: "ready" });
  next.proc.send({ path, key: `WRITER_${loserIndex}`, value: String(loserIndex) });
  const fresh = await next.next();
  expect(fresh.event).toBe("acquired");
  expect(fresh.fresh?.[`WRITER_${winnerIndex}`]).toBe(String(winnerIndex));
  expect(await next.next()).toEqual({ event: "done" });
  expect(await next.proc.exited).toBe(0);
  expect(parseEnv(await readFile(path, "utf8"))).toMatchObject({ WRITER_0: "0", WRITER_1: "1" });
  expect((await stat(path + ".flock")).ino).toBe(inode);
  expect((await stat(path + ".flock")).mode & 0o777).toBe(0o600);
  expect((await readdir(root)).sort()).toEqual(["runtime.env", "runtime.env.flock"]);
});

test("SIGKILL after acquisition releases the real mutex without changing bytes or leaving a fence", async () => {
  const holder = child(writer);
  await holder.next();
  holder.proc.send({ path, key: "NEVER_WRITTEN", value: "yes", hold: true });
  expect((await holder.next()).event).toBe("acquired");
  const inode = (await stat(path + ".flock")).ino;
  holder.proc.kill("SIGKILL");
  expect(await holder.proc.exited).toBe(137);
  expect(await readFile(path, "utf8")).toBe(baseline);
  await upsertEnv({ THREADS_ACCESS_TOKEN: "fixture-refreshed", SNS_GRAPH_RETRY_AT: "5000" }, path);
  const after = parseEnv(await readFile(path, "utf8"));
  expect(after).toMatchObject({ THREADS_ACCESS_TOKEN: "fixture-refreshed", SNS_GRAPH_RETRY_AT: "12000",
    SNS_WRITES_PAUSED_REASON: "fixture-pause", UNRELATED: "keep$&" });
  expect(after.NEVER_WRITTEN).toBeUndefined();
  expect((await stat(path + ".flock")).ino).toBe(inode);
  expect((await stat(path)).mode & 0o777).toBe(0o600);
  expect((await readdir(root)).sort()).toEqual(["runtime.env", "runtime.env.flock"]);
});

test.each(["before", "after"] as const)("SIGKILL %s atomic rename leaves complete bytes and permits real reacquisition", async phase => {
  const holder = child(replacement);
  await holder.next();
  const next = baseline.replace("fixture-old", "fixture-new");
  holder.proc.send({ path, phase, text: next, expectedText: baseline });
  expect(await holder.next()).toEqual({ event: phase });
  const inode = (await stat(path + ".flock")).ino;
  holder.proc.kill("SIGKILL");
  expect(await holder.proc.exited).toBe(137);
  expect(await readFile(path, "utf8")).toBe(phase === "before" ? baseline : next);
  const files = await readdir(root), temporary = files.filter(file => file.endsWith(".tmp"));
  expect(temporary.length).toBe(phase === "before" ? 1 : 0);
  for (const file of temporary) {
    expect(await readFile(join(root, file), "utf8")).toBe(next);
    expect((await stat(join(root, file))).mode & 0o777).toBe(0o600);
  }
  await upsertEnv(env => webHoldUpdates(env, 15000), path);
  const after = parseEnv(await readFile(path, "utf8"));
  expect(providerHolds(after)).toEqual({ web: 15000, graph: 12000 });
  expect(after.SNS_WRITES_PAUSED_REASON).toBe("fixture-pause");
  expect((await stat(path)).mode & 0o777).toBe(0o600);
  expect((await stat(path + ".flock")).ino).toBe(inode);
  expect(await lstat(path + ".lock").then(() => true, () => false)).toBe(false);
});

test("an inherited descriptor retains ownership after its parent's copy closes, until actual child death", async () => {
  const lock = await acquireFileLock(path + ".flock", { wait: false });
  if (lock === null) throw new Error("Fixture lock unexpectedly busy");
  let closed = false;
  try {
    await validateLockFd(lock.fd, path + ".flock", false);
    const descendant = child(inheritor, lock.fd);
    await descendant.next();
    descendant.proc.send({ path: path + ".flock" });
    expect(await descendant.next()).toEqual({ event: "inherited" });
    await lock.close(); closed = true;
    expect(await acquireFileLock(path + ".flock", { wait: false })).toBeNull();
    const error = await upsertEnv({ MUST_NOT_WRITE: "yes" }, path).catch(error => error);
    expect(error).toBeInstanceOf(EnvStateError);
    expect(error.reason).toBe("busy");
    descendant.proc.kill("SIGKILL");
    expect(await descendant.proc.exited).toBe(137);
    await upsertEnv({ REACQUIRED: "yes" }, path);
    expect(parseEnv(await readFile(path, "utf8")).REACQUIRED).toBe("yes");
  } finally { if (!closed) await lock.close(); }
});

test("live-holder busy and in-flight cancellation preserve the holder and permit subsequent reacquisition", async () => {
  const lock = await acquireFileLock(path + ".flock", { wait: false });
  if (lock === null) throw new Error("Fixture lock unexpectedly busy");
  try {
    expect(await acquireFileLock(path + ".flock", { wait: false })).toBeNull();
    const controller = new AbortController();
    const waiting = acquireFileLock(path + ".flock", { signal: controller.signal });
    const reason = new Error("fixture cancellation");
    controller.abort(reason);
    expect(await waiting.catch(error => error)).toBe(reason);
    await validateLockFd(lock.fd, path + ".flock", false);
    expect(await readFile(path, "utf8")).toBe(baseline);
  } finally { await lock.close(); }
  await upsertEnv({ AFTER_CANCEL: "yes" }, path);
  expect(parseEnv(await readFile(path, "utf8")).AFTER_CANCEL).toBe("yes");
});

test("a legacy fence remains byte-for-byte and metadata unchanged for both writer entry points", async () => {
  await mkdir(path + ".lock", { mode: 0o700 });
  const before = await stat(path + ".lock");
  for (const write of [() => upsertEnv({ TOKEN: "blocked" }, path),
    () => replaceEnvFile(path, "TOKEN=blocked\n", { expectedText: baseline })]) {
    const error = await write().catch(error => error);
    expect(error).toBeInstanceOf(EnvStateError);
    expect(error.reason).toBe("busy");
  }
  const after = await stat(path + ".lock");
  expect([after.dev, after.ino, after.mode, after.mtimeMs, after.ctimeMs])
    .toEqual([before.dev, before.ino, before.mode, before.mtimeMs, before.ctimeMs]);
  expect(await readdir(path + ".lock")).toEqual([]);
  expect(await readFile(path, "utf8")).toBe(baseline);
  expect((await readdir(root)).sort()).toEqual(["runtime.env", "runtime.env.lock"]);
});

test("credential CAS failure retains complete fresh holds, provenance, bytes and mode", async () => {
  await upsertEnv(env => webHoldUpdates(env, 15000), path);
  const fresh = await readFile(path, "utf8");
  const error = await replaceEnvFile(path, baseline.replace("fixture-old", "fixture-stale"),
    { expectedText: baseline }).catch(error => error);
  expect(error).toBeInstanceOf(EnvStateError);
  expect(error.reason).toBe("changed");
  expect(await readFile(path, "utf8")).toBe(fresh);
  expect(providerHolds(parseEnv(fresh))).toEqual({ web: 15000, graph: 12000 });
  expect((await stat(path)).mode & 0o777).toBe(0o600);
  const lock = await acquireFileLock(path + ".flock", { wait: false });
  if (lock === null) throw new Error("CAS failure stranded the mutex");
  await lock.close();
});

test("applyEnvUpdates validates keys/newlines, collapses duplicate keys, and handles CRLF cleanly", () => {
  expect(() => applyEnvUpdates("A=1\n", { "BAD KEY": "1" })).toThrow();
  expect(() => applyEnvUpdates("A=1\n", { A: "1\nINJECTED=2" })).toThrow();
  expect(() => applyEnvUpdates("A=1\n", { A: "1\rINJECTED=2" })).toThrow();
  const dup = "FOO=first\r\nKEEP=ok\r\nFOO=second\r\n";
  const updated = applyEnvUpdates(dup, { FOO: "third" });
  expect(parseEnv(updated)).toEqual({ FOO: "third", KEEP: "ok" });
  expect(updated.match(/^FOO=/gm)).toHaveLength(1);
  expect(updated).not.toContain("\r");
});
