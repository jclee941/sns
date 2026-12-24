import { expect, test } from "bun:test";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { articleFacts } from "../../../src/content/card-news-grounding";
import { generateCardNews, parseNewsCardCopy } from "../../../src/content/card-news";
import { assessTrend } from "../../../src/content/card-news-trends";
import { renderCards } from "../../../src/content/card-news-render";
import { BACKGROUND, cpaImageResponse, cardClock } from "./fixture";
import { articleResponse, NEWS_NOW, rss } from "./trends-fixture";
import { item, supportedBody } from "./live-shape-fixture";

export const MARKET_BODY = "남대문시장 상인회가 11월 12일 야간 장터를 열었다. 시장 골목에는 먹거리 판매 공간이 마련됐으며 운영 시간은 오후로 정해졌다. 행사 안내는 시장 입구에서 확인할 수 있으며 상인회가 안내 자료를 제공한다.";
export const MARKET = assessTrend({ key: "trend:남대문시장", title: "남대문시장", traffic: 1000,
  publishedAt: new Date(NEWS_NOW).toISOString(), news: [{ title: "남대문시장 야간 장터 개장", snippet: "",
    source: "시장신문(견본)", url: "https://news.example.org/market", articleText: MARKET_BODY },
    ...[1, 2].map(index => ({ title: "남대문시장 야간 장터 운영 안내", snippet: "", source: "시장신문(견본)",
      url: `https://news.example.org/market/${index}`, articleText: supportedBody("남대문시장", index) }))] }, [])!.candidate!;
export const MARKET_SELECTION = { topic: MARKET.key,
  hook: { visualSubject: "야간 장터의 빈 골목", act: "기", factIds: ["f0"], entities: ["남대문시장"], phrase: "야간 장터", question: "뭐가 핵심일까요?", subtitle: "남대문시장 소식이에요", highlight: "장터" },
  caption: { factIds: ["f0"], entities: ["남대문시장"], text: "남대문시장에 야간 장터가 열렸어.\n밤에도 장터를 둘러볼 수 있어.\n\n야간 장터는 어떻게 봐?" },
  slides: [
    { visualSubject: "야간 장터의 판매대", act: "승", factIds: ["f0"], entities: ["남대문시장 상인회"], title: "야간 장터", body: "남대문시장 상인회가 야간 장터를 열었어.", highlight: "야간 장터" },
    { visualSubject: "시장 먹거리 조리 도구", act: "승", factIds: ["f1"], entities: [], title: "먹거리 판매 공간", body: "시장 골목에는 먹거리 판매 공간이 마련됐어.", highlight: "먹거리 판매 공간" },
    { visualSubject: "시장 입구 안내 부스", act: "전", factIds: ["f2"], entities: [], title: "행사 안내", body: "행사 안내는 시장 입구에서 확인할 수 있어.", highlight: "시장 입구" },
  ],
  takeaway: { visualSubject: "시장 골목의 접힌 좌판", act: "결", factIds: ["f0"], entities: [] as string[], text: "야간 장터가 열렸어요", highlight: "야간 장터", cta: "야간 장터는 어떻게 보세요?" },
  background: { factIds: ["f1"], subject: "시장 골목" },
};

test("market body becomes distinct explanatory points and a natural caption", () => {
  const copy = parseNewsCardCopy(JSON.stringify(MARKET_SELECTION), MARKET);
  expect(copy.slides.slice(1, -1).map(slide => slide.body)).toEqual(MARKET_SELECTION.slides.map(slide => slide.body));
  expect(copy.caption).toBe(MARKET_SELECTION.caption.text);
  expect(copy.backgroundSubject).toBe("시장 골목");
  expect(copy.caption).not.toContain("입니다");
});
test("new ordinary Korean words and phrases pass in every paraphrased surface", () => {
  const raw = structuredClone(MARKET_SELECTION);
  raw.hook.subtitle = "남대문시장 이야기를 풀어봤어";
  raw.slides[0] = { ...raw.slides[0]!, title: "밤에도 만나는 장터",
    body: "남대문시장 상인회가 밤에도 손님을 맞이하기 시작했어.", highlight: "손님을 맞이하기" };
  raw.caption.text = "남대문시장 이야기를 풀어봤어.\n밤에도 손님을 맞이하기 시작했어.\n\n장터의 어떤 점이 궁금해?";
  raw.takeaway.text = "밤에도 장터가 열려";
  raw.takeaway.highlight = "장터가 열려";
  expect(parseNewsCardCopy(JSON.stringify(raw), MARKET).caption).toBe(raw.caption.text);
});
test("CPA receives each act and its market explanation with five different photographs", async () => {
  const prompts: string[] = [];
  let articleCalls = 0;
  const copy = await generateCardNews({ apiKey: "fixture", fontPath: "/usr/share/fonts/truetype/nanum/NanumBarunGothic.ttf" }, [], {
    timing: cardClock(),
    trends: { now: () => NEWS_NOW, fetch: async () => new Response(rss(item("남대문시장", 1000,
      ["남대문시장 야간 장터 소식", "남대문시장 야간 장터 소식", "남대문시장 야간 장터 소식"]))) },
    articles: { fetch: async () => {
      const index = articleCalls++;
      return articleResponse(index === 0 ? MARKET_BODY : supportedBody("남대문시장", index));
    } },
    judgeBackground: async () => ({ relevant: true }), complete: async messages => {
      const input = JSON.parse(String(messages[1]!.content));
      expect(input.facts.map((fact: { text: string }) => fact.text)).toEqual(articleFacts(MARKET.news).map(fact => fact.text));
      expect(String(messages[0]!.content)).toContain("쉽게 풀어서 설명해");
      return MARKET_SELECTION;
    },
    photo: { apiKey: "fixture", now: () => new Date(NEWS_NOW), readFile: async () => BACKGROUND,
      fetch: async (_url, request) => {
        prompts.push(request.body);
        return cpaImageResponse(prompts.length - 1);
      } },
    render: renderCards, report() {},
  });
  expect(articleCalls).toBe(3);
  expect(copy.images).toHaveLength(5);
  expect(prompts).toHaveLength(5);
  expect(prompts[0]).toContain("시장 골목");
  // The slide subject reaches the image model; article sentences and names do not.
  expect(prompts[1]).toContain("야간 장터의 판매대");
  expect(prompts[1]).not.toContain("남대문시장 상인회");
  expect(new Set(copy.images.map(image => image.backgroundSha256)).size).toBe(5);
  expect(prompts[0]).toContain("No people, faces");
  expect(prompts[0]).toContain("No logos");
  if (process.env.SNS_CARD_SAMPLE_DIR) {
    await mkdir(process.env.SNS_CARD_SAMPLE_DIR, { recursive: true });
    for (const [index, image] of copy.images.entries())
      await Bun.write(join(process.env.SNS_CARD_SAMPLE_DIR, `market-${index + 1}.png`), image.bytes);
  }
}, 120_000);
