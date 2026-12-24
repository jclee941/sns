import { isIP } from "node:net";
import { BodySizeLimitError, readBoundedBytes } from "../integrations/http-utils";
import { pinnedHttpsGet } from "../integrations/safe-http";
import type { TrendNews } from "./card-news-trends";
import { photoEvidence } from "./card-news-trends";

export interface ArticlePorts {
  /** Kept explicit: Bun 1.4.2's Request.credentials getter does not preserve the constructor's omit setting. */
  readonly fetch: (request: Request, options: { readonly credentials: "omit" }) => Promise<Response>;
}
export type ArticleResult = { readonly status: "ok"; readonly news: TrendNews } |
  { readonly status: "unavailable"; readonly reason: "article_unsafe_url" | "article_fetch_failed" | "article_too_large" | "article_metadata_missing" };
const LIMIT = 1_048_576;
const ENTITIES: Readonly<Record<string, string>> = {
  amp: "&", quot: '"', apos: "'", lt: "<", gt: ">", nbsp: " ", ndash: "–", mdash: "—", hellip: "…",
  lsquo: "‘", rsquo: "’", ldquo: "“", rdquo: "”", copy: "©", reg: "®", trade: "™", middot: "·",
};
/** HTMLRewriter returns raw attribute entities; decode once, never reinterpret the result as executable HTML. */
function metadataText(value: string, max: number): string | null {
  if (value.length > max * 12) return null;
  let valid = true;
  const decoded = value.replace(/&([^;\s&]{1,32});/gu, (_whole, entity: string) => {
    if (Object.hasOwn(ENTITIES, entity)) return ENTITIES[entity]!;
    if (/^#(?:x[0-9a-f]+|[0-9]+)$/iu.test(entity)) {
      const code = /^#x/iu.test(entity) ? Number.parseInt(entity.slice(2), 16) : Number(entity.slice(1));
      if (Number.isSafeInteger(code) && code > 0 && code <= 0x10ffff && !(code >= 0xd800 && code <= 0xdfff))
        return String.fromCodePoint(code);
    }
    valid = false; return "";
  });
  return valid ? decoded.replace(/<\/?[a-z][^>]{0,1024}>/giu, " ").normalize("NFKC").replace(/\s+/gu, " ").trim() : null;
}
export function safeArticleUrl(raw: string): boolean {
  try {
    const url = new URL(raw), host = url.hostname.toLowerCase();
    return raw.length <= 2048 && url.protocol === "https:" && !url.username && !url.password && !url.port &&
      isIP(host.replace(/^\[|\]$/gu, "")) === 0 && host.includes(".") && !host.endsWith(".") &&
      !/(?:^|\.)(?:localhost|local|internal|lan|home)$/u.test(host) && /^[a-z0-9.-]+$/u.test(host);
  } catch { return false; }
}

/** Mirrors the existing media downloader: resolve once, refuse non-public IPv4, pin DNS and retain hostname TLS verification.
 * No ambient proxy/cookies or automatic redirect handling enters this public article-only connection. */
export const publicArticlePorts: ArticlePorts = { fetch: async input => {
  const target = new URL(input.url);
  if (!safeArticleUrl(target.href)) throw new Error("article_unsafe_url");
  return pinnedHttpsGet(target, {
    headers: {
      Accept: input.headers.get("accept") ?? "text/html",
      "User-Agent": input.headers.get("user-agent") ?? "SNS-CardNews/1.0",
    },
    signal: input.signal,
    keepLocationHeader: true,
    cancelError: "article_cancelled",
    unsafeAddressError: "article_unsafe_address",
    bodyTypeError: "article_body_type",
  });
} };

/** Parse inert publisher text. Prefer a schema article body, then an explicit article/main element.
 * Descriptions are useful only when they actually contain enough explanatory text for the caller. */
async function extractArticle(html: string): Promise<{ title?: string; description?: string; body: string; image?: string } | null> {
  const titles: string[] = [], descriptions: string[] = [], ordinary: string[] = [], scripts: string[] = [], images: string[] = [];
  let script = "";
  await new HTMLRewriter().on("meta", { element(element) {
    const property = element.getAttribute("property")?.toLowerCase(), name = element.getAttribute("name")?.toLowerCase();
    const content = element.getAttribute("content");
    if (content === null) return;
    if (property === "og:title") titles.push(content);
    if (property === "og:description") descriptions.push(content);
    if (property === "og:image") images.push(content);
    if (name === "description") ordinary.push(content);
  } }).on('script[type="application/ld+json"]', {
    element(element) { script = ""; element.onEndTag(() => { scripts.push(script); }); },
    text(chunk) { script += chunk.text; },
  }).transform(new Response(html)).text();
  if (titles.length > 1 || descriptions.length > 1 || ordinary.length > 1 || scripts.length > 16) return null;
  const title = titles[0] === undefined ? undefined : metadataText(titles[0], 500);
  const description = metadataText(descriptions[0] ?? ordinary[0] ?? "", 4000);
  if (title === null || description === null || (title?.length ?? 0) > 500 || description.length > 4000) return null;
  // Exactly one lead image or none: an ambiguous page contributes no scene description.
  const image = images.length === 1 ? metadataText(images[0]!, 2048) ?? undefined : undefined;
  const bodies: string[] = [];
  for (const raw of scripts) {
    if (raw.length > 65_536) continue;
    let value: unknown;
    try { value = JSON.parse(raw); } catch { continue; }
    let nodes = 0;
    const visit = (item: unknown, depth: number): void => {
      if (++nodes > 256 || depth > 8 || item === null || typeof item !== "object") return;
      if (Array.isArray(item)) { for (const entry of item) visit(entry, depth + 1); return; }
      const row = item as Record<string, unknown>, types = Array.isArray(row["@type"]) ? row["@type"] : [row["@type"]];
      if (types.some(type => typeof type === "string" && /^(?:NewsArticle|Article|ReportageNewsArticle|AnalysisNewsArticle)$/u.test(type)) &&
        typeof row.articleBody === "string") bodies.push(row.articleBody);
      for (const entry of Object.values(row)) if (entry !== row.articleBody) visit(entry, depth + 1);
    };
    visit(value, 0);
  }
  // Strip non-article surfaces before text callbacks, so navigation/scripts cannot become grounding evidence.
  const clean = await new HTMLRewriter().on("script,style,nav,aside,footer,header,form,noscript,template,[hidden],[aria-hidden=true]",
    { element(element) { element.remove(); } }).transform(new Response(html)).text();
  for (const selector of ['[itemprop="articleBody"]', "article", "main"]) {
    const parts: string[] = [];
    let depth = 0, text = "";
    await new HTMLRewriter().on(selector, {
      element(element) {
        if (depth++ === 0) text = "";
        element.onEndTag(() => { if (--depth === 0) parts.push(text); });
      },
      text(chunk) { if (depth > 0) text += chunk.text; },
    }).on("p,div,br,li,h1,h2,h3", { element(element) {
      if (depth > 0) text += " ";
      // Void and self-closing elements (br) have no end tag; registering one throws.
      if (element.canHaveContent && !element.selfClosing) element.onEndTag(() => { if (depth > 0) text += " "; });
    } }).transform(new Response(clean)).text();
    bodies.push(...parts);
  }
  bodies.push(description);
  for (const raw of bodies) {
    const body = metadataText(raw, 16_000);
    if (body && body.length <= 16_000 && !/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/u.test(body))
      return { ...(title ? { title } : {}), description, body, ...(image ? { image } : {}) };
  }
  return title || description ? { ...(title ? { title } : {}), description, body: "", ...(image ? { image } : {}) } : null;
}

const LEAD_IMAGE_LIMIT = 5_242_880;
/** One public read of an article's og:image for a vision model to describe in words. No redirects; JPEG/PNG/WebP only.
 * The bytes stay in memory for that one description call: never stored and never sent to an image generator. */
export async function fetchLeadImage(url: string, ports: ArticlePorts, signal: AbortSignal):
  Promise<{ readonly mime: string; readonly bytes: Uint8Array } | null> {
  if (!safeArticleUrl(url)) return null;
  try {
    const response = await ports.fetch(new Request(url, { redirect: "manual", credentials: "omit", referrerPolicy: "no-referrer",
      signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]), headers: { accept: "image/jpeg, image/png, image/webp" } }),
      { credentials: "omit" });
    const mime = /^(image\/(?:jpeg|png|webp))(?:;|$)/iu.exec(response.headers.get("content-type") ?? "")?.[1]?.toLowerCase();
    if (response.status !== 200 || response.redirected || mime === undefined || !response.body) { await response.body?.cancel(); return null; }
    const bytes = await readBoundedBytes(response, LEAD_IMAGE_LIMIT);
    if (bytes.byteLength === 0) return null;
    return { mime, bytes };
  } catch { return null; }
}

/** At most one redirect on the same HTTPS origin. No scripts, resources or browser execution. */
export async function articleMetadata(news: TrendNews, ports: ArticlePorts): Promise<ArticleResult> {
  const unavailable = (reason: Extract<ArticleResult, { status: "unavailable" }>["reason"]): ArticleResult => ({ status: "unavailable", reason });
  if (!safeArticleUrl(news.url)) return unavailable("article_unsafe_url");
  if (photoEvidence(news)) return unavailable("article_metadata_missing");
  const signal = AbortSignal.timeout(10_000);
  try {
    let current = news.url;
    let response = await ports.fetch(new Request(current, { redirect: "manual", credentials: "omit", referrerPolicy: "no-referrer",
      signal, headers: { accept: "text/html" } }), { credentials: "omit" });
    if ([301, 302, 303, 307, 308].includes(response.status)) {
      const location = response.headers.get("location");
      await response.body?.cancel();
      if (!location) return unavailable("article_fetch_failed");
      const next = new URL(location, current);
      if (!safeArticleUrl(next.href) || next.origin !== new URL(news.url).origin || next.href === current)
        return unavailable("article_unsafe_url");
      current = next.href;
      response = await ports.fetch(new Request(current, { redirect: "manual", credentials: "omit", referrerPolicy: "no-referrer",
        signal, headers: { accept: "text/html" } }), { credentials: "omit" });
    }
    if (response.status !== 200 || response.redirected || response.url && response.url !== current ||
      !/^text\/html(?:;|$)/iu.test(response.headers.get("content-type") ?? "") || !response.body) {
      await response.body?.cancel();
      return unavailable("article_fetch_failed");
    }
    let bytes: Uint8Array;
    try {
      bytes = await readBoundedBytes(response, LIMIT, { signal });
    } catch (error) {
      if (error instanceof BodySizeLimitError) return unavailable("article_too_large");
      throw error;
    }
    const html = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    const extracted = await extractArticle(html);
    if (extracted === null)
      return unavailable("article_metadata_missing");
    const lead = extracted.image === undefined ? null : (() => {
      try { return new URL(extracted.image!, current).href; } catch { return null; }
    })();
    const enriched = { ...news, title: extracted.title ?? news.title, snippet: extracted.description ?? "",
      articleText: extracted.body, url: current, ...(lead !== null && safeArticleUrl(lead) ? { leadImage: lead } : {}) };
    return photoEvidence(enriched) ? unavailable("article_metadata_missing") : { status: "ok", news: enriched };
  } catch { return unavailable("article_fetch_failed"); }
}
