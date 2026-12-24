import { expect, onTestFinished, test } from "bun:test";
import { createHmac } from "node:crypto";
import { createThreadsWebhookHandler } from "../../../src/integrations/threads-webhook";
import { createThreadsWebhookInbox } from "../../../src/integrations/threads-webhook-inbox";
import { createTempDir, removeTempDir } from "../shared/temp-dir";

const APP = "4242", SECRET = "synthetic-log-secret", TOKEN = "synthetic-log-token", TEXT = "private comment text";

test("every webhook outcome logs its reason without body text, signatures, tokens or secrets", async () => {
  // Given: a real inbox in a temporary directory and a handler whose log lines are captured.
  const dir = await createTempDir("webhook-log-");
  onTestFinished(() => removeTempDir(dir));
  const inbox = createThreadsWebhookInbox(dir), lines: Readonly<Record<string, unknown>>[] = [];
  const handler = createThreadsWebhookHandler({ inbox, now: () => 1_793_000_000_000, log: line => { lines.push(line); },
    environment: async () => ({ THREADS_APP_ID: APP, THREADS_APP_SECRET: SECRET, SNS_THREADS_WEBHOOK_VERIFY_TOKEN: TOKEN }) });
  const envelope = (appId: unknown) => JSON.stringify({ app_id: appId, topic: "moderate", target_id: "1", subscription_id: "2", time: 3,
    values: { field: "replies", value: { id: "5", text: TEXT } } });
  const post = (body: string, secret = SECRET) => handler(new Request("https://callback.invalid/webhook", { method: "POST", body,
    headers: { "x-hub-signature-256": "sha256=" + createHmac("sha256", secret).update(body).digest("hex") } }));
  const verify = new URL("https://callback.invalid/webhook");
  verify.search = new URLSearchParams({ "hub.mode": "subscribe", "hub.verify_token": TOKEN, "hub.challenge": "c" }).toString();
  // When: a verification, an unsigned post, a wrong-secret post, a foreign app, a numeric app ID and a valid post arrive.
  const responses = [await handler(new Request(verify)),
    await handler(new Request("https://callback.invalid/webhook", { method: "POST", body: "{}" })),
    await post(envelope(APP), "other-secret"), await post(envelope("9999")), await post(envelope(Number(APP))), await post(envelope(APP)),
    await post(JSON.stringify({ app_id: APP, topic: "moderate", target_id: "1", subscription_id: "2", time: 4,
      values: [{ field: "replies", value: { id: "5", text: TEXT } }] })),
    await post(JSON.stringify({ app_id: APP, topic: "moderate", target_id: "1", subscription_id: "2", time: 5, values: [] }))];
  // Then: each response has one reason line, a mismatched app is named, and nothing private is written.
  expect(responses.map(response => response.status)).toEqual([200, 403, 403, 400, 400, 200, 200, 200]);
  expect(lines.map(line => [line.status, line.reason])).toEqual([[200, "verified"], [403, "signature_missing"],
    [403, "signature_mismatch"], [400, "envelope"], [400, "envelope"], [200, "stored"], [200, "stored"], [200, "stored_unrecognized"]]);
  expect([lines[6], lines[7]]).toEqual([expect.objectContaining({ topic: "moderate", field: "replies" }),
    expect.objectContaining({ values: "array:0" })]);
  expect([lines[3], lines[4]]).toEqual([expect.objectContaining({ appMatches: false, receivedAppId: "9999", appType: "string" }),
    expect.objectContaining({ appMatches: false, receivedAppId: APP, appType: "number" })]);
  expect(lines[5]).toMatchObject({ topic: "moderate", field: "replies" });
  expect(await inbox.pending(APP, 10)).toHaveLength(3);
  const logged = JSON.stringify(lines);
  for (const hidden of [SECRET, TOKEN, TEXT, "sha256="]) expect(logged).not.toContain(hidden);
});
