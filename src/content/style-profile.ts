import { postClosing, type PostClosing } from "./post-closing";

export const STORY_PROMOTION = /https?:\/\/|www\.|(?:^|[\s(])[#＃@＠]|쿠팡\s*파트너스|고정\s*댓글|(?:맞|선)팔|스하리|반하리|또하리|링크\s*(?:클릭|눌러)|(?:^|\s)광고(?:[\s·:：]|$)/iu;
export const PAST_EVENT = /했|갔|봤|왔|됐|샀|쳤|였|았|었|더니|더라|길래|다가|는데|거든|잖아|라니까/u;

export type QuestionForm = "선택형" | "경험형" | "의견형" | "확인형";

/** Structural observations only — never carry raw post text, URLs, product names or IDs into model prompts. */
export interface StoryStyle {
  readonly beats: readonly string[];
  readonly dialogue: boolean;
  readonly lines: number;
  readonly openingLength: number;
  readonly laughs: boolean;
  readonly closing: PostClosing;
}

export interface CardCaptionStyle {
  readonly lines: number;
  readonly openingLength: number;
  readonly hasSecondFactLine: boolean;
  readonly closing: PostClosing;
  readonly closingLength: number;
  readonly questionForm: QuestionForm | null;
}

export interface DealCaptionStyle {
  readonly tipLength: number;
  readonly questionLength: number;
  readonly closing: PostClosing;
  readonly questionForm: QuestionForm | null;
}

export function classifyQuestionForm(line: string): QuestionForm | null {
  const trimmed = line.trim();
  if (!/\?\s*$/u.test(trimmed)) return null;
  if (/뭐\s*(?:고를|할|먹을|살|나아|좋아)|중(?:에)?\s*(?:뭐|어느|몇|하나)|아니면/u.test(trimmed)) return "선택형";
  if (/해\s*봤|적\s*있|겪어|써\s*본|써\s*봤|정착해서|쟁여두|미리\s*(?:채워|사|챙겨)|떨어지/u.test(trimmed)) return "경험형";
  if (/어때\?\s*$|어떨까\?\s*$|괜찮|만해|보여\?\s*$|같아\?\s*$|생각해\?\s*$/u.test(trimmed)) return "의견형";
  return "확인형";
}

export function isEligibleStoryStyleSource(main: string): boolean {
  return !STORY_PROMOTION.test(main) && (main.match(/[가-힣]/gu)?.length ?? 0) >= 15 && PAST_EVENT.test(main);
}

/** Structural narrative rhythm extracted from an own story without transmitting private text or identifiers. */
export function extractStoryStyle(main: string): StoryStyle {
  const lines = main.trim().split(/\n+/u);
  const dialogue = /["“”「」]|(?:라고|길래)\s*(?:했|물|말|답)/u.test(main);
  const beats = [
    /착각|오해|잘못\s*(?:알|듣)|줄\s*알|알고\s*보니/u.test(main) && "나중에 전제를 뒤집는 오해",
    /하필|마침|그때|동시에|때마침|갑자기/u.test(main) && "두 사건이 겹치는 타이밍",
    /정작|오히려|반대로|막상|근데|그런데/u.test(main) && "예상과 실제의 엇갈림",
    dialogue && "대화에서 서로 다르게 받아치는 순간",
  ].filter((value): value is string => typeof value === "string");
  return {
    beats,
    dialogue,
    lines: lines.length,
    openingLength: [...(lines[0] ?? "").trim()].length,
    laughs: /ㅋ{2,}|ㅎ{2,}/u.test(main),
    closing: postClosing(main),
  };
}

/** Structural caption layout of a published card-news post (zero raw text). */
export function extractCardCaptionStyle(main: string): CardCaptionStyle | null {
  const trimmed = main.trim();
  if ((trimmed.match(/[가-힣]/gu)?.length ?? 0) < 10) return null;
  const lines = trimmed.split(/\n+/u).map(line => line.trim()).filter(Boolean);
  if (lines.length === 0) return null;
  const blocks = trimmed.split(/\n{2,}/u).map(block => block.trim()).filter(Boolean);
  const bodyLines = blocks.length >= 2
    ? blocks.slice(0, -1).flatMap(block => block.split(/\n+/u).map(line => line.trim()).filter(Boolean))
    : lines.slice(0, -1);
  const lastLine = lines.at(-1)!;
  return {
    lines: lines.length,
    openingLength: [...lines[0]!].length,
    hasSecondFactLine: bodyLines.length >= 2,
    closing: postClosing(trimmed),
    closingLength: [...lastLine].length,
    questionForm: classifyQuestionForm(lastLine),
  };
}

/** Extract line-3 tip and line-4 question from a single-product deal caption (rejecting numbered multi-product layouts). */
export function extractDealTail(main: string): { readonly tip: string; readonly question: string } | null {
  const blocks = main.trim().split(/\n{2,}/u).map(block => block.trim()).filter(Boolean);
  if (blocks.length !== 3) return null;
  const tipLines = blocks[1]!.split(/\n+/u).map(line => line.trim()).filter(Boolean);
  const questionLines = blocks[2]!.split(/\n+/u).map(line => line.trim()).filter(Boolean);
  if (tipLines.length === 0 || questionLines.length === 0 ||
    tipLines.some(line => /^\d+\.\s/u.test(line)) || questionLines.some(line => /^\d+\.\s/u.test(line))) {
    return null;
  }
  const tip = tipLines.at(-1)!;
  const question = questionLines.at(-1)!;
  if (!/\?\s*$/u.test(question)) return null;
  return { tip, question };
}

/** Structural tail metrics (line 3 tip + line 4 question) of a published single-product deal post (zero raw text). */
export function extractDealCaptionStyle(main: string): DealCaptionStyle | null {
  const tail = extractDealTail(main);
  if (tail === null) return null;
  return {
    tipLength: [...tail.tip].length,
    questionLength: [...tail.question].length,
    closing: postClosing(tail.question),
    questionForm: classifyQuestionForm(tail.question),
  };
}

export function styleSignature(style: StoryStyle | CardCaptionStyle | DealCaptionStyle): string {
  return JSON.stringify(style);
}
