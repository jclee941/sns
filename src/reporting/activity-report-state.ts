// Delivery-only ledger for the log-only activity reporter: which immutable event batches were sent to which route/topic.
// It never holds drafts, journals or content; a crash or uncertain outcome permanently excludes the reserved batch.
import { mkdir, readFile, rmdir } from "node:fs/promises";
import { writeFileAtomic } from "../config/atomic-file";
import { dirname } from "node:path";
import { isRecord as record } from "../config/record";
import { isSlackChannelId, isSlackTs, type NotifyMessageId as ReviewMessageId } from "../integrations/notify";

export const TOPICS = ["스하리", "반하리", "게시기록", "팔로우기록", "좋아요기록"] as const;
export type Topic = typeof TOPICS[number];
export type TelegramReportRoute = { readonly provider?: "telegram"; readonly chatId: string; readonly topics: Readonly<Record<Topic, number>> };
export type SlackReportRoute = { readonly provider: "slack"; readonly topics: Readonly<Partial<Record<Topic, string>>> };
export type ReportRoute = TelegramReportRoute | SlackReportRoute;
/** `sending`: reserved before dispatch (a leftover one is an unknown outcome). `waiting`/`rejected`: positively not delivered. */
export type BatchState = "sending" | "sent" | "uncertain" | "rejected" | "waiting";
export interface BatchFailure {
  readonly phase: "verify" | "send" | "ledger";
  /** What the transport reported; `interrupted` marks a reservation found without a settlement. */
  readonly kind: "rejected" | "wait" | "uncertain" | "interrupted";
  readonly reason?: string;
}
export interface LedgerBatch {
  readonly id: string;
  readonly topic: Topic;
  readonly historical: boolean;
  readonly eventKeys: readonly string[];
  readonly state: BatchState;
  readonly reservedAt: number;
  readonly settledAt?: number;
  readonly messageId?: ReviewMessageId;
  /** Epoch ms before which no send is attempted (positive 429 refusal only). */
  readonly retryAfter?: number;
  readonly failure?: BatchFailure;
  /** Older not-delivered attempts of this topic that this reservation replaced. */
  readonly supersededFailures?: number;
}
export interface Ledger {
  readonly version: 1;
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly route: ReportRoute;
  readonly batches: readonly LedgerBatch[];
}
export class ActivityLedgerError extends Error {
  constructor(readonly reason: "invalid_ledger" | "route_mismatch" | "history_conflict" | "lock_required" | "busy" | "io") {
    super(`Activity ledger failure: ${reason}`);
  }
}
const invalid = (): never => { throw new ActivityLedgerError("invalid_ledger"); };
const time = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
const positive = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value > 0;
const known = <T extends string>(value: unknown, allowed: readonly T[]): value is T => allowed.some(item => item === value);

export function sameRoute(a: ReportRoute, b: ReportRoute): boolean {
  const providerA = a.provider === "slack" ? "slack" : "telegram";
  const providerB = b.provider === "slack" ? "slack" : "telegram";
  if (providerA !== providerB) return false;
  if (a.provider === "slack" && b.provider === "slack") {
    return TOPICS.every(topic => a.topics[topic] === b.topics[topic]);
  }
  if (a.provider !== "slack" && b.provider !== "slack") {
    return a.chatId === b.chatId && TOPICS.every(topic => a.topics[topic] === b.topics[topic]);
  }
  return false;
}
export function emptyLedger(route: ReportRoute, now: number): Ledger {
  return { version: 1, createdAt: now, updatedAt: now, route, batches: [] };
}
/** Events that must never be sent again for this topic: reserved, delivered or unknown. Rejected/waiting attempts do not cover. */
export function coveredKeys(ledger: Ledger | null, topic: Topic): Set<string> {
  const keys = new Set<string>();
  for (const batch of ledger?.batches ?? []) {
    if (batch.topic === topic && (batch.state === "sending" || batch.state === "sent" || batch.state === "uncertain")) {
      for (const key of batch.eventKeys) keys.add(key);
    }
  }
  return keys;
}
/** Latest refusal deadline still in the future, or null. Applies to the whole chat: 429 is a bot-wide refusal. */
export function holdUntil(ledger: Ledger | null, now: number): number | null {
  const waits = (ledger?.batches ?? []).flatMap(batch => batch.state === "waiting" && batch.retryAfter !== undefined && batch.retryAfter > now ? [batch.retryAfter] : []);
  return waits.length === 0 ? null : Math.max(...waits);
}

function parseRoute(value: unknown): ReportRoute {
  if (!record(value) || !record(value["topics"])) return invalid();
  const topics = value["topics"];
  if (value["provider"] === "slack") {
    const keys = Object.keys(topics);
    if (Object.keys(value).length !== 2 || keys.length === 0 || keys.length > TOPICS.length ||
      !keys.every(key => known(key, TOPICS) && isSlackChannelId(topics[key]))) return invalid();
    return {
      provider: "slack",
      topics: Object.fromEntries(keys.map(topic => [topic, topics[topic] as string])) as Partial<Record<Topic, string>>,
    };
  }
  if (Object.keys(topics).length !== TOPICS.length ||
    (value["provider"] !== undefined && value["provider"] !== "telegram") ||
    Object.keys(value).filter(key => key !== "provider").length !== 2 ||
    typeof value["chatId"] !== "string" || !/^-?[1-9]\d{0,15}$/.test(value["chatId"])) return invalid();
  const entries = TOPICS.map(topic => [topic, topics[topic]] as const);
  if (!entries.every(([, id]) => positive(id))) return invalid();
  return { chatId: value["chatId"], topics: Object.fromEntries(entries) as Record<Topic, number> };
}
function parseBatch(value: unknown): LedgerBatch {
  if (!record(value) || typeof value["id"] !== "string" || value["id"] === "" || !known(value["topic"], TOPICS) || typeof value["historical"] !== "boolean" ||
    !Array.isArray(value["eventKeys"]) || value["eventKeys"].length === 0 || !value["eventKeys"].every(key => typeof key === "string" && key !== "") ||
    new Set(value["eventKeys"]).size !== value["eventKeys"].length || !known(value["state"], ["sending", "sent", "uncertain", "rejected", "waiting"] as const) ||
    !time(value["reservedAt"])) return invalid();
  const allowed = ["id", "topic", "historical", "eventKeys", "state", "reservedAt", "settledAt", "messageId", "retryAfter", "failure", "supersededFailures"];
  if (!Object.keys(value).every(key => allowed.includes(key))) return invalid();
  const { state, settledAt, messageId, retryAfter, failure, supersededFailures } = value;
  if (supersededFailures !== undefined && !positive(supersededFailures)) return invalid();
  let parsedFailure: BatchFailure | undefined;
  if (failure !== undefined) {
    if (!record(failure) || !known(failure["phase"], ["verify", "send", "ledger"] as const) ||
      !known(failure["kind"], ["rejected", "wait", "uncertain", "interrupted"] as const) ||
      (failure["reason"] !== undefined && typeof failure["reason"] !== "string") ||
      !Object.keys(failure).every(key => key === "phase" || key === "kind" || key === "reason")) return invalid();
    parsedFailure = { phase: failure["phase"], kind: failure["kind"], ...(typeof failure["reason"] === "string" ? { reason: failure["reason"] } : {}) };
  }
  const base = { id: value["id"], topic: value["topic"], historical: value["historical"], eventKeys: value["eventKeys"] as string[],
    reservedAt: value["reservedAt"], ...(supersededFailures === undefined ? {} : { supersededFailures }) };
  const settled = time(settledAt) && settledAt >= base.reservedAt ? settledAt : undefined;
  switch (state) {
    case "sending":
      return settledAt === undefined && messageId === undefined && retryAfter === undefined && parsedFailure === undefined ? { ...base, state } : invalid();
    case "sent":
      return settled !== undefined && (positive(messageId) || isSlackTs(messageId)) && retryAfter === undefined && parsedFailure === undefined
        ? { ...base, state, settledAt: settled, messageId } : invalid();
    case "uncertain": case "rejected":
      return settled !== undefined && messageId === undefined && retryAfter === undefined && parsedFailure !== undefined
        ? { ...base, state, settledAt: settled, failure: parsedFailure } : invalid();
    case "waiting":
      return settled !== undefined && messageId === undefined && time(retryAfter) && parsedFailure?.kind === "wait"
        ? { ...base, state, settledAt: settled, retryAfter, failure: parsedFailure } : invalid();
    default: return invalid();
  }
}
export function parseLedger(value: unknown): Ledger {
  if (!record(value) || Object.keys(value).length !== 5 || value["version"] !== 1 || !time(value["createdAt"]) || !time(value["updatedAt"]) ||
    value["updatedAt"] < value["createdAt"] || !Array.isArray(value["batches"])) return invalid();
  const route = parseRoute(value["route"]);
  const batches = value["batches"].map(parseBatch);
  const ids = new Set<string>(), covered = new Set<string>();
  for (const batch of batches) {
    if (batch.state === "sent" && !(route.provider === "slack" ? isSlackTs(batch.messageId) : positive(batch.messageId))) return invalid();
    if (ids.has(batch.id)) return invalid();
    ids.add(batch.id);
    if (batch.state === "sending" || batch.state === "sent" || batch.state === "uncertain") {
      for (const key of batch.eventKeys) {
        const scoped = `${batch.topic}\u0000${key}`;
        if (covered.has(scoped)) return invalid(); // the same event delivered or reserved twice is a replay
        covered.add(scoped);
      }
    }
  }
  return { version: 1, createdAt: value["createdAt"], updatedAt: value["updatedAt"], route, batches };
}

function preserve(previous: Ledger, next: Ledger): void {
  const conflict = (): never => { throw new ActivityLedgerError("history_conflict"); };
  if (previous.createdAt !== next.createdAt || next.updatedAt < previous.updatedAt || !sameRoute(previous.route, next.route)) return conflict();
  const present = new Map(next.batches.map(batch => [batch.id, batch]));
  for (const before of previous.batches) {
    const after = present.get(before.id);
    switch (before.state) {
      case "sending":
        if (after === undefined || after.topic !== before.topic || after.reservedAt !== before.reservedAt || after.historical !== before.historical ||
          JSON.stringify(after.eventKeys) !== JSON.stringify(before.eventKeys)) return conflict();
        break;
      case "sent": case "uncertain":
        if (JSON.stringify(after) !== JSON.stringify(before)) return conflict();
        break;
      case "rejected": case "waiting":
        if (after !== undefined && JSON.stringify(after) !== JSON.stringify(before)) return conflict(); // may only be superseded
        break;
      default: return conflict();
    }
  }
}

function errno(error: unknown, code: string): boolean { return error instanceof Error && "code" in error && error.code === code; }

export interface LedgerStore {
  readonly read: () => Promise<Ledger | null>;
  readonly lock: () => Promise<boolean>;
  readonly save: (next: Ledger) => Promise<void>;
  readonly unlock: () => Promise<void>;
}
/** Exclusive directory lock plus atomic, synced replacement. A stale lock is never reclaimed, and a failed durable write
 * keeps ownership (unhealthy) so an operator inspects the ledger before anything else is sent. */
export function createLedgerStore(path: string): LedgerStore {
  const lockPath = `${path}.lock`, directory = dirname(path);
  let held = false, writing = false, healthy = true;
  const read = async (): Promise<Ledger | null> => {
    let text: string;
    try { text = await readFile(path, "utf8"); } catch (error) {
      if (errno(error, "ENOENT")) return null;
      throw new ActivityLedgerError("io");
    }
    try { return parseLedger(JSON.parse(text)); } catch (error) {
      if (error instanceof SyntaxError) return invalid();
      throw error;
    }
  };
  return {
    read,
    async lock() {
      if (held || writing) return false;
      try {
        await mkdir(directory, { recursive: true });
        await mkdir(lockPath, { mode: 0o700 });
        held = true;
        return true;
      } catch (error) {
        if (errno(error, "EEXIST")) return false;
        throw new ActivityLedgerError("io");
      }
    },
    async save(next) {
      if (!held) throw new ActivityLedgerError("lock_required");
      if (writing) throw new ActivityLedgerError("busy");
      if (!healthy) throw new ActivityLedgerError("io");
      writing = true;
      try {
        const parsed = parseLedger(JSON.parse(JSON.stringify(next)));
        const previous = await read();
        if (previous !== null) preserve(previous, parsed);
        try {
          await writeFileAtomic(path, JSON.stringify(parsed) + "\n", { sync: "file+dir", syncDirectory: directory });
        } catch {
          healthy = false;
          throw new ActivityLedgerError("io");
        }
      } finally { writing = false; }
    },
    async unlock() {
      if (!held) throw new ActivityLedgerError("lock_required");
      if (writing) throw new ActivityLedgerError("busy");
      if (!healthy) throw new ActivityLedgerError("io");
      held = false;
      try { await rmdir(lockPath); } catch { throw new ActivityLedgerError("io"); }
    },
  };
}
