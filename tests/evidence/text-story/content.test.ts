import { expect, test } from "bun:test";
import { PERSONAS } from "../../../src/config/personas";
import type { NormalDraft, NormalSnapshot } from "../../../src/content/normal-posts";
import { TEXT_STORY_THEME } from "../../../src/content/story-policy";
import {
  generateTextStory,
  pickTextStoryTopic,
  recentTextStoryTopics,
  TEXT_STORY_TOPICS,
  TextStoryError,
  validTextStory,
} from "../../../src/content/text-story";
import { WEBTOON_THEME } from "../../../src/content/webtoon-policy";

const NOW = Date.parse("2026-12-08T21:15:00+09:00");
const VALID_STORY = "버스에서 졸다가 급하게 내렸는데 알고 보니 아직 세 정거장이나 남았더라. 문 닫히는 소리 들리자마자 그냥 동네 산책하는 척 걸었어.";

const draft = (overrides: Partial<NormalDraft> = {}): NormalDraft => ({
  id: "review-eunji-2026-12-07-abcdef123456",
  createdAt: "2026-12-07T12:00:00.000Z",
  kind: "normal",
  persona: "eunji",
  normalTheme: TEXT_STORY_THEME,
  main: "아까 카페에서 이름 대신 진동벨 번호 부르는데 내 번호인 줄 알고 당당하게 나갔잖아.",
  reply: "",
  links: [],
  images: [],
  status: "published",
  ...overrides,
});

const snap = (drafts: readonly NormalDraft[] = [], protectedMains: readonly string[] = []): NormalSnapshot =>
  ({ drafts, protectedMains });

test("pickTextStoryTopic rotates deterministically and skips the last six used text-story topics", () => {
  const first = pickTextStoryTopic([], NOW);
  expect(TEXT_STORY_TOPICS as readonly string[]).toContain(first);
  const history = TEXT_STORY_TOPICS.slice(0, 6).map((topic, index) => draft({
    id: `review-eunji-2026-12-0${index + 1}-abcdef12345${index}`,
    createdAt: `2026-12-0${index + 1}T12:00:00.000Z`,
    topic,
  }));
  const picked = pickTextStoryTopic(history, NOW);
  expect(TEXT_STORY_TOPICS.slice(0, 6)).not.toContain(picked);
});

test("recentTextStoryTopics gathers recent text-story and webtoon topics and opening lines", () => {
  const snapshot = snap([
    draft({ id: "ts1", topic: "카페 착각", main: "진동벨 잘못 들었어.\n근데 옆 사람도 같이 나옴" }),
    draft({ id: "wt1", normalTheme: WEBTOON_THEME, topic: "출근길 알람", main: "웹툰 썰" }),
    draft({ id: "ignored-card", normalTheme: "card-news", topic: "카드뉴스 주제", main: "카드뉴스 본문" }),
  ]);
  const recent = recentTextStoryTopics(snapshot);
  expect(recent).toContain("카페 착각");
  expect(recent).toContain("진동벨 잘못 들었어.");
  expect(recent).toContain("출근길 알람");
  expect(recent).not.toContain("카드뉴스 주제");
});

test("validTextStory enforces casual Korean 반말 without promos, photo/AI talk, repeated reader questions or duplicates", () => {
  expect(validTextStory(`  ${VALID_STORY}  `, snap())).toBe(VALID_STORY);
  expect(() => validTextStory("짧아", snap())).toThrow(TextStoryError);
  expect(() => validTextStory("오늘 카페 갔는데 아메리카노가 진짜 맛있었어요. 직원분도 너무 친절하더라고요.", snap())).toThrow(TextStoryError);
  expect(() => validTextStory("아까 길 가다 사진 찍었는데 구도가 웃기게 나와서 혼자 빵 터졌잖아.", snap())).toThrow(TextStoryError);
  expect(() => validTextStory("요즘 AI가 썰도 써준다는데 나는 오늘 지하철 거꾸로 타서 종점까지 갔잖아.", snap())).toThrow(TextStoryError);
  expect(() => validTextStory("오늘 마트에서 이거 반값에 건졌는데 링크 클릭하면 바로 나와.", snap())).toThrow(TextStoryError);
  expect(() => validTextStory(`${VALID_STORY} https://example.com`, snap())).toThrow(TextStoryError);
  expect(() => validTextStory(VALID_STORY, snap([], [VALID_STORY]))).toThrow(TextStoryError);
  const askedTwice = [
    draft({ id: "d1", createdAt: "2026-12-06T12:00:00.000Z", main: "버스 잘못 탔는데 다들 이런 적 있어?" }),
    draft({ id: "d2", createdAt: "2026-12-07T12:00:00.000Z", main: "엘리베이터 층수 잘못 눌렀는데 다들 어때?" }),
  ];
  expect(() => validTextStory("아까 편의점에서 1+1 하나만 들고 나왔는데 다들 이럴 때 어떻게 해?", snap(askedTwice))).toThrow(TextStoryError);
  expect(validTextStory("아까 편의점에서 1+1 하나만 들고 나와서 다시 뛰어가서 하나 더 집어왔잖아.", snap(askedTwice))).toContain("집어왔잖아");
});

test("generateTextStory requires CPA credentials, passes voice without persona boilerplate, and retries once when validation rejects", async () => {
  await expect(generateTextStory(snap(), { env: {}, now: NOW })).rejects.toThrow("config_missing_credentials");
  const prompts: string[] = [];
  const payloads: { topic?: string; recentTopics?: string[] }[] = [];
  const rejectedPhotoTalk = "아까 길 가다 사진 찍으려다 휴대폰 떨어뜨렸는데 옆 강아지가 물고 도망갈 뻔했잖아.";
  const replies = [
    rejectedPhotoTalk,
    VALID_STORY,
  ];
  const generated = await generateTextStory(snap([draft({ topic: "이전 썰 주제", main: "이전 썰 첫 줄\n두 번째 줄" })]),
    { env: { CLIPROXY_API_KEY: "synthetic" }, now: NOW }, {
      personaContext: async () => undefined,
      complete: async messages => {
        prompts.push(String(messages[0]?.content));
        payloads.push(JSON.parse(String(messages[1]?.content)));
        return { main: replies.shift()! };
      },
    });
  expect(generated.main).toBe(VALID_STORY);
  expect(TEXT_STORY_TOPICS as readonly string[]).toContain(generated.topic);
  expect(generated.inspiration).toBe("persona");
  expect(prompts).toHaveLength(2);
  expect(prompts[0]).toContain(PERSONAS.eunji.communityVoice);
  expect(prompts[0]).not.toContain(PERSONAS.eunji.profile ?? "");
  for (const alias of PERSONAS.eunji.aliases ?? []) expect(prompts[0]).not.toContain(alias);
  if (PERSONAS.eunji.weatherArea) expect(prompts[0]).not.toContain(PERSONAS.eunji.weatherArea);
  expect(payloads[0]?.recentTopics).toContain("이전 썰 주제");
  expect(payloads[1]?.recentTopics).toContain(rejectedPhotoTalk);
});
