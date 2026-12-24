import { mkdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { writeFileAtomic } from "../config/atomic-file";
import { isRecord, threadsId } from "../config/record";

export const PUBLISH_MEDIA_BLOCK_THRESHOLD = 3;

export type PublishMediaHealth =
  | {
    readonly version: 1;
    readonly accountId: string;
    readonly status: "healthy";
    readonly observedAt: number;
  }
  | {
    readonly version: 1;
    readonly accountId: string;
    readonly status: "blocked";
    readonly reason: "media_unavailable";
    readonly since: number;
    readonly observedAt: number;
    readonly count: number;
  };

const nonNegativeInteger = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

/** Path to the account's durable public-media availability observation file. */
export function publishMediaHealthPath(dataDir: string, accountId: string): string {
  if (!threadsId(accountId)) throw new Error("invalid_publish_media_health");
  return join(dataDir, `publish-media-health-${accountId}.json`);
}

function parsePublishMediaHealth(value: unknown, accountId: string): PublishMediaHealth {
  if (!threadsId(accountId) || !isRecord(value) || value["version"] !== 1 || value["accountId"] !== accountId ||
    !nonNegativeInteger(value["observedAt"])) {
    throw new Error("invalid_publish_media_health");
  }
  if (value["status"] === "healthy") {
    if (Object.keys(value).length !== 4) throw new Error("invalid_publish_media_health");
    return { version: 1, accountId, status: "healthy", observedAt: value["observedAt"] };
  }
  if (value["status"] === "blocked" && Object.keys(value).length === 7 &&
    value["reason"] === "media_unavailable" && nonNegativeInteger(value["since"]) &&
    value["observedAt"] >= value["since"] && nonNegativeInteger(value["count"]) && value["count"] >= 1) {
    return {
      version: 1,
      accountId,
      status: "blocked",
      reason: "media_unavailable",
      since: value["since"],
      observedAt: value["observedAt"],
      count: value["count"],
    };
  }
  throw new Error("invalid_publish_media_health");
}

/** Reads the account's public-media health receipt; returns null when absent and throws on corruption or binding mismatch. */
export async function readPublishMediaHealth(dataDir: string, accountId: string): Promise<PublishMediaHealth | null> {
  const path = publishMediaHealthPath(dataDir, accountId);
  let text: string;
  try { text = await readFile(path, "utf8"); }
  catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return null;
    throw error;
  }
  try { return parsePublishMediaHealth(JSON.parse(text), accountId); }
  catch (error) {
    if (error instanceof SyntaxError) throw new Error("invalid_publish_media_health");
    throw error;
  }
}

/** Records a pre-dispatch `media_unavailable` stop, preserving the incident start timestamp across consecutive failures. */
export async function recordPublishMediaBlocked(dataDir: string, accountId: string, now: number): Promise<void> {
  if (!nonNegativeInteger(now)) throw new Error("invalid_publish_media_health");
  const path = publishMediaHealthPath(dataDir, accountId);
  const existing = await readPublishMediaHealth(dataDir, accountId).catch(() => null);
  const next: PublishMediaHealth = existing !== null && existing.status === "blocked"
    ? {
      version: 1,
      accountId,
      status: "blocked",
      reason: "media_unavailable",
      since: Math.min(existing.since, now),
      observedAt: Math.max(existing.observedAt, now),
      count: existing.count + 1,
    }
    : {
      version: 1,
      accountId,
      status: "blocked",
      reason: "media_unavailable",
      since: now,
      observedAt: now,
      count: 1,
    };
  await mkdir(dataDir, { recursive: true });
  await writeFileAtomic(path, JSON.stringify(next) + "\n");
}

/** Records that every staged slide was served cleanly over the public origin, clearing any prior media block streak. */
export async function recordPublishMediaHealthy(dataDir: string, accountId: string, now: number): Promise<void> {
  if (!nonNegativeInteger(now)) throw new Error("invalid_publish_media_health");
  const path = publishMediaHealthPath(dataDir, accountId);
  const existing = await readPublishMediaHealth(dataDir, accountId).catch(() => null);
  if (existing !== null && existing.status === "healthy" && existing.observedAt >= now) return;
  await mkdir(dataDir, { recursive: true });
  await writeFileAtomic(path, JSON.stringify({ version: 1, accountId, status: "healthy", observedAt: now }) + "\n");
}
