import { isRecord as object } from "../config/record";
import type { ButtonPress } from "./review-callback";
import type { ReviewTelegramFailure } from "./review-telegram";
import type { SlackBlock } from "./slack-format";
import { isSlackChannelId, isSlackTs, isSlackUserId } from "./slack-format";

export interface SlackEnvelope {
  readonly envelopeId: string | null;
  readonly type: string;
  readonly payload: unknown;
  readonly acceptsResponsePayload: boolean;
}

export interface SlackButtonAction {
  readonly eventId: string;
  readonly press: ButtonPress;
  readonly originalText: string;
  readonly originalBlocks?: readonly SlackBlock[];
}

export interface SlackMessageEvent {
  readonly eventId: string;
  readonly userId: string;
  readonly channelId: string;
  readonly ts: string;
  readonly text: string;
  readonly eventTimeMs: number;
}

export interface SlackSlashCommand {
  readonly command: string;
  readonly text: string;
  readonly userId: string;
  readonly channelId: string;
  readonly triggerId: string;
  readonly responseUrl?: string;
}

const QUERY_ID = /^[\w.-]{1,128}$/;

export function parseSlackEnvelope(raw: string): SlackEnvelope | null {
  let value: unknown;
  try { value = JSON.parse(raw); } catch { return null; }
  if (!object(value) || typeof value["type"] !== "string" || value["type"] === "") return null;
  const envelopeId = typeof value["envelope_id"] === "string" && value["envelope_id"] !== "" ? value["envelope_id"] : null;
  return {
    envelopeId,
    type: value["type"],
    payload: value["payload"],
    acceptsResponsePayload: value["accepts_response_payload"] === true,
  };
}

function messageSectionText(message: Record<string, unknown>): string {
  const blocks = message["blocks"];
  if (Array.isArray(blocks)) {
    const extracted = blocks.flatMap(block => {
      if (!object(block)) return [];
      if (block["type"] === "header" && object(block["text"]) && typeof block["text"]["text"] === "string") {
        return [block["text"]["text"]];
      }
      if (block["type"] === "section" && object(block["text"]) && typeof block["text"]["text"] === "string") {
        return [block["text"]["text"]];
      }
      return [];
    }).join("\n\n");
    if (extracted !== "") return extracted;
  }
  return typeof message["text"] === "string" ? message["text"] : "";
}

function extractOriginalBlocks(rawBlocks: unknown): readonly SlackBlock[] | undefined {
  if (!Array.isArray(rawBlocks)) return undefined;
  const kept = rawBlocks.filter((block): block is SlackBlock =>
    object(block) &&
    (block["type"] === "header" || block["type"] === "section" || block["type"] === "divider" || block["type"] === "context"));
  return kept.length > 0 ? kept : undefined;
}

export function parseSlackButtonAction(payload: unknown): SlackButtonAction | null {
  if (!object(payload) || payload["type"] !== "block_actions") return null;
  const user = payload["user"], channel = payload["channel"], message = payload["message"], actions = payload["actions"];
  if (!object(user) || !isSlackUserId(user["id"]) || !object(channel) || !isSlackChannelId(channel["id"]) ||
    !object(message) || !isSlackTs(message["ts"]) || !Array.isArray(actions) || actions.length === 0 || !object(actions[0])) {
    return null;
  }
  const action = actions[0];
  const data = typeof action["value"] === "string" && action["value"] !== "" ? action["value"]
    : typeof action["action_id"] === "string" ? action["action_id"] : "";
  if (data === "") return null;
  const rawQuery = typeof action["action_ts"] === "string" && QUERY_ID.test(action["action_ts"]) ? action["action_ts"]
    : typeof payload["trigger_id"] === "string" && QUERY_ID.test(payload["trigger_id"]) ? payload["trigger_id"] : null;
  if (rawQuery === null) return null;
  const originalBlocks = extractOriginalBlocks(message["blocks"]);
  return {
    eventId: rawQuery,
    press: {
      queryId: rawQuery,
      fromId: user["id"],
      chatId: channel["id"],
      threadId: null,
      messageId: message["ts"],
      data,
    },
    originalText: messageSectionText(message),
    ...(originalBlocks === undefined ? {} : { originalBlocks }),
  };
}

export function parseSlackMessageEvent(payload: unknown): SlackMessageEvent | null {
  if (!object(payload) || payload["type"] !== "event_callback") return null;
  const event = payload["event"];
  if (!object(event) || event["type"] !== "message") return null;
  if (event["bot_id"] !== undefined || event["subtype"] !== undefined || event["files"] !== undefined ||
    (event["thread_ts"] !== undefined && event["thread_ts"] !== event["ts"])) return null;
  if (!isSlackUserId(event["user"]) || !isSlackChannelId(event["channel"]) || !isSlackTs(event["ts"]) || typeof event["text"] !== "string") {
    return null;
  }
  const eventId = typeof payload["event_id"] === "string" && /^[A-Za-z0-9._-]{1,64}$/.test(payload["event_id"])
    ? payload["event_id"] : event["ts"];
  const seconds = Number(event["ts"]);
  return {
    eventId,
    userId: event["user"],
    channelId: event["channel"],
    ts: event["ts"],
    text: event["text"],
    eventTimeMs: Number.isFinite(seconds) && seconds > 0 ? Math.floor(seconds * 1000) : Date.now(),
  };
}

export function parseSlackSlashCommand(payload: unknown): SlackSlashCommand | null {
  if (!object(payload) || typeof payload["command"] !== "string" ||
    !isSlackUserId(payload["user_id"]) || !isSlackChannelId(payload["channel_id"])) return null;
  const triggerId = typeof payload["trigger_id"] === "string" ? payload["trigger_id"] : "";
  if (triggerId === "" || !QUERY_ID.test(triggerId)) return null;
  return {
    command: payload["command"].trim(),
    text: typeof payload["text"] === "string" ? payload["text"] : "",
    userId: payload["user_id"],
    channelId: payload["channel_id"],
    triggerId,
    ...(typeof payload["response_url"] === "string" ? { responseUrl: payload["response_url"] } : {}),
  };
}

export interface SocketConnection {
  send(data: string): void;
  close(code?: number, reason?: string): void;
  addEventListener(type: "open" | "close" | "error" | "message", listener: (event: unknown) => void): void;
}

export interface SlackSocketWatchPorts {
  readonly openSocketUrl: () => Promise<{ readonly kind: "ok"; readonly url: string } | ReviewTelegramFailure>;
  readonly createWebSocket?: (url: string) => SocketConnection;
  readonly now?: () => number;
  readonly sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  readonly signal: AbortSignal;
  readonly heartbeatIntervalMs?: number;
  readonly onConnected?: () => Promise<void> | void;
  readonly onHeartbeat?: () => Promise<void> | void;
  readonly onDisconnect?: (reason: string) => void;
  readonly onEvent: (envelope: SlackEnvelope) => Promise<void>;
  readonly onError?: (error: unknown) => void;
}

const BACKOFF_MS = [2_000, 5_000, 10_000, 30_000, 60_000] as const;
const MAX_SEEN_ENVELOPES = 500;

function abortableSleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.resolve();
  return new Promise(resolve => {
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

export async function runSlackSocketWatch(ports: SlackSocketWatchPorts): Promise<void> {
  const createSocket = ports.createWebSocket ?? ((url: string) => new WebSocket(url) as unknown as SocketConnection);
  const sleep = ports.sleep ?? abortableSleep;
  const heartbeatIntervalMs = ports.heartbeatIntervalMs ?? 60_000;
  const seenQueue: string[] = [];
  const seenSet = new Set<string>();
  const recordEnvelope = (id: string): boolean => {
    if (seenSet.has(id)) return false;
    seenSet.add(id);
    seenQueue.push(id);
    if (seenQueue.length > MAX_SEEN_ENVELOPES) {
      const oldest = seenQueue.shift();
      if (oldest !== undefined) seenSet.delete(oldest);
    }
    return true;
  };

  let attempt = 0;
  let queue: Promise<void> = Promise.resolve();
  const enqueue = (work: () => Promise<void>) => {
    queue = queue.then(work).catch(error => { ports.onError?.(error); });
  };

  while (!ports.signal.aborted) {
    const opened = await ports.openSocketUrl();
    if (ports.signal.aborted) break;
    if (opened.kind !== "ok") {
      ports.onError?.(opened);
      const delay = BACKOFF_MS[Math.min(attempt, BACKOFF_MS.length - 1)]!;
      attempt++;
      await sleep(delay, ports.signal);
      continue;
    }

    await new Promise<void>(resolveSocket => {
      let finished = false;
      let heartbeatTimer: ReturnType<typeof setInterval> | undefined;
      let ws: SocketConnection;
      const cleanup = () => {
        if (finished) return;
        finished = true;
        if (heartbeatTimer !== undefined) clearInterval(heartbeatTimer);
        ports.signal.removeEventListener("abort", onAbort);
        resolveSocket();
      };
      const onAbort = () => {
        try { ws?.close(1000, "shutdown"); } catch {} // no-excuse-ok: catch (close during shutdown)
        cleanup();
      };
      ports.signal.addEventListener("abort", onAbort, { once: true });

      try {
        ws = createSocket(opened.url);
      } catch (error) {
        ports.onError?.(error);
        cleanup();
        return;
      }

      ws.addEventListener("message", event => {
        if (ports.signal.aborted) return;
        const data = object(event) && typeof event["data"] === "string" ? event["data"] : null;
        if (data === null) return;
        const envelope = parseSlackEnvelope(data);
        if (envelope === null) return;
        // Slack requires an immediate Socket Mode envelope acknowledgment within 3 seconds.
        if (envelope.envelopeId !== null) {
          try { ws.send(JSON.stringify({ envelope_id: envelope.envelopeId })); }
          catch (error) { ports.onError?.(error); }
        }
        if (envelope.type === "hello") {
          attempt = 0;
          enqueue(async () => { await ports.onConnected?.(); });
          if (ports.onHeartbeat !== undefined && heartbeatIntervalMs > 0) {
            heartbeatTimer = setInterval(() => {
              if (!ports.signal.aborted) enqueue(async () => { await ports.onHeartbeat?.(); });
            }, heartbeatIntervalMs);
          }
          return;
        }
        if (envelope.type === "disconnect") {
          const reason = object(envelope.payload) && typeof envelope.payload["reason"] === "string"
            ? envelope.payload["reason"] : "disconnect";
          ports.onDisconnect?.(reason);
          try { ws.close(1000, "slack_disconnect"); } catch {} // no-excuse-ok: catch
          cleanup();
          return;
        }
        if (envelope.envelopeId !== null && !recordEnvelope(envelope.envelopeId)) return;
        enqueue(() => ports.onEvent(envelope));
      });

      ws.addEventListener("error", event => {
        ports.onError?.(event);
      });

      ws.addEventListener("close", () => {
        cleanup();
      });
    });

    if (ports.signal.aborted) break;
    const delay = BACKOFF_MS[Math.min(attempt, BACKOFF_MS.length - 1)]!;
    attempt++;
    await sleep(delay, ports.signal);
  }

  await queue;
}
