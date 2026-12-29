import { expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { createTempDir, removeTempDir } from "../shared/temp-dir";

const fixture = join(import.meta.dir, "publish-queue-fixture.ts");
async function world() {
  const dir = await createTempDir("publish-priority-"), lock = join(dir, "publish.lock");
  const children: Bun.Subprocess[] = [];
  const waiter = (job: string) => {
    const proc = Bun.spawn([process.execPath, fixture, "position", lock, job], { env: process.env,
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
    const expectBytes = async (bytes: string) => { for (const byte of bytes) expect(await next()).toBe(byte); };
    return { expectBytes, proc, release: async () => { proc.stdin.end(); expect(await proc.exited).toBe(0); } };
  };
  return { waiter, order: () => readFile(`${lock}.order`, "utf8"), async [Symbol.asyncDispose]() {
    for (const proc of children) if (proc.exitCode === null) proc.kill("SIGKILL");
    await Promise.all(children.map(proc => proc.exited));
    await removeTempDir(dir);
  } };
}
/** T = ticket issued, G = queue position taken (priority: inside the gate; other: turnstile held), I = publish lock held. */
const HOLDER = "TGI";

test.each(["deal-collect", "deal-publish", "web-session-refresh"])("%s takes priority without interrupting the holder", async job => {
  await using w = await world();
  const holder = w.waiter("followers"); await holder.expectBytes(HOLDER);
  const earlier = w.waiter("invitations"); await earlier.expectBytes("T");
  const deal = w.waiter(job); await deal.expectBytes("TG");
  expect(await w.order()).toBe("followers\n");
  await holder.release();
  await deal.expectBytes("I");
  await deal.release();
  await earlier.expectBytes("GI"); await earlier.release();
  expect(await w.order()).toBe(`followers\n${job}\ninvitations\n`);
});

test("exact deal selections never coalesce and stay in order with priority comments", async () => {
  await using w = await world();
  const first = w.waiter("deal-publish"); await first.expectBytes(HOLDER);
  const comments = w.waiter("comments"); await comments.expectBytes("T");
  const other = w.waiter("deal-publish"); await other.expectBytes("T");
  await first.release(); await comments.expectBytes("GI"); await comments.release();
  await other.expectBytes("GI"); await other.release();
  expect(await w.order()).toBe("deal-publish\ncomments\ndeal-publish\n");
});

test("comments take the turn after the holder, ahead of older waiting jobs, which keep their own order", async () => {
  await using w = await world();
  const holder = w.waiter("exchange"); await holder.expectBytes(HOLDER);
  const first = w.waiter("invitations"); await first.expectBytes("T");
  const second = w.waiter("followers"); await second.expectBytes("T");
  const comments = w.waiter("comments"); await comments.expectBytes("TG");
  expect(await w.order()).toBe("exchange\n");
  await holder.release();
  await comments.expectBytes("I");
  await first.expectBytes("G");
  expect(await w.order()).toBe("exchange\ncomments\n");
  await comments.release();
  await first.expectBytes("I"); await first.release();
  await second.expectBytes("GI"); await second.release();
  expect(await w.order()).toBe("exchange\ncomments\ninvitations\nfollowers\n");
});

test("a waiting job at the head is overtaken once: the next comments run follows it", async () => {
  await using w = await world();
  const holder = w.waiter("exchange"); await holder.expectBytes(HOLDER);
  const waiting = w.waiter("invitations"); await waiting.expectBytes("T");
  const comments = w.waiter("comments"); await comments.expectBytes("TG");
  await holder.release();
  await comments.expectBytes("I");
  await waiting.expectBytes("G");
  const duplicate = w.waiter("comments"); await duplicate.expectBytes("C"); expect(await duplicate.proc.exited).toBe(0);
  await comments.release();
  await waiting.expectBytes("I");
  const next = w.waiter("comments"); await next.expectBytes("TG");
  expect(await w.order()).toBe("exchange\ncomments\ninvitations\n");
  await waiting.release();
  await next.expectBytes("I"); await next.release();
  expect(await w.order()).toBe("exchange\ncomments\ninvitations\ncomments\n");
});

test("a killed comments waiter does not hold back the job behind it", async () => {
  await using w = await world();
  const holder = w.waiter("exchange"); await holder.expectBytes(HOLDER);
  const comments = w.waiter("comments"); await comments.expectBytes("TG");
  const waiting = w.waiter("invitations"); await waiting.expectBytes("T");
  comments.proc.kill("SIGKILL"); await comments.proc.exited;
  await holder.release();
  await waiting.expectBytes("GI"); await waiting.release();
  expect(await w.order()).toBe("exchange\ninvitations\n");
});
