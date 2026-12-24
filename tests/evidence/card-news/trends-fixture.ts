import { parseTrendsRss, selectTrend } from "../../../src/content/card-news-trends";
import { parseNewsCardCopy } from "../../../src/content/card-news";
import type { ArticlePorts } from "../../../src/content/card-news-article";

export const NEWS_NOW = Date.parse("2026-11-12T08:00:00Z");
export const POLITICS_ITEM = `<item><title>대통령 선거</title><ht:approx_traffic>1M+</ht:approx_traffic>
<pubDate>Thu, 12 Nov 2026 16:00:00 +0900</pubDate><ht:news_item>
<ht:news_item_title>대통령 선거 후보의 문화 정책 발표</ht:news_item_title>
<ht:news_item_snippet>대통령 선거 후보가 문화 정책의 적용 시기와 추진 배경을 발표했다. 유세 일정도 지역별 안내 자료를 통해 자세하게 공개했다.</ht:news_item_snippet>
<ht:news_item_url>https://example.test/politics</ht:news_item_url><ht:news_item_source>정치신문</ht:news_item_source>
</ht:news_item><ht:news_item>
<ht:news_item_title>대통령 선거 문화 정책의 적용 시기와 심의 절차 안내</ht:news_item_title>
<ht:news_item_snippet>문화 정책의 적용 시기는 국회 심의를 거쳐 결정된다고 자료에 명시됐다.</ht:news_item_snippet>
<ht:news_item_url>https://example.test/politics-detail</ht:news_item_url><ht:news_item_source>정치신문</ht:news_item_source>
</ht:news_item><ht:news_item>
<ht:news_item_title>대통령 선거 후보의 지역별 유세 일정과 질의 내용 공개</ht:news_item_title>
<ht:news_item_snippet>선거 후보는 공개 질의에서 문화 정책 예산의 세부 항목을 설명했다.</ht:news_item_snippet>
<ht:news_item_url>https://example.test/politics-questions</ht:news_item_url><ht:news_item_source>정치신문</ht:news_item_source>
</ht:news_item></item>`;
export const CULTURE_ITEM = `<item><title>가을극장</title><ht:approx_traffic>20K+</ht:approx_traffic>
<pubDate>Thu, 12 Nov 2026 16:00:00 +0900</pubDate><ht:news_item>
<ht:news_item_title><![CDATA[가을극장 영화제 특별 상영 소식]]></ht:news_item_title>
<ht:news_item_snippet>가을극장 영화제가 새 상영작을 소개하면서 특별 상영 프로그램을 공개했다. 관객과의 대화는 영화 상영 뒤 감독에게 작품 이야기를 듣는 시간으로 마련됐다.</ht:news_item_snippet>
<ht:news_item_url>https://example.test/film</ht:news_item_url><ht:news_item_source>문화소식(견본)</ht:news_item_source>
</ht:news_item><ht:news_item>
<ht:news_item_title>가을극장 감독과 만나는 행사 공개</ht:news_item_title>
<ht:news_item_snippet>프로그램 소개와 감독 대화가 예정돼 있다. 예매 안내는 영화제 홈페이지에서 확인할 수 있으며 좌석은 회차별로 운영된다.</ht:news_item_snippet>
<ht:news_item_url>https://example.test/event</ht:news_item_url><ht:news_item_source>상영노트(견본)</ht:news_item_source>
</ht:news_item><ht:news_item>
<ht:news_item_title>가을극장 특별 상영 회차별 좌석 운영과 관객 안내 공개</ht:news_item_title>
<ht:news_item_snippet>안내 창구에서는 관객 질문을 받아 행사 운영에 관한 내용을 설명한다.</ht:news_item_snippet>
<ht:news_item_url>https://example.test/guide</ht:news_item_url><ht:news_item_source>상영노트(견본)</ht:news_item_source>
</ht:news_item></item>`;
export const rss = (...items: string[]): string =>
  `<?xml version="1.0" encoding="UTF-8"?><rss version="2.0" xmlns:ht="https://trends.google.com/trending/rss"><channel><title>대한민국 검색 동향</title>${items.join("")}</channel></rss>`;
export const RSS = rss(POLITICS_ITEM, CULTURE_ITEM);
export const ARTICLE_BODIES = {
  "/film": "가을극장 영화제가 새 상영작을 소개하면서 특별 상영 프로그램을 공개했다. 관객과의 대화는 영화 상영 뒤 감독에게 작품 이야기를 듣는 시간으로 마련됐다.",
  "/event": "예매 안내는 영화제 홈페이지에서 확인할 수 있으며 좌석은 회차별로 운영된다. 프로그램 소개 자료에는 각 상영작의 제목과 감독이 함께 적혀 있다. 안내 창구에서는 관객 질문을 받아 행사 운영에 관한 내용을 설명한다.",
  "/politics": "선거 후보가 문화 정책을 발표하면서 국회에 관련 설명 자료를 제출했다. 유세 일정은 지역별로 공개됐으며 후보는 정책에 관한 질의에 답했다. 문화 정책의 적용 시기는 국회 심의를 거쳐 결정된다고 자료에 명시됐다.",
  "/guide": "가을극장 영화제는 특별 상영작을 처음 공개하며 관객 예매를 시작한다고 밝혔다. 회차별 좌석 운영에 관한 세부 안내는 영화제 홈페이지에 게시되어 있다.",
  "/politics-detail": "대통령 선거 후보는 문화 정책의 적용 시기와 국회 심의 절차를 설명했다. 정책 예산의 세부 항목과 지역별 지원 계획은 공개 자료에서 확인할 수 있다.",
  "/politics-questions": "대통령 선거 후보가 지역별 유세에서 문화 정책 예산에 관한 질의에 답했다. 후보는 처음 공개한 설명 자료를 통해 사업별 추진 일정과 관련 예산을 안내했다.",
} as const;
export const articleResponse = (body: string) => new Response(`<article><p>${body}</p></article>`,
  { headers: { "content-type": "text/html; charset=utf-8" } });
export const ARTICLE_PORTS: ArticlePorts = { fetch: async request => {
  const path = new URL(request.url).pathname, [, encoded, index] = path.split("/");
  const title = decodeURIComponent(encoded!), section = ["추진 배경", "운영 기준", "질의 내용"][Number(index)] ?? "추진 배경";
  return articleResponse(ARTICLE_BODIES[path as keyof typeof ARTICLE_BODIES] ??
    `${title}의 설명 자료가 처음 공개되면서 세부 내용이 함께 소개됐다. ` +
    `관련 기관은 ${title}의 적용 범위와 운영 방식에 관해 자세히 설명했다. ` +
    `공개 자료에는 ${title}에 관한 질의와 답변 내용도 함께 정리되어 있다. ` +
    `${section}의 세부 사항은 담당 안내 창구에서 자료와 대조해 확인할 수 있다.`);
} };
export const NEWS_SELECTION = { topic: "trend:가을극장",
  hook: { visualSubject: "영화제 상영관의 빈 객석", act: "기", factIds: ["f0"], entities: ["가을극장"], phrase: "새 상영작", question: "뭐가 핵심일까요?", subtitle: "가을극장 영화제 소식이에요", highlight: "상영작" },
  caption: { text: "새 상영작 소식이 나왔어.\n특별 상영 프로그램도 같이 공개했어.\n\n어떤 상영작이 궁금해?", factIds: ["f0"], entities: [] as string[] },
  slides: [
    { visualSubject: "영화제 영사실의 영사기", act: "승", factIds: ["f0"], entities: ["가을극장"], title: "새 상영작", body: "가을극장 영화제가 새 상영작을 소개했어요.", highlight: "새 상영작" },
    { visualSubject: "상영관 무대의 빈 감독 대화 의자", act: "승", factIds: ["f1"], entities: [], title: "관객과의 대화", body: "영화 상영 뒤 감독에게 작품 이야기를 듣는 시간이에요.", highlight: "작품 이야기" },
    { visualSubject: "영화제 매표소의 무인 발권기", act: "전", factIds: ["f2"], entities: [], title: "예매 안내", body: "예매 안내는 홈페이지에서 확인할 수 있어요.", highlight: "홈페이지" },
  ],
  takeaway: { visualSubject: "특별 상영관의 빈 로비", act: "결", factIds: ["f0"], entities: [] as string[], text: "특별 상영을 소개해요", highlight: "특별 상영", cta: "어떤 상영작이 궁금하세요?" },
  background: { factIds: ["f0"], subject: "가을극장" },
};
const selected = selectTrend(parseTrendsRss(rss(CULTURE_ITEM), NEWS_NOW), [])!;
export const TREND = { ...selected, news: selected.news.map(news => ({ ...news,
  articleText: ARTICLE_BODIES[new URL(news.url).pathname as keyof typeof ARTICLE_BODIES] })) };
export const NEWS_COPY = parseNewsCardCopy(JSON.stringify(NEWS_SELECTION), TREND);
export const SIX_SELECTION = { ...NEWS_SELECTION, slides: [...NEWS_SELECTION.slides,
  { visualSubject: "영화제 자료 보관 선반", act: "전", factIds: ["f3"], entities: [], title: "프로그램 소개 자료",
    body: "프로그램 소개 자료에는 제목과 감독이 함께 있어요.", highlight: "제목과 감독" }],
};
export const SIX_COPY = parseNewsCardCopy(JSON.stringify(SIX_SELECTION), TREND);
