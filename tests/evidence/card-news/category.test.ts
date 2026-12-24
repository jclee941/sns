import { expect, test } from "bun:test";
import { classifyTrend } from "../../../src/content/card-news-trends";
import { cardHtml } from "../../../src/content/card-news-render";
import { COPY } from "./fixture";

const category = (title: string, headline: string) => classifyTrend({
  key: `trend:${title}`, title, traffic: 100, publishedAt: "2026-11-12T08:00:00Z",
  news: [{ title: headline, snippet: "", source: "합성 견본", url: "https://example.test/article" }],
});
test.each(["야구", "축구", "프로야구 챔피언십"])("sports %s outranks incidental series and celebrity words", title => {
  const result = category(title, `${title} 우승 시리즈에 가수 축하 공연이 열린다.`);
  expect(result.category).toBe("sports");
  const html = cardHtml(COPY, 0, "/photo.png", "/font.ttf", { category: result.category });
  expect(html).toContain("스포츠");
  expect(html).not.toContain("연예·문화");
});
test.each(["", "정부 정책과 장관 발표를 함께 다룬 회귀용 문맥."])(
  "v14 pension facts classify as economy even with government context: %s", extra => {
    // Observed v14 slide text, not a newly fetched article or a financial recommendation.
    const result = classifyTrend({
      key: "trend:두산에너빌리티", title: "두산에너빌리티", traffic: 100, publishedAt: "2026-11-13T00:00:00Z",
      news: [{ title: "퇴직연금 적립 부족", snippet: "", source: "v14 카드 회귀 입력", url: "https://example.test/v14",
        articleText: "두산에너빌리티는 적립률이 법정 기준인 95%에 크게 못 미치는 39.76%에 그친 것으로 나타났어요. " +
          "적립 의무를 지키지 못해 올해 과태료를 냈고, 경영난 여파라며 매년 단계적으로 해소하겠다고 밝혔어요. " +
          "적립한 퇴직연금은 2338억원으로, 법정 최소적립금보다 약 3543억원 부족한 것으로 추산돼요. " +
          "고용노동부는 적립금이 부족한 상위 500개 사업장을 집중 점검하고 미이행 시 과태료를 부과할 방침이에요.",
        extraTexts: [extra] }],
    });
    expect(result).toEqual({ category: "finance", tone: "neutral" });
    const html = cardHtml(COPY, 0, "/photo.png", "/font.ttf", { category: result.category });
    expect(html).toContain("경제");
    expect(html).not.toContain("정치");
  });
test.each(["연금 제도 개선 정책", "노동 시장 정책", "사업주가 부담해야 할 의무",
  "고용주에게 과태료 부과", "고용노동부 장관의 과태료 점검 발표", "임금 체불 대책", "근로 조건 정책"])(
  "employment economics outranks broad policy keywords: %s", headline => {
    expect(category("고용 소식", headline)).toEqual({ category: "finance", tone: "neutral" });
  });
test("unrelated election and literary titles do not become pension or labor economics", () => {
  expect(category("고용노동부 장관", "장관의 선거 출마 발표")).toEqual({ category: "politics", tone: "neutral" });
  expect(category("연금술사", "소설 전시가 문화 행사에서 열린다.")).toEqual({ category: "culture", tone: "casual" });
});
test.each(["신임상무 선임", "전환자금 안내", "건강한 금융생활", "혁신약속 발표"])(
  "토스증권 stays finance when %s contains a medical-looking substring", phrase => {
    expect(category("토스증권", `토스증권 ${phrase}, 해외 주식 거래 서비스 안내`))
      .toEqual({ category: "finance", tone: "neutral" });
  });
test("증권 alone is sufficient finance evidence without unrelated medical/body terms", () => {
  expect(category("토스증권", "새로운 화면 구성을 안내했다.")).toEqual({ category: "finance", tone: "neutral" });
});
test.each(["의료 서비스", "정신건강검진", "치과에서 진료", "임상시험", "환자 치료", "신약개발", "백신", "영양제"])(
  "actual medical noun or compound %s still classifies as health", phrase => {
    expect(category("새 안내", `${phrase} 관련 자료가 공개됐다.`)).toEqual({ category: "health", tone: "neutral" });
  });
