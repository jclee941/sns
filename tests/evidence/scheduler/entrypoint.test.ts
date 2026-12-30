import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtemp, readdir, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { createTempDir, removeTempDir } from "../shared/temp-dir";

// The scheduler entry path every K3s scheduler container executes.
const ROOT = resolve(import.meta.dir, "../../..");
const ENTRY = "src/runtime/scheduler.ts";

// A non-ticking cron: keeps the process alive like Bun.cron until stop(), never invokes the job.
// "sigterm-armed" on stderr marks the CLI's SIGTERM listener, so the test never signals before it exists.
const PRELOAD = `
import { writeSync } from "node:fs";
const on = process.on.bind(process);
process.on = ((event: string, listener: (...args: unknown[]) => void) => {
  on(event, listener);
  if (event === "SIGTERM") writeSync(2, "sigterm-armed\\n");
  return process;
}) as typeof process.on;
Bun.cron = (() => {
  const hold = setInterval(() => {}, 1 << 30);
  return { stop() { clearInterval(hold); } };
}) as unknown as typeof Bun.cron;
`;

let root = "";
beforeAll(async () => {
  root = await createTempDir("scheduler-entrypoint-");
  await writeFile(join(root, "cron-stub.ts"), PRELOAD);
});
afterAll(async () => { await removeTempDir(root); });

function launch(entry: string, args: readonly string[], outcomes: string) {
  return Bun.spawn([process.execPath, "--preload", join(root, "cron-stub.ts"), entry, ...args], {
    cwd: ROOT, stdout: "pipe", stderr: "pipe",
    env: { ...process.env, SNS_JOB_OUTCOMES_DIR: outcomes },
  });
}

async function firstLine(stream: ReadableStream<Uint8Array>): Promise<string> {
  const decoder = new TextDecoder(), reader = stream.getReader();
  let text = "";
  for (let read = await reader.read(); !read.done; read = await reader.read()) {
    text += decoder.decode(read.value, { stream: true });
    const end = text.indexOf("\n");
    if (end >= 0) { reader.releaseLock(); return text.slice(0, end); }
  }
  return text;
}

test(`${ENTRY} rejects invalid arguments without starting a job`, async () => {
  const outcomes = await mkdtemp(join(root, "invalid-"));
  for (const args of [[], ["no-such-job"], ["exchange", "extra"]]) {
    const child = launch(ENTRY, args, outcomes);
    expect(await child.exited).toBe(1);
    expect(await new Response(child.stderr).text()).toContain("Invalid scheduler job");
    expect(await new Response(child.stdout).text()).toBe("");
  }
  expect(await readdir(outcomes)).toEqual([]);
});

test(`${ENTRY} starts a valid job, reports ready and drains cleanly on SIGTERM`, async () => {
  const outcomes = await mkdtemp(join(root, "valid-"));
  const child = launch(ENTRY, ["exchange"], outcomes);
  const ready = JSON.parse(await firstLine(child.stdout)) as Record<string, unknown>;
  expect(ready).toMatchObject({ event: "ready", job: "exchange" });
  expect(await firstLine(child.stderr)).toBe("sigterm-armed");
  child.kill("SIGTERM");
  expect(await child.exited).toBe(0);
  expect(child.signalCode).toBeNull();
  // No tick ran, so no child was spawned and no outcome was recorded.
  expect(await readdir(outcomes)).toEqual([]);
});

test(`${ENTRY} consumes and cleans up expired or corrupt unadmitted markers on startup without crashing`, async () => {
  const outcomes = await mkdtemp(join(root, "unadmitted-"));
  await writeFile(join(outcomes, "exchange.unadmitted.json"), "{corrupt");
  const corrupt = launch(ENTRY, ["exchange"], outcomes);
  const first = JSON.parse(await firstLine(corrupt.stdout)) as Record<string, unknown>;
  expect(first).toMatchObject({ event: "unadmitted_error", job: "exchange", reason: "unadmitted_read_failed" });
  expect(await firstLine(corrupt.stderr)).toBe("sigterm-armed");
  corrupt.kill("SIGTERM");
  expect(await corrupt.exited).toBe(0);
  expect(await readdir(outcomes)).toEqual([]);

  const expiredAt = Date.parse("2026-01-01T00:02:00+09:00");
  await writeFile(join(outcomes, "exchange.unadmitted.json"), JSON.stringify({
    version: 1, job: "exchange", requestedAt: expiredAt, abandonedAt: expiredAt + 5_000,
  }));
  const expired = launch(ENTRY, ["exchange"], outcomes);
  expect(await firstLine(expired.stderr)).toBe("sigterm-armed");
  expired.kill("SIGTERM");
  expect(await expired.exited).toBe(0);
  const lines = (await new Response(expired.stdout).text()).trim().split("\n").map(line => JSON.parse(line) as Record<string, unknown>);
  expect(lines).toEqual(expect.arrayContaining([
    expect.objectContaining({ event: "ready", job: "exchange" }),
    expect.objectContaining({ event: "resume_unadmitted_skipped", job: "exchange", reason: "slot_expired" }),
  ]));
  expect(await readdir(outcomes)).toEqual([]);
});
