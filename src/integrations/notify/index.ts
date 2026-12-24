import { isSlackChannelId, type SlackFormattedPayload } from "./slack-format";
import { sendSlackText, verifySlackTarget } from "./slack";
import { checkTelegramConfig, sendTelegramText, verifyTelegramTarget } from "./telegram";
import {
  defaultNotifyTransport,
  failedNotify,
  isSlackConfig,
  type InlineKeyboard,
  type NotifySendResult,
  type NotifySlackConfig,
  type NotifySlackSendResult,
  type NotifyTargetConfig,
  type NotifyTargetVerification,
  type NotifyTelegramConfig,
  type NotifyTelegramSendResult,
  type NotifyTransport,
} from "./types";

export * from "./types";
export * from "./telegram-format";
export * from "./slack-format";
export * from "./telegram";
export * from "./slack";

export function hasCardDestination(config: NotifyTargetConfig): boolean {
  return isSlackConfig(config) ? isSlackChannelId(config.channelId) : config.threadId !== null;
}

export async function verifyPrivateTarget(
  config: NotifyTargetConfig,
  transport: NotifyTransport = defaultNotifyTransport,
): Promise<NotifyTargetVerification> {
  if (isSlackConfig(config)) return verifySlackTarget(config, transport);
  try {
    await verifyTelegramTarget({ config, transport }, checkTelegramConfig(config));
    return { kind: "verified" };
  } catch (error) { // no-excuse-ok: catch
    return failedNotify(error, "verify");
  }
}

/** One activity/alert/receipt message, one send request, no retry. Same config/target/receipt guards as previews; the caller owns reservation. */
export function sendPrivateText(
  config: NotifyTelegramConfig,
  message: { readonly id: string; readonly text: string; readonly html?: boolean; readonly markup?: InlineKeyboard; readonly slackPayload?: SlackFormattedPayload },
  transport?: NotifyTransport,
): Promise<NotifyTelegramSendResult>;
export function sendPrivateText(
  config: NotifySlackConfig,
  message: { readonly id: string; readonly text: string; readonly html?: boolean; readonly markup?: InlineKeyboard; readonly slackPayload?: SlackFormattedPayload },
  transport?: NotifyTransport,
): Promise<NotifySlackSendResult>;
export function sendPrivateText(
  config: NotifyTargetConfig,
  message: { readonly id: string; readonly text: string; readonly html?: boolean; readonly markup?: InlineKeyboard; readonly slackPayload?: SlackFormattedPayload },
  transport?: NotifyTransport,
): Promise<NotifySendResult>;
export async function sendPrivateText(
  config: NotifyTargetConfig,
  message: { readonly id: string; readonly text: string; readonly html?: boolean; readonly markup?: InlineKeyboard; readonly slackPayload?: SlackFormattedPayload },
  transport: NotifyTransport = defaultNotifyTransport,
): Promise<NotifySendResult> {
  if (isSlackConfig(config)) return sendSlackText(config, message, transport);
  return sendTelegramText(config, message, transport);
}
