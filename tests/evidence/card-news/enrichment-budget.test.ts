import { expect, test } from "bun:test";
import { generateCardNews } from "../../../src/content/card-news";
import { articleResponse, NEWS_NOW, rss } from "./trends-fixture";
import { item, supportedBody } from "./live-shape-fixture";
import { cardClock } from "./fixture";
import type { CardPerformanceWeights } from "../../../src/growth/card-performance";

const BODY = "야구 구단이 선수 계약에 관한 내용을 공개하며 발표 자료를 게시했다. 구단은 다음 경기의 운영 일정과 선수 명단을 함께 공개했다고 밝혔다. 관중은 구장 안내 창구에서 경기 운영에 관한 설명을 확인할 수 있다고 밝혔다.";
async function inspect(items: readonly string[], body: string | ((title: string) => string),
  performance: CardPerformanceWeights = {}, previous: readonly string[] = []) {
  const requests: string[] = [], prompts: string[] = [], readsAtPrompt: number[] = [], decisions: { topic: string; decision: string; reason: string; facts?: number }[] = [];
  await expect(generateCardNews({ apiKey: "fixture", fontPath: "/unused" }, previous, {
    timing: cardClock(), trends: { now: () => NEWS_NOW, fetch: async () => new Response(rss(...items)) },
    performance,
    articles: { fetch: async request => {
      const path = decodeURIComponent(new URL(request.url).pathname), [, title, index] = path.split("/");
      requests.push(path);
      const text = typeof body === "string" ? body : body(title!);
      return articleResponse(text ? supportedBody(title!, Number(index), text) : text);
    } },
    complete: async messages => { readsAtPrompt.push(requests.length); prompts.push(JSON.parse(String(messages[1]!.content)).topic); return {"skip":"insufficient_facts"}; },
    photo: { apiKey: "fixture", now: () => new Date(NEWS_NOW),
      fetch: async () => { throw new Error("no image"); }, readFile: async () => { throw new Error("no image"); } },
    render: async () => { throw new Error("no render"); },
    report: event => { if (event.event === "card_topic_decision") decisions.push(event); },
  })).rejects.toMatchObject({ reason: "no_qualifying_topic" });
  return { requests, prompts, decisions, readsAtPrompt };
}
test("empty RSS facts receive article evidence by traffic before incomplete category and accessibility guesses", async () => {
  const low = item("낮은 검색량", 100, ["생활 안내 기사", "두 번째 안내 기사", "세 번째 안내 기사"]);
  const high = item("김성한", 1000, ["기업 가스터빈 실적 발표 소식".repeat(4), "김성한 구단 소식", "김성한 경기 소식"]);
  const other = item("한동희", 900, ["프로야구 구단 계약 발표 소식".repeat(4), "한동희 구단 소식", "한동희 경기 소식"]);
  const { requests, prompts } = await inspect([low, high, other], BODY);
  expect(requests).toEqual(["/김성한/0", "/김성한/1", "/김성한/2", "/한동희/0", "/한동희/1", "/한동희/2",
    "/낮은 검색량/0", "/낮은 검색량/1", "/낮은 검색량/2"]);
  expect(prompts[0]).toBe("trend:김성한");
});
test("failed evidence stays within the budget and reports unread topics as budget_exhausted", async () => {
  const items = Array.from({ length: 10 }, (_, index) =>
    item(`주제${index}`, (index + 1) * 100, ["첫 번째 한국 기사", "두 번째 한국 기사", "세 번째 한국 기사"]));
  const { requests, prompts, decisions } = await inspect(items, "");
  expect(requests).toHaveLength(24);
  expect(requests.slice(0, 3)).toEqual(["/주제9/0", "/주제9/1", "/주제9/2"]);
  expect(requests.slice(-3)).toEqual(["/주제2/0", "/주제2/1", "/주제2/2"]);
  expect(prompts).toEqual([]);
  const unread = decisions.filter(decision => decision.reason === "budget_exhausted");
  expect(unread.map(decision => decision.topic)).toEqual(["주제1", "주제0"]);
  expect(unread.every(decision => decision.facts === 0)).toBe(true);
  expect(decisions.filter(decision => decision.reason !== "budget_exhausted")).toHaveLength(8);
});
test("early topics cannot consume the budget: the sixth ranked topic is read and selected", async () => {
  const items = Array.from({ length: 8 }, (_, index) =>
    item(`주제${index}`, (8 - index) * 100, ["첫 번째 한국 기사", "두 번째 한국 기사", "세 번째 한국 기사"]));
  const { requests, prompts, readsAtPrompt } = await inspect(items, title => title === "주제5" ? BODY : "");
  expect(readsAtPrompt[0]).toBe(18);
  expect(requests.slice(15, 18)).toEqual(["/주제5/0", "/주제5/1", "/주제5/2"]);
  expect(prompts[0]).toBe("trend:주제5");
});
test("a ready top-ranked topic stops further article reads", async () => {
  const items = ["야구 소식", "문화 축제", "생활 안내"].map((title, index) =>
    item(title, (3 - index) * 100, [`${title} 기사 하나`, `${title} 기사 둘`, `${title} 기사 셋`]));
  const { requests, prompts, readsAtPrompt } = await inspect(items, BODY);
  expect(readsAtPrompt[0]).toBe(3);
  expect(prompts[0]).toBe("trend:야구소식");
  // Only after the model rejected that topic's copy does acquisition resume with the next ranked topic.
  expect(requests.slice(0, 6)).toEqual(["/야구 소식/0", "/야구 소식/1", "/야구 소식/2", "/문화 축제/0", "/문화 축제/1", "/문화 축제/2"]);
});
test("a measured category bonus can change the first drafted topic after article acquisition", async () => {
  const items = ["야구 구단", "문화 축제", "생활 안내"].map((title, i) =>
    item(title, [1050, 1000, 200][i]!, [`${title} 일정 공개`, `${title} 운영 안내`, `${title} 발표 자료`]));
  const body = (title: string) => `${title} 일정에 관한 설명 자료가 공개됐다. 현장 안내소는 행사 운영 시간과 신청 방법을 공지했다.`;
  const baseline = await inspect(items, body);
  const measured = await inspect(items, body, { culture: 1.1 });
  expect(baseline.prompts[0]).toBe("trend:야구구단");
  expect(measured.prompts[0]).toBe("trend:문화축제");
  expect(measured.readsAtPrompt[0]).toBe(6);
});
test("a recently covered category is deprioritized before article acquisition", async () => {
  const items = [
    item("국회 본회의 표결", 9_000, ["국회가 본회의 표결 일정을 공개했다", "여야 원내대표 회동 소식", "국회 일정 발표 자료"]),
    item("문화 축제 개막", 500, ["문화 축제 개막 일정 안내", "문화 축제 행사 운영", "문화 축제 관람 안내"]),
  ];
  const { requests, prompts } = await inspect(items, BODY, {}, ["recent-category:politics"]);
  expect(requests.slice(0, 3)).toEqual(["/문화 축제 개막/0", "/문화 축제 개막/1", "/문화 축제 개막/2"]);
  expect(prompts[0]).toBe("trend:문화축제개막");
});
