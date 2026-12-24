import { expect, test } from "bun:test";
import { mkdir } from "node:fs/promises";
import { join, resolve } from "node:path";
import { createTempDir, removeTempDir } from "../shared/temp-dir";

const authModule = resolve(import.meta.dir, "../../../src/integrations/threads-auth.ts");

test("import does not validate OAuth paths until server construction", async () => {
  const child = Bun.spawn([process.execPath, "-e", `
    const { createAuthServer } = await import(${JSON.stringify(authModule)});
    try {
      createAuthServer(0, "127.0.0.1");
      throw new Error("Expected conflicting paths to be rejected");
    } catch (error) {
      if (error.operation !== "binding" || error.category !== "configuration") throw error;
      console.log("imported and rejected construction");
    }
  `], {
    env: { ...process.env, SNS_ENV_PATH: "/state/jieun.env" },
    stdin: "ignore", stdout: "pipe", stderr: "pipe",
  });
  const [stdout, stderr, exit] = await Promise.all([
    new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited,
  ]);
  expect({ exit, stdout, stderr }).toEqual({ exit: 0, stdout: "imported and rejected construction\n", stderr: "" });
});

test("OAuth pending state belongs to the server that issued it", async () => {
  const root = await createTempDir("sns-auth-isolation-");
  try {
    await mkdir(join(root, "media"));
    const envPath = join(root, "runtime.env");
    await Bun.write(envPath, "THREADS_APP_ID=123\nTHREADS_APP_SECRET=fixture\nTHREADS_REDIRECT_URI=https://example.test/threads/callback\n");
    const child = Bun.spawn([process.execPath, "-e", `
      const { createAuthServer } = await import(${JSON.stringify(authModule)});
      const a = createAuthServer(0, "127.0.0.1");
      const b = createAuthServer(0, "127.0.0.1");
      try {
        const login = await fetch(new URL("/threads/login", a.url), { redirect: "manual" });
        const state = new URL(login.headers.get("location")).searchParams.get("state");
        if (login.status !== 302 || !state) throw new Error("Login did not issue a state");
        const path = "/threads/callback?error=access_denied&state=" + encodeURIComponent(state);
        const foreign = await (await fetch(new URL(path, b.url))).text();
        const own = await (await fetch(new URL(path, a.url))).text();
        const replay = await (await fetch(new URL(path, a.url))).text();
        console.log(JSON.stringify({ foreign, own, replay }));
      } finally {
        await Promise.all([a.stop(true), b.stop(true)]);
      }
    `], {
      env: { ...process.env, SNS_ENV_PATH: envPath, SNS_DATA_DIR: root },
      stdin: "ignore", stdout: "pipe", stderr: "pipe",
    });
    const [stdout, stderr, exit] = await Promise.all([
      new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited,
    ]);
    expect({ exit, stderr: exit === 0 ? "" : stderr }).toEqual({ exit: 0, stderr: "" });
    const result = JSON.parse(stdout);
    expect(result.foreign).toContain("callback/invalid_request");
    expect(result.own).toContain("callback/denied");
    expect(result.replay).toContain("callback/invalid_request");
  } finally {
    await removeTempDir(root);
  }
});

test.each(["SIGTERM", "SIGINT"] as const)("auth server exits cleanly after %s", async signal => {
  const root = await createTempDir("sns-auth-lifecycle-");
  const envPath = join(root, "runtime.env");
  await Bun.write(envPath, "");
  await mkdir(join(root, "media"));
  const child = Bun.spawn([process.execPath, resolve(import.meta.dir, "../../../src/integrations/threads-auth.ts")], {
    env: { ...process.env, SNS_ENV_PATH: envPath, SNS_DATA_DIR: root, SNS_AUTH_HOST: "127.0.0.1", SNS_AUTH_PORT: "0" },
    stdin: "ignore", stdout: "pipe", stderr: "pipe",
  });
  const reader = child.stdout.getReader();
  const deadline = setTimeout(() => child.kill("SIGKILL"), 5000);
  try {
    const decoder = new TextDecoder();
    let output = "", address: string | undefined;
    while (!address) {
      const chunk = await reader.read();
      if (chunk.done) throw new Error("Server exited before its listening address");
      output += decoder.decode(chunk.value, { stream: true });
      address = output.match(/http:\/\/127\.0\.0\.1:\d+\//)?.[0];
    }
    const response = await fetch(new URL("__lifecycle_ready", address));
    expect(response.status).toBe(404);
    await response.arrayBuffer();
    const exited = child.exited;
    child.kill(signal);
    expect(await exited).toBe(0);
  } finally {
    clearTimeout(deadline);
    if (child.exitCode === null) child.kill("SIGKILL");
    await child.exited;
    reader.releaseLock();
    await removeTempDir(root);
  }
}, 8000);
