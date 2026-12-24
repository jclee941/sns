import { afterEach, expect, test } from "bun:test";
import { createHmac } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createThreadsWebhookInbox } from "../../../src/integrations/threads-webhook-inbox";
import { createThreadsWebhookHandler } from "../../../src/integrations/threads-webhook";
import { createTempDir, removeTempDir } from "../shared/temp-dir";

const dirs: string[] = [];
afterEach(async () => { await Promise.all(dirs.splice(0).map(dir => removeTempDir(dir))); });
const env = { THREADS_APP_ID: "app", THREADS_APP_SECRET: "secret", SNS_THREADS_WEBHOOK_VERIFY_TOKEN: "verify" };
const encoder = new TextEncoder();
const payload = (extra: Record<string, unknown> = {}) => ({
  app_id: "app", topic: "moderate", target_id: "target", time: 1, subscription_id: "subscription",
  values: { field: "replies", value: { text: "untrusted" } }, ...extra,
});
async function fixture() {
  const dir = await createTempDir("webhook-test-"); dirs.push(dir);
  const inbox = createThreadsWebhookInbox(dir);
  return { dir, inbox, handler: createThreadsWebhookHandler({ environment: async () => env, inbox, now: () => 10 }) };
}
function post(raw: string | Uint8Array, signature?: string) {
  const bytes = typeof raw === "string" ? encoder.encode(raw) : raw;
  return new Request("http://localhost/webhook", { method: "POST", body: Uint8Array.from(bytes),
    headers: { "x-hub-signature-256": signature ?? `sha256=${createHmac("sha256", env.THREADS_APP_SECRET).update(bytes).digest("hex")}` } });
}
const get = (query: string) => new Request(`http://localhost/webhook?${query}`);

test("GET validates singular parameters and verification token", async () => {
  const { handler } = await fixture();
  const valid = "hub.mode=subscribe&hub.verify_token=verify&hub.challenge=abc";
  const ok = await handler(get(valid));
  expect(ok.status).toBe(200); expect(await ok.text()).toBe("abc"); expect(ok.headers.get("cache-control")).toBe("no-store");
  expect((await handler(get(valid.replace("verify_token=verify", "verify_token=bad")))).status).toBe(403);
  expect((await handler(get("hub.mode=subscribe&hub.challenge=abc"))).status).toBe(400);
  expect((await handler(get(valid + "&hub.challenge=other"))).status).toBe(400);
  expect((await handler(get(valid + "&hub.verify_token=verify"))).status).toBe(400);
  expect((await handler(get(valid + "&x=1&x=2"))).status).toBe(400);
  expect((await handler(new Request("http://localhost/webhook", { method: "PUT" }))).status).toBe(405);
});

test("authenticated exact bytes, topics, and envelope validation", async () => {
  const { handler, inbox } = await fixture();
  const raw = ` ${JSON.stringify(payload())}\n`;
  expect((await handler(post(raw))).status).toBe(200);
  expect((await handler(post(raw))).status).toBe(200);
  expect((await handler(post(JSON.stringify(payload({ topic: "interaction", values: { field: "mentions", value: {} } }))))).status).toBe(200);
  for (const field of ["delete", "publish"]) {
    expect((await handler(post(JSON.stringify(payload({ topic: field === "publish" ? "interaction" : "moderate",
      values: { field, value: {} } }))))).status).toBe(200);
  }
  const signed = `sha256=${createHmac("sha256", env.THREADS_APP_SECRET).update(raw).digest("hex")}`;
  expect((await handler(post(raw + " ", signed))).status).toBe(403);
  expect((await handler(post(raw, "sha256=" + "0".repeat(64)))).status).toBe(403);
  expect((await handler(new Request("http://localhost/webhook", { method: "POST", body: raw }))).status).toBe(403);
  for (const bad of [payload({ app_id: "other" }), payload({ topic: "other" }), payload({ time: -1 }), payload({ time: 1.5 })]) {
    expect((await handler(post(JSON.stringify(bad)))).status).toBe(400);
  }
  // Authenticated envelopes keep any values shape for inspection instead of being rejected and retried by Meta.
  for (const odd of [payload({ values: [] }), payload({ values: { field: "publish", value: {} } }),
    payload({ topic: "interaction", values: { field: "replies", value: {} } }),
    payload({ values: { field: "other", value: {} } }), payload({ values: { field: ["replies"], value: {} } }),
    payload({ values: { field: "replies", value: null } }), payload({ values: undefined })]) {
    expect((await handler(post(JSON.stringify(odd)))).status).toBe(200);
  }
  expect((await handler(post("{bad"))).status).toBe(400);
  expect((await inbox.pending("app", 20)).length).toBe(11);
});

test("bounded streaming and unavailable configuration or storage fail closed", async () => {
  const { handler, inbox, dir } = await fixture();
  expect((await handler(post(new Uint8Array(1024 * 1024 + 1)))).status).toBe(413);
  const stream = new ReadableStream<Uint8Array>({ start(controller) {
    controller.enqueue(new Uint8Array(700_000)); controller.enqueue(new Uint8Array(400_000)); controller.close();
  } });
  const request = new Request("http://localhost/webhook", { method: "POST", body: stream,
    headers: { "x-hub-signature-256": "sha256=" + "0".repeat(64) } });
  expect((await handler(request)).status).toBe(413);
  const unavailable = createThreadsWebhookHandler({ environment: async () => { throw new Error("private"); }, inbox });
  expect((await unavailable(get("x=1"))).status).toBe(503);
  const incomplete = createThreadsWebhookHandler({ environment: async () => ({}), inbox });
  expect((await incomplete(post("{}"))).status).toBe(503);
  const blocked = join(dir, "file"); await writeFile(blocked, "x");
  const failing = createThreadsWebhookHandler({ environment: async () => env, inbox: createThreadsWebhookInbox(blocked) });
  expect((await failing(post(JSON.stringify(payload())))).status).toBe(503);
});

test("concurrent duplicates survive restart and acknowledgements are terminal", async () => {
  const { dir, inbox } = await fixture();
  const raw = encoder.encode(JSON.stringify(payload()));
  const results = await Promise.all(Array.from({ length: 8 }, (_, i) => inbox.record(raw, 100 + i)));
  expect(results.filter(result => !result.duplicate)).toHaveLength(1);
  const first = results[0];
  if (first === undefined) throw new Error("Missing fixture receipt");
  const id = first.id;
  const stored = await readFile(join(dir, "threads-webhooks", `${id}.json`), "utf8");
  const restarted = createThreadsWebhookInbox(dir);
  expect((await restarted.record(raw, 100)).duplicate).toBe(true);
  expect(await readFile(join(dir, "threads-webhooks", `${id}.json`), "utf8")).toBe(stored);
  const other = await restarted.record(encoder.encode(JSON.stringify(payload({ target_id: "other" }))), 10);
  await restarted.record(encoder.encode(JSON.stringify(payload({ app_id: "else" }))), 0);
  expect((await restarted.pending("app", 1, 300))[0]?.id).toBe(other.id);
  expect((await restarted.pending("app", 10, 300)).length).toBe(2);
  await restarted.acknowledge(id, "queued", 200);
  await restarted.acknowledge(id, "ignored", 201);
  expect((await restarted.pending("app", 10, 300)).map(item => item.id)).toEqual([other.id]);
  expect(JSON.parse(await readFile(join(dir, "threads-webhooks", `${id}.ack`), "utf8")).outcome).toBe("queued");
  expect(await readFile(join(dir, "threads-webhooks", `${id}.json`), "utf8")).toBe(stored);
  await expect(restarted.record(raw, -1)).rejects.toThrow();
  await expect(restarted.acknowledge(other.id, "queued", 9)).rejects.toThrow();
  await expect(restarted.acknowledge("../bad", "queued", 1)).rejects.toThrow();
  await writeFile(join(dir, "threads-webhooks", "unexpected.json"), "{}");
  await expect(restarted.pending("app", 10)).rejects.toThrow();
});
