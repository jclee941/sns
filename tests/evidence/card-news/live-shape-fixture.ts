import type { SelectedTrend, TrendTopic } from "../../../src/content/card-news-trends";
import { articleFacts } from "../../../src/content/card-news-grounding";
import { NEWS_NOW, rss } from "./trends-fixture";

export { NEWS_NOW };
const escape = (text: string) => text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
const sized = (prefix: string, length: number) => prefix + "가".repeat(length - [...prefix].length);
export function item(title: string, traffic: number, titles: readonly string[], snippets: readonly string[] = []): string {
  return `<item><title>${escape(title)}</title><ht:approx_traffic>${traffic}+</ht:approx_traffic>
<pubDate>Thu, 12 Nov 2026 16:00:00 +0900</pubDate>${titles.map((headline, index) => `<ht:news_item>
<ht:news_item_title>${escape(headline)}</ht:news_item_title><ht:news_item_snippet>${escape(snippets[index] ?? "")}</ht:news_item_snippet>
<ht:news_item_url>https://news.example.org/${encodeURIComponent(title)}/${index}</ht:news_item_url>
<ht:news_item_source>기사견본</ht:news_item_source></ht:news_item>`).join("")}</item>`;
}
/** Synthetic substantive evidence, separate from the deliberately thin historical feed shape below. */
export function supportedBody(title: string, index: number, body = ""): string {
  const section = ["추진 배경", "운영 기준", "질의 내용"][index]!;
  return `${body} ${title} 관련 ${section}은 공개된 설명 자료에 구체적인 내용과 함께 정리되어 있다. ` +
    `${section}에 관한 세부 사항은 담당 안내 창구에서 자료와 대조해 확인할 수 있다.`;
}
export function supportedTopic(topic: TrendTopic): TrendTopic {
  return { ...topic, news: Array.from({ length: 3 }, (_, index) => {
    const news = topic.news[index] ?? topic.news[0]!;
    return { ...news, url: `${news.url.split("?")[0]}?evidence=${index}`,
      snippet: `${news.snippet} ${supportedBody(topic.title, index)}` };
  }) };
}
export const supportedItem = (title: string, traffic: number, titles: readonly string[]): string =>
  item(title, traffic, Array.from({ length: 3 }, (_, index) => titles[index] ?? titles[0]!),
    Array.from({ length: 3 }, (_, index) => supportedBody(title, index)));
/** Synthetic wording, with the exact ten reported topic names and the measured sports headline lengths/empty snippets. */
export const LIVE_SHAPE_ITEMS = [
  item("항공사", 2000, ["항공사가 운항 일정을 공지했다.", "국제선 예약 안내가 공개됐다.", "승객 대상 안내가 게시됐다."]),
  item("지하철 파업", 1500, ["지하철 파업 일정이 발표됐다.", "운행 안내가 게시됐다.", "노동조합이 입장을 발표했다."]),
  item("신안산선", 200, [sized("신안산선 개통 일정 안내 ", 29), sized("철도 노선 계획 공개 ", 31), sized("경기남부와 경기도의 교통 계획 발표 ", 45)]),
  item("천위페이", 1000, [sized("천위페이 8강 진출 소식 ", 67), sized("배드민턴 대회 일정 안내 ", 82), sized("일본 마스터즈 소식 ", 72)]),
  item("조희대", 300, ["조희대 대법원장 관련 국회 질의가 공개됐다.", "법원이 입장을 발표했다.", "재판 제도에 관한 자료가 게시됐다."]),
  item("원자력 잠수함", 300, ["정부가 원자력 잠수함 관련 입장을 밝혔다.", "외교 협의 내용이 공개됐다.", "국회에 설명 자료가 제출됐다."]),
  item("nol", 100, ["서비스 이용 안내가 공개됐다.", "예약 메뉴가 개편됐다.", "새로운 화면 구성이 소개됐다."]),
  item("백승호", 200, [sized("백승호 EPL 이적 가능성 급부상 ", 66), sized("백승호 선수의 소속팀 소식 ", 32), sized("축구 프리미어리그와 백승호 이적 소식 ", 53)]),
  item("부동산", 200, ["정부 부동산 정책이 발표됐다.", "주택 대책 설명 자료가 공개됐다.", "국회에서 정책 질의가 진행됐다."]),
  item("페드로 아빌라", 500, [sized("SSG 외국인 투수 영입 발표 ", 35), sized("프로야구 KBO 구단의 새 계약 소식 ", 62), sized("SSG 구단이 외국인 투수 이적을 발표했다 ", 44)]),
] as const;
export const LIVE_SHAPE_RSS = rss(...LIVE_SHAPE_ITEMS);

/** Synthetic publisher bodies for parser tests; RSS itself is never used as fetched evidence by production. */
export function withArticle(trend: SelectedTrend): SelectedTrend {
  const body = trend.news.flatMap(news => [news.title, news.snippet]).filter(Boolean).join(" ") +
    " 기사 설명 자료에는 발표 배경과 관계 기관의 질의 일정도 함께 적혀 있다.";
  const news = trend.news.map(row => ({ ...row, title: "기사 본문 견본", articleText: body }));
  return { ...trend, news, facts: articleFacts(news) };
}
/** Model-port fixture: grounded prose with different sentence evidence for each body. */
export function selection(trend: Pick<SelectedTrend, "key" | "facts" | "tone">) {
  const first = trend.facts[0]!;
  const firstWords = first.text.split(" ").slice(0, 2).join(" ");
  const phrase = [...firstWords].length <= 10 ? firstWords : first.text.split(" ")[0]!;
  return {
    topic: trend.key,
    hook: { visualSubject: `${phrase} 관련 장소의 빈 전경`, act: "기", factIds: [first.id], entities: [] as string[], phrase,
      question: trend.tone === "respectful" ? "무엇이 확인됐나요?" : trend.tone === "neutral" ? "어떤 내용일까요?" : "뭐가 핵심일까요?",
      subtitle: "관련 내용을 정리해봤어요", highlight: phrase },
    caption: { text: `${phrase} 소식이야.\n관련 내용을 정리해봤어.\n\n${phrase} 소식은 어떻게 봐?`, factIds: [first.id], entities: [] as string[] },
    slides: trend.facts.slice(0, 3).map((fact, index) => ({ visualSubject: `${phrase} 관련 ${["업무 장비", "안내 창구", "회의 공간"][index]}`, act: index < 2 ? "승" : "전", factIds: [fact.id], entities: [] as string[], title: fact.text.split(" ").slice(0, 2).join(" "),
      body: fact.text, highlight: fact.text.split(" ")[0]! })),
    takeaway: { visualSubject: `${phrase} 관련 자료 보관실`, act: "결", factIds: [first.id], entities: [] as string[], text: "핵심 내용을 봐요", highlight: "핵심 내용", cta: `${phrase} 소식은 어떻게 보세요?` },
    background: { factIds: [first.id], subject: phrase },
  };
}
