import { expect, test } from "bun:test";
import { startScheduler } from "../../../src/runtime/scheduler";
import type { JobRunOutcome } from "../../../src/runtime/job-outcomes";

const NOW = 1_793_548_800_000;

function harness(job: "comments" | "review-buttons", waiting: boolean | Error) {
  const exit = Promise.withResolvers<number>(), admission = Promise.withResolvers<number | null>();
  const signalled = Promise.withResolvers<void>(), probed = Promise.withResolvers<void>();
  const signals: (string | undefined)[] = [], deadlines: number[] = [];
  const events: Readonly<Record<string, unknown>>[] = [], records: JobRunOutcome[] = [];
  let tick = () => {}, escalate = () => {}, cancelled = 0, entered: ((at: number) => void) | undefined;
  const scheduler = startScheduler(job, {
    now: () => NOW,
    cron: (_schedule, callback) => { tick = callback; return { stop() {} }; },
    spawn: (_argv, _env, onEntered) => {
      entered = onEntered;
      return { exited: exit.promise, admission: admission.promise,
        killGroup: signal => { signals.push(signal); signalled.resolve(); } };
    },
    deadline: (milliseconds, fire) => {
      deadlines.push(milliseconds);
      if (milliseconds === 5000) escalate = fire;
      return () => { cancelled++; };
    },
    waiting: async () => {
      probed.resolve();
      if (waiting instanceof Error) throw waiting;
      return waiting;
    },
    recordOutcome: async run => { records.push(run); },
    log: event => events.push(event),
  });
  return { scheduler, exit, admission, signals, deadlines, events, records, signalled: signalled.promise, probed: probed.promise,
    tick: () => tick(), escalate: () => escalate(), enter: () => entered?.(NOW), cancelled: () => cancelled };
}
const names = (events: readonly Readonly<Record<string, unknown>>[]) => events.map(event => event.event);

test("shutdown ends a queued child whose own stamp says it still waits for the publish lock and records no run", async () => {
  const run = harness("comments", true);
  run.tick();
  const shutdown = run.scheduler.stop();
  await run.signalled;
  expect(run.signals).toEqual(["SIGTERM"]);
  expect(run.deadlines).toEqual([5000]);
  run.escalate();
  expect(run.signals).toEqual(["SIGTERM", "SIGKILL"]);
  run.admission.resolve(null);
  run.exit.resolve(137);
  await shutdown;
  expect(names(run.events)).toEqual(["ready", "start", "shutdown_unadmitted"]);
  expect(run.events[2]).toMatchObject({ job: "comments", exitCode: 137, admission: "not_entered", timedOut: false, escalated: true });
  expect(run.records).toEqual([]);
  expect(run.cancelled()).toBe(1);
});

test("shutdown never signals a child that has entered the lock, even before the scheduler read its entry", async () => {
  const run = harness("comments", false);
  run.tick();
  const shutdown = run.scheduler.stop();
  await run.probed;
  run.enter();
  run.admission.resolve(NOW);
  run.exit.resolve(0);
  await shutdown;
  expect(run.signals).toEqual([]);
  expect(run.deadlines).toEqual([600_000]);
  expect(names(run.events)).toEqual(["ready", "start", "admitted", "finish"]);
  expect(run.records).toEqual([expect.objectContaining({ job: "comments", exitCode: 0, admission: "entered", timedOut: false })]);
});

test("a child that enters between the stamp read and the signal is recorded as a run, never dropped as unadmitted", async () => {
  const run = harness("comments", true);
  run.tick();
  const shutdown = run.scheduler.stop();
  await run.signalled;
  run.enter();
  run.admission.resolve(NOW);
  run.exit.resolve(143);
  await shutdown;
  expect(names(run.events)).toEqual(["ready", "start", "admitted", "finish"]);
  expect(run.records).toEqual([expect.objectContaining({ exitCode: 143, admission: "entered" })]);
});

test("an unreadable stamp leaves the child alone and is logged", async () => {
  const run = harness("comments", Object.assign(new Error("stamp unreadable at /state/x"), { code: "EIO" }));
  run.tick();
  const shutdown = run.scheduler.stop();
  await run.probed;
  run.admission.resolve(null);
  run.exit.resolve(76);
  await shutdown;
  expect(run.signals).toEqual([]);
  expect(run.events.find(event => event.event === "shutdown_probe_failed")).toMatchObject({ code: "EIO", message: "stamp unreadable at <path>" });
});

test("shutdown does not probe or signal a job that takes its lock with flock instead of the publish queue", async () => {
  const run = harness("review-buttons", true);
  run.tick();
  const shutdown = run.scheduler.stop();
  run.admission.resolve(null);
  run.exit.resolve(75);
  await shutdown;
  expect(run.signals).toEqual([]);
  expect(names(run.events)).toEqual(["ready", "start", "deferred"]);
  expect(run.records).toHaveLength(1);
});
