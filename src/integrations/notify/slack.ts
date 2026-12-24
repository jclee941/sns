import { createHash } from "node:crypto";
import { isRecord } from "../../config/record";
import {
  formatNoticeToSlackPayload,
  isSlackChannelId,
  isSlackTs,
  replaceStatusInBlocks,
  SLACK_APP_TOKEN,
  SLACK_BOT_TOKEN,
  type SlackBlock,
  type SlackFormattedPayload,
} from "./slack-format";
import { NOTIFY_PREVIEW_ID } from "./telegram";
import {
  defaultNotifyTransport,
  failedNotify,
  NotifyError,
  rejectNotify,
  uncertainNotify,
  type InlineKeyboard,
  type NotifyFailure,
  type NotifyMedia,
  type NotifyPhase,
  type NotifySlackConfig,
  type NotifySlackSendResult,
  type NotifyTargetVerification,
  type NotifyTransport,
} from "./types";

const SLACK_API = "https://slack.com/api/";
export const MAX_SLACK_TEXT = 30_000;
export const MAX_SLACK_FILE_BYTES = 50 * 1024 * 1024;
const AUTH_ERRORS = new Set(["invalid_auth", "not_authed", "account_inactive", "token_revoked", "token_expired", "missing_scope"]);
const CHAT_ERRORS = new Set(["channel_not_found", "not_in_channel", "is_archived", "restricted_action"]);

const isPositiveInt = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value > 0;
const normalizeUser = (user: string): string => user.trim().replace(/^@/, "").toLowerCase();

export function checkSlackConfig(config: NotifySlackConfig): void {
  const valid = SLACK_BOT_TOKEN.test(config.token) &&
    normalizeUser(config.expectedBotUser) !== "" &&
    isSlackChannelId(config.channelId) &&
    config.chatId === config.channelId &&
    config.threadId === null &&
    (config.appToken === undefined || SLACK_APP_TOKEN.test(config.appToken));
  if (!valid) rejectNotify("config");
}

function classifySlackError(status: number, envelope: Record<string, unknown>, retryHeader: string | null): never {
  if (status === 429) {
    const parsedHeader = retryHeader === null ? Number.NaN : Number(retryHeader);
    const retryAfter = isPositiveInt(parsedHeader) ? parsedHeader : 60;
    throw new NotifyError({ kind: "wait", retryAfterSeconds: retryAfter }, "ReviewSlackFailure");
  }
  if (status === 401) return rejectNotify("auth");
  if (status >= 500) return uncertainNotify("server");
  const code = typeof envelope["error"] === "string" ? envelope["error"] : "";
  if (AUTH_ERRORS.has(code)) return rejectNotify("auth");
  if (CHAT_ERRORS.has(code)) return rejectNotify("chat");
  if (status >= 400 && status < 500) return rejectNotify("provider");
  if (envelope["ok"] === false) return rejectNotify("provider");
  return uncertainNotify("malformed_response");
}

export async function callSlackApi(
  token: string,
  method: string,
  options: { readonly httpMethod: "GET" | "POST"; readonly query?: string; readonly json?: unknown; readonly form?: URLSearchParams },
  transport: NotifyTransport,
): Promise<Record<string, unknown>> {
  const url = `${SLACK_API}${method}${options.query ? `?${options.query}` : ""}`;
  const headers: Record<string, string> = { Authorization: `Bearer ${token}` };
  let body: string | undefined;
  if (options.httpMethod === "POST") {
    if (options.form !== undefined) {
      headers["content-type"] = "application/x-www-form-urlencoded";
      body = options.form.toString();
    } else {
      headers["content-type"] = "application/json; charset=utf-8";
      body = JSON.stringify(options.json ?? {});
    }
  }
  let status = 0;
  let text = "";
  let retryHeader: string | null = null;
  try {
    const response = await transport.fetch(url, {
      method: options.httpMethod,
      redirect: "error",
      signal: AbortSignal.timeout(transport.timeoutMs),
      headers,
      ...(body === undefined ? {} : { body }),
    });
    status = response.status;
    retryHeader = response.headers.get("retry-after");
    text = await response.text();
  } catch { // no-excuse-ok: catch (transport errors may carry request metadata)
    return uncertainNotify("transport");
  }
  let parsed: unknown;
  try { parsed = JSON.parse(text); } catch { parsed = undefined; }
  const envelope = isRecord(parsed) ? parsed : {};
  if (status !== 200 || envelope["ok"] !== true) classifySlackError(status, envelope, retryHeader);
  return envelope;
}

function validUploadUrl(raw: unknown): string {
  if (typeof raw !== "string") return uncertainNotify("malformed_response");
  let url: URL;
  try { url = new URL(raw); } catch { return uncertainNotify("malformed_response"); }
  if (url.protocol !== "https:" || (url.hostname !== "slack.com" && !url.hostname.endsWith(".slack.com"))) {
    return uncertainNotify("malformed_response");
  }
  return url.toString();
}

export async function verifySlackChannelTarget(config: NotifySlackConfig, transport: NotifyTransport): Promise<{ readonly botId: string; readonly username: string }> {
  const me = await callSlackApi(config.token, "auth.test", { httpMethod: "POST", json: {} }, transport);
  const botId = typeof me["bot_id"] === "string" ? me["bot_id"] : typeof me["user_id"] === "string" ? me["user_id"] : undefined;
  const user = typeof me["user"] === "string" ? me["user"] : undefined;
  if (!botId || !user) return uncertainNotify("malformed_response");
  const expected = normalizeUser(config.expectedBotUser);
  const candidates = [user, botId, typeof me["user_id"] === "string" ? me["user_id"] : ""].map(value => value.toLowerCase());
  if (!candidates.includes(expected)) return rejectNotify("bot");

  const info = await callSlackApi(config.token, "conversations.info", {
    httpMethod: "GET",
    query: `channel=${encodeURIComponent(config.channelId)}`,
  }, transport);
  const channel = info["channel"];
  if (!isRecord(channel) || typeof channel["id"] !== "string") return uncertainNotify("malformed_response");
  if (channel["id"] !== config.channelId) return rejectNotify("chat");
  if (channel["is_im"] === true || channel["is_mpim"] === true) return rejectNotify("privacy");
  if (channel["is_archived"] === true || channel["is_member"] !== true) return rejectNotify("chat");
  return { botId, username: user.toLowerCase() };
}

export async function verifySlackBot(
  config: NotifySlackConfig,
  transport: NotifyTransport = defaultNotifyTransport,
): Promise<({ readonly kind: "done"; readonly bot: { readonly id: string; readonly username: string } }) | NotifyFailure> {
  try {
    checkSlackConfig(config);
    const me = await callSlackApi(config.token, "auth.test", { httpMethod: "POST", json: {} }, transport);
    const userId = typeof me["user_id"] === "string" ? me["user_id"] : typeof me["bot_id"] === "string" ? me["bot_id"] : undefined;
    const user = typeof me["user"] === "string" ? me["user"] : undefined;
    if (!userId || !user) return uncertainNotify("malformed_response");
    const expected = normalizeUser(config.expectedBotUser);
    const candidates = [user, userId, typeof me["bot_id"] === "string" ? me["bot_id"] : ""].map(value => value.toLowerCase());
    if (!candidates.includes(expected)) return { kind: "rejected", reason: "bot", phase: "verify" };
    return { kind: "done", bot: { id: userId, username: user.toLowerCase() } };
  } catch (error) { // no-excuse-ok: catch
    return failedNotify(error, "verify");
  }
}

export async function verifySlackTarget(
  config: NotifySlackConfig,
  transport: NotifyTransport = defaultNotifyTransport,
): Promise<NotifyTargetVerification> {
  try {
    checkSlackConfig(config);
    await verifySlackChannelTarget(config, transport);
    return { kind: "verified" };
  } catch (error) { // no-excuse-ok: catch
    return failedNotify(error, "verify");
  }
}

export async function uploadImagesToSlack(
  config: NotifySlackConfig,
  images: readonly { readonly bytes: Uint8Array; readonly mime: NotifyMedia["mime"]; readonly name: string }[],
  initialComment: string | undefined,
  transport: NotifyTransport,
  onBeforeComplete?: () => void,
): Promise<{ readonly messageId: string }> {
  const uploaded: { readonly id: string; readonly title: string }[] = [];
  for (const image of images) {
    const ext = await callSlackApi(config.token, "files.getUploadURLExternal", {
      httpMethod: "POST",
      form: new URLSearchParams({ filename: image.name, length: String(image.bytes.byteLength) }),
    }, transport);
    const fileId = typeof ext["file_id"] === "string" && ext["file_id"] !== "" ? ext["file_id"] : uncertainNotify("malformed_response");
    const uploadUrl = validUploadUrl(ext["upload_url"]);
    let uploadStatus = 0;
    let retryHeader: string | null = null;
    try {
      const response = await transport.fetch(uploadUrl, {
        method: "POST",
        redirect: "error",
        signal: AbortSignal.timeout(transport.timeoutMs),
        headers: { "content-type": "application/octet-stream" },
        body: new Uint8Array(image.bytes),
      });
      uploadStatus = response.status;
      retryHeader = response.headers.get("retry-after");
      await response.text();
    } catch { // no-excuse-ok: catch
      return uncertainNotify("transport");
    }
    if (uploadStatus === 429) {
      const parsedHeader = retryHeader === null ? Number.NaN : Number(retryHeader);
      throw new NotifyError({ kind: "wait", retryAfterSeconds: isPositiveInt(parsedHeader) ? parsedHeader : 60 }, "ReviewSlackFailure");
    }
    if (uploadStatus >= 500) return uncertainNotify("server");
    if (uploadStatus < 200 || uploadStatus >= 300) return rejectNotify("provider");
    uploaded.push({ id: fileId, title: image.name });
  }
  onBeforeComplete?.();
  const complete = await callSlackApi(config.token, "files.completeUploadExternal", {
    httpMethod: "POST",
    json: {
      files: uploaded,
      channel_id: config.channelId,
      ...(initialComment === undefined ? {} : { initial_comment: initialComment }),
    },
  }, transport);
  const files = complete["files"];
  if (!Array.isArray(files) || files.length !== uploaded.length || !isRecord(files[0])) return uncertainNotify("receipt_mismatch");
  const first = files[0];
  const shares = isRecord(first["shares"]) ? first["shares"] : undefined;
  const shareMap = shares && (isRecord(shares["private"]) ? shares["private"] : isRecord(shares["public"]) ? shares["public"] : undefined);
  const channelShares = shareMap && Array.isArray(shareMap[config.channelId]) ? shareMap[config.channelId] as unknown[] : undefined;
  const firstShare = channelShares && isRecord(channelShares[0]) ? channelShares[0] : undefined;
  const shareTs = firstShare && isSlackTs(firstShare["ts"]) ? firstShare["ts"] : undefined;
  return { messageId: shareTs ?? (typeof first["id"] === "string" && first["id"] !== "" ? first["id"] : uncertainNotify("receipt_mismatch")) };
}

export async function postSlackBlocks(
  config: NotifySlackConfig,
  text: string,
  blocks: readonly SlackBlock[],
  transport: NotifyTransport,
): Promise<string> {
  const result = await callSlackApi(config.token, "chat.postMessage", {
    httpMethod: "POST",
    json: {
      channel: config.channelId,
      text,
      blocks,
      unfurl_links: false,
      unfurl_media: false,
    },
  }, transport);
  if (result["channel"] !== config.channelId || !isSlackTs(result["ts"])) return uncertainNotify("receipt_mismatch");
  return result["ts"];
}

export async function sendSlackText(
  config: NotifySlackConfig,
  message: { readonly id: string; readonly text: string; readonly html?: boolean; readonly markup?: InlineKeyboard; readonly slackPayload?: SlackFormattedPayload },
  transport: NotifyTransport = defaultNotifyTransport,
): Promise<NotifySlackSendResult> {
  let phase: NotifyPhase = "verify";
  try {
    checkSlackConfig(config);
    if (!NOTIFY_PREVIEW_ID.test(message.id) || message.text.trim() === "" || message.text.length > MAX_SLACK_TEXT) return rejectNotify("preview");
    const payload = message.slackPayload ?? formatNoticeToSlackPayload({ text: message.text, html: message.html, markup: message.markup });
    await verifySlackChannelTarget(config, transport);
    phase = "send";
    const ts = await postSlackBlocks(config, payload.fallbackText, payload.blocks, transport);
    return {
      kind: "sent",
      method: "chat.postMessage",
      messageId: ts,
      chatId: config.channelId,
      threadId: null,
      previewId: message.id,
      contentHash: createHash("sha256").update(message.text).digest("hex"),
    };
  } catch (error) { // no-excuse-ok: catch
    return failedNotify(error, phase);
  }
}

export async function postSlackEphemeral(
  config: NotifySlackConfig,
  input: { readonly userId: string; readonly text: string },
  transport: NotifyTransport = defaultNotifyTransport,
): Promise<{ readonly kind: "done" } | NotifyFailure> {
  try {
    checkSlackConfig(config);
    await callSlackApi(config.token, "chat.postEphemeral", {
      httpMethod: "POST",
      json: { channel: config.channelId, user: input.userId, text: input.text },
    }, transport);
    return { kind: "done" };
  } catch (error) { // no-excuse-ok: catch
    return failedNotify(error, "send");
  }
}

export async function updateSlackMessageStatus(
  config: NotifySlackConfig,
  input: { readonly ts: string; readonly text: string; readonly label: string; readonly blocks?: readonly SlackBlock[] },
  transport: NotifyTransport = defaultNotifyTransport,
): Promise<{ readonly kind: "done" } | NotifyFailure> {
  try {
    checkSlackConfig(config);
    if (!isSlackTs(input.ts)) return rejectNotify("preview");
    const baseBlocks = input.blocks !== undefined && input.blocks.length > 0
      ? input.blocks
      : formatNoticeToSlackPayload({ text: input.text }).blocks;
    const blocks = replaceStatusInBlocks(baseBlocks, input.label);
    const fallback = `${input.text}\n\n${input.label}`;
    await callSlackApi(config.token, "chat.update", {
      httpMethod: "POST",
      json: {
        channel: config.channelId,
        ts: input.ts,
        text: fallback,
        blocks,
      },
    }, transport);
    return { kind: "done" };
  } catch (error) { // no-excuse-ok: catch
    return failedNotify(error, "send");
  }
}

export async function openSlackSocketUrl(
  appToken: string,
  transport: NotifyTransport = defaultNotifyTransport,
): Promise<{ readonly kind: "ok"; readonly url: string } | NotifyFailure> {
  try {
    if (!SLACK_APP_TOKEN.test(appToken)) return rejectNotify("config");
    const response = await callSlackApi(appToken, "apps.connections.open", { httpMethod: "POST", json: {} }, transport);
    if (typeof response["url"] !== "string") return uncertainNotify("malformed_response");
    let url: URL;
    try { url = new URL(response["url"]); } catch { return uncertainNotify("malformed_response"); }
    if (url.protocol !== "wss:") return uncertainNotify("malformed_response");
    return { kind: "ok", url: url.toString() };
  } catch (error) { // no-excuse-ok: catch
    return failedNotify(error, "verify");
  }
}
