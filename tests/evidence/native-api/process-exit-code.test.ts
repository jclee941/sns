import { expect, test } from "bun:test";
import { processExitCode } from "../../../src/engagement/reciprocity-cli";

test.each([
  ["success", 0, "recorded", 0],
  ["success without status", 0, undefined, 0],
  ["blocked run-level stop", 1, "blocked", 1],
  ["recorded uncertain entry", 1, "recorded", 2],
  ["recorded rejected entry", 1, "recorded", 2],
  ["follow-back recorded failure", 1, "follow_back_recorded", 2],
  ["no_action with unavailable discovery", 1, "no_action", 2],
  ["deferred", 1, "deferred", 2],
  ["partial", 1, "partial", 2],
  ["uncertain", 1, "uncertain", 2],
  ["thrown failure", 1, "error", 1],
  ["busy", 1, "busy", 75],
  ["unresolved", 1, "unresolved", 1],
  ["nothing printed", 1, undefined, 1],
  ["unknown status", 1, "api_error", 1],
] as const)("%s", (_name, code, status, expected) => {
  expect(processExitCode({ code, status })).toBe(expected);
});

test("a blocked journal acquisition defers, while other blocked runs still fail", () => {
  expect(processExitCode({ code: 1, status: "blocked", journalBusy: true })).toBe(75);
  expect(processExitCode({ code: 1, status: "blocked", journalBusy: false })).toBe(1);
});
