import { createHash } from "node:crypto";

export type TelegramKind = "카드뉴스" | "특가" | "웹툰" | "썰" | "일상글" | "게시" | "교류" | "성과" | "점검";

export type TelegramNotice = {
  readonly kind: TelegramKind;
  readonly action: string;
  readonly at: string | number | Date;
  readonly summary?: string;
  readonly body?: string;
  /** Only for existing HTML routes: the caller must escape any dynamic markup values. */
  readonly bodyHtml?: string;
  readonly status?: string;
  readonly next?: string;
  readonly details?: readonly (readonly [string, string])[];
  readonly link?: string;
  readonly id?: string;
  readonly contentHash?: string;
  readonly html?: boolean;
};

const kst = new Intl.DateTimeFormat("en-US", {
  timeZone: "Asia/Seoul", month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit", hourCycle: "h23",
});
const oneLine = (text: string): string => text.replace(/\s+/g, " ").trim();
const escape = (text: string): string => text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");

export function telegramTime(at: TelegramNotice["at"]): string {
  const parts = Object.fromEntries(kst.formatToParts(new Date(at)).map(({ type, value }) => [type, value]));
  return `${parts.month}/${parts.day} ${parts.hour}:${parts.minute}`;
}

export function telegramSummary(body: string, max = 96): string {
  const line = body.trimStart().split(/\r?\n/, 1)[0]?.trim() ?? "";
  const chars = [...line];
  return chars.length > max ? `${chars.slice(0, max - 1).join("")}…` : line;
}

export function formatTelegram(notice: TelegramNotice): string {
  const encode = notice.html ? escape : (text: string) => text;
  // A summary that only repeats the body's first line is left out.
  const summary = oneLine(notice.summary ?? "") === oneLine(telegramSummary(notice.body ?? "")) && notice.body?.trim()
    ? "" : oneLine(notice.summary ?? "");
  const title = `[${notice.kind}] ${oneLine(notice.action)} · ${telegramTime(notice.at)}`;
  const head = `${encode(title)}${summary ? `\n${encode(summary)}` : ""}`;
  const details: string[] = [];
  const add = (label: string, value: string | undefined) => {
    if (value?.trim()) details.push(`• ${encode(label)}: ${encode(oneLine(value))}`);
  };
  add("상태", notice.status);
  add("다음", notice.next);
  for (const [label, value] of notice.details ?? []) add(label, value);
  add("링크", notice.link);
  const hash = /^[0-9a-f]{6}/i.exec(notice.contentHash ?? "")?.[0] ??
    (notice.id === undefined ? undefined : createHash("sha256").update(notice.id).digest("hex").slice(0, 6));
  if (hash !== undefined) add("번호", `#${hash.toLowerCase()}`);
  const body = notice.html && notice.bodyHtml !== undefined ? notice.bodyHtml : encode(notice.body ?? "");
  return [head, body, details.join("\n")].filter(section => section !== "").join("\n\n");
}
