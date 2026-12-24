import { createHash } from "node:crypto";
import { isAbsolute } from "node:path";

export type NotifyMessageId = number | string;

export interface InlineKeyboard {
  readonly inline_keyboard: readonly (readonly { readonly text: string; readonly callback_data: string }[])[];
}

export type NotifyFetch = (url: string, init: RequestInit) => Promise<Response>;
export type NotifyTransport = { readonly fetch: NotifyFetch; readonly timeoutMs: number };

export const defaultNotifyTransport: NotifyTransport = {
  fetch: (url, init) => fetch(url, init),
  timeoutMs: 15_000,
};

export type NotifyMedia = {
  readonly path: string;
  readonly sha256: string;
  readonly mime: "image/jpeg" | "image/png";
};

export type NotifyRejectReason = "config" | "preview" | "media" | "media_hash" | "bot" | "chat" | "privacy" | "topic" | "auth" | "provider";
export type NotifyUncertainReason = "transport" | "server" | "malformed_response" | "receipt_mismatch" | "internal";
export type NotifyFailureBody =
  | { readonly kind: "rejected"; readonly reason: NotifyRejectReason }
  | { readonly kind: "wait"; readonly retryAfterSeconds: number }
  | { readonly kind: "uncertain"; readonly reason: NotifyUncertainReason };

/** `verify`: no message content was transmitted. `send`: the content request was dispatched (or refused with 429). */
export type NotifyPhase = "verify" | "send";
export type NotifyFailure = NotifyFailureBody & { readonly phase: NotifyPhase };
export type NotifyTargetVerification = { readonly kind: "verified" } | NotifyFailure;

export type NotifyTelegramConfig = {
  readonly provider?: "telegram";
  readonly token: string;
  readonly expectedBotUsername: string;
  readonly chatId: string;
  readonly threadId: number | null;
};

export type NotifySlackConfig = {
  readonly provider: "slack";
  readonly token: string;
  readonly expectedBotUser: string;
  readonly channelId: string;
  readonly chatId: string;
  readonly threadId: null;
  readonly appToken?: string;
};

export type NotifyTargetConfig = NotifyTelegramConfig | NotifySlackConfig;

export function isSlackConfig(config: NotifyTargetConfig): config is NotifySlackConfig {
  return "provider" in config && config.provider === "slack";
}

export type NotifyTelegramSent = {
  readonly kind: "sent";
  readonly method: "sendMessage" | "sendPhoto" | "sendDocument" | "sendMediaGroup";
  readonly messageId: number;
  readonly chatId: string;
  readonly threadId: number | null;
  readonly previewId: string;
  readonly contentHash: string;
};

export type NotifySlackSent = {
  readonly kind: "sent";
  readonly method: "chat.postMessage" | "files.completeUploadExternal";
  readonly messageId: string;
  readonly chatId: string;
  readonly threadId: null;
  readonly previewId: string;
  readonly contentHash: string;
};

export type NotifyTargetSent = {
  readonly kind: "sent";
  readonly method: NotifyTelegramSent["method"] | NotifySlackSent["method"];
  readonly messageId: NotifyMessageId;
  readonly chatId: string;
  readonly threadId: number | null;
  readonly previewId: string;
  readonly contentHash: string;
};

export type NotifyTelegramSendResult = NotifyTelegramSent | NotifyFailure;
export type NotifySlackSendResult = NotifySlackSent | NotifyFailure;
export type NotifySendResult = NotifyTargetSent | NotifyFailure;

/** Carries only a whitelisted category: never provider text, URLs, tokens or raw transport errors. */
export class NotifyError extends Error {
  constructor(readonly body: NotifyFailureBody, name = "NotifyError") {
    super(body.kind);
    this.name = name;
  }
}

export const rejectNotify = (reason: NotifyRejectReason): never => {
  throw new NotifyError({ kind: "rejected", reason });
};
export const uncertainNotify = (reason: NotifyUncertainReason): never => {
  throw new NotifyError({ kind: "uncertain", reason });
};
export const failedNotify = (error: unknown, phase: NotifyPhase): NotifyFailure =>
  error instanceof NotifyError ? { ...error.body, phase } : { kind: "uncertain", reason: "internal", phase };

const MAX_DOCUMENT = 50 * 1024 * 1024;
const SHA256 = /^[0-9a-f]{64}$/i;
const matches = (bytes: Uint8Array, signature: readonly number[], at: number): boolean =>
  signature.every((byte, index) => bytes[at + index] === byte);

/** Complete PNG/JPEG framing for the declared type, or a `media` rejection. */
export function checkedNotifyImage<T extends Uint8Array>(bytes: T, mime: NotifyMedia["mime"]): T {
  const jpeg = matches(bytes, [0xff, 0xd8, 0xff], 0) && matches(bytes, [0xff, 0xd9], bytes.length - 2);
  const png = matches(bytes, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0) && matches(bytes, [0x49, 0x48, 0x44, 0x52], 12)
    && matches(bytes, [0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82], bytes.length - 8);
  return (mime === "image/jpeg" && jpeg) || (mime === "image/png" && png) ? bytes : rejectNotify("media");
}

export async function readNotifyImage(media: NotifyMedia): Promise<Uint8Array<ArrayBuffer>> {
  if (!isAbsolute(media.path) || !SHA256.test(media.sha256)) return rejectNotify("media");
  const file = Bun.file(media.path);
  if (file.size === 0 || file.size > MAX_DOCUMENT) return rejectNotify("media");
  const bytes = await file.bytes().catch(() => rejectNotify("media"));
  if (createHash("sha256").update(bytes).digest("hex") !== media.sha256.toLowerCase()) return rejectNotify("media_hash");
  return checkedNotifyImage(bytes, media.mime);
}
