import { kstDay } from "../config/kst";
import { PERSONAS } from "../config/personas";
import { duplicatesKnownText, type NormalDraft, type NormalSnapshot } from "./normal-posts";
import type { PersonaContextReader } from "./persona-generation-context";
import { closingRepeats, postClosing } from "./post-closing";
import { StoryError, STORY_PROMOTION, writeStory } from "./story";
import { TEXT_STORY_THEME } from "./story-policy";
import type { StoryStyle } from "./style-profile";
import { recentWebtoonTopics, webtoonHistory } from "./webtoon";
import { originalPostLength, plainCopy } from "./writer";

export { TEXT_STORY_THEME };

export const TEXT_STORY_TOPICS = [
  "지하철이나 버스에서 내릴 역·정거장 착각하거나 멍때리다 생긴 민망한 일",
  "카페나 편의점에서 주문·픽업하다가 말 꼬이거나 착각해서 웃겼던 일",
  "단톡방이나 메신저에서 답장 잘못 보내거나 읽씹·오타로 식은땀 났던 일",
  "배달 주문이나 택배 수령하다가 호수·요청사항 헷갈려서 생긴 해프닝",
  "식당·마트·무인매장에서 혼자 계산하거나 메뉴 오해해서 당황했던 일",
  "혼자 살면서 집안일·요리·세탁기 돌리다 사소하게 일 키웠던 날",
  "미용실·병원·은행에서 이름 호명이나 안내 잘못 알아듣고 뻘쭘했던 일",
  "친구랑 약속 장소·시간 다르게 알고 엇갈렸던 날",
  "회사나 아르바이트 중에 딴생각하다 엉뚱한 대답이나 행동했던 일",
  "중고거래나 쇼핑하면서 설명이랑 다르게 착각하거나 황당했던 일",
  "엘리베이터나 아파트 복도에서 이웃이랑 마주쳤는데 타이밍 어긋났던 일",
  "밤에 야식 참다가 결국 컵라면·간식 찾다가 허무하거나 웃겼던 일",
] as const;

export class TextStoryError extends Error {
  readonly name = "TextStoryError";
  constructor(readonly reason: string) { super(`Text story: ${reason}`); }
}

export interface TextStoryPost {
  readonly main: string;
  readonly topic: string;
  readonly inspiration: "archive" | "persona";
}

const POLITE_PART = /(?:습니다|입니다|네요|어요|해요|세요|니까)[.!?~…\s]*$/u;
const DISALLOWED_MENTION = /사진|셀카|이미지|첨부|짤|(?:위|아래|이)\s*컷|에이아이|인공지능|챗지피티|지피티|\bAI\b|\bGPT\b|프롬프트|자동화|자동\s*생성/iu;

export const textStoryHistory = (snapshot: NormalSnapshot): readonly NormalDraft[] =>
  snapshot.drafts.filter(draft => draft.persona === "eunji" && draft.normalTheme === TEXT_STORY_THEME);

/** Collect recent text-story and webtoon topics/openers so generated threads never rehash recent anecdotes. */
export function recentTextStoryTopics(snapshot: NormalSnapshot): readonly string[] {
  const sorted = textStoryHistory(snapshot)
    .toSorted((a, b) => b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id))
    .slice(0, 14);
  const own = sorted.flatMap(draft => {
    const firstLine = draft.main.trim().split(/\n+/u, 1)[0]?.trim();
    return [...(draft.topic === undefined ? [] : [draft.topic]), ...(firstLine ? [firstLine] : [])];
  });
  return [...new Set([...own, ...recentWebtoonTopics(webtoonHistory(snapshot))])];
}

/** Deterministically rotate through everyday Threads story cues while skipping topics used in the last 6 posts. */
export function pickTextStoryTopic(history: readonly NormalDraft[], now: number): string {
  const sorted = history.toSorted((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt) || a.id.localeCompare(b.id));
  const recent = new Set(sorted.slice(-6).flatMap(draft => draft.topic === undefined ? [] : [draft.topic]));
  const daySeed = Math.floor(Date.parse(`${kstDay(now)}T00:00:00Z`) / 86_400_000);
  const start = Math.abs(daySeed + sorted.length) % TEXT_STORY_TOPICS.length;
  for (let offset = 0; offset < TEXT_STORY_TOPICS.length; offset++) {
    const topic = TEXT_STORY_TOPICS[(start + offset) % TEXT_STORY_TOPICS.length]!;
    if (!recent.has(topic)) return topic;
  }
  return TEXT_STORY_TOPICS[start]!;
}

/** Validate a text-only story caption as casual Korean 반말 without promos, photo references, AI mentions, or duplicates. */
export function validTextStory(main: string, snapshot: NormalSnapshot): string {
  const cleaned = plainCopy(main).trim();
  const hangulCount = cleaned.match(/[가-힣]/gu)?.length ?? 0;
  const parts = cleaned.split(/(?<=[.!?…~])\s+|\n+/u).map(part => part.trim()).filter(Boolean);
  const recentMains = textStoryHistory(snapshot)
    .toSorted((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt) || a.id.localeCompare(b.id))
    .map(draft => draft.main);
  if (cleaned === "" || originalPostLength(cleaned) > PERSONAS.eunji.maxNormalChars || hangulCount < 25 ||
    STORY_PROMOTION.test(cleaned) || DISALLOWED_MENTION.test(cleaned) ||
    parts.some(part => POLITE_PART.test(part)) ||
    (postClosing(cleaned) === "reader_question" && closingRepeats("reader_question", recentMains, 2)) ||
    duplicatesKnownText(snapshot, cleaned)) {
    throw new TextStoryError("invalid_story");
  }
  return cleaned;
}

/** Generate one ordinary-Threads-user style text-only 썰 using `writeStory` voice without photo generation or persona boilerplate. */
export async function generateTextStory(
  snapshot: NormalSnapshot,
  config: { readonly env: Readonly<Record<string, string>>; readonly now: number },
  ports: {
    readonly fetch?: typeof fetch;
    readonly personaContext?: PersonaContextReader;
    readonly complete?: NonNullable<Parameters<typeof writeStory>[1]>["complete"];
    readonly topStyles?: readonly StoryStyle[];
  } = {},
): Promise<TextStoryPost> {
  if (ports.complete === undefined && !/^[!-~]+$/u.test(config.env["CLIPROXY_API_KEY"] ?? "")) {
    throw new TextStoryError("config_missing_credentials");
  }
  const topic = pickTextStoryTopic(textStoryHistory(snapshot), config.now);
  const triedTopics = [...recentTextStoryTopics(snapshot)];
  for (let attempt = 0; attempt < 2; attempt++) {
    let generated: { readonly main: string; readonly inspiration: "archive" | "persona" };
    try {
      generated = await writeStory({
        topic,
        recentTopics: triedTopics,
        ...(ports.topStyles?.length ? { topStyles: ports.topStyles } : {}),
      }, {
        environment: config.env,
        signal: AbortSignal.timeout(120_000),
        ...(ports.fetch === undefined ? {} : { fetch: ports.fetch }),
        ...(ports.personaContext === undefined ? {} : { personaContext: ports.personaContext }),
        ...(ports.complete === undefined ? {} : { complete: ports.complete }),
      });
    } catch (error) {
      if (error instanceof StoryError) throw new TextStoryError(error.reason);
      throw error;
    }
    try {
      return { main: validTextStory(generated.main, snapshot), topic, inspiration: generated.inspiration };
    } catch (error) {
      if (error instanceof TextStoryError && error.reason === "invalid_story" && attempt === 0) {
        triedTopics.push(generated.main);
        continue;
      }
      throw error;
    }
  }
  throw new TextStoryError("invalid_story");
}
