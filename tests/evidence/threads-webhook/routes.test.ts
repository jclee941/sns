import { expect, onTestFinished, test } from "bun:test";
import { createHmac } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { createThreadsWebhookInbox } from "../../../src/integrations/threads-webhook-inbox";
import { createTempDir, removeTempDir } from "../shared/temp-dir";

test("the actual auth server verifies and records webhooks while keeping health available", async () => {
  const root = await createTempDir("webhook-route-");
  onTestFinished(() => removeTempDir(root));
  const dataDir = join(root, "data"), envPath = join(root, "runtime.env");
  const config = { THREADS_APP_ID: "fixture-app", THREADS_APP_SECRET: "fixture-secret", SNS_THREADS_WEBHOOK_VERIFY_TOKEN: "fixture-token" };
  await mkdir(join(dataDir, "media"), { recursive: true });
  await writeFile(envPath, Object.entries(config).map(([key, value]) => `${key}=${value}\n`).join(""), { mode: 0o600 });
  const child = Bun.spawn([process.execPath, resolve(import.meta.dir, "../../../src/integrations/threads-auth.ts")], {
    env: { SNS_ENV_PATH: envPath, SNS_DATA_DIR: dataDir, SNS_AUTH_HOST: "127.0.0.1", SNS_AUTH_PORT: "0", NODE_ENV: "production" },
    stdin: "ignore", stdout: "pipe", stderr: "pipe",
  });
  onTestFinished(async () => { if (child.exitCode === null) child.kill("SIGKILL"); await child.exited; });
  const reader = child.stdout.getReader(), decoder = new TextDecoder();
  const deadline = setTimeout(() => child.kill("SIGKILL"), 5000);
  let output = "", address: string | undefined;
  try {
    while (address === undefined) {
      const chunk = await reader.read();
      if (chunk.done) throw new Error(`Server exited before readiness: ${await new Response(child.stderr).text()}`);
      output += decoder.decode(chunk.value, { stream: true });
      address = output.match(/http:\/\/127\.0\.0\.1:\d+\//)?.[0];
    }
  } finally { clearTimeout(deadline); reader.releaseLock(); }
  const url = new URL("/webhook", address);
  url.search = new URLSearchParams({ "hub.mode": "subscribe", "hub.verify_token": config.SNS_THREADS_WEBHOOK_VERIFY_TOKEN,
    "hub.challenge": "wire-challenge" }).toString();
  const verified = await fetch(url);
  expect(verified.status).toBe(200);
  expect(await verified.text()).toBe("wire-challenge");
  expect(verified.headers.get("cache-control")).toBe("no-store");
  url.searchParams.set("hub.verify_token", "wrong");
  expect((await fetch(url)).status).toBe(403);
  const raw = JSON.stringify({ app_id: config.THREADS_APP_ID, topic: "moderate", target_id: "reply", subscription_id: "subscription",
    time: 1, values: { field: "replies", value: { id: "123" } } });
  const endpoint = new URL("/webhook", address);
  expect((await fetch(endpoint, { method: "POST", body: raw })).status).toBe(403);
  const signed = { method: "POST", body: raw, headers: { "x-hub-signature-256":
    `sha256=${createHmac("sha256", config.THREADS_APP_SECRET).update(raw).digest("hex")}` } };
  expect((await fetch(endpoint, signed)).status).toBe(200);
  expect((await fetch(endpoint, signed)).status).toBe(200);
  const received = await createThreadsWebhookInbox(dataDir).pending(config.THREADS_APP_ID, 10);
  expect(received).toHaveLength(1);
  expect(received[0]?.payload).toEqual(JSON.parse(raw));
  expect(await (await fetch(new URL("/", address))).text()).toBe("ok");
});
