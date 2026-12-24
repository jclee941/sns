import type { CardCandidate } from "../content/card-news-policy";
import { DEAL_DAILY_CAP, type DealCandidate } from "../content/deal-source";
import { TEXT_STORY_PUBLISH_HOUR } from "../content/story-policy";
import { WEBTOON_PUBLISH_HOUR } from "../content/webtoon-policy";
import { formatTelegram, telegramSummary, type TelegramNotice } from "../integrations/notify/telegram-format";
import {
  checkedNotifyImage,
  defaultNotifyTransport,
  NotifyError,
  readNotifyImage,
  rejectNotify,
  type NotifyFailureBody,
  type NotifyFetch,
  type NotifyMedia,
  type NotifyRejectReason,
  type NotifyTransport,
  type NotifyUncertainReason,
} from "../integrations/notify/types";

export type ReviewPersona = "eunji" | "jieun";
export function dealPreviewMain(main: string, deal?: DealCandidate): string {
  if (!deal) return main;
  if (deal.pinnedReply !== undefined) return main + "\n\n게시 후 고정댓글\n" + deal.pinnedReply;
  return main + "\n\n게시 후 첫 댓글 링크:\n" + deal.products.map(product => product.affiliateUrl).join("\n");
}
export type ReviewMedia = NotifyMedia;
export type ReviewPreview = {
  readonly id: string;
  readonly persona: ReviewPersona;
  readonly main: string;
  readonly contentHash: string;
  readonly at?: string;
  readonly media?: ReviewMedia;
  readonly slides?: readonly ReviewMedia[];
  readonly candidate?: CardCandidate;
  /** Approve/reject inline buttons whose callback data binds this id and content hash. */
  readonly buttons?: boolean;
  readonly automatic?: boolean;
  readonly deal?: boolean;
  readonly dealPublishHour?: number;
  /** The single-photo automatic daily-life post: reject-only, published from 22:00 KST. */
  readonly daily?: boolean;
  readonly webtoon?: boolean;
  readonly story?: boolean;
   /** An operator-requested carousel publishes without waiting for the posting window. */
  readonly immediate?: boolean;
};
export type ReviewTelegramFetch = NotifyFetch;
export type ReviewTelegramTransport = NotifyTransport;
export type RejectReason = NotifyRejectReason;
export type UncertainReason = NotifyUncertainReason;
export type FailureBody = NotifyFailureBody;
export const defaultReviewTelegramTransport: ReviewTelegramTransport = defaultNotifyTransport;
export const Failure = NotifyError;
export const reject = rejectNotify;
export const readImage = readNotifyImage;
export const checkedImage = checkedNotifyImage;

const PERSONA_LABEL = { eunji: "은지", jieun: "지은" } as const satisfies Record<ReviewPersona, string>;
export function previewNotice(preview: ReviewPreview, at: string | number, surface: "single" | "album" | "anchor", slides?: number): TelegramNotice {
  const { id, main, contentHash, candidate, webtoon, story, deal, immediate, automatic, daily, dealPublishHour } = preview;
  const cap = deal ? DEAL_DAILY_CAP : 1;
  const next = surface === "album" ? undefined : webtoon
    ? `자동 게시가 켜져 있으면 거절하지 않을 때 ${WEBTOON_PUBLISH_HOUR}:00 KST 이후 게시돼요.`
    : story ? `자동 게시가 켜져 있으면 거절하지 않을 때 ${TEXT_STORY_PUBLISH_HOUR}:00 KST 이후 게시돼요.`
    : automatic && (daily || deal || slides !== undefined) ? immediate
      ? `요청하신 글이라 거절하지 않으면 바로 자동 게시돼요. 하루 최대 ${cap}건이에요.`
      : `거절하지 않으면 ${daily ? 22 : deal ? (dealPublishHour ?? 20) : 18}:00 KST 이후 게시돼요. 하루 최대 ${cap}건이에요.`
    : preview.buttons ? "게시 또는 거절 버튼으로 선택해 주세요." : undefined;
  // Buttonless offers support an operator relay: the CLI still needs the exact draft id and full hash.
  const manual = surface === "single" && !preview.buttons && !daily && !story;
  return {
    kind: webtoon ? "웹툰" : story ? "썰" : deal ? "특가" : candidate || slides !== undefined ? "카드뉴스" : "일상글",
    action: surface === "album" ? "게시할 이미지를 미리 봐요" : next && automatic ? "자동 게시를 기다려요" : "게시 전에 확인해 주세요",
    at, summary: telegramSummary(main, 60), body: main, status: next && automatic ? "자동 게시 예정" : "미리보기",
    ...(next === undefined ? {} : { next }),
    details: [["계정", PERSONA_LABEL[preview.persona]],
      ...(candidate === undefined ? [] : [["후보", `${candidate.day} · ${candidate.number}/${candidate.total}`] as const]),
      ...(slides === undefined ? [] : [["이미지", `${slides}장`] as const]),
      ...(manual ? [["수동 처리", `공개 ${id} / 보류 ${id}`], ["내용 확인값", contentHash]] as const : [])],
    id, contentHash,
  };
}
export function previewText(preview: ReviewPreview, at: string | number, surface: "single" | "album" | "anchor", slides?: number): string {
  return formatTelegram(previewNotice(preview, at, surface, slides));
}
