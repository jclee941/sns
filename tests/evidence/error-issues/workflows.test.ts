import { expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";

test("issue workflow serializes globally and per-issue autofix workflow never cancels its running attempt", async () => {
  const root = resolve(import.meta.dir, "../../..");
  const issues = await readFile(`${root}/.github/workflows/error-issues.yml`, "utf8");
  const autofix = await readFile(`${root}/.github/workflows/autofix.yml`, "utf8");
  expect(issues).toContain("concurrency:\n  group: error-issues\n  cancel-in-progress: false");
  expect(autofix).toContain("concurrency:\n  group: autofix-${{ inputs.issue_number }}\n  cancel-in-progress: false");
  expect(issues).toContain("max-parallel: 1");
  expect(issues).toContain('cron: "0 */6 * * *"');
  expect(issues).toContain("uses: ./.github/workflows/autofix.yml");
  expect(autofix).toContain("persist-credentials: false");
});
