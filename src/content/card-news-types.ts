import { CARD_VISION_FALLBACK_MODEL, DEFAULT_CARD_JUDGE_MODEL } from "../config/models";
import type { ArticlePorts } from "./card-news-article";
import type { CardImageProvenance, CardPhotoService } from "./card-news-image";
import type { detectCardImageText } from "./card-news-images";
import { CARD_COVER_HOOKS, type CardCandidate, type CardCoverHook } from "./card-news-policy";
import type { PublicDataKind, PublicDataSubjectResult } from "./card-news-public-data";
import type { measureCardLayout, renderCards } from "./card-news-render";
import type { CardPerformanceWeights, TopicDecision, TrendCategory, TrendTone, TrendsPorts } from "./card-news-trends";
import type { ChatSchema } from "./chat-schema";
import type { Message } from "./llm-client";
import type { CardCaptionStyle } from "./style-profile";

export { CARD_COVER_HOOKS, CARD_VISION_FALLBACK_MODEL, DEFAULT_CARD_JUDGE_MODEL };

export const CARD_TOPICS = {
  "desk-cables": "책상 케이블 정리",
  "entryway": "현관에서 자주 쓰는 물건 정리",
  "bag-reset": "가방 속 물건 정리",
  "laundry-sorting": "세탁 전 주머니와 표시 확인",
  "closet-zones": "옷장 구역 나누기",
  "drawer-dividers": "서랍 칸 나누기",
  "paper-inbox": "우편물과 종이 정리",
  "shopping-list": "장보기 목록 만들기",
  "packing-list": "여행 짐 목록 만들기",
  "photo-folders": "휴대폰 사진 폴더 정리",
  "file-names": "컴퓨터 파일 이름 정리",
  "charging-station": "충전 공간 정리",
  "umbrella-storage": "우산 보관 공간 정리",
  "reusable-bags": "장바구니 보관",
  "kitchen-tools": "주방 도구 동선 정리",
  "fridge-inventory": "냉장고 재료 목록 확인",
  "weekly-calendar": "주간 일정 한눈에 정리",
  "morning-checklist": "외출 전 준비 목록",
  "bookshelf": "책장 분류",
  "linen-closet": "수건과 침구 수납",
} as const;

export interface CardSlide {
  readonly role: "cover" | "tip" | "closing";
  readonly act: "기" | "승" | "전" | "결";
  readonly title: string; readonly body: string; readonly highlight: string;
  readonly subtitle?: string; readonly cta?: string;
  /** Required on new model copy; optional for stored historical render-only cards. */
  readonly visualSubject?: string;
  /** Deal slides: Coupang's sale price; `original`/`discount` (a Lowchart average) only on cards rendered before 2026-12-10. */
  readonly dealPrice?: { readonly original?: number; readonly sale: number; readonly discount?: number };
}
export type CardMode = "hot" | "tips";
export interface CardCopy {
  readonly topic: string; readonly caption: string; readonly slides: readonly CardSlide[];
  readonly mode?: CardMode;
  readonly backgroundSubject?: string;
  /** The copy model's reading of the story's category; keyword classification only ranks topics before the model runs. */
  readonly category?: TrendCategory;
  /** Present only when the model's reading made the voice stricter than the keyword guess. */
  readonly tone?: TrendTone;
  /** Product photographs and a mandatory commerce disclosure; news rendering is unchanged. */
  readonly deal?: boolean;
}
export interface CardImage { readonly bytes: Uint8Array; readonly backgroundSha256: string }
/** Reach default: ask a concrete story-specific question on the cover (historical preset_question metrics stay readable). */
export const cardCoverHook = (_day: string): CardCoverHook => "specific_question";
export interface CardNews {
  readonly copy: CardCopy; readonly images: readonly CardImage[]; readonly provenance: CardImageProvenance;
  readonly articles?: readonly { readonly url: string; readonly title: string }[];
  readonly category?: TrendCategory;
  readonly hard?: boolean;
  readonly data?: CardCandidate["data"];
  /** News cards only; respectful stories always use a preset question regardless of the day. */
  readonly coverHook?: CardCoverHook;
}
export class CardNewsError extends Error {
  constructor(readonly reason: string, readonly term?: string) { super(`Card news: ${reason}`); this.name = "CardNewsError"; }
}
export const httpStatusClass = (status: number | null) => status === null ? null : `${Math.floor(status / 100)}xx`;
export function cardStepFailure(step: "copy" | "background_judge" | "lead_scene" | "layout" | "render", failure: string, httpStatus: number | null = null,
  attempt?: number): void {
  console.error(JSON.stringify({ event: "card_step_error", step, failure, httpStatus, statusClass: httpStatusClass(httpStatus),
    ...(attempt === undefined ? {} : { attempt }) }));
}

export interface CardGenerationPorts {
  readonly complete?: (messages: Message[], signal: AbortSignal, schema: ChatSchema) => Promise<unknown>;
  readonly photo: CardPhotoService;
  readonly render: typeof renderCards;
  /** Real-font layout measurement before any photo request; production always measures, injected ports opt in. */
  readonly layout?: typeof measureCardLayout;
  readonly trends?: TrendsPorts;
  readonly community?: TrendsPorts;
  /** Google News KR top stories; injected ports opt in, production reads them with the Trends fetch. */
  readonly news?: TrendsPorts;
  readonly articles?: ArticlePorts;
  readonly publicData?: (kind: PublicDataKind, input: { now: number; used: ReadonlySet<string> }) => Promise<PublicDataSubjectResult>;
  readonly performance?: CardPerformanceWeights;
  readonly loadPerformance?: (now: number) => Promise<CardPerformanceWeights>;
  readonly topCaptionStyles?: readonly CardCaptionStyle[];
  readonly loadStyleFeedback?: (now: number) => Promise<readonly CardCaptionStyle[]>;
  readonly report?: (decision: TopicDecision) => void;
  /** Monotonic clock; delay resolves after advancing it by at least milliseconds. */
  readonly timing?: { readonly now: () => number; readonly delay: (milliseconds: number) => Promise<void> };
  readonly backgroundProgress?: (event: CardBackgroundProgress) => void;
  readonly backgroundError?: (event: CardBackgroundError) => void;
  readonly detectText?: typeof detectCardImageText;
  readonly judgeBackground?: (messages: Message[], signal: AbortSignal) => Promise<unknown>;
  /** Vision description of a Google News story's lead photo, returning {"scene": text}; defaults to the judge model. */
  readonly describeLeadPhoto?: (messages: Message[], signal: AbortSignal) => Promise<unknown>;
}
export interface CardBackgroundProgress {
  readonly event: "card_background"; readonly index: number; readonly attempt: number; readonly waitedMs: number;
}
export interface CardBackgroundError {
  readonly event: "card_background_error"; readonly index: number; readonly attempt: number;
  readonly httpStatus: number | null; readonly statusClass: string | null; readonly reason: string;
  readonly providerCode: string | null; readonly providerType: string | null; readonly message: string;
}
export interface CardConfig {
  readonly apiKey: string; readonly llmBaseUrl?: string; readonly model?: string; readonly fontPath: string; readonly mode?: CardMode;
  readonly judgeModel?: string;
  readonly backgroundBudgetMs?: number;
  readonly serifFontPath?: string;
  readonly accountId?: string;
  readonly accountHandle?: string;
  readonly imageModel?: string;
  /** The owner's named topic: the only topic read, exempt from reuse and category preferences but not from any evidence rule. */
  readonly requestedTopic?: string;
  readonly requestedData?: PublicDataKind;
  readonly publicDataUsed?: ReadonlySet<string>;
}

/**
 * Copy and judge chats get one more request inside the generation deadline after a failure a later request can clear:
 * a dropped connection, 408/425/429/5xx, or a gateway routing/model-alias gap (`unknown provider`, `model_not_found`, `Invalid model name`).
 */
export const CARD_CHAT_ATTEMPTS = 2, CARD_CHAT_RETRY_MS = 15_000;
export const CARD_VISION_RATE_LIMIT_WAIT_MS = 60_000, CARD_VISION_RATE_LIMIT_ATTEMPTS = 4;
export const CARD_BACKGROUND_RETRIES = 2;
/** Copy requests one generation may spend across topics; owner 2026-11-23 "고도화" raised it from 3 so one weak topic does not end the run. */
export const CARD_COPY_ATTEMPTS = 6;
/** A card may carry at most this many slides on the designed photo-less background. */
export const CARD_PHOTOLESS_LIMIT = 2;
export const CARD_BACKGROUND_BUDGET_MS = 25 * 60_000;
/** A data card's portal lookup runs before that budget starts. No portal request begins after this long, so lookup plus
 *  budget stays inside the card job's 1,800 s timeout (`JOBS["card-news"]`). */
export const CARD_PUBLIC_DATA_LOOKUP_MS = 60_000;
export const CARD_BACKGROUND_PACING_MS = 15_000;
export const CARD_BACKGROUND_WAIT_CAP_MS = 60_000;
/** Owner 2026-11-23 "모든규칙빼": an overflowing field is shortened by the model up to three times (any other field may change too);
 *  whatever still overflows loses trailing words until the measured layout fits. No ellipsis is added. */
export const CARD_SHORTEN_ROUNDS = 3;
/** A data card is never trimmed, so it gets more rounds before it gives way to the day's news card. */
export const CARD_PUBLIC_DATA_SHORTEN_ROUNDS = 6;

/** Head noun phrase of a slide's visual subject: the last two words of its first clause without grammatical particles. */
export function literalSubjectNoun(subject: string): string {
  const clause = subject.split(/[,，·/;]|\s(?:와|과|및)\s/u)[0]!;
  const words = clause.split(/\s+/u).map(word => word.replace(/(?<=[가-힣]{2})(?:에서|으로|의|은|는|이|가|을|를|에|와|과)$/u, "")).filter(Boolean);
  return words.slice(-2).join(" ") || subject.slice(0, 40);
}

/** The timer API accepts at most a signed 32-bit millisecond delay. */
export function cardBackgroundBudget(value: string | number | undefined): number {
  const budget = value === undefined ? CARD_BACKGROUND_BUDGET_MS :
    typeof value === "string" && /^[1-9]\d*$/u.test(value.trim()) ? Number(value.trim()) : value;
  if (typeof budget !== "number" || !Number.isSafeInteger(budget) || budget <= 0 || budget > 2_147_483_647)
    throw new CardNewsError("invalid_background_budget");
  return budget;
}

export async function cardRenderStep<T>(step: "layout" | "render", operation: () => Promise<T>): Promise<T> {
  try { return await operation(); }
  catch (error) {
    if (error instanceof CardNewsError) throw error;
    cardStepFailure(step, "compositor_error");
    throw new CardNewsError(step === "layout" ? "card_layout_failed" : "card_render_failed");
  }
}
