import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const cli = fileURLToPath(new URL("../../../src/engagement/engagement-cli.ts", import.meta.url));
const env = { SNS_ENV_PATH: "/dev/null", SNS_DATA_DIR: "/dev/null", SNS_OPERATION_MODE: "review" };

test("import ignores ambient arguments, does not fetch, and returns control", () => {
  for (const args of [["--unknown-option"], ["status"]]) {
    const script = `
      Bun.argv = [process.execPath, "importer", ...${JSON.stringify(args)}];
      globalThis.fetch = () => { throw new Error("unexpected network call"); };
      await import(${JSON.stringify(cli)});
      console.log("import-complete");
    `;
    const child = spawnSync(process.execPath, ["-e", script], { env, encoding: "utf8", timeout: 10000 });
    expect({ status: child.status, stdout: child.stdout, stderr: child.stderr }).toEqual({
      status: 0, stdout: "import-complete\n", stderr: "",
    });
  }
});

test("direct execution retains the owner-review gate", () => {
  const child = spawnSync(process.execPath, [cli, "status", "--execute"], {
    env, encoding: "utf8", timeout: 10000,
  });
  expect(child.status).toBe(0);
  expect(child.stderr).toBe("");
  expect(JSON.parse(child.stdout)).toEqual({ status: "paused", reason: "owner_review_required" });
});
