import { createHash, randomUUID } from "node:crypto";
import { link, lstat, mkdir, open, readFile, readdir, unlink } from "node:fs/promises";
import { join } from "node:path";
import { isRecord as isObject } from "../config/record";

export type ThreadsWebhookReceipt = {
  readonly version: 1;
  readonly id: string;
  readonly receivedAt: number;
  readonly payload: Readonly<Record<string, unknown>>;
};

/** Consumed entries are kept this long before pending() prunes them. */
export const WEBHOOK_CONSUMED_RETENTION_MS = 14 * 86_400_000;
const idPattern = /^[a-f0-9]{64}$/;
const errorCode = (error: unknown) => error instanceof Error && "code" in error ? error.code : undefined;
const timestamp = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

async function syncDir(path: string) {
  const dir = await open(path, "r");
  try { await dir.sync(); } finally { await dir.close(); }
}

export function createThreadsWebhookInbox(dataDir: string) {
  const dir = join(dataDir, "threads-webhooks");
  async function prepare() {
    await mkdir(dir, { recursive: true, mode: 0o700 });
    await syncDir(dataDir);
  }
  async function install(name: string, value: unknown): Promise<boolean> {
    const temporary = join(dir, `.tmp-${randomUUID()}`);
    let installed = false;
    try {
      const file = await open(temporary, "wx", 0o600);
      try {
        await file.writeFile(JSON.stringify(value));
        await file.sync();
      } finally { await file.close(); }
      try { await link(temporary, join(dir, name)); installed = true; }
      catch (error) { if (errorCode(error) !== "EEXIST") throw error; }
      await syncDir(dir);
    } finally {
      try { await unlink(temporary); } catch (error) { if (errorCode(error) !== "ENOENT") throw error; }
    }
    return installed;
  }
  async function receipt(id: string): Promise<ThreadsWebhookReceipt> {
    if (!idPattern.test(id)) throw new Error("Invalid receipt ID");
    const path = join(dir, `${id}.json`), info = await lstat(path);
    if (!info.isFile() || info.isSymbolicLink() || (info.mode & 0o077) !== 0 || info.size > 2 * 1024 * 1024) throw new Error("Invalid receipt file");
    const value: unknown = JSON.parse(await readFile(path, "utf8"));
    if (!isObject(value) || value.version !== 1 || value.id !== id ||
        Object.keys(value).length !== 4 || !timestamp(value.receivedAt) ||
        !isObject(value.payload)) throw new Error("Invalid receipt");
    return { version: 1, id, receivedAt: value.receivedAt, payload: value.payload };
  }
  async function remove(path: string) {
    try { await unlink(path); } catch (error) { if (errorCode(error) !== "ENOENT") throw error; }
  }
  /** Acknowledgement time, or undefined while the receipt is unconsumed. */
  async function acknowledgedAt(id: string): Promise<number | undefined> {
    let value: unknown;
    try {
      const path = join(dir, `${id}.ack`), info = await lstat(path);
      if (!info.isFile() || info.isSymbolicLink() || (info.mode & 0o077) !== 0 || info.size > 4096) throw new Error("Invalid acknowledgement file");
      value = JSON.parse(await readFile(path, "utf8"));
    }
    catch (error) { if (errorCode(error) === "ENOENT") return undefined; throw error; }
    if (!isObject(value) || value.version !== 1 || value.id !== id ||
        (value.outcome !== "queued" && value.outcome !== "ignored") ||
        Object.keys(value).length !== 4 || !timestamp(value.at)) throw new Error("Invalid acknowledgement");
    return value.at;
  }
  return {
    /** Read-only signed interaction history, including receipts already handed to another worker. */
    async recent(appId: string, since: number): Promise<readonly ThreadsWebhookReceipt[]> {
      if (!timestamp(since)) throw new Error("Invalid receipt range");
      let names: string[];
      try { names = await readdir(dir); }
      catch (error) { if (errorCode(error) === "ENOENT") return []; throw error; }
      const found: ThreadsWebhookReceipt[] = [];
      for (const name of names) {
        const match = /^([a-f0-9]{64})\.json$/.exec(name);
        if (!match?.[1]) continue;
        const item = await receipt(match[1]);
        if (item.payload.app_id === appId && item.receivedAt >= since) found.push(item);
      }
      return found;
    },
    async record(raw: Uint8Array, receivedAt: number) {
      const id = createHash("sha256").update(raw).digest("hex");
      const payload: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(raw));
      if (!isObject(payload) || !timestamp(receivedAt) || raw.byteLength > 1024 * 1024) throw new Error("Invalid receipt");
      await prepare();
      const installed = await install(`${id}.json`, { version: 1, id, receivedAt, payload });
      if (!installed && JSON.stringify((await receipt(id)).payload) !== JSON.stringify(payload)) throw new Error("Receipt content changed");
      return { id, duplicate: !installed };
    },
    /** Unconsumed receipts, oldest first. Receipts acknowledged before the retention cutoff are deleted; unconsumed ones never are. */
    async pending(appId: string, limit: number, now: number = Date.now()): Promise<readonly ThreadsWebhookReceipt[]> {
      if (!Number.isSafeInteger(limit) || limit < 0) throw new Error("Invalid limit");
      let names: string[];
      try { names = await readdir(dir); }
      catch (error) { if (errorCode(error) === "ENOENT") return []; throw error; }
      const cutoff = now - WEBHOOK_CONSUMED_RETENTION_MS;
      const ids = new Set<string>(), acks: string[] = [];
      for (const name of names) {
        if (/^\.tmp-[0-9a-f-]{36}$/.test(name)) continue;
        const match = /^([a-f0-9]{64})\.(json|ack)$/.exec(name);
        const id = match?.[1];
        if (id === undefined) throw new Error("Invalid inbox filename");
        if (match?.[2] === "json") ids.add(id);
        else acks.push(id);
      }
      for (const id of acks) {
        if (ids.has(id)) continue;
        // Receipt is removed before its acknowledgement, so a crash can leave an expired orphan acknowledgement.
        const at = await acknowledgedAt(id);
        if (at !== undefined && at < cutoff) await remove(join(dir, `${id}.ack`));
        else await receipt(id);
      }
      const found: ThreadsWebhookReceipt[] = [];
      for (const id of ids) {
        const item = await receipt(id), at = await acknowledgedAt(id);
        if (at === undefined) { if (item.payload.app_id === appId) found.push(item); }
        else if (at < cutoff) { await remove(join(dir, `${id}.json`)); await remove(join(dir, `${id}.ack`)); }
      }
      return found.sort((a, b) => a.receivedAt - b.receivedAt || a.id.localeCompare(b.id)).slice(0, limit);
    },
    async acknowledge(id: string, outcome: "queued" | "ignored", at: number): Promise<void> {
      if (!idPattern.test(id) || (outcome !== "queued" && outcome !== "ignored") || !timestamp(at)) throw new Error("Invalid acknowledgement");
      await prepare();
      if (at < (await receipt(id)).receivedAt) throw new Error("Acknowledgement predates receipt");
      if (!await install(`${id}.ack`, { version: 1, id, outcome, at })) await acknowledgedAt(id);
    },
  };
}
