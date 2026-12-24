import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import type { createThreadsWebhookInbox } from "./threads-webhook-inbox";
import { isRecord as object } from "../config/record";

const MAX_BODY = 1024 * 1024;
export type WebhookChange = { readonly field: string; readonly value: Record<string, unknown> };
/** `values` holds one change (documented) or, in live deliveries, an array of changes; any other shape is null. */
export function webhookChanges(values: unknown): readonly WebhookChange[] | null {
  const list: unknown[] = Array.isArray(values) ? values : [values];
  if (list.length === 0) return null;
  const changes: WebhookChange[] = [];
  for (const change of list) {
    if (!object(change) || typeof change.field !== "string" || !object(change.value)) return null;
    changes.push({ field: change.field, value: change.value });
  }
  return changes;
}
const same = (a: string, b: string) => timingSafeEqual(
  createHash("sha256").update(a).digest(), createHash("sha256").update(b).digest(),
);
const response = (status: number, body = "") => new Response(body, {
  status, headers: { "Cache-Control": "no-store", "Content-Type": "text/plain; charset=utf-8" },
});

async function bodyBytes(request: Request): Promise<Uint8Array | null> {
  if (!request.body) return new Uint8Array();
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_BODY) { await reader.cancel(); return null; }
      chunks.push(value);
    }
  } finally { reader.releaseLock(); }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.length; }
  return bytes;
}

type LogLine = Readonly<Record<string, string | number | boolean>>;
/** A short printable envelope value or its type; comment text is never passed here. */
/** Key names and sizes only, never values, so an undocumented provider shape is recognizable from the log. */
const keys = (value: unknown) => Array.isArray(value) ? `array:${value.length}` :
  object(value) ? Object.keys(value).sort().join(",").slice(0, 160) : typeof value;
const shape = (payload: Record<string, unknown>) => ({ keys: keys(payload), values: keys(payload.values),
  first: keys(Array.isArray(payload.values) ? payload.values[0] : payload.values) });
const label = (value: unknown) => typeof value === "string" || typeof value === "number" ? String(value).slice(0, 32) : typeof value;

export function createThreadsWebhookHandler(options: {
  environment: () => Promise<Readonly<Record<string, string>>>;
  inbox: ReturnType<typeof createThreadsWebhookInbox>;
  now?: () => number;
  /** One line per request outcome; it never receives body bytes, comment text, signatures, tokens or secrets. */
  log?: (line: LogLine) => void;
}) {
  const log = options.log ?? ((line: LogLine) => console.log(JSON.stringify({ event: "threads_webhook", ...line })));
  const outcome = (method: string, status: number, reason: string, detail: LogLine = {}, body = "") => {
    log({ method, status, reason, ...detail });
    return response(status, body);
  };
  return async (request: Request): Promise<Response> => {
    const method = request.method;
    if (method !== "GET" && method !== "POST") return outcome(method.slice(0, 16), 405, "method");
    let env: Readonly<Record<string, string>>;
    try { env = await options.environment(); } catch { return outcome(method, 503, "environment"); }
    const appId = env.THREADS_APP_ID, secret = env.THREADS_APP_SECRET, token = env.SNS_THREADS_WEBHOOK_VERIFY_TOKEN;
    if (!appId || !secret || !token) return outcome(method, 503, "unconfigured");
    if (method === "GET") {
      const params = new URL(request.url).searchParams;
      const mode = params.getAll("hub.mode"), supplied = params.getAll("hub.verify_token"), challenge = params.getAll("hub.challenge");
      const given = supplied[0], echoed = challenge[0];
      if ([...params.keys()].some(key => params.getAll(key).length !== 1) ||
          mode.length !== 1 || supplied.length !== 1 || challenge.length !== 1 ||
          mode[0] !== "subscribe" || given === undefined || !echoed || Buffer.byteLength(echoed) > 4096 ||
          /[\x00-\x1f\x7f]/.test(echoed)) return outcome(method, 400, "verify_params");
      return same(given, token) ? outcome(method, 200, "verified", {}, echoed) : outcome(method, 403, "verify_token");
    }
    const signature = request.headers.get("x-hub-signature-256");
    if (!signature || !/^sha256=[a-fA-F0-9]{64}$/.test(signature)) return outcome(method, 403, "signature_missing");
    let raw: Uint8Array | null;
    try { raw = await bodyBytes(request); } catch { return outcome(method, 400, "body"); }
    if (!raw) return outcome(method, 413, "too_large");
    const expected = createHmac("sha256", secret).update(raw).digest();
    if (!timingSafeEqual(expected, Buffer.from(signature.slice(7), "hex"))) {
      return outcome(method, 403, "signature_mismatch", { bytes: raw.byteLength });
    }
    let payload: unknown;
    try { payload = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(raw)); }
    catch { return outcome(method, 400, "json"); }
    if (!object(payload)) return outcome(method, 400, "envelope", { payload: Array.isArray(payload) ? "array" : typeof payload });
    const changes = webhookChanges(payload.values), field = changes?.[0]?.field;
    const detail = { topic: label(payload.topic), field: label(field) };
    if (payload.app_id !== appId ||
        (payload.topic !== "moderate" && payload.topic !== "interaction") ||
        typeof payload.target_id !== "string" || typeof payload.subscription_id !== "string" ||
        typeof payload.time !== "number" || !Number.isSafeInteger(payload.time) || payload.time < 0) {
      // Signed envelope shape only, so a different app ID or changed field type is visible without logging content.
      const matches = payload.app_id === appId;
      return outcome(method, 400, "envelope", { ...detail, appMatches: matches,
        ...(matches ? {} : { receivedAppId: label(payload.app_id), appType: typeof payload.app_id }),
        target: typeof payload.target_id, subscription: typeof payload.subscription_id, time: typeof payload.time });
    }
    // Live deliveries carry values as an array of changes; any other authenticated shape is still kept for inspection.
    const allowed = payload.topic === "moderate" ? ["replies", "delete"] : ["mentions", "publish"];
    const documented = changes !== null && changes.every(change => allowed.includes(change.field));
    try { await options.inbox.record(raw, (options.now ?? Date.now)()); }
    catch { return outcome(method, 503, "storage", detail); }
    return documented ? outcome(method, 200, "stored", detail)
      : outcome(method, 200, "stored_unrecognized", { ...detail, ...shape(payload) });
  };
}
