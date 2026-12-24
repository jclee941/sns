import { afterEach, expect, test } from "bun:test";
import { runNormalBrowser } from "../../../src/content/normal-browser-cli";

const saved = { ...process.env };
afterEach(() => { process.env = { ...saved }; });
const run = async (args: readonly string[], file: Record<string, string>, ambient: Record<string, string> = {}) => {
  delete process.env["SNS_INVITATION_POSTS_ENABLED"];
  delete process.env["SNS_OPERATION_MODE"];
  Object.assign(process.env, ambient);
  let opened = 0;
  const result = await runNormalBrowser(args, {
    dataDir: "/nonexistent-invitation-gate", now: () => 1793180000000,
    environment: async () => ({ SNS_PERSONA: "eunji", ...file }),
    publisher: async () => { opened += 1; throw new TypeError("publisher must not open"); },
    write: async () => { opened += 1; throw new TypeError("writer must not run"); },
  });
  return { result, opened };
};
const paused = { code: 0, value: { status: "paused", reason: "owner_review_required" } } as const;

test("review mode keeps every publication paused without the exact invitation-post grant", async () => {
  expect(await run(["run", "--execute", "--kind", "community"], {})).toEqual({ result: paused, opened: 0 });
  expect(await run(["run", "--execute", "--kind", "community"], { SNS_INVITATION_POSTS_ENABLED: "1" })).toEqual({ result: paused, opened: 0 });
  expect(await run(["run", "--execute", "--kind", "community"], { SNS_INVITATION_POSTS_ENABLED: "true" }, { SNS_INVITATION_POSTS_ENABLED: "false" }))
    .toEqual({ result: paused, opened: 0 });
});
test("review mode never publishes without per-post owner approval, even with the retired invitation grant", async () => {
  const grant = { SNS_INVITATION_POSTS_ENABLED: "true" };
  for (const args of [["run", "--execute", "--kind", "community"], ["run", "--execute", "--kind", "normal"], ["run", "--execute"]]) {
    expect(await run(args, grant)).toEqual({ result: paused, opened: 0 });
  }
});
