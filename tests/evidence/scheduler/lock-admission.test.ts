import { expect, test } from "bun:test";
import assert from "node:assert/strict";
import { DIAGNOSTIC, OUTPUT, runLockScenario } from "./lock-fixture";

test("a real held nonblocking review lock defers without CLI entry and is logged only as proven busy, not as an exit75 finish", async () => {
  const result = await runLockScenario("held");
  expect(result.handshakes).toEqual([]);
  expect(result.launches).toBe(1);
  expect(result.events.find(event => event.event === "deferred")).toMatchObject({
    status: "busy", reason: "flock_wait_expired", admission: "not_entered", exitCode: 75, timedOut: false,
  });
  const start = result.events.find(event => event.event === "start");
  const deferred = result.events.find(event => event.event === "deferred");
  assert(start !== undefined, "scheduler must emit start");
  assert(deferred !== undefined, "scheduler must emit deferred");
  expect(typeof start.runId).toBe("string");
  expect(deferred).toMatchObject({ runId: start.runId, enteredAt: null });
  expect(Number(deferred.waitMs)).toBeGreaterThanOrEqual(0);
  expect(result.events.map(event => event.event)).toEqual(["ready", "start", "deferred"]);
});

test.each(["success", "admitted75", "split", "exit-first"] as const)("real admission keeps the inherited kernel lock and byte streams for %s", async scenario => {
  const result = await runLockScenario(scenario);
  expect(result.handshakes).toHaveLength(1);
  expect(result.handshakes[0]).toMatchObject({
    role: "child", inherited: true, argv: ["run", "--execute", "--native-api", "--incoming-comments-only", "--limit", "5"],
  });
  expect(Number(result.handshakes[0]?.deadlineAt)).toBeGreaterThan(0);
  expect(result.protocolContent).toMatch(/^\x1eSNS_FLOCK:[0-9a-f-]+:entered\n$/);
  expect(result.stdout).toContain(OUTPUT + result.protocolContent);
  expect(result.stderr).toBe(DIAGNOSTIC + result.protocolContent);
  expect(result.events.map(event => event.event)).toEqual(["ready", "start", "coalesced", "admitted", "finish"]);
  const admitted = result.events.find(event => event.event === "admitted");
  assert(admitted !== undefined, "scheduler must prove admission");
  expect(admitted).toMatchObject({ admission: "entered" });
  expect(Number(result.handshakes[0]?.deadlineAt)).toBe(Number(admitted.enteredAt) + 600_000);
  expect(result.events.at(-1)).toMatchObject({
    runId: admitted.runId, admission: "entered", enteredAt: admitted.enteredAt,
    exitCode: scenario === "admitted75" ? 75 : 0, timedOut: false,
  });
  expect(result.launches).toBe(1);
  expect(result.stoppedBeforeRelease).toBe(false);
  expect(result.deadlineMs).toBeGreaterThan(590_000);
  expect(result.deadlineMs).toBeLessThanOrEqual(600_000);
});

test("an untracked child75 stays unknown and never emits busy", async () => {
  const result = await runLockScenario("unknown");
  expect(result.events.map(event => event.event)).toEqual(["ready", "start", "finish"]);
  expect(result.events.at(-1)).toMatchObject({ admission: "unknown", exitCode: 75, timedOut: false });
  expect(result.stderr).toBe(DIAGNOSTIC);
});

test("the original deadline kills the admitted CLI and its grandchild as one process group", async () => {
  const result = await runLockScenario("timeout");
  expect(result.handshakes.map(value => value.role).sort()).toEqual(["child", "grandchild"]);
  expect(result.closed).toBe(2);
  expect(result.launches).toBe(1);
  expect(result.events.at(-1)).toMatchObject({ exitCode: 143, timedOut: true, escalated: false, admission: "entered" });
  expect(result.events.some(event => event.status === "busy")).toBe(false);
});

test("a damaged private marker stream remains an error even when the real child exits zero", async () => {
  const result = await runLockScenario("malformed");
  expect(result.handshakes[0]).toMatchObject({ inherited: true });
  expect(result.events.at(-1)).toMatchObject({ exitCode: 0, admission: "unknown", error: "admission_stream_failed" });
  expect(result.events.some(event => event.status === "busy")).toBe(false);
});

test("spawn failures retain error telemetry and never claim non-admission", async () => {
  const result = await runLockScenario("spawn-error");
  expect(result.events.at(-1)).toMatchObject({ exitCode: null, admission: "unknown", error: "spawn_failed" });
  expect(result.events.some(event => event.status === "busy")).toBe(false);
});
