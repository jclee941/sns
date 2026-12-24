import { isSlackConfig } from "./slack";
import type { ReviewSlackConfig } from "./slack";
import { isSlackChannelId, isSlackUserId, SLACK_APP_TOKEN, SLACK_BOT_TOKEN } from "./slack-format";
import type { ReviewTargetConfig, ReviewTelegramConfig } from "./review-telegram";
import type { ReviewAccount, ReviewRuntime } from "./review-types";

export class ReviewCliError extends Error {
  constructor(readonly reason: "invalid_arguments" | "config_unreadable" | "review_mode_required" | "data_dir_required" | "invalid_backlog"
    | "telegram_config" | "slack_config" | "model_config" | "reference_config") {
    super(`Private review CLI failure: ${reason}`);
  }
}

export async function load(read: () => Promise<Record<string, string>>, reason: ReviewCliError["reason"]): Promise<Record<string, string>> {
  try { return await read(); } catch (error) {
    if (error instanceof Error) throw new ReviewCliError(reason);
    throw error;
  }
}

export function telegramConfig(file: Readonly<Record<string, string>>): ReviewTelegramConfig {
  const token = file["SNS_TELEGRAM_BOT_TOKEN"], expectedBotUsername = file["SNS_TELEGRAM_BOT_USERNAME"], chatId = file["SNS_REVIEW_CHAT_ID"];
  const thread = file["SNS_REVIEW_THREAD_ID"] || null;
  if (!token || !expectedBotUsername || !chatId || (thread !== null && !/^[1-9]\d{0,9}$/.test(thread))) throw new ReviewCliError("telegram_config");
  return { token, expectedBotUsername, chatId, threadId: thread === null ? null : Number(thread) };
}

export function cardTelegramConfig(file: Readonly<Record<string, string>>, thread: string | undefined): ReviewTelegramConfig {
  if (thread === undefined || !/^[1-9]\d{0,9}$/.test(thread) || Number(thread) === 1) throw new ReviewCliError("telegram_config");
  return telegramConfig({ ...file, SNS_REVIEW_THREAD_ID: thread });
}

export function slackTargetConfig(file: Readonly<Record<string, string>>, cardChannel?: string): ReviewSlackConfig {
  const token = file["SNS_SLACK_BOT_TOKEN"], expectedBotUser = file["SNS_SLACK_BOT_USER"], appToken = file["SNS_SLACK_APP_TOKEN"];
  const channelId = cardChannel ?? file["SNS_REVIEW_CHAT_ID"];
  if (!token || !SLACK_BOT_TOKEN.test(token) || !expectedBotUser || !expectedBotUser.trim() || !channelId || !isSlackChannelId(channelId) ||
    (appToken !== undefined && !SLACK_APP_TOKEN.test(appToken))) {
    throw new ReviewCliError("slack_config");
  }
  return {
    provider: "slack",
    token,
    expectedBotUser: expectedBotUser.trim(),
    channelId,
    chatId: channelId,
    threadId: null,
    ...(appToken === undefined ? {} : { appToken }),
  };
}

export function reviewTargetConfig(file: Readonly<Record<string, string>>, env: Readonly<Record<string, string>>, card = false): ReviewTargetConfig {
  if (file["SNS_SLACK_BOT_TOKEN"] !== undefined || isSlackChannelId(file["SNS_REVIEW_CHAT_ID"])) {
    if (file["SNS_REVIEW_THREAD_ID"] !== undefined || env["SNS_REVIEW_THREAD_ID"] !== undefined ||
      env["SNS_CARD_REVIEW_THREAD_ID"] !== undefined) throw new ReviewCliError("slack_config");
    const reviewChannel = file["SNS_REVIEW_CHAT_ID"];
    if (!isSlackChannelId(reviewChannel)) throw new ReviewCliError("slack_config");
    if (env["SNS_REVIEW_CHAT_ID"] !== undefined && env["SNS_REVIEW_CHAT_ID"] !== reviewChannel) throw new ReviewCliError("slack_config");
    if (!card) return slackTargetConfig(file);
    const fileCard = file["SNS_CARD_REVIEW_CHANNEL_ID"], envCard = env["SNS_CARD_REVIEW_CHANNEL_ID"];
    const cardChannel = fileCard ?? envCard;
    if (!cardChannel || (fileCard !== undefined && envCard !== undefined && fileCard !== envCard)) throw new ReviewCliError("slack_config");
    return slackTargetConfig(file, cardChannel);
  }
  if (file["SNS_CARD_REVIEW_CHANNEL_ID"] !== undefined || env["SNS_CARD_REVIEW_CHANNEL_ID"] !== undefined) throw new ReviewCliError("telegram_config");
  return card ? cardTelegramConfig(file, env["SNS_CARD_REVIEW_THREAD_ID"]) : telegramConfig(file);
}

export function reviewRuntimeFromEnv(env: Readonly<Record<string, string>>, account: ReviewAccount, target: ReviewTargetConfig): ReviewRuntime {
  const owners = (env["SNS_REVIEW_OWNER_ID"] ?? "").split(",").map(id => id.trim()).filter(Boolean);
  if (owners.length === 0) throw new ReviewCliError(isSlackConfig(target) ? "slack_config" : "telegram_config");
  if (isSlackConfig(target)) {
    if (!owners.every(isSlackUserId)) throw new ReviewCliError("slack_config");
    const chatId = env["SNS_REVIEW_CHAT_ID"] ?? target.channelId;
    if (!isSlackChannelId(chatId)) throw new ReviewCliError("slack_config");
    const cardChatId = env["SNS_CARD_REVIEW_CHANNEL_ID"] ?? (target.channelId !== chatId ? target.channelId : undefined);
    return { account, ownerUserIds: owners, chatId, ...(cardChatId === undefined ? {} : { cardChatId }) };
  }
  return { account, ownerUserIds: owners, chatId: target.chatId,
    ...(target.threadId === null ? {} : { cardThreadId: target.threadId }) };
}

/** Only the bot file's exact SNS_REVIEW_BOT_DEDICATED=true admits getUpdates; an ambient value can only tighten it. */
export function dedicated(file: Readonly<Record<string, string>>, ambient: Readonly<Record<string, string | undefined>>): boolean {
  const tightened = ambient["SNS_REVIEW_BOT_DEDICATED"];
  return file["SNS_REVIEW_BOT_DEDICATED"] === "true" && (tightened === undefined || tightened === "true");
}
