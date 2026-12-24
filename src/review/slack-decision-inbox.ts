import { mkdir, readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { writeFileAtomic } from "../config/atomic-file";
import { acquireFileLock } from "../config/file-lock";
import { isRecord as object } from "../config/record";
import type { SlackButtonAction, SlackMessageEvent, SlackSlashCommand } from "./slack-socket";
import type { SlackBlock } from "./slack-format";

export const DEFAULT_INBOX_MAX_ATTEMPTS = 5;
const MAX_RETAINED_FAILED = 50;

export class SlackDecisionInboxError extends Error {
  constructor(readonly reason: "invalid_slack_inbox") {
    super(`Slack decision inbox failure: ${reason}`);
  }
}

export type SlackInboxPayload =
  | { readonly kind: "interactive"; readonly action: SlackButtonAction }
  | { readonly kind: "message"; readonly message: SlackMessageEvent }
  | { readonly kind: "slash"; readonly command: SlackSlashCommand };

export interface SlackInboxEntry {
  readonly eventId: string;
  readonly receivedAt: number;
  readonly attempts: number;
  readonly status: "pending" | "failed";
  readonly lastAttemptAt?: number;
  readonly lastError?: string;
  readonly payload: SlackInboxPayload;
}

export interface SlackInboxState {
  readonly version: 1;
  readonly entries: readonly SlackInboxEntry[];
}

export interface SlackInboxAppendInput {
  readonly eventId: string;
  readonly receivedAt: number;
  readonly payload: SlackInboxPayload;
}

const isNonEmptyString = (value: unknown, max = 4096): value is string =>
  typeof value === "string" && value.length > 0 && value.length <= max;
const isNonNegSafeInt = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

function validBlocks(value: unknown): value is readonly SlackBlock[] | undefined {
  if (value === undefined) return true;
  return Array.isArray(value) && value.every(block => object(block) && typeof block["type"] === "string");
}

function validPayload(value: unknown): value is SlackInboxPayload {
  if (!object(value) || typeof value["kind"] !== "string") return false;
  if (value["kind"] === "interactive") {
    const action = value["action"];
    if (!object(action) || !isNonEmptyString(action["eventId"], 256) || typeof action["originalText"] !== "string" ||
      !validBlocks(action["originalBlocks"])) return false;
    const press = action["press"];
    return object(press) && isNonEmptyString(press["queryId"], 256) && isNonEmptyString(press["fromId"], 128) &&
      isNonEmptyString(press["chatId"], 128) && press["threadId"] === null &&
      isNonEmptyString(press["messageId"], 128) && isNonEmptyString(press["data"], 512);
  }
  if (value["kind"] === "message") {
    const message = value["message"];
    return object(message) && isNonEmptyString(message["eventId"], 256) && isNonEmptyString(message["userId"], 128) &&
      isNonEmptyString(message["channelId"], 128) && isNonEmptyString(message["ts"], 128) &&
      typeof message["text"] === "string" && isNonNegSafeInt(message["eventTimeMs"]);
  }
  if (value["kind"] === "slash") {
    const command = value["command"];
    return object(command) && isNonEmptyString(command["command"], 128) && typeof command["text"] === "string" &&
      isNonEmptyString(command["userId"], 128) && isNonEmptyString(command["channelId"], 128) &&
      isNonEmptyString(command["triggerId"], 256) &&
      (command["responseUrl"] === undefined || typeof command["responseUrl"] === "string");
  }
  return false;
}

function validEntry(value: unknown): value is SlackInboxEntry {
  if (!object(value)) return false;
  return isNonEmptyString(value["eventId"], 256) &&
    isNonNegSafeInt(value["receivedAt"]) &&
    isNonNegSafeInt(value["attempts"]) &&
    (value["status"] === "pending" || value["status"] === "failed") &&
    (value["lastAttemptAt"] === undefined || isNonNegSafeInt(value["lastAttemptAt"])) &&
    (value["lastError"] === undefined || isNonEmptyString(value["lastError"], 128)) &&
    validPayload(value["payload"]);
}

function parseInbox(raw: string): SlackInboxState {
  let value: unknown;
  try { value = JSON.parse(raw); } catch { throw new SlackDecisionInboxError("invalid_slack_inbox"); }
  if (!object(value) || value["version"] !== 1 || !Array.isArray(value["entries"]) ||
    !value["entries"].every(validEntry)) throw new SlackDecisionInboxError("invalid_slack_inbox");
  const seen = new Set<string>();
  for (const entry of value["entries"]) {
    if (seen.has(entry.eventId)) throw new SlackDecisionInboxError("invalid_slack_inbox");
    seen.add(entry.eventId);
  }
  return value as unknown as SlackInboxState;
}

/** Path of the durable Slack inbox stored beside the button offset cursor. */
export const slackInboxPath = (offsetPath: string): string =>
  join(dirname(offsetPath), "review-buttons-slack-inbox.json");

/** Durable queue for ACKed Slack events under its own flock (never the account lock), written at mode 0600. */
export function createSlackDecisionInbox(path: string, options: { readonly maxAttempts?: number } = {}) {
  const maxAttempts = options.maxAttempts ?? DEFAULT_INBOX_MAX_ATTEMPTS;
  if (!Number.isSafeInteger(maxAttempts) || maxAttempts < 1) throw new RangeError("maxAttempts must be >= 1");

  const readUnsafe = async (): Promise<SlackInboxState> => {
    let text: string;
    try { text = await readFile(path, "utf8"); } catch (error) {
      if (error instanceof Error && "code" in error && error.code === "ENOENT") return { version: 1, entries: [] };
      throw error;
    }
    return parseInbox(text);
  };

  const writeUnsafe = async (state: SlackInboxState): Promise<void> => {
    parseInbox(JSON.stringify(state));
    await writeFileAtomic(path, JSON.stringify(state) + "\n", { mode: 0o600, exactMode: true, sync: "file+dir" });
  };

  const withLock = async <T>(work: () => Promise<T>): Promise<T> => {
    await mkdir(dirname(path), { recursive: true, mode: 0o700 });
    const lock = await acquireFileLock(`${path}.flock`, { wait: true });
    if (!lock) throw new SlackDecisionInboxError("invalid_slack_inbox");
    try { return await work(); } finally { await lock.close(); }
  };

  return {
    path,
    maxAttempts,
    read(): Promise<SlackInboxState> {
      return withLock(readUnsafe);
    },
    pending(): Promise<readonly SlackInboxEntry[]> {
      return withLock(async () => (await readUnsafe()).entries.filter(entry => entry.status === "pending"));
    },
    append(input: SlackInboxAppendInput): Promise<{ readonly added: boolean; readonly entry: SlackInboxEntry }> {
      return withLock(async () => {
        const state = await readUnsafe();
        const existing = state.entries.find(entry => entry.eventId === input.eventId);
        if (existing !== undefined) return { added: false, entry: existing };
        const entry: SlackInboxEntry = {
          eventId: input.eventId,
          receivedAt: input.receivedAt,
          attempts: 0,
          status: "pending",
          payload: input.payload,
        };
        await writeUnsafe({ version: 1, entries: [...state.entries, entry] });
        return { added: true, entry };
      });
    },
    settle(eventId: string): Promise<boolean> {
      return withLock(async () => {
        const state = await readUnsafe();
        const next = state.entries.filter(entry => entry.eventId !== eventId);
        if (next.length === state.entries.length) return false;
        await writeUnsafe({ version: 1, entries: next });
        return true;
      });
    },
    recordFailure(eventId: string, error: string, at: number): Promise<{ readonly found: boolean; readonly terminal: boolean; readonly attempts: number }> {
      return withLock(async () => {
        const state = await readUnsafe();
        const index = state.entries.findIndex(entry => entry.eventId === eventId);
        if (index < 0) return { found: false, terminal: false, attempts: 0 };
        const current = state.entries[index]!;
        const attempts = current.attempts + 1;
        const terminal = attempts >= maxAttempts;
        const updated: SlackInboxEntry = {
          ...current,
          attempts,
          status: terminal ? "failed" : "pending",
          lastAttemptAt: at,
          lastError: error.slice(0, 128) || "event_failed",
        };
        const entries = state.entries.map((entry, i) => (i === index ? updated : entry));
        const failed = entries.filter(entry => entry.status === "failed");
        const pruned = failed.length <= MAX_RETAINED_FAILED ? entries
          : entries.filter(entry => entry.status !== "failed" || failed.slice(-MAX_RETAINED_FAILED).includes(entry));
        await writeUnsafe({ version: 1, entries: pruned });
        return { found: true, terminal, attempts };
      });
    },
  };
}
