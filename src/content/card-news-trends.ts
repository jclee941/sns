import { isRecord as object } from "../config/record";
import { EMOJI } from "./emoji";

export const TRENDS_KR_URL = "https://trends.google.com/trending/rss?geo=KR";
const MAX_BYTES = 1_048_576, MAX_ITEMS = 100, MAX_NEWS = 10, FRESH_MS = 48 * 3_600_000;
export type TrendCategory = "entertainment" | "sports" | "culture" | "lifestyle" | "food" | "consumer-tech" |
  "politics" | "society" | "health" | "finance" | "general";
export type CardPerformanceWeights = Readonly<Partial<Record<TrendCategory, number>>>;
export type TrendTone = "casual" | "neutral" | "respectful";
export interface TrendNews {
  readonly title: string; readonly snippet: string; readonly url: string; readonly source: string;
  /** Separately bounded metadata fields; never concatenate fields into a fabricated sentence. */
  readonly extraTexts?: readonly string[];
  /** Only populated by the bounded public article reader, never by RSS. */
  readonly articleText?: string;
  /** The publisher page's single og:image URL. It may only be described in words; never forwarded to an image generator. */
  readonly leadImage?: string;
}
/** Google News top stories (`google_news`) rank in the Google Trends tier; community titles are discovery signals only. */
export type TopicSource = "google_trends" | "google_news" | "owner_request" | "public-data" | `community:${string}`;
export interface TrendTopic {
  readonly key: string; readonly title: string; readonly traffic: number; readonly publishedAt: string;
  readonly source?: TopicSource;
  readonly news: readonly TrendNews[];
  readonly relatedQueries?: readonly string[];
}
export interface TrendFact { readonly id: string; readonly text: string; readonly source: string; readonly url: string }
export interface SelectedTrend extends TrendTopic { readonly category: TrendCategory; readonly tone: TrendTone; readonly facts: readonly TrendFact[] }
export type TopicReason = "ready" | "reused_topic" | "non_korean_sources" | "insufficient_facts" | "off_topic_evidence" | "attempt_limit" |
  "model_insufficient_facts" | "model_copy_rejected" | "accepted" | "lower_rank" | "easier_preferred" | "category_variety_preferred" |
  "story_variety_preferred" | "budget_exhausted" | "article_unsafe_url" | "article_fetch_failed" | "article_too_large" | "article_metadata_missing";
export interface TopicDecision {
  readonly event: "card_topic_decision"; readonly topic: string; readonly decision: "selected" | "excluded";
  readonly source?: TopicSource;
  readonly reason: TopicReason; readonly category?: TrendCategory; readonly facts?: number; readonly attempt?: number;
  readonly detail?: string;
  readonly term?: string;
  /** Distinct accepted articles and how many of them are relevant to the keyword; makes the evidence reason observable. */
  readonly articles?: number; readonly relevantArticles?: number;
  /** Read articles that did not become evidence, counted by token reason (article_* read failures, no_facts). */
  readonly dropped?: Readonly<Record<string, number>>;
}
export interface TrendsPorts {
  readonly fetch: (request: Request) => Promise<Response>;
  readonly now: () => number;
}
export class TrendsError extends Error {
  constructor(readonly reason: "trends_fetch_failed" | "trends_invalid_feed" | "trends_response_too_large") { super(reason); }
}
const invalid = (): never => { throw new TrendsError("trends_invalid_feed"); };
const normalize = (value: string): string => value.normalize("NFKC").replace(/\s+/gu, " ").trim();
export const trendTopicKey = (title: string): string =>
  "trend:" + normalize(title).replace(/[\s\p{P}\p{S}]/gu, "").toLowerCase();
const titleKey = (title: string): string => trendTopicKey(title).slice(6);
function nearTitle(left: string, right: string): boolean {
  const a = titleKey(left), b = titleKey(right);
  if (a === b) return true;
  if (Math.min(a.length, b.length) < 12) return false;
  if ((a.includes(b) || b.includes(a)) && Math.min(a.length, b.length) / Math.max(a.length, b.length) >= 0.8) return true;
  const grams = (text: string) => new Set(Array.from({ length: text.length - 1 }, (_, i) => text.slice(i, i + 2)));
  const x = grams(a), y = grams(b), common = [...x].filter(item => y.has(item)).length;
  return common / (x.size + y.size - common) >= 0.8;
}
function articleUrlKey(raw: string): string {
  const url = new URL(raw);
  url.hash = "";
  url.hostname = url.hostname.replace(/^(?:www|m)\./u, "");
  for (const key of [...url.searchParams.keys()])
    if (/^(?:utm_.+|fbclid|gclid|ref|source|from)$/iu.test(key)) url.searchParams.delete(key);
  url.searchParams.sort();
  return url.hostname + url.pathname.replace(/\/+$/u, "") + url.search;
}
/** A category already published today, or on both previous KST days; other categories are preferred, never required. */
export const categoryCovered = (history: readonly string[], category: TrendCategory): boolean =>
  history.includes(`day-category:${category}`) || history.includes(`recent-category:${category}`);
/** Encoded evidence strings keep the existing generation port compatible with topic-only callers. */
export function reusedCardTopic(topic: TrendTopic, previousTopics: readonly string[]): boolean {
  const topics = previousTopics.filter(item => !item.startsWith("article-url:") && !item.startsWith("article-title:") &&
    !item.startsWith("day-") && !item.startsWith("recent-"));
  if (topics.some(item => nearTitle(topic.title, item.replace(/^trend:/u, "")))) return true;
  return topic.news.some(article => previousTopics.some(previous =>
    previous.startsWith("article-url:") ? articleUrlKey(article.url) === articleUrlKey(previous.slice(12)) :
      previous.startsWith("article-title:") && nearTitle(article.title, previous.slice(14))));
}
const scalar = (value: unknown, max: number, empty = false): string => {
  if (typeof value !== "string" || value.length > max || /[\u0000-\u0008\u000b\u000c\u000e-\u001f]/u.test(value)) return invalid();
  const text = normalize(value.replace(/<[^>]*>/gu, " "));
  return text || empty ? text : invalid();
};
const list = (value: unknown): readonly unknown[] => value === undefined ? [] : Array.isArray(value) ? value : [value];
function trafficOf(value: unknown): number {
  if (typeof value !== "string" || !/^(?:\d{1,9}|\d{1,3}(?:,\d{3}){1,2})(?:[KM])?\+?$/u.test(value.trim())) return invalid();
  const raw = value.trim().replaceAll(",", "").replace(/\+$/u, ""), unit = raw.endsWith("M") ? 1_000_000 : raw.endsWith("K") ? 1000 : 1;
  const count = Number(raw.replace(/[KM]$/u, "")) * unit;
  return Number.isSafeInteger(count) && count > 0 ? count : invalid();
}
function newsOf(value: unknown): TrendNews {
  if (!object(value)) return invalid();
  const title = scalar(value["ht:news_item_title"], 500), snippet = scalar(value["ht:news_item_snippet"], 4000, true);
  const source = scalar(value["ht:news_item_source"], 60), url = scalar(value["ht:news_item_url"], 2048);
  let parsed: URL;
  try { parsed = new URL(url); } catch { return invalid(); }
  if (!["https:", "http:"].includes(parsed.protocol) || parsed.username || parsed.password || !parsed.hostname) return invalid();
  return { title, snippet, source, url };
}

/** The feed is data only. Duplicate required fields, malformed XML and entity declarations fail the entire fetch. */
export function parseTrendsRss(xml: string, now: number): readonly TrendTopic[] {
  if (Buffer.byteLength(xml) > MAX_BYTES) throw new TrendsError("trends_response_too_large");
  if (!Number.isSafeInteger(now) || /<!DOCTYPE|<!ENTITY/iu.test(xml)) return invalid();
  let parsed: unknown;
  try { parsed = Bun.XML.parse(xml); } catch { return invalid(); }
  const rss = object(parsed) ? parsed.rss : null, channel = object(rss) ? rss.channel : null;
  if (!object(rss) || rss["@version"] !== "2.0" || !object(channel)) return invalid();
  const items = list(channel.item);
  if (items.length > MAX_ITEMS) return invalid();
  const topics: TrendTopic[] = [], seen = new Set<string>();
  for (const item of items) {
    if (!object(item)) return invalid();
    const title = scalar(item.title, 120), publishedAt = scalar(item.pubDate, 100), published = Date.parse(publishedAt);
    if (!Number.isFinite(published)) return invalid();
    const traffic = trafficOf(item["ht:approx_traffic"]), rows = list(item["ht:news_item"]);
    if (rows.length > MAX_NEWS) return invalid();
    const news = rows.map(newsOf), key = trendTopicKey(title);
    if (seen.has(key)) return invalid();
    seen.add(key);
    if (published > now + 10 * 60_000 || now - published > FRESH_MS) continue;
    const relatedQueries = list(item["ht:related_queries"]).flatMap(value => {
      if (!object(value)) return invalid();
      return list(value["ht:related_query"]).map(query => scalar(query, 120));
    });
    topics.push({ key, title, traffic, publishedAt: new Date(published).toISOString(), news,
      ...(relatedQueries.length ? { relatedQueries } : {}) });
  }
  return topics;
}

/** Categories choose presentation only. No subject category is excluded. Bare 경기/선수 are not sports evidence. */
const CATEGORIES: readonly [TrendCategory, RegExp][] = [
  // Pension and employment obligations are economic subjects even when a ministry, policy or minister is mentioned.
  ["finance", /(?:퇴직|국민|기초)\s*연금|(?<![가-힣])연금(?=$|[^가-힣]|은|는|이|을|의|과|도)|퇴직\s*(?:급여|적립금)|근로\s*(?:감독|기준법|계약|조건)|최저\s*임금|임금\s*체불|고용\s*보험|노동\s*(?:시장|정책|조건|환경|권리|시간|계약|임금)|(?:사업주|고용주).{0,30}(?:의무|부담금|과태료)|고용\s*노동부.{0,80}(?:적립|의무|과태료|근로|노동)/u],
  ["politics", /정치|대통령|총리|국회|선거|대선|총선|정당|민주당|국민의힘|탄핵|외교|장관|정부|정책|대책|헌재|대법원|법원|재판|조희대|정상회담|원자력\s*잠수함/u],
  ["society", /철도|지하철|신안산선|파업|노동|교통|사건|범죄|경찰|검찰|사회/u],
  ["sports", /배드민턴|축구|프로야구|야구|농구|배구|테니스|골프|올림픽|월드컵|프리미어리그|챔피언스리그|득점|우승|스포츠|구단|투수|타자|마스터즈|(?:8|16|32|4)강\s*진출|(?:영입|이적).{0,20}(?:구단|계약)|(?:^|[^\p{L}])(?:KBO|EPL|MLB|NBA|BWF|SSG)(?=$|[^\p{L}])/iu],
  ["entertainment", /드라마|영화|배우|가수|아이돌|콘서트|앨범|예능|시리즈|시상식|팬미팅|흥행|연예|음원/u],
  // Medical nouns and explicit compounds, not 임상 in 신임상무, 환자 in 전환자금, or metaphorical 건강한.
  ["health", /(?<![\p{L}\p{N}])(?:의료(?:진|계|기관|보험|기기|서비스)?|의학|(?:정신|구강)?건강(?:검진|보험|관리|기능식품)?|(?:종합|대학|동물)?병원|치과(?:의사|병원|진료)?|한의원|질병|질환|백신|신약(?:개발)?|임상(?:시험|연구)?|치료(?:제|법|비)?|진단서|환자|수술(?:실|비)?|영양제)(?=$|[^\p{L}\p{N}]|(?:에서는|에서도|으로|에서|에게|은|는|이|가|을|를|의|와|과|에|로)(?=$|[^\p{L}\p{N}]))/u],
  ["finance", /금융|증권|주식|주가|증시|코스피|코스닥|비트코인|투자|재테크|금리|환율|대출|부동산|청약|배당|펀드/u],
  ["culture", /전시|박물관|미술관|소설|문학|축제|문화|도서관|공예|뮤지컬|공연/u],
  ["food", /맛집|음식|요리|식당|카페|커피|디저트|빵집|베이커리|메뉴/u],
  ["consumer-tech", /스마트폰|휴대폰|태블릿|노트북|이어폰|헤드폰|카메라|신제품|가전|게임|앱\s|소프트웨어/u],
  ["lifestyle", /여행|관광|패션|옷장|인테리어|수납|취미|반려동물|생활/u],
];
const TRAGIC = /사망|(?<![가-힣])별세|부고|희생자|사상자|참사|재난|재해|살해|살인|추모|자살|숨졌|숨져|숨진|유족|장례|세상을\s*떠|지진|홍수(?:\s|$|피해|경보|주의보|발생)|산불|화재|붕괴|산사태|침수|태풍|폭우|폭설|폭발\s*사고|폭발로|교통사고|추락사고|항공사고|전쟁|폭격|테러/u;
const SENSITIVE = /범죄|기소|재판|피의자|혐의|건강|의료|치료|백신|주식|투자|부동산/u;
function korean(text: string): boolean {
  const letters = [...text].filter(char => /\p{L}/u.test(char)), hangul = letters.filter(char => /[가-힣]/u.test(char));
  return hangul.length >= 2 && hangul.length / Math.max(1, letters.length) >= 0.5;
}
const sentences = new Intl.Segmenter("ko", { granularity: "sentence" });
/** Shared photo-item signals for RSS discovery and downloaded publisher evidence. */
export const PHOTO_EVIDENCE_PATTERNS = {
  title: /(?:[\[［(（][^\]］)）]*(?:사진|포토|화보)[^\]］)）]*[\]］)）]|포토\s*뉴스)/iu,
  url: /\/(?:photo|photos|entertain_photo|gallery|galleries|pic|pics)(?:\/|$)|(?:^|\.)newsis\.com\/view\/NISI[^/?#]*/iu,
  caption: /(?:레드\s*카펫.{0,100}(?:섰|서고|밟|모습|현장|참석)|(?:포즈|포토\s*타임|기념\s*촬영|사진\s*촬영).{0,100}(?:취하|취했|갖|가졌|하고|하는|진행)|(?:사진|화보)\s*(?:속|제공|출처|=|:)|(?:행사|시상식|제작\s*발표회|레드\s*카펫).{0,100}(?:참석해|참석한|참석하고|참석했다|모습을|모습이다)|(?:미소|손인사)를\s*(?:짓|지었|보내|건네)|미모를\s*과시|(?:사회자|진행자)로\s*나섰)/u,
} as const;
export const photoDescription = (text: string): boolean => PHOTO_EVIDENCE_PATTERNS.caption.test(normalize(text));
export function photoEvidence(news: TrendNews): boolean {
  const snippets = [...sentences.segment(news.snippet)].map(segment => segment.segment.trim()).filter(Boolean);
  const url = new URL(news.url);
  return PHOTO_EVIDENCE_PATTERNS.title.test(news.title) ||
    PHOTO_EVIDENCE_PATTERNS.url.test(url.hostname + url.pathname) ||
    snippets.length > 0 && snippets.every(photoDescription);
}
export function trendFacts(news: readonly TrendNews[], tone: TrendTone = "casual"): readonly TrendFact[] {
  const facts: TrendFact[] = [], seen = new Set<string>();
  for (const article of news.slice(0, 3)) {
    if (photoEvidence(article)) continue;
    const candidates = [article.title, ...[...sentences.segment(article.snippet)].map(segment => segment.segment.trim()),
      ...(article.extraTexts ?? []).flatMap(text => [...sentences.segment(text)].map(segment => segment.segment.trim()))];
    for (const text of candidates) {
      if (!text || photoDescription(text) || [...text].length > 60 || text.includes("#") || !korean(text) || /(?:\.{2,}|…|→)\s*['"”’)\]]*\s*$/u.test(text) ||
        tone === "respectful" && (EMOJI.test(text) || /[ㅋ\u110f]{2,}|[ㅎ\u1112]{2,}|꿀잼|웃음거리|장난/u.test(text)) || seen.has(text)) continue;
      seen.add(text);
      facts.push({ id: `f${facts.length}`, text, source: article.source, url: article.url });
      if (facts.length === 12) return facts;
    }
  }
  return facts;
}
/** Generic words that never carry relevance on their own inside a multi-word keyword. */
export const GENERIC_KEYWORD_TOKENS: ReadonlySet<string> = new Set(["새로", "나온", "현상황", "근황", "관련"]);
const GENERIC_STORY_TOKENS = new Set([...GENERIC_KEYWORD_TOKENS,
  "속보", "단독", "종합", "오늘", "내일", "발표", "공개", "예정", "논란", "입장"]);
function storyTitle(title: string) {
  const words = (normalize(title).toLowerCase().match(/[가-힣a-z0-9]+/gu) ?? [])
    .map(word => word.replace(/(?<=[가-힣]{2})들$/u, ""));
  const tokens = new Set(words.filter(word => word.length >= 2 && !GENERIC_STORY_TOKENS.has(word)));
  // Adjacent significant words can be part of an unspaced name (전국 법관 → 전국법관).
  const compounds = words.flatMap((word, index) => {
    const next = words[index + 1];
    return next !== undefined && tokens.has(word) && tokens.has(next) ? [word + next] : [];
  });
  return { tokens, compact: words.join(""), long: [...tokens].filter(word => word.length >= 3), compounds };
}
/** Continuing stories are a ranking preference, even when no individual title or URL was reused. */
export function storyCovered(topic: TrendTopic, history: readonly string[]): boolean {
  const titles = [topic.title, ...topic.news.map(article => article.title)].map(storyTitle);
  return history.some(item => {
    if (item.startsWith("article-url:") || item.startsWith("day-") || item.startsWith("recent-")) return false;
    const previous = storyTitle(item.replace(/^(?:article-title:|trend:)/u, ""));
    return titles.some(title => {
      const exact = [...title.tokens].filter(word => previous.tokens.has(word));
      if (exact.length >= 2 && exact.some(word => word.length >= 3)) return true;
      const compact = [...title.long.filter(word => previous.compact.includes(word)),
        ...previous.long.filter(word => title.compact.includes(word)),
        ...title.compounds.filter(word => previous.long.some(token => token.includes(word))),
        ...previous.compounds.filter(word => title.long.some(token => token.includes(word)))];
      // A matched name and a substring of that same name do not count as two matches.
      return compact.some(word => [...exact, ...compact].some(other => !word.includes(other) && !other.includes(word)));
    });
  });
}
/** Significant tokens of a multi-word keyword, normalized like title keys; a single word returns null (whole-phrase rule). */
function keywordTokens(term: string): readonly string[] | null {
  const words = normalize(term).split(" ");
  if (words.length < 2) return null;
  return [...new Set(words.map(titleKey).filter(token => [...token].length >= 2 && !GENERIC_KEYWORD_TOKENS.has(token)))];
}
/** Google Trends keywords need every significant token; community titles need max(2, ceil(0.6 x count)).
 * A Google News story's related links are Google's own coverage cluster, which paraphrases the headline
 * ("다카이치 홀대" vs "악수만 하고 돌아간 다카이치"), so two shared headline tokens suffice. All capped at the count. */
function tokensRelevant(tokens: readonly string[], fields: readonly string[], source: TrendTopic["source"]): boolean {
  const found = tokens.filter(token => fields.some(field => field.includes(token))).length;
  const required = source === "google_news" ? 2 :
    source?.startsWith("community:") === true ? Math.max(2, Math.ceil(0.6 * tokens.length)) : tokens.length;
  return tokens.length > 0 && found >= Math.min(tokens.length, required);
}
/** Titles establish relevance; accepted source facts establish substance. URL aliases count once. */
export function trendEvidenceReason(topic: TrendTopic, facts: readonly TrendFact[]): "ready" | "off_topic_evidence" | "insufficient_facts" {
  return trendEvidence(topic, facts).reason;
}
export function trendEvidence(topic: TrendTopic, facts: readonly TrendFact[]): {
  readonly reason: "ready" | "off_topic_evidence" | "insufficient_facts"; readonly articles: number; readonly relevantArticles: number;
} {
  const rawTerms = [topic.title, ...topic.relatedQueries ?? []];
  const terms = rawTerms.map(titleKey).filter(Boolean), tokenSets = rawTerms.map(keywordTokens);
  const accepted = new Map<string, TrendNews>();
  for (const article of topic.news) {
    if (!photoEvidence(article) && facts.some(fact => articleUrlKey(fact.url) === articleUrlKey(article.url) ||
      article.articleText !== undefined && article.articleText.length >= 80 && article.articleText.includes(fact.text)))
      accepted.set(articleUrlKey(article.url), article);
  }
  const relevant = [...accepted.values()].filter(article => {
    const fields = [article.title, ...facts.filter(fact => articleUrlKey(fact.url) === articleUrlKey(article.url) ||
      article.articleText?.includes(fact.text)).map(fact => fact.text)];
    const keys = fields.map(titleKey);
    return keys.some(key => terms.some(term => key.includes(term))) ||
      tokenSets.some(tokens => tokens !== null && tokensRelevant(tokens, keys, topic.source));
  });
  const counts = { articles: accepted.size, relevantArticles: relevant.length };
  if (relevant.length < 2) return { reason: "off_topic_evidence", ...counts };
  const substantive = new Set(facts.filter(fact => accepted.has(articleUrlKey(fact.url)) &&
    [...fact.text].length >= 25 && !photoDescription(fact.text)).map(fact => titleKey(fact.text)));
  return { reason: accepted.size >= 3 && substantive.size >= 5 ? "ready" : "insufficient_facts", ...counts };
}
export const isTrendCategory = (value: unknown): value is TrendCategory =>
  value === "general" || CATEGORIES.some(([category]) => category === value);
/** Unambiguous political subjects; generic 정부/정책/장관/외교 words alone do not make a story political. */
const STRONG_POLITICS = /정치|대통령|총리|국회|선거|대선|총선|정당|민주당|국민의힘|탄핵|헌재|대법원|조희대|정상회담|원자력\s*잠수함/u;
/** Person-centred entertainment evidence; 드라마틱 and similar adjectives are not. */
const PERSON_CUE = /배우|가수|아이돌|연예인|연예|드라마(?!틱)|영화(?!관)|예능|콘서트|팬미팅/gu;
function pickCategory(text: string, personal: boolean): TrendCategory | null {
  for (const [category, pattern] of CATEGORIES) {
    // Generic 정부/장관/정책 words appear in transport, health and economy stories too; politics needs a political subject.
    if (category === "politics" ? !STRONG_POLITICS.test(text) :
      category === "society" && personal || !pattern.test(text)) continue;
    return category;
  }
  return null;
}
export function classifyTrend(topic: TrendTopic | Pick<TrendTopic, "title" | "news">): { readonly category: TrendCategory; readonly tone: TrendTone } {
  // Headline fields decide first; long article bodies only break ties so incidental words cannot relabel a person story.
  const headline = [topic.title, ...topic.news.flatMap(item => [item.title, item.snippet])].join(" ");
  const corpus = [headline, ...topic.news.flatMap(item => [item.articleText ?? "", ...item.extraTexts ?? []])].join(" ");
  const personal = (headline.match(PERSON_CUE)?.length ?? 0) >= 1 || (corpus.match(PERSON_CUE)?.length ?? 0) >= 2;
  const category = pickCategory(headline, personal) ?? pickCategory(corpus, personal) ?? "general";
  const tone = TRAGIC.test(corpus) ? "respectful" :
    ["politics", "society", "health", "finance"].includes(category) || SENSITIVE.test(corpus) ||
    // Government or policy content keeps a neutral voice even when the story is not labelled politics.
    !personal && CATEGORIES.find(([name]) => name === "politics")![1].test(headline) ? "neutral" : "casual";
  return { category, tone };
}
/** Editorial preference only: specialist stories stay eligible when simpler grounded alternatives run out. */
export function trendAccessibility(trend: Pick<SelectedTrend, "category" | "title" | "facts">): { readonly score: number; readonly hard: boolean } {
  const text = [trend.title, ...trend.facts.map(fact => fact.text)].join(" ");
  const hard = /주가|종목|티커|실적|영업\s*이익|순이익|매출|배당|유상\s*증자|전환\s*사채|자사주|지배\s*구조|주주\s*총회|이사회|공시|가스\s*터빈|증기\s*터빈|복합\s*화력|설비\s*(?:납품|투자)|산업\s*설비|중공업|기업\s*간|반도체\s*장비|수주|사외\s*적립|확정\s*급여|보험\s*수리|연금\s*(?:부채|충당|적립)|퇴직\s*급여\s*(?:부채|충당)|(?<![A-Za-z])(?:B2B|EBITDA|PBO|DB형)(?![A-Za-z])|(?:NASDAQ|NYSE|KOSPI|KOSDAQ)\s*[:：]\s*[A-Z0-9]{1,8}\b|\$[A-Z]{1,6}\b|\(\s*\d{6}\s*\)/iu.test(text);
  const easy = /물가|가격|요금|할인|장보기|마트|쇼핑|먹거리|식품|메뉴|대중\s*교통|버스|지하철|철도|운행|날씨|기온|폭염|한파|장마|휴일|연휴|여행|관광|항공권|스마트폰|휴대폰|이어폰|리콜|안전\s*(?:공지|안내)|건강\s*(?:검진|안내)|접종\s*(?:안내|일정)|국민\s*연금|건강\s*보험|최저\s*임금|지원금|보조금|환급|육아|보육|대출\s*금리|전기\s*요금/u.test(text);
  const familiar = ["lifestyle", "food", "entertainment", "sports", "culture", "consumer-tech", "health"].includes(trend.category) ||
    trend.category === "finance" && !hard;
  return { score: (familiar ? 40 : 20) + (easy ? 40 : 0) - (hard ? 120 : 0), hard };
}
/** Each signal contributes once, only from accepted source sentences, never the discovery keyword. */
export function trendHookScore(trend: Pick<SelectedTrend, "facts">): number {
  const text = trend.facts.map(fact => fact.text).join(" ");
  return [
    /\d+(?:[,.]\d+)*(?:\s*(?:만|억|조))?\s*(?:%|퍼센트|원|달러|명|배|건|개|회|위|년|kg|km|g|m)/u,
    /역대|최초|반전|논란|폭등|폭락|깜짝|처음|역전|기록/u,
    /(?:배우|가수|선수|감독|대표|브랜드)\s+[가-힣A-Za-z][가-힣A-Za-z0-9]{1,15}|[가-힣]{2,10}(?:전자|자동차|증권|은행|엔터테인먼트)|(?<![A-Za-z])[A-Z][A-Za-z0-9]{1,20}(?![A-Za-z])/u,
    /(?:기존|종전|전년|지난|이전|작년).{0,60}(?:대비|보다|에서|늘|줄|증가|감소|인상|인하|바뀌)|(?:가격|요금|임금|금리).{0,30}(?:인상|인하|오르|오른|올랐|내렸|떨어)/u,
  ].filter(pattern => pattern.test(text)).length;
}
/** Fixed ten-percent demand bands keep popularity primary and near-tie ordering transitive. */
export function trendTrafficBand(traffic: number, weight = 1): number {
  return Math.floor(Math.log(Math.max(1, weightedTraffic(traffic, weight))) / Math.log(1.1));
}
function weightedTraffic(traffic: number, weight = 1): number {
  return traffic * Math.max(1, Math.min(1.1, weight));
}
/** Fresh stories go first, then non-specialist stories and unused categories; among the rest the owner wants what people search
 * most ("사람들이 관심있는거로"), so traffic precedes accessibility, then the stable topic key. */
export function rankTrends(trends: readonly SelectedTrend[], history: readonly string[],
  performance: Readonly<Partial<Record<TrendCategory, number>>> = {}): readonly SelectedTrend[] {
  const covered = new Set(trends.filter(trend => storyCovered(trend, history)));
  return [...trends].sort((a, b) => {
    const x = trendAccessibility(a), y = trendAccessibility(b);
    return Number(covered.has(a)) - Number(covered.has(b)) || Number(x.hard) - Number(y.hard) ||
      Number(categoryCovered(history, a.category)) - Number(categoryCovered(history, b.category)) ||
      trendTrafficBand(b.traffic, performance[b.category]) - trendTrafficBand(a.traffic, performance[a.category]) || trendHookScore(b) - trendHookScore(a) ||
      weightedTraffic(b.traffic, performance[b.category]) - weightedTraffic(a.traffic, performance[a.category]) ||
      b.traffic - a.traffic || y.score - x.score || a.key.localeCompare(b.key);
  });
}
/** Missing fact length is an evidence problem, not a topic ban; callers may enrich it from the linked article metadata. */
export function assessTrend(topic: TrendTopic, previousTopics: readonly string[]): {
  readonly candidate: SelectedTrend | null; readonly reason: "reused_topic" | "non_korean_sources" | "ready" | "insufficient_facts" | "off_topic_evidence";
} {
  if (reusedCardTopic(topic, previousTopics)) return { candidate: null, reason: "reused_topic" };
  const news = topic.news.filter(item => korean(item.title) && (item.snippet === "" || korean(item.snippet)));
  if (news.length === 0) return { candidate: null, reason: "non_korean_sources" };
  const accepted = { ...topic, news: news.filter(item => !photoEvidence(item)) };
  const { category, tone } = classifyTrend(accepted), facts = trendFacts(accepted.news, tone);
  return { candidate: { ...accepted, category, tone, facts }, reason: trendEvidenceReason(accepted, facts) };
}
export function selectTrend(topics: readonly TrendTopic[], previousTopics: readonly string[]): SelectedTrend | null {
  const ready = topics.flatMap(topic => {
    const assessed = assessTrend(topic, previousTopics);
    return assessed.reason === "ready" && assessed.candidate !== null ? [assessed.candidate] : [];
  });
  return rankTrends(ready, previousTopics)[0] ?? null;
}

/** Fixed RSS origin, no redirects, one bounded UTF-8 read and no request retry. Article enrichment is a separate port. */
export async function fetchTrends(ports: TrendsPorts): Promise<readonly TrendTopic[]> {
  const signal = AbortSignal.timeout(15_000);
  let response: Response;
  try { response = await ports.fetch(new Request(TRENDS_KR_URL, { signal, redirect: "error", headers: { accept: "application/rss+xml, text/xml" } })); }
  catch { throw new TrendsError("trends_fetch_failed"); }
  if (!response.ok || !response.body) throw new TrendsError("trends_fetch_failed");
  const reader = response.body.getReader(), chunks: Uint8Array[] = [];
  let length = 0;
  try {
    for (;;) {
      signal.throwIfAborted();
      const next = await reader.read();
      if (next.done) break;
      length += next.value.length;
      if (length > MAX_BYTES) { await reader.cancel(); throw new TrendsError("trends_response_too_large"); }
      chunks.push(next.value);
    }
  } catch (error) {
    if (error instanceof TrendsError) throw error;
    throw new TrendsError("trends_fetch_failed");
  } finally { reader.releaseLock(); }
  const bytes = new Uint8Array(length);
  let at = 0;
  for (const chunk of chunks) { bytes.set(chunk, at); at += chunk.length; }
  let text: string;
  try { text = new TextDecoder("utf-8", { fatal: true }).decode(bytes); } catch { return invalid(); }
  return parseTrendsRss(text, ports.now());
}
