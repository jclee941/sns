import { causeKorean } from "../runtime/alert-korean";
import type { Outcome } from "./review-publish";
import { formatTelegram, telegramSummary } from "./telegram-format";
import type { TelegramKind } from "./telegram-format";

export function publicationKind(draft: { readonly normalTheme?: string | undefined } | undefined): TelegramKind {
  switch (draft?.normalTheme) {
    case "card-news": return "카드뉴스";
    case "coupang-deal": return "특가";
    case "webtoon": return "웹툰";
    case "text-story": return "썰";
    default: return "일상글";
  }
}
const REASONS: Readonly<Record<string, string>> = {
  deal_price_changed: "상품 가격이 바뀌었거나 같은 옵션을 찾을 수 없어요.",
  deal_price_unverified: "게시 직전 쿠팡 가격을 확인할 수 없어 게시를 멈췄어요.",
  browser_unavailable: "브라우저에 연결하지 못했어요.",
  identity_unverified: "게시 계정을 확인하지 못했어요.", media_unverified: "게시할 이미지를 확인하지 못했어요.",
  media_unavailable: "게시할 이미지를 읽지 못했어요.", prepare_failed: "게시 준비를 마치지 못했어요.",
  daily_cap_reached: "오늘 게시 한도에 도달했어요.", source_already_used: "이미 사용한 내용이에요.",
};
export function publicationNotice(input: {
  readonly id: string; readonly contentHash?: string; readonly main?: string; readonly kind: TelegramKind;
  readonly persona: string; readonly at: number; readonly automatic?: boolean; readonly outcome: Outcome;
}): string {
  const { outcome, automatic } = input;
  const published = outcome.status === "published" || outcome.status === "already_published" ? outcome : undefined;
  const uncertain = outcome.status === "uncertain" || outcome.status === "unresolved";
  const attempt = automatic ? "자동 게시" : "승인한 글의 게시";
  const reason = "reason" in outcome && typeof outcome.reason === "string"
    ? (Object.hasOwn(REASONS, outcome.reason) ? REASONS[outcome.reason] : causeKorean([outcome.reason]) ?? "자세한 원인을 확인하지 못했어요.")
    : undefined;
  const reply = published?.dealReply;
  return formatTelegram({
    kind: input.kind, action: published ? `${attempt}를 확인했어요` : uncertain ? `${attempt} 결과를 확인해 주세요` : `${attempt}가 완료되지 않았어요`,
    at: input.at, id: input.id, ...(input.contentHash === undefined ? {} : { contentHash: input.contentHash }),
    ...(input.main === undefined ? {} : { summary: telegramSummary(input.main) }),
    status: published ? "게시됨" : uncertain ? "결과 확인 필요" : "게시 보류",
    ...(automatic && uncertain ? { next: "중복 게시를 막기 위해 다시 게시하지 않아요." } : {}),
    details: [["계정", input.persona], ...(reason === undefined ? [] : [["원인", reason] as const]),
      ...(reply === undefined ? [] : [["파트너스 링크 댓글", reply === "published" ? "게시됨" : reply === "uncertain" ? "확인 필요" : "게시하지 못했어요."] as const])],
    ...(published === undefined ? {} : { link: published.permalink }),
  });
}
