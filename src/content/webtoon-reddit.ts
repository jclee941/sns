import { mkdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { randomInt } from "node:crypto";
import { writeFileAtomic } from "../config/atomic-file";
import { acquireFileLock } from "../config/file-lock";
import { kstDay } from "../config/kst";
import { isRecord as object } from "../config/record";
import { publicArticlePorts } from "./card-news-article";
import type { ArticlePorts } from "./card-news-article";
import { boundedPublicText } from "./card-news-community";
import { WEBTOON_REDDIT_ID, WEBTOON_REDDIT_MAX_SOURCES } from "./webtoon-policy";

const SUBREDDITS = ["talesfromthejob", "MaliciousCompliance", "work", "antiwork"] as const;
const MAX_ITEMS = 20;
const FILTERED = /\b(?:nsfw|stickied|pinned(?: post)?|megathread)\b|\[(?:removed|deleted)\]/iu;
type Item = { readonly id: string; readonly title: string; readonly excerpt: string };
type FetchResult = readonly Item[] | "blocked" | "unreachable";
const text = (value: unknown) => typeof value === "string" ? value : object(value) && typeof value["#text"] === "string" ? value["#text"] : "";
const list = (value: unknown): readonly unknown[] => Array.isArray(value) ? value : value === undefined ? [] : [value];
const clip = (value: string, length: number) => [...value.replace(/https?:\/\/\S+|(?:^|\s)\/?u\/[\w-]+/giu, " ")
  .replace(/[\s\p{Cc}\p{Cf}]+/gu, " ").trim()].slice(0, length).join("");

async function excerpt(html: string): Promise<string> {
  const parts: string[] = [];
  const clean = await new HTMLRewriter().on("script, style, .md a", { element(el) { el.remove(); } })
    .transform(new Response(html)).text();
  await new HTMLRewriter().on(".md", { text(chunk) { parts.push(chunk.text); } }).transform(new Response(clean)).text();
  return clip(parts.join(" "), 400);
}

/** Atom is preferred on the node. Some listings return JSON; both paths discard flagged items before selecting. */
export async function parseRedditTop(payload: string): Promise<readonly Item[]> {
  if (/<!DOCTYPE|<!ENTITY/iu.test(payload) || Buffer.byteLength(payload) > 1_048_576) return [];
  let parsed: unknown;
  const json = payload.trimStart().startsWith("{");
  try { parsed = json ? JSON.parse(payload) : Bun.XML.parse(payload); }
  catch (error) { if (error instanceof Error) return []; throw error; }
  if (!object(parsed)) return [];
  const root = json ? parsed["data"] : parsed["feed"];
  if (!object(root) || !json && root["@xmlns"] !== "http://www.w3.org/2005/Atom") return [];
  const items: Item[] = [];
  for (const entry of list(root[json ? "children" : "entry"])) {
    if (!object(entry)) continue;
    const row = json ? entry["data"] : entry;
    if (!object(row) || row["over_18"] === true || row["stickied"] === true || row["pinned"] === true ||
      row["removed_by_category"] != null || [row["over_18"], row["stickied"], row["pinned"]].some(flag => /^(?:true|1)$/iu.test(text(flag)))) continue;
    const id = text(row[json ? "name" : "id"]), title = clip(text(row["title"]), 250);
    const raw = text(row[json ? "selftext" : "content"]);
    if (!WEBTOON_REDDIT_ID.test(id) || !title || FILTERED.test(title) || FILTERED.test(raw) ||
      list(row["category"]).some(category => object(category) && FILTERED.test(text(category["@term"])))) continue;
    items.push({ id, title, excerpt: json ? clip(raw.replace(/<[^>]*>/gu, " "), 400) : await excerpt(raw) });
    if (items.length === 5) break;
  }
  return items;
}

async function fetchTop(sub: typeof SUBREDDITS[number], ports: ArticlePorts): Promise<FetchResult> {
  const signal = AbortSignal.timeout(8_000);
  try {
    const response = await ports.fetch(new Request(`https://www.reddit.com/r/${sub}/top/.rss?t=week&limit=12`, {
      redirect: "error", credentials: "omit", signal,
      headers: { "user-agent": "sns-webtoon/1.0 (weekly workplace inspiration)", accept: "application/atom+xml, application/json" },
    }), { credentials: "omit" });
    const payload = await boundedPublicText(response, signal);
    if (response.status === 403 || response.status === 429) return "blocked";
    if (!response.ok || payload === null) return "unreachable";
    return await parseRedditTop(payload);
  } catch (error) { if (error instanceof Error) return "unreachable"; throw error; }
}

function cacheItem(value: unknown): value is Item {
  return object(value) && typeof value["id"] === "string" && WEBTOON_REDDIT_ID.test(value["id"]) &&
    typeof value["title"] === "string" && value["title"].length > 0 && [...value["title"]].length <= 250 &&
    typeof value["excerpt"] === "string" && [...value["excerpt"]].length <= 400;
}

export async function redditInspiration(config: { readonly dataDir: string; readonly now: number }, ports: ArticlePorts = publicArticlePorts):
  Promise<readonly Item[]> {
  const { dataDir, now } = config, day = kstDay(now), path = join(dataDir, "webtoon-reddit.json");
  let items: readonly Item[];
  try {
    await mkdir(dataDir, { recursive: true });
    await using lock = await acquireFileLock(`${path}.lock`, { wait: false });
    if (lock === null) return [];
    let stored: unknown;
    try { stored = JSON.parse(await readFile(path, "utf8")); }
    catch (error) {
      if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
    }
    if (object(stored) && stored["day"] === day && Array.isArray(stored["items"]) &&
      stored["items"].length <= MAX_ITEMS && stored["items"].every(cacheItem)) {
      items = stored["items"];
    } else {
      // Reserve the date before reading Reddit: process exits and failed requests never retry it.
      await writeFileAtomic(path, JSON.stringify({ day, items: [] }), { sync: "file+dir" });
      const feeds = await Promise.all(SUBREDDITS.map(sub => fetchTop(sub, ports)));
      items = [...new Map(feeds.flatMap(result => typeof result === "string" ? [] : result)
        .map(item => [item.id, item] as const)).values()].slice(0, MAX_ITEMS);
      if (items.length > 0) await writeFileAtomic(path, JSON.stringify({ day, items }), { sync: "file+dir" });
      else console.info(JSON.stringify({ event: "webtoon_reddit_fallback", reason: feeds.includes("blocked") ? "blocked"
        : feeds.every(result => result === "unreachable") ? "unreachable" : "empty" }));
    }
  } catch (error) {
    if (!(error instanceof Error)) throw error;
    console.info(JSON.stringify({ event: "webtoon_reddit_fallback", reason: "cache_unavailable" }));
    return [];
  }
  const shuffled = [...items];
  for (let i = shuffled.length - 1; i > 0; i--) {
    const j = randomInt(i + 1), a = shuffled[i], b = shuffled[j];
    if (a === undefined || b === undefined) continue;
    shuffled[i] = b; shuffled[j] = a;
  }
  return shuffled.slice(0, WEBTOON_REDDIT_MAX_SOURCES);
}
