import { constants } from "node:fs";
import { mkdir, open, readdir, readFile, unlink, type FileHandle } from "node:fs/promises";
import { writeFileAtomic } from "./atomic-file";
import { acquireFileLock, flockFd, type FileLock } from "./file-lock";

export const QUEUE_CLI = "src/runtime/publish-queue-cli.ts";
export const COALESCED = 76;
/** Jobs that take the turn right after the current holder instead of waiting behind older scheduler tickets.
 * `web-session-refresh` copies local cookies in <1 s and must not starve behind 10–20 m engagement queues. */
export const PRIORITY_JOBS: ReadonlySet<string> = new Set(["comments", "deal-collect", "deal-publish", "web-session-refresh"]);
export const exactPublishSelection = (job: string) => job === "-" || job === "deal-publish";

/** Each exact selection has its own durable id. Only scheduler ticks coalesce by name. */
export const publishQueueArgv = (bun: string, lock: string, job: string, command: readonly string[]) =>
  [bun, QUEUE_CLI, lock, job, ...command];

/** Order is FIFO by ticket, with one exception: a priority job waits only for the lock holder and older priority tickets.
 * Two more flocks make that exception exact instead of a race for the publish lock. A priority waiter holds `priority`
 * shared from its gate admission until its run ends. A short-lived per-ticket `.gate` flock orders priority waiters'
 * entry through `turnstile` into `priority` before they wait on older priority `.ticket`s, preventing both deadlock and
 * priority inversion where a non-priority head cuts between consecutive queued priority jobs. A non-priority waiter that
 * reached the head takes `turnstile` exclusively, then `priority` exclusively, and only then the publish lock, so it
 * never competes for that lock while a priority waiter is inside. New priority waiters must pass the turnstile first,
 * so a head that holds it is overtaken only by the priority waiters already inside. `positioned` reports that step. */
export async function acquirePublishTurn(lock: string, job: string, ticketed?: () => unknown, positioned?: () => unknown) {
  if (!/^(?:[a-z][a-z-]*|-)$/.test(job)) throw new Error("invalid_queue_name");
  const dir = `${lock.replace(/\.lock$/, "")}.queue`;
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const predecessors: FileHandle[] = [];
  const gatePredecessors: FileHandle[] = [];
  let ticket: FileLock | null = null, gate: FileLock | null = null, priorityGate: FileLock | null = null;
  let priorityGatePath: string | null = null;
  const priority = PRIORITY_JOBS.has(job);
  const releasePriorityGate = async () => {
    const path = priorityGatePath, lockRef = priorityGate;
    priorityGatePath = null; priorityGate = null;
    if (path) await unlink(path).catch(() => {});
    await lockRef?.close();
  };
  try {
    {
      await using allocator = await acquireFileLock(`${dir}/allocator`);
      if (!allocator) throw new Error("queue_allocator_failed");
      for (const name of (await readdir(dir)).sort()) {
        const ticketMatch = /^(\d+)\.([a-z-]+)\.ticket$/.exec(name);
        if (ticketMatch) {
          const path = `${dir}/${name}`;
          const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
          predecessors.push(file);
          // Only the owner holds WRITE. Other observers use READ, so even simultaneous
          // observers of a released ticket cannot make it look alive again.
          if (await flockFd(file.fd, { shared: true, wait: false })) {
            await unlink(path).catch(() => {});
            await predecessors.pop()!.close();
          } else if (!exactPublishSelection(job) && ticketMatch[2] === job) return null;
          // The holder is waited for on the publish lock itself; older non-priority waiters are not waited for at all.
          else if (priority && !PRIORITY_JOBS.has(ticketMatch[2]!)) await predecessors.pop()!.close();
          continue;
        }
        const gateMatch = /^(\d+)\.([a-z-]+)\.gate$/.exec(name);
        if (gateMatch) {
          const path = `${dir}/${name}`;
          let file: FileHandle;
          try { file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW); }
          catch (error) {
            if (error instanceof Error && "code" in error && error.code === "ENOENT") continue;
            throw error;
          }
          gatePredecessors.push(file);
          if (await flockFd(file.fd, { shared: true, wait: false })) {
            await unlink(path).catch(() => {});
            await gatePredecessors.pop()!.close();
          } else if (!priority) {
            await gatePredecessors.pop()!.close();
          }
        }
      }
      const counter = `${dir}/sequence`;
      let last = "0";
      try { last = await readFile(counter, "utf8"); }
      catch (error) { if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error; }
      if (!/^(0|[1-9]\d*)$/.test(last)) throw new Error("invalid_queue_sequence");
      const seq = String(BigInt(last) + 1n);
      await writeFileAtomic(counter, seq);
      const padded = seq.padStart(20, "0");
      ticket = await acquireFileLock(`${dir}/${padded}.${job}.ticket`);
      if (!ticket) throw new Error("queue_ticket_failed");
      if (priority) {
        priorityGatePath = `${dir}/${padded}.${job}.gate`;
        priorityGate = await acquireFileLock(priorityGatePath);
        if (!priorityGate) throw new Error("queue_gate_failed");
      }
    }
    await ticketed?.();
    if (priority) {
      // Phase 1: enter `priority` (shared) strictly in ticket order via short-lived `.gate` locks before waiting
      // on older priority `.ticket`s, so a non-priority head cannot slip between two already-queued priority jobs.
      for (const file of gatePredecessors) await flockFd(file.fd, { shared: true });
      await Promise.all(gatePredecessors.splice(0).map(file => file.close()));
      {
        await using turnstile = await acquireFileLock(`${dir}/turnstile`, { shared: true });
        if (!turnstile) throw new Error("queue_turnstile_failed");
        gate = await acquireFileLock(`${dir}/priority`, { shared: true });
        if (!gate) throw new Error("queue_priority_failed");
      }
      await releasePriorityGate();
      // Phase 2: wait for older priority tickets in FIFO order, then acquire the publish lock.
      for (const file of predecessors) await flockFd(file.fd, { shared: true });
      await positioned?.();
      const lease = await acquireFileLock(lock);
      if (!lease) throw new Error("publish_lock_failed");
      return { ticket, lease, gate };
    }
    // Pin ALL older live inodes before releasing the allocator. Waiting on just
    // the immediate predecessor would let us jump the head if that waiter dies.
    for (const file of predecessors) await flockFd(file.fd, { shared: true });
    await using turnstile = await acquireFileLock(`${dir}/turnstile`);
    if (!turnstile) throw new Error("queue_turnstile_failed");
    await positioned?.();
    await using clear = await acquireFileLock(`${dir}/priority`);
    if (!clear) throw new Error("queue_priority_failed");
    const lease = await acquireFileLock(lock);
    if (!lease) throw new Error("publish_lock_failed");
    return { ticket, lease, gate: null };
  } catch (error) { await releasePriorityGate(); await ticket?.close(); await gate?.close(); throw error; }
  finally {
    await Promise.all(gatePredecessors.map(file => file.close()));
    await Promise.all(predecessors.map(file => file.close()));
  }
}
