import { KST_OFFSET_MS, kstDay } from "../config/kst";

export const WEBTOON_THEME = "webtoon";
export const WEBTOON_PANEL_COUNT = 4;
export const WEBTOON_PUBLISH_HOUR = 21;

type Settings = Readonly<Record<string, string | undefined>>;
export function webtoonGrant(key: "SNS_WEBTOON" | "SNS_WEBTOON_AUTO_PUBLISH", file: Settings, ambient: Settings): boolean {
  return file[key] === "true" && (ambient[key] === undefined || ambient[key] === "true");
}

export function isWebtoonDay(now: number): boolean {
  const day = new Date(now + KST_OFFSET_MS).getUTCDay();
  return day === 1 || day === 3 || day === 5;
}

export const webtoonRequestId = (now: number): string => `webtoon-auto-${kstDay(now)}`;
export const webtoonRequest = (id: string | undefined, now: number): boolean =>
  isWebtoonDay(now) && id === webtoonRequestId(now);

export const WEBTOON_REDDIT_ID = /^t3_[a-z0-9]{1,20}$/u;
export const WEBTOON_REDDIT_MAX_SOURCES = 8;
