import { expect, test } from "bun:test";
import { generateCardNews, parseCardCopy, validateCardRegister } from "../../../src/content/card-news";
import { COPY, BACKGROUND, cardClock, cpaImageResponse, syntheticBackground } from "./fixture";
import { NEWS_SELECTION, CULTURE_ITEM, NEWS_NOW, ARTICLE_BODIES, articleResponse, rss } from "./trends-fixture";

test.each(["공개했어요.", "공개했습니다.", "확인하세요!", "확인했나요?", "내용입니다.", "공개합니다.",
  "상영작이에요", "안내해요, 다음 이야기야.", "상영작인가요?\n다음 이야기야."])(
  "authored polite ending is rejected: %s", text => {
    expect(() => validateCardRegister(text)).toThrow("non_casual_copy");
  });
test.each(["삼성전자가 구글이랑 만든 첫 스마트글라스를 공개했어.", "무게는 41g이야.", "직접 써보고 싶지 않아?",
  "조용히 확인된 사실만 전할게.", "새로운 공급과 수요"])("plain casual register passes: %s", text => {
  expect(() => validateCardRegister(text)).not.toThrow();
});
test("tips accept a casual caption alongside polite image text", () => {
  const tips = parseCardCopy(JSON.stringify(COPY), []);
  expect(tips.slides[1]!.body).toContain("나눠요.");
  expect(tips.slides.at(-1)!.cta).toBe("케이블은 어떻게 정리하세요?");
  expect(tips.caption).toEndWith("케이블은 어떻게 정리해?");
});
test("only verbatim source quotes are exempt from the casual-register validator", () => {
  const source = '안내에는 "상영작을 소개해요"라고 적혀 있다.';
  expect(() => validateCardRegister('“상영작을 소개해요”라고 적혀 있어.', [source])).not.toThrow();
  expect(() => validateCardRegister('“상영작을 소개해요”라고 적혀 있어.', [])).toThrow("non_casual_copy");
  expect(() => validateCardRegister('"상영작을 소개해요"라고 적혀 있어요.', [source])).toThrow("non_casual_copy");
});
test("an empty caption retries the same topic with a caption limit hint", async () => {
  let calls = 0, images = 0;
  const topics: string[] = [];
  const decisions: { reason: string; detail?: string }[] = [];
  const result = await generateCardNews({ apiKey: "fixture", fontPath: "/unused" }, [], {
    timing: cardClock(), trends: { now: () => NEWS_NOW,
      fetch: async () => new Response(rss(CULTURE_ITEM, CULTURE_ITEM.replaceAll("가을극장", "새로운극장")
        .replaceAll("/film", "/film2").replaceAll("/event", "/event2"))) },
    articles: { fetch: async request => articleResponse(ARTICLE_BODIES[
      new URL(request.url).pathname.replace(/2$/u, "") as keyof typeof ARTICLE_BODIES]) },
    judgeBackground: async () => ({ relevant: true }), complete: async messages => {
      const input = JSON.parse(String(messages[1]!.content)), raw = structuredClone(NEWS_SELECTION);
      raw.topic = input.topic;
      topics.push(raw.topic);
      if (++calls === 1) raw.caption.text = " ";
      else {
        const hint = String(messages.at(-1)?.content);
        expect(hint).toContain("invalid_caption");
        expect(hint).toContain("500자");
      }
      return raw;
    },
    photo: { apiKey: "fixture", now: () => new Date(NEWS_NOW), readFile: async () => BACKGROUND,
      fetch: async () => cpaImageResponse(images++) },
    render: async () => Array.from({ length: 5 }, (_, index) => syntheticBackground(index + 40)),
    report: event => decisions.push(event),
  });
  expect(calls).toBe(2);
  expect(topics).toEqual(["trend:가을극장", "trend:가을극장"]);
  expect(images).toBe(5);
  expect(decisions).toEqual(expect.arrayContaining([expect.objectContaining({ reason: "model_copy_rejected", detail: "invalid_caption" })]));
  expect(result.copy.caption).toBe(NEWS_SELECTION.caption.text);
  expect(result.copy.slides.at(-1)!.cta).toBe("어떤 상영작이 궁금하세요?");
});
