import { afterEach, expect, test } from "bun:test";
import { readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { createThreadsWebhookInbox, WEBHOOK_CONSUMED_RETENTION_MS } from "../../../src/integrations/threads-webhook-inbox";
import { createTempDir, removeTempDir } from "../shared/temp-dir";

const dirs: string[] = [];
afterEach(async () => { await Promise.all(dirs.splice(0).map(dir => removeTempDir(dir))); });
const DAY = 86_400_000, NOW = 1_800_000_000_000;
const raw = (n: number) => new TextEncoder().encode(JSON.stringify({ app_id: "app", n }));
async function fixture() {
  const dir = await createTempDir("webhook-retention-"); dirs.push(dir);
  return { dir, inbox: createThreadsWebhookInbox(dir) };
}
const files = async (dir: string) => (await readdir(join(dir, "threads-webhooks"))).length;

test("consumed receipts past retention are deleted while recent and unconsumed ones stay", async () => {
  const { dir, inbox } = await fixture();
  const old = await inbox.record(raw(1), NOW - 30 * DAY), fresh = await inbox.record(raw(2), NOW - 3 * DAY);
  const stale = await inbox.record(raw(3), NOW - 30 * DAY);
  await inbox.acknowledge(old.id, "queued", NOW - 20 * DAY);
  await inbox.acknowledge(fresh.id, "ignored", NOW - 2 * DAY);
  expect(await files(dir)).toBe(5);

  const pending = await inbox.pending("app", 10, NOW);
  expect(pending.map(item => item.id)).toEqual([stale.id]);
  const names = (await readdir(join(dir, "threads-webhooks"))).sort();
  expect(names).toEqual([`${fresh.id}.ack`, `${fresh.id}.json`, `${stale.id}.json`].sort());
});

test("retention boundary is exclusive and an unconsumed receipt is never pruned however old", async () => {
  const { dir, inbox } = await fixture();
  const edge = await inbox.record(raw(1), 0), ancient = await inbox.record(raw(2), 0);
  await inbox.acknowledge(edge.id, "queued", NOW - WEBHOOK_CONSUMED_RETENTION_MS);
  await inbox.pending("app", 10, NOW);
  expect(await files(dir)).toBe(3);
  const later = await inbox.pending("app", 10, NOW + 1);
  expect(later.map(item => item.id)).toEqual([ancient.id]);
  expect(await files(dir)).toBe(1);
});

test("an orphan acknowledgement left by an interrupted prune is cleaned, but a fresh orphan still fails", async () => {
  const { dir, inbox } = await fixture();
  const a = await inbox.record(raw(1), 0);
  await inbox.acknowledge(a.id, "queued", 5);
  await rm(join(dir, "threads-webhooks", `${a.id}.json`));
  await inbox.pending("app", 10, NOW);
  expect(await files(dir)).toBe(0);

  const b = await inbox.record(raw(2), NOW);
  await inbox.acknowledge(b.id, "queued", NOW);
  await rm(join(dir, "threads-webhooks", `${b.id}.json`));
  await expect(inbox.pending("app", 10, NOW)).rejects.toThrow();
});
