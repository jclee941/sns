import type { TrendFact, TrendNews } from "./card-news-trends";
import { photoDescription, photoEvidence } from "./card-news-trends";

export const normalizedNews = (text: string): string =>
  text.normalize("NFKC").replace(/[“”]/gu, '"').replace(/[‘’]/gu, "'").replace(/\s+/gu, " ").trim();
const sentences = new Intl.Segmenter("ko", { granularity: "sentence" });

/** Headlines/RSS are discovery data, never a substitute for the downloaded article.
 * The first three articles that yield facts count; an owner topic reads up to ten, so an earlier article without usable text must not use a slot. */
export function articleFacts(news: readonly TrendNews[]): readonly TrendFact[] {
  const perArticle: TrendFact[][] = [], seen = new Set<string>();
  for (const article of news) {
    if (perArticle.length === 3) break;
    const facts: TrendFact[] = [];
    if (photoEvidence(article) || !article.articleText || article.articleText.length < 80) continue;
    for (const segment of sentences.segment(article.articleText)) {
      const text = normalizedNews(segment.segment);
      const key = text.replace(/[\s\p{P}\p{S}]/gu, "").toLowerCase();
      if (text.length < 12 || text.length > 1200 || photoDescription(text) || !/[가-힣]/u.test(text) || seen.has(key) ||
        /(?:\.{2,}|…|→)\s*['")\]]*\s*$/u.test(text)) continue;
      seen.add(key);
      facts.push({ id: "", text, source: article.source, url: article.url });
    }
    if (facts.length > 0) perArticle.push(facts);
  }
  // The 48-fact cap is shared fairly: a long first article must not starve the others of their distinct-article evidence.
  const quota = perArticle.map(facts => facts.length);
  while (quota.reduce((sum, count) => sum + count, 0) > 48) quota[quota.lastIndexOf(Math.max(...quota))]!--;
  return perArticle.flatMap((facts, at) => facts.slice(0, quota[at]!)).map((fact, at) => ({ ...fact, id: `f${at}` }));
}

// Used only to compare duplicate points, never to restrict paraphrased vocabulary.
const DUPLICATE_STOP_WORDS = `은 는 이 가 을 를 의 에 에서 에게 와 과 도 만 로 으로 부터 까지 보다 처럼
그리고 그런데 그래서 다만 또 함께 먼저 이어 특히 바로 이번 관련 내용 소식 기사 핵심 부분 점 이유
누가 무엇을 어떻게 왜 어떤 무슨 무엇 뭐 뭘 언제 어디 얼마나
이야 이야요 예요 이에요 야 인데 인데요 거야 거예요 거지 거죠 거야요
있어 있어요 있다 있다고 있는 없어 없어요 없는 없다 아니야 아니에요 아닌
했어 했어요 했다 한다 해 해요 한 하는 한다고 했다고 됐어 됐어요 됐다 된 되는 돼 돼요
알려졌어 알려졌어요 전해졌어 전해졌어요 나왔어 나왔어요 나왔다는
열렸어 열렸어요 열려 열려요 열린다고 열릴 열린 열리는
열었어 열었어요 마련됐어 마련됐어요 진행돼 진행돼요 진행됐어 진행됐어요
공개됐어 공개됐어요 공개된 공개됐다는 발표했어 발표했어요 발표한 발표된
소개했어 소개했어요 소개한 소개됐어 소개됐어요 예정이야 예정이에요 예정된
정리해봤어 정리했어 모아봤어 살펴봤어 풀어봤어 같이 보자 볼까 볼까요 봐 봐요 봤어
궁금해 궁금한 궁금한가요 생각해 생각하세요 봐야 할까 일까 인가요 핵심일까 얘기일까 내용일까
확인됐나요 확인할 확인하고 싶은 있나요 더 추가로 너는 어떤가요 어때 생각은
새 새로운 짧게 쉽게 말하면 즉 아직 이미 지금 사실만 정리하면
계획이야 계획이에요 밝혔어 밝혔어요 설명했어 설명했어요 설명한
다르지 달라 달라요 같아 같아요 많아 많아요 적어 적어요 늘었어 늘었어요 줄었어 줄었어요
그건 그 그중 하지만 때문에 만큼 대한 대해 위한 위해 중 수 것 건 게 때 뒤 앞 및`.split(/\s+/u);
const CONNECTIVES = new Set(DUPLICATE_STOP_WORDS);
// Longest first, one grammatical suffix only: never recursively shave an invented name into a known one.
const PARTICLE = /(?:에서는|에서도|에게는|으로는|으로도|이라고|이라는|이라며|이라서|이에요|이야|예요|에서|에게|부터|까지|처럼|보다|으로|라고|라는|이며|이고|이라|에는|에도|은|는|이|가|을|를|의|에|와|과|도|만)$/u;
function stem(token: string): string { return token.replace(PARTICLE, ""); }
const words = (text: string): string[] => normalizedNews(text).match(/[\p{L}\p{N}]+/gu) ?? [];
export function duplicateNewsSlides(slides: readonly { title: string; body: string }[]): boolean {
  const key = (text: string) => normalizedNews(text).replace(/[\s\p{P}\p{S}]/gu, "").toLowerCase();
  const titles = new Set<string>(), main = new Set<string>(), points: Set<string>[] = [];
  for (const slide of slides) {
    const title = key(slide.title);
    if (titles.has(title)) return true;
    titles.add(title);
    if (!slide.body) continue;
    for (const sentence of sentences.segment(slide.body)) {
      const text = key(sentence.segment);
      if (main.has(text)) return true;
      main.add(text);
    }
    const content = new Set(words(slide.body).map(stem).filter(word => word && !CONNECTIVES.has(word)));
    if (points.some(previous => {
      const common = [...content].filter(word => previous.has(word)).length;
      return common >= 3 && common / Math.max(content.size, previous.size) >= 0.8;
    })) return true;
    points.push(content);
  }
  return false;
}
