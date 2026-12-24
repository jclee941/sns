import { expect, spyOn, test } from "bun:test";
import { join } from "node:path";
import { CARD_PUBLIC_DATA_SHORTEN_ROUNDS, generateCardNews } from "../../../src/content/card-news";
import type { CardGenerationPorts } from "../../../src/content/card-news";
import { CARD_CANDIDATE_TICK_MS, cardPublicationDay } from "../../../src/content/card-news-policy";
import type { PublicDataCardSubject } from "../../../src/content/card-news-public-data";
import type { NormalDraft } from "../../../src/content/normal-posts";
import { generateCandidate } from "../../../src/review/review-generate";
import { runReview } from "../../../src/review/review-cli";
import { ACCOUNT, graphWorld } from "../approved-graph/fixture";
import { createTempDir, removeTempDir } from "../shared/temp-dir";
import { BACKGROUND, FONT, cardClock, cpaImageResponse } from "./fixture";
import { ARTICLE_PORTS, CULTURE_ITEM, NEWS_NOW, NEWS_SELECTION, rss } from "./trends-fixture";

const DAY = 86_400_000, NOW = NEWS_NOW;
const URL = "https://official.example.test/service/32", SOURCE = "정부24";
const SUBJECT: PublicDataCardSubject = {
  kind: "benefit", key: "public-data:benefit:32", title: "대중교통 지원",
  news: [{ url: URL, title: "대중교통 지원", source: SOURCE, snippet: "" }],
  attribution: `자료: ${SOURCE} · 11월 12일 조회`,
  facts: ["2026년 11월 12일 접수가 시작됐습니다.", "신청 기간은 11월 26일까지입니다.",
    "지원 한도는 30,000원입니다.", "교통비 기준: " + "지정 대상의 대중교통 비용이 포함됩니다. ".repeat(14) + "(이하 생략)",
    "소관 기관은 교통공사입니다."].map((text, index) => ({ id: `f${index}`, text, source: SOURCE, url: URL })),
};
const DATA_COPY = { ...NEWS_SELECTION, topic: SUBJECT.key, category: "society", tone: "neutral",
  caption: { ...NEWS_SELECTION.caption, text: "대중교통 지원 접수가 시작됐어.\n\n어떤 교통비가 포함돼?" } };
const config = { apiKey: "fixture", fontPath: FONT };
type PublicPort = NonNullable<CardGenerationPorts["publicData"]>;

function pipeline(publicData?: PublicPort) {
  const evidence: unknown[] = [], renderOptions: unknown[] = [];
  let articleReads = 0, feedReads = 0, imageRequests = 0, leadReads = 0;
  const ports: CardGenerationPorts = {
    publicData, timing: cardClock(NOW), report: () => {},
    trends: { now: () => NOW, fetch: async () => { feedReads++; return new Response(rss(CULTURE_ITEM)); } },
    articles: { fetch: async (request, options) => { articleReads++; return ARTICLE_PORTS.fetch(request, options); } },
    describeLeadPhoto: async () => { leadReads++; throw new Error("unexpected lead photo"); },
    complete: async (messages, _signal, schema) => {
      const input = JSON.parse(messages[1]!.content as string);
      evidence.push({ input, schema });
      return input.topic === SUBJECT.key ? DATA_COPY : NEWS_SELECTION;
    },
    judgeBackground: async () => ({ relevant: true }),
    photo: { apiKey: "fixture", now: () => new Date(NOW), readFile: async () => BACKGROUND,
      fetch: async () => cpaImageResponse(imageRequests++) },
    render: async (_copy, bytes, _font, options) => {
      renderOptions.push(options);
      return bytes.flatMap(image => image === null ? [] : [image]);
    },
  };
  return { ports, evidence, renderOptions, reads: () => [feedReads, articleReads, leadReads], images: () => imageRequests };
}

function savedFixture(id: string, at: number, kind: "news" | "data" = "data", status: NormalDraft["status"] = "draft"): NormalDraft {
  const createdAt = new Date(at).toISOString();
  const key = kind === "data" ? `public-data:benefit:${id}` : `trend:${id}`;
  return { id, createdAt, kind: "normal", persona: "eunji", normalTheme: "card-news", main: `${id}\n무엇이 달라졌어?`, topic: key,
    reply: "", links: [], images: [], status, ...(status === "published" ? { publishedAt: createdAt } : {}),
    cardCandidate: { day: cardPublicationDay(at), number: 1, total: 5, tick: Math.floor(at / CARD_CANDIDATE_TICK_MS),
      articles: [{ url: `https://official.example.test/${id}`, title: id }], category: "society", hard: false,
      ...(kind === "data" ? { data: { kind: "benefit", key } } : {}) } };
}

test("official facts reach strict copy unmodified, and the draft keeps official articles and data identity", async () => {
  const w = await graphWorld(), used: unknown[] = [];
  const p = pipeline(async (kind, input) => {
    used.push({ kind, now: input.now, keys: [...input.used].sort() });
    return { ok: true, subject: SUBJECT };
  });
  expect(await w.store.lock()).toBe(true);
  try {
    await w.store.save(savedFixture("at-boundary", NOW - 56 * DAY));
    await w.store.save(savedFixture("outside", NOW - 56 * DAY - 1));
    await w.store.save(savedFixture("published", NOW - DAY, "data", "published"));
    await w.store.save(savedFixture("ordinary", NOW - 2 * DAY, "news"));
  } finally { await w.store.unlock(); }
  let sequence = 100;
  const result = await generateCandidate({ persona: "eunji", account: ACCOUNT, store: w.store, dataDir: w.dataDir,
    now: () => new Date(NOW), attemptId: () => "public-data-test",
    telegram: { token: "123456:abcdefghijklmnopqrstuvwxyz", expectedBotUsername: "synthetic_bot", chatId: "-123", threadId: 42 },
    transport: { timeoutMs: 1000, fetch: async (url, init) => {
      if (url.endsWith("/getMe")) return Response.json({ ok: true, result: { is_bot: true, username: "synthetic_bot" } });
      if (url.endsWith("/getChat")) return Response.json({ ok: true, result: { id: -123, type: "supergroup", is_forum: true } });
      const message = () => ({ message_id: ++sequence, chat: { id: -123 }, message_thread_id: 42,
        media_group_id: "data-album", photo: [{ file_id: "photo" }] });
      if (url.endsWith("/sendMediaGroup") && init.body instanceof FormData)
        return Response.json({ ok: true, result: Array.from({ length: 5 }, message) });
      if (url.endsWith("/sendMessage")) return Response.json({ ok: true, result: message() });
      throw new Error("unexpected preview route");
    } },
  }, { kind: "card-news", backlog: 1, dataKind: "benefit", generate: (previous, used) =>
    generateCardNews({ ...config, requestedData: "benefit", publicDataUsed: used }, previous, p.ports) });
  expect(result.status).toBe("offered");
  expect(used).toEqual([{ kind: "benefit", now: NOW, keys: ["https://official.example.test/at-boundary",
    "https://official.example.test/published", "public-data:benefit:at-boundary", "public-data:benefit:published"] }]);
  expect(p.evidence).toHaveLength(1);
  expect(p.evidence[0]).toMatchObject({ input: { topic: SUBJECT.key, category: "society", tone: "neutral",
    facts: SUBJECT.facts, attribution: SUBJECT.attribution, recentClosings: ["무엇이 달라졌어?"] } });
  expect(p.renderOptions).toMatchObject([{ attribution: SUBJECT.attribution }]);
  expect(p.reads()).toEqual([0, 0, 0]);
  expect(p.images()).toBe(5);
  const saved = (await w.store.read()).drafts.find(draft => draft.topic === SUBJECT.key);
  expect(saved?.cardCandidate).toMatchObject({ data: { kind: SUBJECT.kind, key: SUBJECT.key }, category: "society",
    articles: SUBJECT.news.map(({ title, url }) => ({ title, url })) });
});

function publicDataLogs() {
  const logs: unknown[] = [];
  const spy = spyOn(console, "error").mockImplementation((line: unknown) => {
    if (typeof line === "string" && line.includes("card_public_data_")) logs.push(JSON.parse(line));
  });
  return { logs, restore: () => spy.mockRestore() };
}

const missingCases: readonly (readonly [string, PublicPort | undefined, string | undefined])[] = [
  ["missing port", undefined, "port_missing"],
  ["portal reason", async () => ({ ok: false, reason: "rate_limited" }), "rate_limited"],
  ["no subject", async () => ({ ok: false, reason: "no_subject" }), "no_subject"],
  ["throwing port", async () => { throw new Error("not a loggable message"); }, "unavailable"],
  ["short evidence", async () => ({ ok: true, subject: { ...SUBJECT, facts: SUBJECT.facts.slice(0, 4) } }), "no_subject"],
  ["untyped reason", async () => { throw "not a loggable value"; }, "unavailable"],
  ["no data kind", async () => { throw new Error("must not call this port"); }, undefined],
];
test.each(missingCases)("%s takes the normal news flow", async (_name, port, reason) => {
  const { logs, restore } = publicDataLogs();
  let calls = 0;
  const p = pipeline(port === undefined ? undefined : (...args) => { calls++; return port(...args); });
  try {
    const card = await generateCardNews({ ...config, ...(reason === undefined ? {} : { requestedData: "benefit" }) }, [], p.ports);
    expect(card.copy.topic).toBe(NEWS_SELECTION.topic);
    expect(card.data).toBeUndefined();
    expect(p.renderOptions[0]).not.toHaveProperty("attribution");
    expect(p.reads()).toEqual([1, 3, 0]);
    expect(calls).toBe(reason === undefined || port === undefined ? 0 : 1);
    expect(logs).toEqual(reason === undefined ? [] : [{ event: "card_public_data_unavailable", kind: "benefit", reason }]);
  } finally { restore(); }
});

const SELECTED = { event: "card_public_data_selected", kind: "benefit", key: SUBJECT.key, facts: SUBJECT.facts.length };
const available: PublicPort = async () => ({ ok: true, subject: SUBJECT });

test.each([
  ["a copy that still prints the shortening mark after one retry",
    { ...DATA_COPY, takeaway: { ...DATA_COPY.takeaway, text: "조건은 원문 참고 (이하 생략)" } }, 2],
  ["a model that finds the official facts too thin", { skip: "insufficient_facts" }, 1],
] as const)("%s gives way to the news card", async (_name, answer, attempts) => {
  const { logs, restore } = publicDataLogs(), p = pipeline(available);
  let dataCopies = 0;
  try {
    const card = await generateCardNews({ ...config, requestedData: "benefit" }, [], { ...p.ports,
      complete: async (messages, signal, schema) => {
        if (JSON.parse(messages[1]!.content as string).topic !== SUBJECT.key) return p.ports.complete!(messages, signal, schema);
        dataCopies++;
        return answer;
      } });
    expect(card.copy.topic).toBe(NEWS_SELECTION.topic);
    expect(card.data).toBeUndefined();
    expect(dataCopies).toBe(attempts);
    expect(p.renderOptions[0]).not.toHaveProperty("attribution");
    expect(p.reads()).toEqual([1, 3, 0]);
    expect(logs).toEqual([SELECTED, { event: "card_public_data_unavailable", kind: "benefit", reason: "copy_rejected" }]);
  } finally { restore(); }
});

test("a data card that fits only by losing words gives way to the news card instead of being trimmed", async () => {
  const { logs, restore } = publicDataLogs(), p = pipeline(available);
  const measured: string[] = [];
  try {
    const card = await generateCardNews({ ...config, requestedData: "benefit" }, [], { ...p.ports,
      layout: async copy => {
        measured.push(copy.topic);
        return copy.topic === SUBJECT.key ? [{ index: copy.slides.length - 1, field: "cta", measures: "overflow" }] : [];
      } });
    expect(card.copy.topic).toBe(NEWS_SELECTION.topic);
    expect(card.data).toBeUndefined();
    // One measurement of the first copy and one after each shortening round; no word was dropped to measure again.
    expect(measured).toEqual([...Array<string>(CARD_PUBLIC_DATA_SHORTEN_ROUNDS + 1).fill(SUBJECT.key), NEWS_SELECTION.topic]);
    expect(logs).toEqual([SELECTED,
      { event: "card_public_data_unavailable", kind: "benefit", reason: "layout_overflow", fields: "takeaway.cta" }]);
  } finally { restore(); }
});

test("data sample starts with empty reuse and does not access any review route", async () => {
  const root = await createTempDir("public-data-sample-"), out = join(root, "out");
  const p = pipeline(), seen: unknown[] = [];
  const forbidden = async (): Promise<never> => { throw new Error("unexpected review transport"); };
  try {
    const result = await runReview(["card-news-sample", "--out", out, "--data", "benefit"], {
      dataDir: undefined, ambient: {}, environment: async () => ({ CLIPROXY_API_KEY: "fixture" }),
      telegramEnvironment: forbidden, transport: { timeoutMs: 1, fetch: forbidden },
      content: () => { throw new Error("ordinary content route"); }, now: () => new Date(NOW), attemptId: () => "unused",
      publicData: async (kind, input) => { seen.push([kind, input.now, [...input.used]]); return { ok: true, subject: SUBJECT }; },
      card: (config, previous, injected) => generateCardNews(config, previous, { ...p.ports, publicData: injected?.publicData }),
    });
    expect(result.value).toMatchObject({ status: "sampled", topic: SUBJECT.key });
    expect(seen).toEqual([["benefit", NOW, []]]);
    expect(p.reads()).toEqual([0, 0, 0]);
  } finally { await removeTempDir(root); }
});
