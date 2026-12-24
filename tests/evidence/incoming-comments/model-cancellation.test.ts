import { expect, test } from "bun:test";
import { writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { createTempDir, removeTempDir } from "../shared/temp-dir";

test("the shared model transport observes its caller's cancellation before the default timeout", async () => {
  const root = await createTempDir("sns-model-cancel-");
  try {
    const envPath = join(root, "runtime.env");
    await writeFile(envPath, "CLIPROXY_API_KEY=fixture\nSNS_LLM_BASE_URL=https://fixture.invalid/v1\n");
    const program = `
      import { complete } from ${JSON.stringify(resolve(import.meta.dir, "../../../src/content/writer.ts"))};
      const ready = Promise.withResolvers(), controller = new AbortController(), reason = new Error("fixture_cancelled");
      globalThis.fetch = (_url, init) => new Promise((_resolve, reject) => {
        init.signal.addEventListener("abort", () => reject(init.signal.reason), { once: true });
        ready.resolve();
      });
      const result = complete([], { signal: controller.signal }).then(
        () => "unexpected_success", error => error === reason ? "cancelled" : "unexpected_failure");
      await ready.promise;
      controller.abort(reason);
      console.log(await result);`;
    const child = Bun.spawn([process.execPath, "--eval", program], {
      env: { ...process.env, SNS_ENV_PATH: envPath }, stdin: "ignore", stdout: "pipe", stderr: "pipe",
    });
    const [code, stdout, stderr] = await Promise.all([
      child.exited, new Response(child.stdout).text(), new Response(child.stderr).text(),
    ]);
    expect({ code, stdout: stdout.trim(), stderr }).toEqual({ code: 0, stdout: "cancelled", stderr: "" });
  } finally { await removeTempDir(root); }
});
