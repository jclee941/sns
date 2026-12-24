import { createHash } from "node:crypto";
import type { InlineKeyboard, NotifyMessageId } from "./types";
import { telegramSummary, telegramTime, type TelegramNotice } from "./telegram-format";

export const SLACK_BOT_TOKEN = /^xoxb-[A-Za-z0-9-]{20,}$/;
export const SLACK_APP_TOKEN = /^xapp-[A-Za-z0-9-]{20,}$/;
export const SLACK_CHANNEL_ID = /^[CG][A-Z0-9]{8,20}$/;
export const SLACK_USER_ID = /^[UW][A-Z0-9]{8,20}$/;
export const SLACK_TS = /^\d{10,16}\.\d{6}$/;

const MAX_SECTION_CHARS = 2900;
export const MAX_SLACK_BLOCKS = 48;

export function isSlackChannelId(value: unknown): value is string {
  return typeof value === "string" && SLACK_CHANNEL_ID.test(value);
}

export function isSlackUserId(value: unknown): value is string {
  return typeof value === "string" && SLACK_USER_ID.test(value);
}

export function isSlackTs(value: unknown): value is string {
  return typeof value === "string" && SLACK_TS.test(value);
}

export function isReviewMessageIdForChat(chatId: string, value: unknown): value is NotifyMessageId {
  if (isSlackChannelId(chatId)) return isSlackTs(value);
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

export function plainToSlackMrkdwn(text: string): string {
  return text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

function decodeHtmlEntities(text: string): string {
  return text
    .replaceAll("&quot;", "\"")
    .replaceAll("&#39;", "'")
    .replaceAll("&apos;", "'")
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&amp;", "&");
}

export function escapeSlackLinkPart(text: string, pipeReplacement: string): string {
  return plainToSlackMrkdwn(decodeHtmlEntities(text)).replaceAll("|", pipeReplacement);
}

/** Converts the Telegram HTML subset emitted by SNS formatters into valid Slack mrkdwn without losing escaped text. */
export function telegramHtmlToSlackMrkdwn(html: string): string {
  const links: string[] = [];
  const withPlaceholders = html.replace(/<a\s+[^>]*href=(?:"([^"]*)"|'([^']*)')[^>]*>([\s\S]*?)<\/a>/gi,
    (_full, doubleQuoted: string | undefined, singleQuoted: string | undefined, rawLabel: string) => {
      const href = doubleQuoted ?? singleQuoted ?? "";
      const label = rawLabel.replace(/<\/?(?:b|strong|i|em|code)>/gi, "");
      const index = links.length;
      links.push(`<${escapeSlackLinkPart(href, "%7C")}|${escapeSlackLinkPart(label, "｜")}>`);
      return `\u0000SLACKLINK_${index}\u0000`;
    });

  const converted = withPlaceholders
    .replace(/<(b|strong)>([\s\S]*?)<\/\1>/gi, "*$2*")
    .replace(/<(i|em)>([\s\S]*?)<\/\1>/gi, "_$2_")
    .replace(/<code>([\s\S]*?)<\/code>/gi, "`$1`")
    .replaceAll("&quot;", "\"")
    .replaceAll("&#39;", "'")
    .replaceAll("&apos;", "'");

  return converted.replace(/\u0000SLACKLINK_(\d+)\u0000/g, (_match, rawIndex: string) => links[Number(rawIndex)] ?? "");
}

export type SlackTextObject = { readonly type: "mrkdwn"; readonly text: string };
export type SlackPlainTextObject = { readonly type: "plain_text"; readonly text: string; readonly emoji: true };
export type SlackButtonElement = {
  readonly type: "button";
  readonly text: SlackPlainTextObject;
  readonly action_id: string;
  readonly value: string;
  readonly style?: "primary" | "danger";
};
export type SlackBlock =
  | { readonly type: "header"; readonly text: SlackPlainTextObject }
  | { readonly type: "divider" }
  | { readonly type: "section"; readonly text: SlackTextObject; readonly fields?: never }
  | { readonly type: "section"; readonly fields: readonly SlackTextObject[]; readonly text?: never }
  | { readonly type: "actions"; readonly elements: readonly SlackButtonElement[] }
  | { readonly type: "context"; readonly elements: readonly SlackTextObject[] };
export type SlackFormattedPayload = { readonly fallbackText: string; readonly blocks: readonly SlackBlock[] };

const NOTICE_HEAD = /^\[(카드뉴스|특가|웹툰|일상글|썰|게시|교류|성과|점검)\]\s+(.+?)\s+·\s+(\d{1,2}\/\d{1,2}\s+\d{2}:\d{2})$/;
const DETAIL_LINE = /^•\s+([^:]+):\s*(.+)$/;
const KIND_EMOJI: Readonly<Record<string, string>> = {
  성과: "📊",
  카드뉴스: "📰",
  특가: "🏷️",
  웹툰: "🎨",
  일상글: "📷",
  썰: "📖",
  게시: "📣",
  교류: "💬",
  점검: "🔔",
};

export function clampSlackText(text: string, max: number): string {
  const chars = [...text.trim()];
  return chars.length > max ? `${chars.slice(0, max - 1).join("")}…` : chars.join("");
}

function stripTagsAndDecode(text: string): string {
  return decodeHtmlEntities(
    text.replace(/<a\s+[^>]*href=(?:"([^"]*)"|'([^']*)')[^>]*>([\s\S]*?)<\/a>/gi, "$3").replace(/<\/?[a-z][^>]*>/gi, ""),
  );
}

function headerEmoji(kind: string, action: string, status: string | undefined): string {
  const s = status ?? "";
  if (kind === "점검" && (s.includes("확인 필요") || s.includes("중단") || action.includes("확인해 주세요") || action.includes("멈춤"))) {
    return "🚨";
  }
  if (kind === "점검" && ((!s.includes("회복 중") && s.includes("회복")) || action.includes("정상으로 돌아왔"))) {
    return "✅";
  }
  if (s.includes("확인 필요") || s.includes("중단") || s.includes("거절") || s.includes("보류") || s.includes("미확정") ||
    s.includes("없음") || action.includes("실패") || action.includes("멈춤") || action.includes("완료되지 않았") ||
    action.includes("처리하지 못했")) {
    return "⚠️";
  }
  return KIND_EMOJI[kind] ?? "📌";
}

export function statusBadgeMrkdwn(label: string): string {
  const safe = plainToSlackMrkdwn(label.trim());
  if (label.includes("거절") || label.includes("실패") || label.includes("중단")) return `⛔ *${safe}*`;
  if (label.includes("확인 필요") || label.includes("보류") || label.includes("미확정") || label.includes("없음") || label.includes("만료")) {
    return `⚠️ *${safe}*`;
  }
  if (label.includes("게시됨") || label.includes("완료") || (!label.includes("회복 중") && label.includes("회복")) ||
    label.includes("정상") || label.includes("승인됨")) {
    return `✅ *${safe}*`;
  }
  if (label.includes("미리보기")) return `👀 *${safe}*`;
  return `⏳ *${safe}*`;
}

function cleanHeaderTitle(kind: string, action: string): string {
  const trimmed = action.trim();
  const matched = /^(.*?)\s+(\([^()]{1,40}\))$/.exec(trimmed);
  const base = matched ? matched[1]!.trim() : trimmed;
  const suffix = matched ? ` ${matched[2]!}` : "";
  let cleaned: string;
  if (kind === "카드뉴스" && base === "카드뉴스를 요청할 수 있어요") cleaned = "카드뉴스 요청";
  else if (kind === "성과" && base === "하루 성과를 정리했어요") cleaned = "일일 성과 리포트";
  else if (kind === "성과" && base === "현재 시점 성과를 정리했어요") cleaned = "일일 성과 스냅샷";
  else if (kind === "교류" && base === "활동 요약을 모았어요") cleaned = "교류 활동 요약";
  else if (kind === "점검" && base === "작업을 확인해 주세요") cleaned = "점검 필요";
  else if (kind === "점검" && base === "작업이 정상으로 돌아왔어요") cleaned = "점검 회복";
  else if (base.startsWith(kind)) cleaned = base;
  else cleaned = `${kind} · ${base}`;
  return `${cleaned}${suffix}`;
}

function shouldShowHash(kind: string, action: string): boolean {
  if (kind === "점검") return true;
  if (kind === "카드뉴스" || kind === "특가" || kind === "웹툰" || kind === "일상글" || kind === "썰") {
    return !action.includes("요청할 수 있어요");
  }
  return false;
}

function markupToSlackBlocks(markup: InlineKeyboard): readonly SlackBlock[] {
  const blocks: SlackBlock[] = [];
  for (const row of markup.inline_keyboard) {
    if (row.length === 0) continue;
    if (row.every(button => button.callback_data.startsWith("s:"))) {
      blocks.push({
        type: "context",
        elements: row.map(button => ({ type: "mrkdwn", text: plainToSlackMrkdwn(button.text) })),
      });
      continue;
    }
    blocks.push({
      type: "actions",
      elements: row.slice(0, 25).map(button => ({
        type: "button",
        text: { type: "plain_text", text: [...button.text].slice(0, 75).join(""), emoji: true },
        action_id: button.callback_data,
        value: button.callback_data,
        ...(button.text === "승인" ? { style: "primary" as const } : button.text === "거절" ? { style: "danger" as const } : {}),
      })),
    });
  }
  return blocks;
}

function splitLongLine(line: string, limit: number): string[] {
  const chars = [...line];
  if (chars.length <= limit) return [line];
  const chunks: string[] = [];
  for (let offset = 0; offset < chars.length; offset += limit) {
    chunks.push(chars.slice(offset, offset + limit).join(""));
  }
  return chunks;
}

/** Splits mrkdwn on paragraph or line boundaries so every Block Kit section stays under Slack's 3000-char limit. */
export function mrkdwnSectionBlocks(mrkdwn: string): readonly SlackBlock[] {
  const trimmed = mrkdwn.trim();
  if (trimmed === "") return [];
  const paragraphs = trimmed.split(/\n{2,}/);
  const chunks: string[] = [];
  let current = "";
  const pushCurrent = () => {
    if (current !== "") {
      chunks.push(current);
      current = "";
    }
  };
  for (const paragraph of paragraphs) {
    const candidate = current === "" ? paragraph : `${current}\n\n${paragraph}`;
    if ([...candidate].length <= MAX_SECTION_CHARS) {
      current = candidate;
      continue;
    }
    pushCurrent();
    if ([...paragraph].length <= MAX_SECTION_CHARS) {
      current = paragraph;
      continue;
    }
    for (const line of paragraph.split("\n")) {
      const nextLine = current === "" ? line : `${current}\n${line}`;
      if ([...nextLine].length <= MAX_SECTION_CHARS) {
        current = nextLine;
        continue;
      }
      pushCurrent();
      for (const piece of splitLongLine(line, MAX_SECTION_CHARS)) chunks.push(piece);
    }
    pushCurrent();
  }
  pushCurrent();
  return chunks.map(text => ({ type: "section", text: { type: "mrkdwn", text } }));
}

export function keyboardToSlackBlocks(mrkdwn: string, markup: InlineKeyboard): readonly SlackBlock[] {
  return [...mrkdwnSectionBlocks(mrkdwn), ...markupToSlackBlocks(markup)];
}

export function statusContextBlocks(mrkdwn: string, label: string): readonly SlackBlock[] {
  return [...mrkdwnSectionBlocks(mrkdwn), { type: "context", elements: [{ type: "mrkdwn", text: plainToSlackMrkdwn(label) }] }];
}

export interface ParsedNoticeEnvelope {
  readonly kind: string;
  readonly action: string;
  readonly time: string;
  readonly emoji: string;
  readonly title: string;
  readonly headerBlock: SlackBlock;
  readonly summaryPlain: string;
  readonly summaryMrkdwn: string;
  readonly statusPlain?: string;
  readonly bodyParts: readonly string[];
  readonly fieldBlocks: readonly SlackBlock[];
  readonly nextBlocks: readonly SlackBlock[];
  readonly markupBlocks: readonly SlackBlock[];
  readonly footerBlock: SlackBlock;
  readonly fallbackText: string;
  readonly toMrkdwn: (raw: string) => string;
}

type FieldPair = { readonly label: string; readonly value: string; readonly isStatus?: boolean };

function buildNoticeEnvelope(input: {
  readonly kind: string;
  readonly action: string;
  readonly time: string;
  readonly summaryPlain: string;
  readonly summaryMrkdwn: string;
  readonly statusPlain?: string;
  readonly nextMrkdwn?: string;
  readonly hashToken?: string;
  readonly bodyParts: readonly string[];
  readonly fieldPairs: readonly FieldPair[];
  readonly markup?: InlineKeyboard;
  readonly toMrkdwn: (raw: string) => string;
}): ParsedNoticeEnvelope {
  const emoji = headerEmoji(input.kind, input.action, input.statusPlain);
  const title = cleanHeaderTitle(input.kind, input.action);
  const headerBlock: SlackBlock = {
    type: "header",
    text: { type: "plain_text", text: clampSlackText(`${emoji} ${title}`, 148), emoji: true },
  };
  const markupBlocks = input.markup === undefined ? [] : markupToSlackBlocks(input.markup);
  const fieldBlocks: SlackBlock[] = [];
  for (let offset = 0; offset < input.fieldPairs.length; offset += 10) {
    fieldBlocks.push({
      type: "section",
      fields: input.fieldPairs.slice(offset, offset + 10).map(pair => ({
        type: "mrkdwn",
        text: `*${plainToSlackMrkdwn(pair.label)}*\n${pair.value}`,
      })),
    });
  }
  const nextBlocks: SlackBlock[] = input.nextMrkdwn
    ? [{ type: "context", elements: [{ type: "mrkdwn", text: `💡 ${input.nextMrkdwn}` }] }]
    : [];
  const footerItems = [
    `🕒 ${input.time}`,
    ...(input.hashToken !== undefined && shouldShowHash(input.kind, input.action) ? [plainToSlackMrkdwn(input.hashToken)] : []),
  ];
  const footerBlock: SlackBlock = {
    type: "context",
    elements: [{ type: "mrkdwn", text: footerItems.join("  ·  ") }],
  };
  const fallbackText = clampSlackText(
    input.summaryPlain !== ""
      ? `${emoji} [${input.kind}] ${input.summaryPlain}${input.statusPlain ? ` · ${input.statusPlain}` : ""}`
      : `${emoji} [${input.kind}] ${title}${input.statusPlain ? ` · ${input.statusPlain}` : ""}`,
    240,
  );
  return {
    kind: input.kind,
    action: input.action,
    time: input.time,
    emoji,
    title,
    headerBlock,
    summaryPlain: input.summaryPlain,
    summaryMrkdwn: input.summaryMrkdwn,
    ...(input.statusPlain === undefined ? {} : { statusPlain: input.statusPlain }),
    bodyParts: input.bodyParts,
    fieldBlocks,
    nextBlocks,
    markupBlocks,
    footerBlock,
    fallbackText,
    toMrkdwn: input.toMrkdwn,
  };
}

export function assembleNoticeBlocks(envelope: ParsedNoticeEnvelope, bodyBlocks: readonly SlackBlock[]): readonly SlackBlock[] {
  const blocks: SlackBlock[] = [
    envelope.headerBlock,
    ...(envelope.summaryMrkdwn
      ? [{ type: "section" as const, text: { type: "mrkdwn" as const, text: clampSlackText(`*${envelope.summaryMrkdwn.replace(/\s+/g, " ").trim()}*`, 2900) } }]
      : []),
  ];
  const reservedTail = (bodyBlocks.length > 0 && (envelope.fieldBlocks.length > 0 || envelope.markupBlocks.length > 0) ? 1 : 0) +
    envelope.fieldBlocks.length + envelope.nextBlocks.length + envelope.markupBlocks.length + 1;
  const maxBody = Math.max(0, MAX_SLACK_BLOCKS - blocks.length - reservedTail);
  blocks.push(...bodyBlocks.slice(0, maxBody));
  if (bodyBlocks.length > 0 && (envelope.fieldBlocks.length > 0 || envelope.markupBlocks.length > 0)) {
    blocks.push({ type: "divider" });
  }
  blocks.push(...envelope.fieldBlocks, ...envelope.nextBlocks, ...envelope.markupBlocks, envelope.footerBlock);
  return blocks.slice(0, MAX_SLACK_BLOCKS);
}

/** Parses a formatted notice string into structured Block Kit sections for generic and reporting renderers. */
export function parseNoticeEnvelope(input: {
  readonly text: string;
  readonly html?: boolean;
  readonly markup?: InlineKeyboard;
}): ParsedNoticeEnvelope | null {
  const isHtml = input.html === true;
  const toMrkdwn = (raw: string): string => isHtml ? telegramHtmlToSlackMrkdwn(raw) : plainToSlackMrkdwn(raw);
  const toPlain = (raw: string): string => isHtml ? stripTagsAndDecode(raw) : raw;
  const parts = input.text.trim().split(/\n{2,}/);
  const headLines = (parts[0] ?? "").split("\n");
  const rawTitle = headLines[0]?.trim() ?? "";
  const matched = NOTICE_HEAD.exec(isHtml ? decodeHtmlEntities(rawTitle) : rawTitle);
  if (!matched) return null;

  const [, kind = "", action = "", time = ""] = matched;
  const rawSummary = headLines.slice(1).join("\n").trim();
  const lastIndex = parts.length - 1;
  const tailLines = parts.length > 1 ? parts[lastIndex]!.split("\n").map(line => line.trim()).filter(Boolean) : [];
  const hasDetails = tailLines.length > 0 && tailLines.every(line => DETAIL_LINE.test(line));
  const bodyParts = parts.slice(1, hasDetails ? lastIndex : parts.length);

  let statusPlain: string | undefined;
  let nextMrkdwn: string | undefined;
  let hashToken: string | undefined;
  const fieldPairs: FieldPair[] = [];

  for (const line of hasDetails ? tailLines : []) {
    const match = DETAIL_LINE.exec(line);
    if (!match) continue;
    const labelPlain = (isHtml ? decodeHtmlEntities(match[1]!) : match[1]!).trim();
    const rawVal = match[2]!.trim();
    const valPlain = toPlain(rawVal).trim();
    if (labelPlain === "번호") {
      hashToken = valPlain;
      continue;
    }
    if (labelPlain === "다음") {
      nextMrkdwn = toMrkdwn(rawVal);
      continue;
    }
    if (labelPlain === "상태") {
      statusPlain = valPlain;
      fieldPairs.unshift({ label: "상태", value: statusBadgeMrkdwn(valPlain), isStatus: true });
      continue;
    }
    if (labelPlain === "링크" && /^https?:\/\//i.test(valPlain)) {
      fieldPairs.push({ label: "링크", value: `<${escapeSlackLinkPart(valPlain, "%7C")}|원문 바로가기>` });
      continue;
    }
    fieldPairs.push({ label: labelPlain, value: clampSlackText(toMrkdwn(rawVal), 1900) });
  }

  return buildNoticeEnvelope({
    kind,
    action,
    time,
    summaryPlain: rawSummary ? toPlain(rawSummary).replace(/\s+/g, " ").trim() : "",
    summaryMrkdwn: rawSummary ? toMrkdwn(rawSummary) : "",
    ...(statusPlain === undefined ? {} : { statusPlain }),
    ...(nextMrkdwn === undefined ? {} : { nextMrkdwn }),
    ...(hashToken === undefined ? {} : { hashToken }),
    bodyParts,
    fieldPairs,
    ...(input.markup === undefined ? {} : { markup: input.markup }),
    toMrkdwn,
  });
}

const oneLine = (text: string): string => text.replace(/\s+/g, " ").trim();

/** Renders a structured Notice directly to Slack Block Kit without round-tripping through Telegram HTML text parsing. */
export function formatStructuredNoticeToSlack(notice: TelegramNotice, markup?: InlineKeyboard): SlackFormattedPayload {
  const isHtml = notice.html === true;
  const toMrkdwn = (raw: string): string => isHtml ? telegramHtmlToSlackMrkdwn(raw) : plainToSlackMrkdwn(raw);
  const summary = oneLine(notice.summary ?? "") === oneLine(telegramSummary(notice.body ?? "")) && notice.body?.trim()
    ? "" : oneLine(notice.summary ?? "");
  const statusPlain = notice.status?.trim() ? oneLine(notice.status) : undefined;
  const nextMrkdwn = notice.next?.trim() ? plainToSlackMrkdwn(oneLine(notice.next)) : undefined;
  const fieldPairs: FieldPair[] = [];
  if (statusPlain !== undefined) fieldPairs.push({ label: "상태", value: statusBadgeMrkdwn(statusPlain), isStatus: true });
  for (const [label, rawValue] of notice.details ?? []) {
    const clean = rawValue.trim() ? oneLine(rawValue) : "";
    if (!clean) continue;
    if (label.trim() === "링크" && /^https?:\/\//i.test(clean)) {
      fieldPairs.push({ label: "링크", value: `<${escapeSlackLinkPart(clean, "%7C")}|원문 바로가기>` });
      continue;
    }
    fieldPairs.push({ label: label.trim(), value: clampSlackText(plainToSlackMrkdwn(clean), 1900) });
  }
  if (notice.link?.trim()) {
    const cleanLink = oneLine(notice.link);
    fieldPairs.push({
      label: "링크",
      value: /^https?:\/\//i.test(cleanLink)
        ? `<${escapeSlackLinkPart(cleanLink, "%7C")}|원문 바로가기>`
        : clampSlackText(plainToSlackMrkdwn(cleanLink), 1900),
    });
  }
  const hash = /^[0-9a-f]{6}/i.exec(notice.contentHash ?? "")?.[0] ??
    (notice.id === undefined ? undefined : createHash("sha256").update(notice.id).digest("hex").slice(0, 6));
  const rawBody = isHtml && notice.bodyHtml !== undefined ? notice.bodyHtml : (notice.body ?? "");
  const bodyParts = rawBody.trim() === "" ? [] : rawBody.trim().split(/\n{2,}/);
  const envelope = buildNoticeEnvelope({
    kind: notice.kind,
    action: oneLine(notice.action),
    time: telegramTime(notice.at),
    summaryPlain: summary,
    summaryMrkdwn: summary ? plainToSlackMrkdwn(summary) : "",
    ...(statusPlain === undefined ? {} : { statusPlain }),
    ...(nextMrkdwn === undefined ? {} : { nextMrkdwn }),
    ...(hash === undefined ? {} : { hashToken: `#${hash.toLowerCase()}` }),
    bodyParts,
    fieldPairs,
    ...(markup === undefined ? {} : { markup }),
    toMrkdwn,
  });
  const bodyBlocks = bodyParts.length === 0 ? [] : mrkdwnSectionBlocks(toMrkdwn(bodyParts.join("\n\n")));
  return { fallbackText: envelope.fallbackText, blocks: assembleNoticeBlocks(envelope, bodyBlocks) };
}

export function formatNoticeToSlackPayload(input: {
  readonly text: string;
  readonly html?: boolean;
  readonly markup?: InlineKeyboard;
}): SlackFormattedPayload {
  const isHtml = input.html === true;
  const toMrkdwn = (raw: string): string => isHtml ? telegramHtmlToSlackMrkdwn(raw) : plainToSlackMrkdwn(raw);
  const toPlain = (raw: string): string => isHtml ? stripTagsAndDecode(raw) : raw;
  const envelope = parseNoticeEnvelope(input);
  if (envelope === null) {
    const mrkdwn = toMrkdwn(input.text);
    const blocks = input.markup === undefined ? mrkdwnSectionBlocks(mrkdwn) : keyboardToSlackBlocks(mrkdwn, input.markup);
    const fallbackText = clampSlackText(toPlain(input.text).replace(/\s+/g, " "), 240);
    return { fallbackText, blocks: blocks.slice(0, MAX_SLACK_BLOCKS) };
  }
  const bodyBlocks = envelope.bodyParts.length === 0 ? [] : mrkdwnSectionBlocks(envelope.toMrkdwn(envelope.bodyParts.join("\n\n")));
  return { fallbackText: envelope.fallbackText, blocks: assembleNoticeBlocks(envelope, bodyBlocks) };
}

export function replaceStatusInBlocks(blocks: readonly SlackBlock[], label: string): readonly SlackBlock[] {
  const badge = statusBadgeMrkdwn(label);
  let replaced = false;
  const updated: SlackBlock[] = [];
  for (const block of blocks) {
    if (block.type === "actions") continue;
    if (block.type === "section" && block.fields !== undefined) {
      let blockChanged = false;
      const nextFields = block.fields.map(field => {
        if (field.text.startsWith("*상태*\n")) {
          replaced = true;
          blockChanged = true;
          return { ...field, text: `*상태*\n${badge}` };
        }
        return field;
      });
      updated.push(blockChanged ? { ...block, fields: nextFields } : block);
      continue;
    }
    updated.push(block);
  }
  if (replaced) return updated.slice(0, MAX_SLACK_BLOCKS);
  return [...updated.slice(0, MAX_SLACK_BLOCKS), { type: "context", elements: [{ type: "mrkdwn", text: badge }] }];
}
