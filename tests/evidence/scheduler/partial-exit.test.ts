import { expect, test } from "bun:test";
import { startScheduler } from "../../../src/runtime/scheduler";
import { nextJobOutcome } from "../../../src/runtime/job-outcomes";
import type { JobOutcome } from "../../../src/runtime/job-outcomes";

async function drive(codes: readonly number[]) {
  let at = 1_793_548_800_000, tick = () => {}, launches = 0;
  let finished = Promise.withResolvers<void>();
  const events: Readonly<Record<string, unknown>>[] = [];
  let outcome: JobOutcome | null = null;
  const scheduler = startScheduler("invitations", {
    now: () => at,
    cron: (_schedule, callback) => { tick = callback; return { stop() {} }; },
    spawn: (_argv, _env, entered) => { entered?.(at); return { exited: Promise.resolve(codes[launches++]!), killGroup() {} }; },
    recordOutcome: async next => { outcome = nextJobOutcome(outcome, next); },
    deadline: () => () => { finished.resolve(); },
    log: event => events.push(event),
  });
  for (const _ of codes) {
    finished = Promise.withResolvers<void>();
    tick();
    await finished.promise;
    at += 120_000;
  }
  // The next tick is two minutes after the last finish.
  const before = launches;
  tick();
  const launched = launches > before;
  if (launched) { finished = Promise.withResolvers<void>(); await finished.promise; }
  await scheduler.stop();
  return { launched, events, outcome: outcome! };
}

test("three consecutive exit-2 outcomes do not skip the next tick", async () => {
  const { launched, events, outcome } = await drive([2, 2, 2]);
  expect(launched).toBe(true);
  expect(events.some(event => event["event"] === "backoff")).toBe(false);
  expect(outcome.repeatedFailure).toMatchObject({ key: "exit_2" });
});

test("three consecutive exit-1 outcomes still back off for 15 minutes", async () => {
  const { launched, events } = await drive([1, 1, 1]);
  expect(launched).toBe(false);
  expect(events.at(-1)).toMatchObject({ event: "backoff", reason: "exit_1", consecutiveFailures: 3 });
});

test("a mixed 1,2,1 sequence does not back off", async () => {
  const { launched, events } = await drive([1, 2, 1]);
  expect(launched).toBe(true);
  expect(events.some(event => event["event"] === "backoff")).toBe(false);
});
