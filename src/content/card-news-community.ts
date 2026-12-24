import { isRecord as object } from "../config/record";
import { safeArticleUrl } from "./card-news-article";
import { classifyTrend, PHOTO_EVIDENCE_PATTERNS, trendTopicKey } from "./card-news-trends";
import type { TrendNews, TrendTopic, TrendsPorts } from "./card-news-trends";

/** Listing titles are discovery signals only. Never fetch a community post or carry its text into evidence. */
export const COMMUNITY_SITES = [
  { id: "pann", url: "https://pann.nate.com/talk/ranking", selector: 'a[href^="/talk/"][title]' },
  { id: "instiz", url: "https://www.instiz.net/pt", selector: 'a[href*="instiz.net/pt/"]' },
  { id: "dcinside", url: "https://gall.dcinside.com/board/lists/?id=dcbest", selector: 'a[href^="/board/view/"]:not(.reply_numbox)' },
  { id: "ruliweb", url: "https://bbs.ruliweb.com/best/humor_only", selector: "a.subject_link" },
  { id: "clien", url: "https://www.clien.net/service/group/clien_all?&od=T33", selector: "a.list_subject" },
  { id: "ppomppu", url: "https://www.ppomppu.co.kr/hot.php", selector: "a.baseList-title" },
] as const;
export type CommunitySite = typeof COMMUNITY_SITES[number]["id"];
export interface CommunitySignal {
  readonly site: CommunitySite; readonly query: string; readonly rank: number; readonly demand: number;
}
const LIMIT = 1_048_576, MAX_SIGNALS = 6;
/** An owner-named topic reads further search results, in order, until three accepted articles exist or this many were read. */
export const OWNER_TOPIC_ARTICLE_READS = 10;
const COMMUNITY_HOSTS = ["pann.nate.com", "instiz.net", "dcinside.com", "ruliweb.com", "clien.net", "ppomppu.co.kr", "theqoo.net", "fmkorea.com"];
const publisherUrl = (url: string): boolean => safeArticleUrl(url) &&
  !COMMUNITY_HOSTS.some(host => new URL(url).hostname === host || new URL(url).hostname.endsWith(`.${host}`));
const USER_AGENT = "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
const UNSAFE = /사생활|폭로|불륜|외도|성폭|성추|성희롱|성매매|성관계|성기|성상품화|음란|야동|섹스|포르노|노출|후방|19금|몸매|비키니|노브라|혐오|남혐|여혐|한남|한녀|지잡|지\.잡|중녀|틀딱|맘충|절단|시신|고어|유혈|잔혹|학대|자살|자해|신상|얼공|저격|일반인|동창|직장동료|회사동기|남친|여친|남자친구|여자친구|남편|아내|전부인|시어머니|시댁|처가|엄마|아빠|연애|키스|스캔들|(?<![가-힣])(?:딸|아들)(?=$|[\s\p{P}])|(?<![가-힣])(?:김|이|박|최|정|강|조|윤|장|임)[가-힣]{1,2}\s*(?:씨|군|양)(?=$|[\s\p{P}])/u;
const NEWS_LIKE = /배우|가수|아이돌|콘서트|앨범|드라마|영화|팬사인회|수상(?:소감|식|자|했다|을)|음원|방송|선수|야구|축구|우승|기록|최초|출시|신제품|스마트폰|아이폰|갤럭시|테슬라|삼성|애플|현대|가격|물가|요금|인상|인하|만원|억원|할인|금리|환율|임금|연금|지원금|부동산|반도체|경제|수능|시험|정부|대통령|국회|청와대|국가|발표|조사|리콜|사고|사건|경찰|판결|출토|유물|박물관|축제|(?<![가-힣])공연|여행|항공|지하철|기온|한파|폭염|AI|인공지능/iu;
const ENTITIES: Readonly<Record<string, string>> = { amp: "&", quot: '"', apos: "'", lt: "<", gt: ">", nbsp: " " };
const text = (value: string) => value.replace(/&(#x[0-9a-f]+|#\d+|amp|quot|apos|lt|gt|nbsp);/giu, (raw, entity: string) => {
  if (!entity.startsWith("#")) return ENTITIES[entity.toLowerCase()] ?? raw;
  const code = entity[1]?.toLowerCase() === "x" ? Number.parseInt(entity.slice(2), 16) : Number(entity.slice(1));
  return code > 0 && code <= 0x10ffff && !(code >= 0xd800 && code <= 0xdfff) ? String.fromCodePoint(code) : "";
}).normalize("NFKC").replace(/\s+/gu, " ").trim();

/** Conservative key-noun query extraction; uncertain personal anecdotes are discarded before news search. */
export function communityQuery(title: string): string | null {
  const clean = text(title);
  if (clean.length < 4 || clean.length > 200 || UNSAFE.test(clean) ||
    /될까요|되겠답|어떡|고민|조언|도와|지원.{0,15}끊/u.test(clean) ||
    !NEWS_LIKE.test(clean) && !/\d+\s*위/u.test(clean)) return null;
  // A bare private person's full name is not a public-interest signal; public roles/events must be explicit.
  if (/(?<![가-힣])(?:김|이|박|최|정|강|조|윤|장|임)[가-힣]{2}(?=$|[\s\p{P}])/u.test(clean) &&
    !/배우|가수|아이돌|선수|감독|대통령|장관|의원|대표|드라마|영화|앨범|콘서트|팬사인회/u.test(clean)) return null;
  const words = clean.replace(/\[[^\]]*\]|\([^)]*\)/gu, " ")
    .replace(/\b(?:jpg|jpeg|png|gif|mp4)\b/giu, " ")
    .replace(/속보|현재|요즘|진짜|난리난|난리|부들부들|충격|경악|스압주의|[\u1100-\u11ff]+/gu, " ")
    .replace(/[^\p{L}\p{N}\s]/gu, " ").split(/\s+/u)
    .filter(word => word.length >= 2 && !/^(?:이유|근황|현실|논란|언급|있다는|없다는|하는|한다|했다|이렇게|이런|대한|관련|구매시|결국|이번|올해|어제|오늘|내일|때문에|이후|이전|전체|특단의|조치|공부의|같은)$/u.test(word))
    .map(word => word.replace(/(?<=[가-힣]{2})(?:에서|으로|은|는|을|를|의)$/u, ""));
  const query = words.slice(0, 4).join(" ");
  return query.length >= 4 ? query.slice(0, 100) : null;
}

/** Per-site rank is normalized to a 20K demand ceiling; counts from incomparable sites are never added. */
export async function parseCommunityListing(site: CommunitySite, html: string): Promise<readonly CommunitySignal[]> {
  if (Buffer.byteLength(html) > LIMIT) return [];
  const spec = COMMUNITY_SITES.find(item => item.id === site)!;
  // Only text inside known title anchors is collected. Avatars, replies, board labels and writers are not titles.
  const clean = await new HTMLRewriter().on("script,style,img,.cmt2,.cmt3,.num_reply,.shortname,.list_subtitle,.list_comment2,strong:not(.text_over)",
    { element(element) { element.remove(); } }).transform(new Response(html)).text();
  const titles: string[] = [];
  let current = "", depth = 0;
  await new HTMLRewriter().on(spec.selector, {
    element(element) {
      if (depth++ === 0) current = "";
      element.onEndTag(() => { if (--depth === 0 && titles.length < 100) titles.push(text(current)); });
    },
    text(chunk) { if (depth > 0 && current.length < 1000) current += chunk.text; },
  }).transform(new Response(clean)).text();
  const seen = new Set<string>();
  return titles.flatMap((title, index) => {
    const query = communityQuery(title);
    if (query === null || seen.has(query)) return [];
    seen.add(query);
    return [{ site, query, rank: index + 1, demand: Math.round(20_000 / (1 + index / 5)) }];
  }).slice(0, 3);
}

async function boundedRead(url: string, ports: TrendsPorts, options: { readonly encoding?: string; readonly body?: string } = {}): Promise<string | null> {
  const signal = AbortSignal.timeout(10_000);
  try {
    const response = await ports.fetch(new Request(url, { redirect: "error", credentials: "omit", signal,
      ...(options.body === undefined ? {} : { method: "POST", body: options.body }),
      headers: { "user-agent": USER_AGENT, accept: "text/html, application/rss+xml, text/xml",
        ...(options.body === undefined ? {} : { "content-type": "application/x-www-form-urlencoded" }) } }));
    return await boundedPublicText(response, signal, options.encoding);
  } catch { return null; }
}

export async function boundedPublicText(response: Response, signal: AbortSignal, encoding = "utf-8"): Promise<string | null> {
    if (!response.ok || !response.body) { await response.body?.cancel(); return null; }
    const reader = response.body.getReader(), chunks: Uint8Array[] = [];
    let size = 0;
    try {
      for (;;) {
        signal.throwIfAborted();
        const next = await reader.read();
        if (next.done) break;
        size += next.value.length;
        if (size > LIMIT) { await reader.cancel(); return null; }
        chunks.push(next.value);
      }
    } finally { reader.releaseLock(); }
    const bytes = new Uint8Array(size);
    let offset = 0;
    for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.length; }
    return new TextDecoder(encoding, { fatal: true }).decode(bytes);
}
/** Resolve Google's opaque article link using the public landing page's signed read RPC.
 * Its page is never evidence. The resulting publisher still goes through the existing DNS-pinned article reader. */
export async function resolveCommunityArticle(article: TrendNews, ports: TrendsPorts): Promise<TrendNews | null> {
  const url = new URL(article.url);
  if (url.hostname !== "news.google.com") return publisherUrl(article.url) ? article : null;
  const id = /^\/rss\/articles\/([A-Za-z0-9_-]{10,1024})$/u.exec(url.pathname)?.[1];
  if (!id) return null;
  url.search = new URLSearchParams({ hl: "ko", gl: "KR", ceid: "KR:ko" }).toString();
  const html = await boundedRead(url.href, ports);
  if (html === null) return null;
  const signatures: { readonly signature: string; readonly timestamp: number }[] = [];
  await new HTMLRewriter().on("[data-n-a-sg][data-n-a-ts]", { element(element) {
    const signature = element.getAttribute("data-n-a-sg")!, timestamp = Number(element.getAttribute("data-n-a-ts"));
    if (/^[A-Za-z0-9_-]{1,256}$/u.test(signature) && Number.isSafeInteger(timestamp) && timestamp > 0)
      signatures.push({ signature, timestamp });
  } }).transform(new Response(html)).text();
  if (signatures.length !== 1) return null;
  const { signature, timestamp } = signatures[0]!;
  const query = ["garturlreq", [["ko", "KR", ["X", "X"], null, null, 1, 1, "KR:ko", null, 1, null, null, null, null, null, 0, 1],
    "ko", "KR", 1, [1, 1, 1], 1, 1, null, 0, 0, null, 0], id, timestamp, signature];
  const body = new URLSearchParams({ "f.req": JSON.stringify([[["Fbv4je", JSON.stringify(query), null, "generic"]]]) }).toString();
  const response = await boundedRead("https://news.google.com/_/DotsSplashUi/data/batchexecute?rpcids=Fbv4je", ports, { body });
  if (response === null) return null;
  const resolved: string[] = [];
  for (const line of response.split("\n")) {
    let frames: unknown;
    try { frames = JSON.parse(line); } catch { continue; }
    if (!Array.isArray(frames)) continue;
    for (const frame of frames) {
      if (!Array.isArray(frame) || frame[0] !== "wrb.fr" || frame[1] !== "Fbv4je" || typeof frame[2] !== "string") continue;
      let result: unknown;
      try { result = JSON.parse(frame[2]); } catch { continue; }
      if (Array.isArray(result) && result[0] === "garturlres" && typeof result[1] === "string" &&
        publisherUrl(result[1]) && new URL(result[1]).hostname !== "news.google.com") resolved.push(result[1]);
    }
  }
  return resolved.length === 1 ? { ...article, url: resolved[0]! } : null;
}
export function communityNewsUrl(query: string): string {
  const url = new URL("https://news.google.com/rss/search");
  url.search = new URLSearchParams({ q: `${query} when:2d`, hl: "ko", gl: "KR", ceid: "KR:ko" }).toString();
  return url.href;
}
const list = (value: unknown): readonly unknown[] => value === undefined ? [] : Array.isArray(value) ? value : [value];
/** RSS descriptions contain headline links, not article bodies. Never treat them as substantive facts. */
export function parseCommunityNews(xml: string, now: number, limit = 3): readonly TrendNews[] {
  if (Buffer.byteLength(xml) > LIMIT || /<!DOCTYPE|<!ENTITY/iu.test(xml)) return [];
  let parsed: unknown;
  try { parsed = Bun.XML.parse(xml); } catch { return []; }
  const rss = object(parsed) ? parsed.rss : null, channel = object(rss) ? rss.channel : null;
  if (!object(rss) || rss["@version"] !== "2.0" || !object(channel)) return [];
  const items = list(channel.item);
  if (items.length > 100) return [];
  const news: TrendNews[] = [], seen = new Set<string>();
  for (const item of items) {
    if (!object(item) || typeof item.title !== "string" || typeof item.link !== "string" ||
      typeof item.pubDate !== "string" || !object(item.source) || typeof item.source["#text"] !== "string") continue;
    const published = Date.parse(item.pubDate), source = text(item.source["#text"]), title = text(item.title);
    if (!Number.isFinite(published) || now - published > 48 * 3_600_000 || published > now + 600_000 ||
      !publisherUrl(item.link) || seen.has(item.link) || source.length > 60 || !source || title.length > 500 || !title) continue;
    seen.add(item.link);
    news.push({ title: title.replace(new RegExp(` - ${source.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")}$`, "u"), ""),
      snippet: "", source, url: item.link });
  }
  return news.slice(0, limit);
}

/** One GET per listing and six news searches at most. Each of three article links gets at most two Google resolution reads.
 * No retries, cookies, individual community posts or third-party decoding services. */
export async function fetchCommunityTopics(ports: TrendsPorts): Promise<readonly TrendTopic[]> {
  const signals = (await Promise.all(COMMUNITY_SITES.map(async site => {
    const html = await boundedRead(site.url, ports, { encoding: site.id === "ppomppu" ? "euc-kr" : "utf-8" });
    return html === null ? [] : parseCommunityListing(site.id, html);
  }))).flat().sort((a, b) => b.demand - a.demand || a.site.localeCompare(b.site));
  const selected = new Map<string, CommunitySignal>();
  for (const signal of signals) {
    const key = trendTopicKey(signal.query), previous = selected.get(key);
    if (!previous || signal.demand > previous.demand) selected.set(key, signal);
  }
  return Promise.all([...selected.values()].slice(0, MAX_SIGNALS).map(async signal => {
    const xml = await boundedRead(communityNewsUrl(signal.query), ports);
    const articles = xml === null ? [] : parseCommunityNews(xml, ports.now());
    const resolved = await Promise.all(articles.map(article => resolveCommunityArticle(article, ports)));
    return { key: trendTopicKey(signal.query), title: signal.query, traffic: signal.demand,
      publishedAt: new Date(ports.now()).toISOString(), source: `community:${signal.site}` as const,
      relatedQueries: [signal.query.split(" ").slice(0, 2).join(" ")],
      news: resolved.filter((article): article is TrendNews => article !== null) };
  }));
}

/** The owner's named topic: the same news search and publisher resolution as a community query, treated as a Google Trends keyword. */
export async function fetchRequestedTopic(text: string, ports: TrendsPorts): Promise<TrendTopic> {
  const xml = await boundedRead(communityNewsUrl(text), ports);
  const articles = xml === null ? [] : parseCommunityNews(xml, ports.now(), OWNER_TOPIC_ARTICLE_READS);
  const resolved = await Promise.all(articles.map(article => resolveCommunityArticle(article, ports)));
  return { key: trendTopicKey(text), title: text, traffic: 0, publishedAt: new Date(ports.now()).toISOString(), source: "owner_request",
    news: resolved.filter((article): article is TrendNews => article !== null) };
}

/** Owner 2026-11-19 "뉴스 구글뉴스 rss": Korean top stories, a topic source next to Google Trends and community rankings. */
export const GOOGLE_NEWS_KR_URL = "https://news.google.com/rss?hl=ko&gl=KR&ceid=KR:ko";
/** Each story keeps its own article plus the related coverage Google clusters under it, at most this many in total. */
const NEWS_ARTICLES_PER_STORY = 3;
/** Top stories carry headlines and related-article links only; publisher pages remain the sole fact source.
 * Feed position is normalized like a community rank (20K ceiling) so stories rank against Google Trends traffic. */
export async function parseNewsTopStories(xml: string, now: number): Promise<readonly TrendTopic[]> {
  if (Buffer.byteLength(xml) > LIMIT || /<!DOCTYPE|<!ENTITY/iu.test(xml)) return [];
  let parsed: unknown;
  try { parsed = Bun.XML.parse(xml); } catch { return []; }
  const rss = object(parsed) ? parsed.rss : null, channel = object(rss) ? rss.channel : null;
  if (!object(rss) || rss["@version"] !== "2.0" || !object(channel)) return [];
  const items = list(channel.item);
  if (items.length > 100) return [];
  const topics: TrendTopic[] = [], keys = new Set<string>();
  for (const item of items) {
    if (!object(item) || typeof item.title !== "string" || typeof item.link !== "string" ||
      typeof item.pubDate !== "string" || !object(item.source) || typeof item.source["#text"] !== "string") continue;
    const published = Date.parse(item.pubDate), source = text(item.source["#text"]);
    const headline = text(item.title).replace(new RegExp(` - ${source.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")}$`, "u"), "");
    const key = trendTopicKey(headline);
    if (!Number.isFinite(published) || now - published > 48 * 3_600_000 || published > now + 600_000 || !source ||
      source.length > 60 || !headline || headline.length > 120 || keys.has(key) || !publisherUrl(item.link) ||
      PHOTO_EVIDENCE_PATTERNS.title.test(headline)) continue;
    const news: TrendNews[] = [{ title: headline, snippet: "", source, url: item.link }];
    if (typeof item.description === "string" && Buffer.byteLength(item.description) <= 65_536) {
      const related: { href: string; title: string; source: string }[] = [];
      // Text handlers only see text inside their own element: the anchor is the headline, the font is the publisher.
      await new HTMLRewriter().on("li", { element() { related.push({ href: "", title: "", source: "" }); } })
        .on("li a[href]", { element(element) { related.at(-1)!.href = text(element.getAttribute("href")!); },
          text(chunk) { const row = related.at(-1)!; if (row.title.length < 1000) row.title += chunk.text; } })
        .on("li font", { text(chunk) { const row = related.at(-1)!; if (row.source.length < 200) row.source += chunk.text; } })
        .transform(new Response(item.description)).text();
      for (const row of related) {
        const title = text(row.title), publisher = text(row.source);
        if (news.length >= NEWS_ARTICLES_PER_STORY) break;
        if (!title || title.length > 500 || !publisher || publisher.length > 60 || !publisherUrl(row.href) ||
          news.some(article => article.url === row.href)) continue;
        news.push({ title, snippet: "", source: publisher, url: row.href });
      }
    }
    keys.add(key);
    topics.push({ key, title: headline, traffic: Math.round(20_000 / (1 + topics.length / 5)),
      publishedAt: new Date(published).toISOString(), source: "google_news", news });
  }
  return topics;
}
/** Keep politics to a cap when picking Google News stories, backfilling from excess politics only if needed. */
export function selectNewsStories(stories: readonly TrendTopic[], limit = MAX_SIGNALS, maxPolitics = 2): readonly TrendTopic[] {
  const picked: TrendTopic[] = [], deferred: TrendTopic[] = [];
  let politics = 0;
  for (const story of stories) {
    if (picked.length >= limit) break;
    if (classifyTrend(story).category === "politics") {
      if (politics < maxPolitics) { picked.push(story); politics++; }
      else deferred.push(story);
    } else picked.push(story);
  }
  return picked.length < limit ? [...picked, ...deferred.slice(0, limit - picked.length)] : picked;
}
/** One bounded feed read; up to six balanced stories each resolve at most three Google links with two public reads apiece. */
export async function fetchNewsTopics(ports: TrendsPorts): Promise<readonly TrendTopic[]> {
  const xml = await boundedRead(GOOGLE_NEWS_KR_URL, ports);
  const stories = xml === null ? [] : selectNewsStories(await parseNewsTopStories(xml, ports.now()));
  return Promise.all(stories.map(async story => ({ ...story,
    news: (await Promise.all(story.news.map(article => resolveCommunityArticle(article, ports))))
      .filter((article): article is TrendNews => article !== null) })));
}

/** Identical query keys share one demand signal and publisher article set; the stronger demand keeps its provenance. */
export function mergeCardTopics(...sources: readonly (readonly TrendTopic[])[]): readonly TrendTopic[] {
  const merged = new Map<string, TrendTopic>();
  for (const topic of sources.flat()) {
    const previous = merged.get(topic.key);
    if (!previous) { merged.set(topic.key, topic); continue; }
    const winner = topic.traffic > previous.traffic ? topic : previous;
    const news = new Map([...previous.news, ...topic.news].map(article => [article.url, article]));
    merged.set(topic.key, { ...winner, news: [...news.values()] });
  }
  return [...merged.values()];
}
