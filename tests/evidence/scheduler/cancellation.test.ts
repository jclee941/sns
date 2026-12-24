import { expect, test } from "bun:test";
import { runCancellationScenario } from "./cancellation-process-fixture";

test("deadline drains an admitted native preflight through the real store finally without retaining its lock", async () => {
  const result = await runCancellationScenario("preflight");
  expect(result.lockRetained).toBe(false);
  expect(result.journal).toBeNull();
  expect(result.workerEvents).toContainEqual({ event: "closing", lock: true });
  expect(result.workerEvents).toContainEqual({ event: "closed", dispatches: 0 });
  expect(result.events).toContainEqual(expect.objectContaining({ event: "finish", admission: "entered", timedOut: true }));
});

test("deadline after native dispatch preserves unknown history while healthy ownership is released", async () => {
  const result = await runCancellationScenario("dispatched");
  expect(result.lockRetained).toBe(false);
  expect(result.journal).toMatchObject({ followReturns: [{ status: "uncertain", action: "uncertain", targetId: "200" }] });
  expect(result.workerEvents).toContainEqual({ event: "closed", dispatches: 1 });
  expect(result.workerEvents).toContainEqual({ event: "mutation_disposed" });
  expect(result.workerEvents).toContainEqual(expect.objectContaining({ event: "returned", dispatches: 1 }));
});

test("a failed durable settlement retains its unhealthy directory and original reservation after cancellation", async () => {
  const result = await runCancellationScenario("unhealthy");
  expect(result.lockRetained).toBe(true);
  expect(result.journal).toMatchObject({ followReturns: [{ status: "intent", action: "pending", targetId: "200" }] });
  expect(result.workerEvents).toContainEqual({ event: "closed", dispatches: 1 });
  expect(result.workerEvents).toContainEqual({ event: "returned", code: 1, dispatches: 1 });
});

test("a stuck owned-target close keeps its account lock until bounded process-group escalation", async () => {
  const result = await runCancellationScenario("stuck");
  expect(result.lockRetained).toBe(true);
  expect(result.journal).toBeNull();
  expect(result.workerEvents).toEqual([
    { event: "pending", mutation: false, dispatches: 0, lock: true },
    { event: "closing", lock: true },
  ]);
  expect(result.deadlines).toEqual([expect.any(Number), 5000]);
  expect(result.events).toContainEqual(expect.objectContaining({ event: "finish", timedOut: true, escalated: true }));
});
