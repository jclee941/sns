import { isRecord as object, threadsId } from "../config/record";
import type { BrowserCandidate, CommenterProof } from "./browser";
import { parseCommenterProof } from "./browser-comments";
import { parseReactionProof } from "./browser-reactions";
import type { ReactionProof } from "./browser-reactions";
import type { ReciprocitySource } from "./reciprocity-journal";
import type { ReciprocityTarget } from "./reciprocity";

const MAX_AGE = 7 * 86_400_000;
const EXCLUDED = /https?:\/\/|www\.|쿠팡|파트너스|수수료|공구|협찬|유료광고|선거|정치|투자|대출|코인|치료|의학|카지노|리딩방|부업\s*문의|재택\s*부업|수익\s*인증|무료\s*상담|사주\s*상담|타로\s*상담|신점\s*상담|오픈\s*채팅|카톡\s*문의|(?:디엠|DM)\s*문의|마케팅\s*대행|계정\s*판매|팔로워\s*구매|체험단\s*모집|원고료/i;
export const hasExcludedReciprocityContent = (text: string): boolean => EXCLUDED.test(text);
const COMMERCIAL_HANDLE_SEGMENT = /(?:^|[._])(?:official|hotdeal|deal|deals|coupang|coupa|partners|shopping|shop|store|mall|market|mart|pick|picks|item|items|sale|discount|promo|marketer|marketing|agency|clinic|tax|saju|tarot|bot|ads|biz|business|brand|consulting|crypto|coin|stock|loan|casino|fortune|unse|affiliate|curator|curation|gonggu|groupbuy|wholesale|smartstore|followback|f4f|seuhari|banhari|matpal)(?:$|[._\d])/i;
const COMMERCIAL_HANDLE_COMPOUND = /(?:hotdeal|dealradar|salimdeal|72deal|itempick|cartpick|foodpick|worldpick|aishopping|shop_ing|honeytip.*pick|saju|tarot|marketer|official$|gonggu|groupbuy|coupang|partners|hot_?deal|super_?deal|daily_?deal|best_?deal|smartstore|naverstore|marketing|agency|seuhari|banhari|matpal|followback)/i;
export const isCommercialDiscoveryHandle = (username: string): boolean =>
  COMMERCIAL_HANDLE_SEGMENT.test(username) || COMMERCIAL_HANDLE_COMPOUND.test(username);
/** Owner 2026-12-04 ("먼저 고르기"): invitations from people who write about living alone, housekeeping, electronics or shopping are
 *  checked first, since those readers buy from the deal posts. Shop and promo words stay with `EXCLUDED` and the commercial
 *  handle rules; this text only orders search hints and never admits one. */
const BUYER_TOPIC = /자취|자취생|자취방|혼자\s*살|혼살|1인\s*가구|원룸|오피스텔|신혼|신혼집|신혼부부|살림|살림템|주부|집안일|주방템|욕실템|정리|수납|청소|빨래|집꾸미기|방꾸미기|육아|육아템|장보기|쇼핑|꿀템|추천템|생활템|정착템|필수템|애정템|인생템|내돈내산|언박싱|직구|핫딜|특가|세일|할인|가성비|갓성비|쟁여|생필품|구매후기|사용후기|장바구니|위시리스트|재구매|로켓배송|택배|직장인|간식|커피|음료|편의점|마트|다이소|올리브영|이케아|무신사|오늘의집|마켓컬리|컬리|코스트코|트레이더스|이마트|홈플러스|요리|레시피|밀프렙|밀키트|도시락|에어프라이어|영양제|비타민|유산균|단백질|닭가슴살|프로틴|오메가3|마그네슘|콜라겐|다이어트|스킨케어|선크림|클렌징|샴푸|트리트먼트|바디워시|화장품|침구|이불|매트리스|수건|세제|섬유유연제|휴지|화장지|물티슈|생수|텀블러|밀폐용기|프라이팬|냄비|가전|식기세척기|건조기|로봇청소기|전자레인지|음식물처리기|정수기|선풍기|제습기|히터|전기장판|전자기기|테크|데스크\s*셋업|데스크테리어|스마트폰|아이폰|갤럭시|맥북|노트북|태블릿|아이패드|애플워치|갤럭시워치|에어팟|버즈|이어폰|헤드폰|스피커|모니터|마우스|키보드|외장하드|멀티탭|케이블|스탠드|웹캠|마이크|닌텐도|스위치|청소기|공기청정기|가습기|전기포트|커피머신|원두|캡슐커피|충전기|보조배터리|인테리어|홈카페|자취요리|식단|캠핑|러닝|홈트|반려견|반려묘|강아지|고양이|집사/u;
export const buyerTopicText = (text: string | undefined): boolean =>
  text !== undefined && BUYER_TOPIC.test(text.normalize("NFKC"));
// Explicit calls to act: a format chain (스하리=반하리=또하리, 3종, 팔로우+리포+하트), "if you come, 반하리",
// recruiting "스하리/반하리/스팔 할 사람·하실 분", or an offer "스팔 해줄게".
const EXPLICIT_INVITATION = [
  /(?:스하리|스팔)\s*[=＝→➡]\s*(?:반하리|또하리|맞팔)/,
  /스하리\s*3종\s*(?:[=＝→➡]\s*)?반하리\s*3종/,
  /팔로우\s*[+＋/·]\s*리포(?:스트)?\s*[+＋/·]\s*하트/,
  /(?:오면|오시면|와주면|와주시면|하면|해주면|해주시면|남기면)\s*(?:바로\s*)?반하리/,
  /(?:스하리|반하리|스팔)\s*(?:를|은|는|도)?\s*(?:할|하실|해줄|해주실|가실)\s*(?:사람|분|님|스친)/,
  /스팔\s*(?:해줄게|해줄께|해드릴게|해드려요|해드립니다|환영|받아요|ㄱㄱ)/,
];
// A keyword near a call word, or a mutual-intent word right before it.
const CALL_TO_ACT = /(?:스하리|반하리).{0,16}(?:환영|모여|가보자|가자|해요|합니다|ㄱㄱ|와요|오세요|하자|서로|같이|함께|받아요|해드려요|해드릴게요|해줘요|해주세요|부탁)|(?:서로|같이|함께|모여).{0,12}(?:스하리|반하리)|반하리는\s*기본(?=[\s,，.!?？]|$)|(?:스하리|반하리)로?\s*(?:(?:다|전부|꼭|바로)\s*)?갚/;
// Questions about what a term means, or "스하리란 ..." definitions, are never invitations.
const DEFINITION = /(?:스하리|반하리|또하리|스팔)[^\n]{0,8}(?:뭐|뭔|무슨|뜻|의미)|(?:스하리|반하리|또하리|스팔)(?:란|이란)/;
// Recommending or musing about it ("해보세요", "어때요", "좋겠다") is not a call to act.
const SUGGESTION = /(?:스하리|반하리|또하리|스팔)[^\n]{0,12}(?:추천|해\s*보|어때|어떨|좋을까|좋겠|좋아요|권해|하면\s*좋)/;
// Participation posts need not recruit: a standalone exchange word or an actual visit/completion is sufficient.
const PARTICIPATION = /(?:스하리|반하리|또하리)\s*(?:완료|인증|출발|출첵|참여|다녀|왔|하고\s*(?:왔|갈|가)|하러\s*(?:왔|가)|가요|갑니|(?:(?:다|바로|꼭)\s*)?(?:간다|갈게|갈께|갈테니)|가즈아|했|시작|달려)/;
const SHORT_EXCHANGE = /^(?:(?:오늘도|오늘은|모닝|굿모닝)\s*)?(?:스하리|반하리|또하리)[^\p{L}\p{N}#]*$/u;
/** Genuine exchange invitations and participation posts, with hashtags removed.
 * Definitions, refusals and suggestions never grant an exchange; ordinary keyword mentions are insufficient. */
export function isReciprocityInvitation(text: string): boolean {
  const plain = exchangeText(text);
  if (DEFINITION.test(plain) || REFUSES.test(plain)) return false;
  // Explicit exchanges can wrap across lines, such as "스하리 오면\n반하리".
  if (plain.split(/(?<=[?？!.])/).some(sentence =>
    !SUGGESTION.test(sentence) && EXPLICIT_INVITATION.some(pattern => pattern.test(sentence)))) return true;
  return plain.split(/(?<=[?？!.\n])/).some(clause => {
    if (SUGGESTION.test(clause)) return false;
    if (EXPLICIT_INVITATION.some(pattern => pattern.test(clause))) return true;
    return !/[?？]\s*$/.test(clause) &&
      (CALL_TO_ACT.test(clause) || PARTICIPATION.test(clause) || SHORT_EXCHANGE.test(clause.trim()));
  });
}
const REFUSES = /(?:스하리|반하리|또하리|스팔)\s*[^\n]{0,12}(?:안\s*(?:해|할|함|합|하|받)|않|싫|그만|사절|금지|차단|거절|노노|ㄴㄴ|지\s*마|말아|말고|귀찮|피곤|별로)/;
/** A playful final consonant on the word's last syllable (스하릿, 스하링) still names the exchange word. */
const PLAYFUL = /(스하|반하|또하)[\uB9AD-\uB9C7]/g;
const exchangeText = (text: string) => text.replace(PLAYFUL, "$1리").replace(/[#＃]\S+/gu, " ").trim();
/** Positive incoming 스하리 participation earns a return after a confirmed contextual reply.
 * Definition questions, refusals and every other comment, including 반하리 or 또하리 alone, earn none. */
export function isPositiveParticipation(body: string): boolean {
  const text = exchangeText(body);
  // A direct greeting can be as short as "스하리요". An ordinary discussion of the term is not a request to visit.
  return text.includes("스하리") && !DEFINITION.test(text) && !REFUSES.test(text) &&
    !/스하리\s*(?:글(?:이|만|은|들이)|하는\s*법|방법|해\s*보세요|추천|어때요|[?？])/u.test(text);
}
const postPath = (url: string) => /^https:\/\/(?:www\.)?threads\.(?:com|net)(\/@[\w.]+\/post\/[\w-]+)\/?$/.exec(url)?.[1];

export type CandidateValidation =
  | { readonly status: "eligible"; readonly target: ReciprocityTarget; readonly commentPlanned?: boolean }
  | { readonly status: "invalid_response" }
  | { readonly status: "skipped"; readonly reason: "association" | "self" | "media" | "age" | "content" | "invitation" };

/** The UI candidate already identifies an original post; confirm it against provider data. */
export function validateReciprocityTarget(candidate: BrowserCandidate, body: unknown, context: {
  readonly owner: string;
  readonly source: ReciprocitySource;
  readonly now: number;
}): CandidateValidation {
  if (!object(body) || !threadsId(body["id"]) || typeof body["username"] !== "string" ||
    typeof body["text"] !== "string" || typeof body["permalink"] !== "string" ||
    typeof body["timestamp"] !== "string" || typeof body["media_type"] !== "string" ||
    typeof body["is_quote_post"] !== "boolean") return { status: "invalid_response" };
  const username = body["username"].toLowerCase();
  if (username === context.owner.toLowerCase()) return { status: "skipped", reason: "self" };
  const path = postPath(body["permalink"]);
  if (body["id"] !== candidate.id || username !== candidate.username.toLowerCase() ||
    body["text"] !== candidate.text || !path || path !== postPath(candidate.permalink)) {
    return { status: "skipped", reason: "association" };
  }
  if (body["media_type"] !== "TEXT_POST" || body["is_quote_post"]) return { status: "skipped", reason: "media" };
  const published = Date.parse(body["timestamp"]);
  if (!Number.isFinite(published)) return { status: "invalid_response" };
  if (published > context.now || context.now - published > MAX_AGE) return { status: "skipped", reason: "age" };
  if (EXCLUDED.test(body["text"])) return { status: "skipped", reason: "content" };
  if (!isReciprocityInvitation(body["text"])) return { status: "skipped", reason: "invitation" };
  switch (context.source) {
    case "inbound": break;
    case "discovery": break;
    default: {
      const impossible: never = context.source;
      throw new TypeError(`Unexpected reciprocity source: ${typeof impossible}`);
    }
  }
  return { status: "eligible", target: { ...candidate, username, source: context.source } };
}

/** Run-level admission of collected commenter evidence: owner-bound, recent, and structurally canonical. */
export function validateCommenterProof(proof: CommenterProof, context: {
  readonly owner: string; readonly now: number; readonly maxAge?: number | null;
}):
  { readonly status: "eligible" } | { readonly status: "invalid_response" } |
  { readonly status: "skipped"; readonly reason: "association" | "age" } {
  // The strict parse also rejects a commenter who owns the parent, so self-replies are invalid, not eligible.
  if (parseCommenterProof(proof) === null || proof.observedAt > context.now) return { status: "invalid_response" };
  if (postPath(proof.parentPermalink)?.split("/")[1]?.toLowerCase() !== `@${context.owner.toLowerCase()}`) {
    return { status: "skipped", reason: "association" };
  }
  const maxAge = context.maxAge === undefined ? MAX_AGE : context.maxAge;
  return maxAge !== null && context.now - proof.repliedAt > maxAge ? { status: "skipped", reason: "age" } : { status: "eligible" };
}

/** Cheap pre-verification freshness of an activity card's printed time. */
export function activityCardAge(cardAt: number, now: number): "fresh" | "future" | "age" {
  return cardAt > now ? "future" : now - cardAt > MAX_AGE ? "age" : "fresh";
}

/** Run-level admission of collected like/repost/follow evidence: owner-bound, recent, never self. */
export function validateReactionProof(proof: ReactionProof, context: { readonly owner: string; readonly now: number }):
  { readonly status: "eligible" } | { readonly status: "invalid_response" } |
  { readonly status: "skipped"; readonly reason: "association" | "age" } {
  if (parseReactionProof(proof) === null || proof.observedAt > context.now || proof.actor === context.owner.toLowerCase()) {
    return { status: "invalid_response" };
  }
  if (proof.kind !== "follow" && postPath(proof.parentPermalink)?.split("/")[1]?.toLowerCase() !== `@${context.owner.toLowerCase()}`) {
    return { status: "skipped", reason: "association" };
  }
  return context.now - proof.cardAt > MAX_AGE ? { status: "skipped", reason: "age" } : { status: "eligible" };
}

/** Browser metadata is its own evidence channel, not a fabricated Graph receipt.
 * Both sources require a genuine exchange post. Discovery also requires a replyable post and plans a comment;
 * verified inbound returns can omit comments. Incoming owner-post replies and follow-backs are independent. */
export function validateBrowserReciprocityTarget(candidate: BrowserCandidate, context: {
  readonly owner: string;
  readonly source: ReciprocitySource;
  readonly now: number;
  /** Explicit opt-in: accept a non-text original only when its provider media type is positively a photo, video or carousel. */
  readonly allowMedia?: boolean;
  /** Verified inbound returns may visit older exchange posts. This never bypasses exchange eligibility. */
  readonly allowAnyInboundPost?: boolean;
  /** Explicit invitation workflow: a genuine invitation need not pass generic caption/topic filters. */
  readonly unfilteredInvitation?: boolean;
}): CandidateValidation {
  const evidence = candidate.evidence;
  if (!evidence || !threadsId(candidate.id) || !postPath(candidate.permalink)) return { status: "invalid_response" };
  if (candidate.username.toLowerCase() === context.owner.toLowerCase()) return { status: "skipped", reason: "self" };
  if (postPath(candidate.permalink)?.split("/")[1]?.toLowerCase() !== `@${candidate.username.toLowerCase()}`)
    return { status: "skipped", reason: "association" };
  const knownMedia = evidence.mediaType === 1 || evidence.mediaType === 2 || evidence.mediaType === 8;
  const anyInbound = context.source === "inbound" && context.allowAnyInboundPost === true;
  const invitation = isReciprocityInvitation(candidate.text);
  if (evidence.quoted || !(evidence.textOnly || (context.allowMedia === true && knownMedia))) {
    return { status: "skipped", reason: "media" };
  }
  if (!Number.isSafeInteger(evidence.publishedAt) || evidence.publishedAt > context.now ||
    (!anyInbound && context.now - evidence.publishedAt > MAX_AGE)) return { status: "skipped", reason: "age" };
  if (EXCLUDED.test(candidate.text)) return { status: "skipped", reason: "content" };
  if (!invitation) return { status: "skipped", reason: "invitation" };
  const target = { ...candidate, username: candidate.username.toLowerCase(), source: context.source };
  const replyable = evidence.canReply && !evidence.replied;
  switch (context.source) {
    case "inbound": return { status: "eligible", target, commentPlanned: invitation && replyable };
    case "discovery":
      if (!replyable) return { status: "skipped", reason: "content" };
      if (!invitation) return { status: "skipped", reason: "invitation" };
      return { status: "eligible", target, commentPlanned: true };
    default: {
      const impossible: never = context.source;
      throw new TypeError(`Unexpected reciprocity source: ${typeof impossible}`);
    }
  }
}
