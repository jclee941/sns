import { expect, test } from "bun:test";
import { chmod, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { startScheduler } from "../../../src/runtime/scheduler";
import { consumeUnadmittedTurn, nextJobOutcome, parseUnadmittedTurn, saveUnadmittedTurn } from "../../../src/runtime/job-outcomes";
import type { JobOutcome, JobRunOutcome, UnadmittedTurn } from "../../../src/runtime/job-outcomes";
import { createTempDir, removeTempDir } from "../shared/temp-dir";

const NOW = Date.parse("2026-12-30T10:02:00+09:00");

function harness(job: "comments" | "review-buttons" | "exchange" | "invitations" | "web-session-refresh",
  waiting: boolean | Error,
  options: {
    readonly now?: () => number;
    readonly initialOutcome?: JobOutcome | null;
    readonly pendingUnadmitted?: UnadmittedTurn | null;
    readonly recordUnadmitted?: (turn: Omit<UnadmittedTurn, "version">) => Promise<void>;
  } = {}) {
  const exit = Promise.withResolvers<number>(), admission = Promise.withResolvers<number | null>();
  const signalled = Promise.withResolvers<void>(), probed = Promise.withResolvers<void>();
  const signals: (string | undefined)[] = [], deadlines: number[] = [];
  const events: Readonly<Record<string, unknown>>[] = [], records: JobRunOutcome[] = [];
  const unadmitted: Omit<UnadmittedTurn, "version">[] = [];
  let tick = () => {}, escalate = () => {}, cancelled = 0, launches = 0, entered: ((at: number) => void) | undefined;
  const now = options.now ?? (() => NOW);
  const scheduler = startScheduler(job, {
    now,
    initialOutcome: options.initialOutcome,
    pendingUnadmitted: options.pendingUnadmitted,
    cron: (_schedule, callback) => { tick = callback; return { stop() {} }; },
    spawn: (_argv, _env, onEntered) => {
      launches++;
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
    recordUnadmitted: options.recordUnadmitted ?? (async turn => { unadmitted.push(turn); }),
    log: event => events.push(event),
  });
  return { scheduler, exit, admission, signals, deadlines, events, records, unadmitted, signalled: signalled.promise, probed: probed.promise,
    tick: () => tick(), escalate: () => escalate(), enter: () => entered?.(now()), cancelled: () => cancelled, launches: () => launches };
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
  expect(run.unadmitted).toEqual([]);
  expect(run.cancelled()).toBe(1);
});

test("shutdown persists an unadmitted handoff for opted-in jobs without recording an outcome, never for entered runs", async () => {
  let at = NOW;
  const run = harness("exchange", true, { now: () => at });
  run.tick();
  at += 45_000;
  const shutdown = run.scheduler.stop();
  await run.signalled;
  run.admission.resolve(null);
  run.exit.resolve(143);
  await shutdown;
  expect(names(run.events)).toEqual(["ready", "start", "shutdown_unadmitted"]);
  expect(run.records).toEqual([]);
  expect(run.unadmitted).toEqual([{ job: "exchange", requestedAt: NOW, abandonedAt: NOW + 45_000 }]);

  // An entered child that races with SIGTERM is recorded as an outcome and NEVER writes an unadmitted handoff.
  const enteredRun = harness("exchange", true, { now: () => at });
  enteredRun.tick();
  const enteredStop = enteredRun.scheduler.stop();
  await enteredRun.signalled;
  enteredRun.enter();
  enteredRun.admission.resolve(at);
  enteredRun.exit.resolve(143);
  await enteredStop;
  expect(enteredRun.records).toHaveLength(1);
  expect(enteredRun.unadmitted).toEqual([]);
});

test("restarted scheduler resumes an in-window unadmitted turn once and preserves original requestedAt on back-to-back shutdown", async () => {
  const slotStart = Date.parse("2026-12-30T10:02:00+09:00");
  let at = slotStart + 5 * 60_000;
  const pending: UnadmittedTurn = { version: 1, job: "exchange", requestedAt: slotStart, abandonedAt: slotStart + 4 * 60_000 };
  const run = harness("exchange", true, { now: () => at, pendingUnadmitted: pending });
  expect(run.launches()).toBe(1);
  expect(names(run.events)).toEqual(["ready", "resume_unadmitted", "start"]);
  // A second deploy hits before lock entry: original slot requestedAt is carried forward, never extended.
  at += 30_000;
  const shutdown = run.scheduler.stop();
  await run.signalled;
  run.admission.resolve(null);
  run.exit.resolve(143);
  await shutdown;
  expect(run.records).toEqual([]);
  expect(run.unadmitted).toEqual([{ job: "exchange", requestedAt: slotStart, abandonedAt: slotStart + 5 * 60_000 + 30_000 }]);
});

test("startup resume skips expired, already-covered, future, or deal-window turns and still honors backoff and idleStretch", async () => {
  const slotStart = Date.parse("2026-12-30T10:02:00+09:00");
  const expired = harness("exchange", true, {
    now: () => Date.parse("2026-12-30T10:32:00+09:00"),
    pendingUnadmitted: { version: 1, job: "exchange", requestedAt: slotStart, abandonedAt: slotStart + 60_000 },
  });
  expect(expired.launches()).toBe(0);
  expect(expired.events.at(-1)).toMatchObject({ event: "resume_unadmitted_skipped", reason: "slot_expired" });
  await expired.scheduler.stop();

  const covered = harness("exchange", true, {
    now: () => slotStart + 10 * 60_000,
    initialOutcome: nextJobOutcome(null, { job: "exchange", runId: "done", finishedAt: slotStart + 3 * 60_000,
      exitCode: 0, timedOut: false, error: null, reason: null }),
    pendingUnadmitted: { version: 1, job: "exchange", requestedAt: slotStart, abandonedAt: slotStart + 60_000 },
  });
  expect(covered.launches()).toBe(0);
  expect(covered.events.at(-1)).toMatchObject({ event: "resume_unadmitted_skipped", reason: "already_covered" });
  await covered.scheduler.stop();

  const future = harness("exchange", true, {
    now: () => slotStart - 10_000,
    pendingUnadmitted: { version: 1, job: "exchange", requestedAt: slotStart, abandonedAt: slotStart + 60_000 },
  });
  expect(future.launches()).toBe(0);
  expect(future.events.at(-1)).toMatchObject({ event: "resume_unadmitted_skipped", reason: "future_request" });
  await future.scheduler.stop();

  // Non-priority engagement jobs never resume inside :58..:02 of a deal publish hour; priority web-session-refresh still can.
  const dealWindow = Date.parse("2026-12-30T12:00:30+09:00");
  const priorSlot = Date.parse("2026-12-30T11:32:00+09:00");
  const dealBlocked = harness("exchange", true, {
    now: () => dealWindow,
    pendingUnadmitted: { version: 1, job: "exchange", requestedAt: priorSlot, abandonedAt: priorSlot + 60_000 },
  });
  expect(dealBlocked.launches()).toBe(0);
  expect(dealBlocked.events.at(-1)).toMatchObject({ event: "resume_unadmitted_skipped", reason: "deal_opening_window" });
  await dealBlocked.scheduler.stop();

  const wsrSlot = Date.parse("2026-12-30T12:00:00+09:00");
  const wsrResumed = harness("web-session-refresh", true, {
    now: () => dealWindow,
    pendingUnadmitted: { version: 1, job: "web-session-refresh", requestedAt: wsrSlot, abandonedAt: wsrSlot + 10_000 },
  });
  expect(wsrResumed.launches()).toBe(1);
  wsrResumed.admission.resolve(dealWindow);
  wsrResumed.exit.resolve(0);
  await wsrResumed.scheduler.stop();

  // Backoff and idleStretch still gate resumed turns.
  let backedOff: JobOutcome | null = null;
  for (let i = 0; i < 3; i++) {
    backedOff = nextJobOutcome(backedOff, { job: "exchange", runId: `f-${i}`, finishedAt: slotStart - 60_000,
      exitCode: 1, timedOut: false, error: null, reason: null });
  }
  const inBackoff = harness("exchange", true, {
    now: () => slotStart + 60_000,
    initialOutcome: backedOff,
    pendingUnadmitted: { version: 1, job: "exchange", requestedAt: slotStart, abandonedAt: slotStart + 10_000 },
  });
  expect(inBackoff.launches()).toBe(0);
  expect(inBackoff.events.at(-1)).toMatchObject({ event: "backoff" });
  await inBackoff.scheduler.stop();

  const invSlot = Date.parse("2026-12-30T10:11:00+09:00");
  let idle: JobOutcome | null = null;
  for (let i = 0; i < 3; i++) {
    idle = nextJobOutcome(idle, { job: "invitations", runId: `idle-${i}`, finishedAt: invSlot - 60_000,
      exitCode: 0, timedOut: false, error: null, reason: null, status: "no_action" });
  }
  const inIdleStretch = harness("invitations", true, {
    now: () => invSlot + 60_000,
    initialOutcome: idle,
    pendingUnadmitted: { version: 1, job: "invitations", requestedAt: invSlot, abandonedAt: invSlot + 10_000 },
  });
  expect(inIdleStretch.launches()).toBe(0);
  expect(inIdleStretch.events.at(-1)).toMatchObject({ event: "idle_stretch" });
  await inIdleStretch.scheduler.stop();
});

test("unadmitted persistence errors log bounded path-free events without blocking shutdown", async () => {
  const run = harness("exchange", true, {
    recordUnadmitted: async () => {
      throw Object.assign(new Error("EROFS: read-only file system '/data/scheduler-outcomes/exchange.unadmitted.json'"), { code: "EROFS" });
    },
  });
  run.tick();
  const shutdown = run.scheduler.stop();
  await run.signalled;
  run.admission.resolve(null);
  run.exit.resolve(143);
  await shutdown;
  const err = run.events.find(event => event.event === "unadmitted_error");
  expect(err).toMatchObject({ reason: "unadmitted_persistence_failed", code: "EROFS" });
  expect(JSON.stringify(err)).not.toContain("/data/scheduler-outcomes");
});

test("saveUnadmittedTurn and consumeUnadmittedTurn enforce consume-once, strict parsing and cleanup of corrupt markers", async () => {
  const dir = await createTempDir("unadmitted-turn-");
  try {
    expect(await consumeUnadmittedTurn(join(dir, "missing"), "exchange")).toBeNull();
    await saveUnadmittedTurn(dir, { job: "exchange", requestedAt: 1_000, abandonedAt: 2_000 });
    expect(await consumeUnadmittedTurn(dir, "exchange")).toEqual({ version: 1, job: "exchange", requestedAt: 1_000, abandonedAt: 2_000 });
    // Consume-once: file is deleted on first read.
    expect(await consumeUnadmittedTurn(dir, "exchange")).toBeNull();
    expect(await readdir(dir)).toEqual([]);

    // Corrupt file is unlinked before throwing so subsequent boots do not loop on it.
    await writeFile(join(dir, "exchange.unadmitted.json"), "{not-json");
    await expect(consumeUnadmittedTurn(dir, "exchange")).rejects.toThrow();
    expect(await readdir(dir)).toEqual([]);

    // Strict schema checks reject mismatched job or reversed timestamps.
    expect(() => parseUnadmittedTurn({ version: 1, job: "followers", requestedAt: 10, abandonedAt: 20 }, "exchange")).toThrow();
    expect(() => parseUnadmittedTurn({ version: 1, job: "exchange", requestedAt: 20, abandonedAt: 10 })).toThrow();

    // If unlink fails on a read-only directory (non-root), consume fails closed without returning a replayable turn.
    if (process.getuid?.() !== 0) {
      await saveUnadmittedTurn(dir, { job: "exchange", requestedAt: 1_000, abandonedAt: 2_000 });
      await chmod(dir, 0o500);
      try {
        await expect(consumeUnadmittedTurn(dir, "exchange")).rejects.toThrow(/outcome_dir_not_writable_EACCES/);
      } finally {
        await chmod(dir, 0o700);
      }
    }
  } finally { await removeTempDir(dir); }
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
