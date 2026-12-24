import { expect, test } from "bun:test";
import { processExitCode } from "../../../src/engagement/reciprocity-cli";

// A cooldown-only run reports `no_action` with code 0 (see follow-back/follow-refusal-guard.test.ts); even the
// target-scoped code 1 variant of that result maps to 2, never to the run-level failure 1 that triggers backoff.
test("a cooldown-only no_action result never exits as a run-level failure", () => {
  expect(processExitCode({ code: 0, status: "no_action" })).toBe(0);
  expect(processExitCode({ code: 1, status: "no_action" })).toBe(2);
  expect(processExitCode({ code: 0, status: "deferred" })).toBe(0);
});
