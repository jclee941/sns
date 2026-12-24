import { expect, test } from "bun:test";
import { stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { saveJobOutcome } from "../../../src/runtime/job-outcomes";
import { createTempDir, removeTempDir } from "../shared/temp-dir";

const outcome = { job: "activity-report", runId: "run-1", finishedAt: 1_000, exitCode: 0, timedOut: false, error: null, reason: null } as const;

test("a missing outcomes directory is created private (0700)", async () => {
  const root = await createTempDir("outcomes-");
  try {
    const directory = join(root, "nested", "scheduler-outcomes");
    await saveJobOutcome(directory, outcome);
    expect((await stat(directory)).mode & 0o777).toBe(0o700);
  } finally { await removeTempDir(root); }
});

test("an unwritable directory is reported with its own error, not as a generic failure", async () => {
  const root = await createTempDir("outcomes-");
  try {
    const blocker = join(root, "file");
    await writeFile(blocker, "x");
    // ENOTDIR stays the raw error: only EACCES/EROFS are renamed.
    await expect(saveJobOutcome(join(blocker, "dir"), outcome)).rejects.toMatchObject({ code: "ENOTDIR" });
  } finally { await removeTempDir(root); }
});
