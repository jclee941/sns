import { expect, test } from "bun:test";
import { watch } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { dispatchArgv } from "../../../src/review/approved-dispatch-cli";
import { publishEnvironment } from "../../../src/runtime/publish-queue-cli";
import { createTempDir, removeTempDir } from "../shared/temp-dir";

const fixture = join(import.meta.dir, "publish-queue-fixture.ts");
async function world() {
  const dir = await createTempDir("publish-fifo-"), lock = join(dir, "publish.lock");
  const children: Bun.Subprocess[] = [];
  const waiter = (job: string) => {
    const proc = Bun.spawn([process.execPath, fixture, "wait", lock, job], { env: process.env,
      stdin: "pipe", stdout: "pipe", stderr: "inherit" });
    children.push(proc);
    const reader = proc.stdout.getReader();
    let buffered = "";
    const next = async () => {
      while (!buffered) {
        const { value, done } = await reader.read();
        if (done) throw new Error(`unexpected waiter EOF: ${job}`);
        buffered += new TextDecoder().decode(value);
      }
      const byte = buffered[0]; buffered = buffered.slice(1); return byte;
    };
    return { next, proc, release: () => proc.stdin.end() };
  };
  return { dir, lock, waiter, children, order: () => readFile(`${lock}.order`, "utf8"), async [Symbol.asyncDispose]() {
    for (const proc of children) if (proc.exitCode === null) proc.kill("SIGKILL");
    await Promise.all(children.map(proc => proc.exited));
    await removeTempDir(dir);
  } };
}

test("ordered live tickets survive a killed middle waiter, coalesce by job and reclaim only dead tickets", async () => {
  await using w = await world();
  const head = w.waiter("comments"); expect(await head.next()).toBe("T"); expect(await head.next()).toBe("I");
  const middle = w.waiter("invitations"); expect(await middle.next()).toBe("T");
  const third = w.waiter("exchange"); expect(await third.next()).toBe("T");
  for (const job of ["comments", "invitations"]) {
    const duplicate = w.waiter(job); expect(await duplicate.next()).toBe("C"); expect(await duplicate.proc.exited).toBe(0);
  }
  middle.proc.kill("SIGKILL"); await middle.proc.exited;
  const last = w.waiter("invitations"); expect(await last.next()).toBe("T");
  expect((await readdir(join(w.dir, "publish.queue"))).filter(n => n.endsWith(".ticket")).sort()).toEqual(
    ["1.comments", "3.exchange", "4.invitations"].map(n => n.padStart(n.length + 19, "0") + ".ticket"));
  head.release(); expect(await third.next()).toBe("I"); third.release(); expect(await last.next()).toBe("I"); last.release();
  expect(await Promise.all([head.proc.exited, third.proc.exited, last.proc.exited])).toEqual([0, 0, 0]);
  expect(await w.order()).toBe("comments\nexchange\ninvitations\n");
});

test("an exact approved selection waits in the same FIFO ahead of the next scheduler job", async () => {
  await using w = await world();
  const head = w.waiter("comments"); expect(await head.next()).toBe("T"); expect(await head.next()).toBe("I");
  const ticketed = Promise.withResolvers<void>();
  const watcher = watch(join(w.dir, "publish.queue"), (_event, file) => {
    if (file?.endsWith(".-.ticket")) ticketed.resolve();
  });
  try {
    const id = "review-eunji-2026-11-19-000000000001", argv = [...dispatchArgv(w.lock, id)];
    const cli = argv.indexOf("src/review/approved-dispatch-cli.ts");
    expect(cli).toBeGreaterThan(0); argv.splice(cli, 1, fixture, "selected", w.lock, "dispatch");
    const selected = Bun.spawn(argv, { env: process.env, stdin: "ignore", stdout: "ignore", stderr: "inherit" });
    w.children.push(selected);
    await ticketed.promise;
    const tail = w.waiter("exchange"); expect(await tail.next()).toBe("T");
    head.release(); expect(await selected.exited).toBe(0); expect(await tail.next()).toBe("I"); tail.release();
    expect(await tail.proc.exited).toBe(0);
    expect(await w.order()).toBe(`comments\ndispatch:execute:${id}\nexchange\n`);
  } finally { watcher.close(); }
});

test.each(["comments", "exchange", "followers", "invitations"])("%s absolute deadline is computed from proven entry", job => {
  const env = publishEnvironment(job, 9_000_000, { SNS_PUBLISH_BUDGET_MS: "600000" });
  expect(env[`SNS_${job.toUpperCase()}_DEADLINE_AT`]).toBe("9600000");
});
