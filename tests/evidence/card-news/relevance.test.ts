import { expect, spyOn, test } from "bun:test";
import { CARD_BACKGROUND_RETRIES, CARD_CHAT_ATTEMPTS, generateCardNews, literalSubjectNoun, parseCardCopy, parseNewsCardCopy } from "../../../src/content/card-news";
import { modelChain } from "../../../src/content/writer";
import type { CardGenerationPorts } from "../../../src/content/card-news";
import { BACKGROUND, COPY, cardClock, cpaImageResponse, syntheticBackground, requestedPrompt } from "./fixture";
import { ARTICLE_PORTS, CULTURE_ITEM, NEWS_NOW, NEWS_SELECTION, TREND, rss } from "./trends-fixture";

const config = { apiKey: "fixture", mode: "tips" as const, fontPath: "/unused" };
function fixture(judge: NonNullable<CardGenerationPorts["judgeBackground"]>) {
  const prompts: string[] = [];
  let rendered = 0;
  const ports: CardGenerationPorts = {
    timing: cardClock(), backgroundProgress() {}, backgroundError() {},
    complete: async () => COPY, judgeBackground: judge,
    render: async copy => { rendered++; return copy.slides.map((_, index) => syntheticBackground(index + 20)); },
    photo: { apiKey: "fixture", now: () => new Date(0), readFile: async () => BACKGROUND,
      fetch: async (_url, init) => {
        prompts.push(requestedPrompt(init.body));
        return cpaImageResponse(prompts.length - 1);
      } },
  };
  return { ports, prompts, rendered: () => rendered };
}
test("a persistent copy routing failure is retried once, then classified without logging the provider body", async () => {
  const run = fixture(async () => { throw new Error("unreachable"); });
  const fetch = spyOn(globalThis, "fetch").mockImplementation(Object.assign(async (input: unknown) =>
    String(input).endsWith("/models") ? new Response(null, { status: 404 })
      : Response.json({ error: { message: "unknown provider for model copy-fixture; sensitive fixture body" } }, { status: 400 }),
    { preconnect: () => undefined }));
  const log = spyOn(console, "error").mockImplementation(() => {});
  try {
    await expect(generateCardNews({ ...config, model: "copy-fixture" }, [], { ...run.ports, complete: undefined }))
      .rejects.toMatchObject({ reason: "card_copy_provider_failed", term: "provider_http_error" });
    // Each card attempt walks the writer's model chain once (2026-11-26), configured model first; the card step passes
    // no fallback override, so the chain is the one modelChain derives from an empty environment.
    // The served-model list is read once per base URL and a 404 keeps the whole chain.
    const chain = modelChain("copy-fixture", {});
    const models = fetch.mock.calls.filter(([input]) => !String(input).endsWith("/models"))
      .map(([, init]) => JSON.parse(String(init?.body)).model);
    expect(models).toEqual(Array.from({ length: CARD_CHAT_ATTEMPTS }, () => chain).flat());
    expect(chain[0]).toBe("copy-fixture");
    expect(log.mock.calls.filter(([line]) => String(line).includes("card_step_error"))).toEqual([1, 2].map(attempt => [JSON.stringify({ event: "card_step_error", step: "copy",
      failure: "provider_http_error", httpStatus: 400, statusClass: "4xx", attempt })]));
    expect(log.mock.calls.some(([line]) => String(line).includes("sensitive fixture body"))).toBe(false);
  } finally { fetch.mockRestore(); log.mockRestore(); }
});
test("configured vision route receives the pixels independently of the copy model", async () => {
  const run = fixture(async () => { throw new Error("unreachable"); });
  const fetch = spyOn(globalThis, "fetch").mockImplementation(Object.assign(async () =>
    Response.json({ error: { message: "sensitive fixture body" } }, { status: 503 }), { preconnect: () => undefined }));
  const log = spyOn(console, "error").mockImplementation(() => {});
  try {
    await expect(generateCardNews({ ...config, model: "copy-fixture", judgeModel: "vision-fixture" }, [],
      { ...run.ports, judgeBackground: undefined })).rejects.toMatchObject({ reason: "background_judge_failed" });
    expect(fetch).toHaveBeenCalledTimes(2);
    const request = JSON.parse(String(fetch.mock.calls[0]?.[1]?.body));
    expect(request.model).toBe("vision-fixture");
    expect(request.messages[0].content).toContain("Reject cartoons, anime, 2D illustrations");
    expect(request.messages[1].content[1]).toMatchObject({ type: "image_url" });
    expect(run.rendered()).toBe(0);
    expect(log.mock.calls).toEqual([1, 2].map(attempt => [JSON.stringify({ event: "card_step_error", step: "background_judge",
      failure: "provider_http_error", httpStatus: 503, statusClass: "5xx", attempt })]));
  } finally { fetch.mockRestore(); log.mockRestore(); }
});
test("all slides including cover and closing retain distinct concrete story subjects", () => {
  const raw = structuredClone(NEWS_SELECTION);
  raw.hook.visualSubject = "상영관 영사실의 새 상영용 필름 릴";
  raw.slides[0]!.visualSubject = "영화제 상영관의 빈 객석과 스크린";
  const copy = parseNewsCardCopy(JSON.stringify(raw), TREND);
  expect(copy.slides.map(slide => slide.visualSubject)).toEqual([
    raw.hook.visualSubject, ...raw.slides.map(slide => slide.visualSubject), raw.takeaway.visualSubject,
  ]);
  expect(new Set(copy.slides.map(slide => slide.visualSubject)).size).toBe(5);
});
test("medical drama copy uses varied filming-set subjects rather than literal incidental props", () => {
  const body = "의학 드라마 촬영 현장 사진이 공개되면서 병원 세트의 모습을 전했다. 제작진은 수술실 세트와 촬영 장비를 함께 소개하며 종영 소식을 알렸다. 병동 복도에서 진행된 촬영 과정은 공개 자료의 다른 사진에도 담겼다.";
  const trend = { ...TREND, key: "trend:닥터X", title: "닥터X", news: TREND.news.map(news => ({ ...news, articleText: body })) };
  const raw = {
    topic: trend.key,
    hook: { ...NEWS_SELECTION.hook, entities: [], phrase: "촬영 현장", subtitle: "병원 세트를 소개해요",
      highlight: "촬영 현장", visualSubject: "수술등 아래 비어 있는 의학 드라마 수술실 세트" },
    caption: { ...NEWS_SELECTION.caption, text: "촬영 현장 사진을 공개했어.\n병원 세트 모습도 담겼어.\n\n병원 세트는 어떻게 봐?" },
    slides: [
      { ...NEWS_SELECTION.slides[0], entities: [], title: "병원 세트", body: "촬영 현장 사진에서 병원 세트의 모습을 전했어요.",
        highlight: "병원 세트", visualSubject: "의학 드라마 병실 세트 앞의 촬영 카메라" },
      { ...NEWS_SELECTION.slides[1], title: "촬영 장비", body: "제작진은 수술실 세트와 촬영 장비를 소개했어요.",
        highlight: "촬영 장비", visualSubject: "의학 드라마 수술복이 걸린 촬영 의상실 옷걸이" },
      { ...NEWS_SELECTION.slides[2], title: "병동 복도", body: "병동 복도에서 진행된 촬영 과정도 사진에 담겼어요.",
        highlight: "병동 복도", visualSubject: "의학 드라마 병동 복도 세트에 놓인 촬영 조명" },
    ],
    takeaway: { ...NEWS_SELECTION.takeaway, text: "촬영 현장을 전했어요", highlight: "촬영 현장",
      cta: "병원 세트는 어떻게 보세요?", visualSubject: "의학 드라마 병동 세트를 비추는 감독용 모니터" },
    background: { factIds: ["f0"], subject: "병원 세트" },
  };
  const copy = parseNewsCardCopy(JSON.stringify(raw), trend);
  expect(copy.slides.map(slide => slide.visualSubject)).toEqual([
    raw.hook.visualSubject, ...raw.slides.map(slide => slide.visualSubject), raw.takeaway.visualSubject,
  ]);
  expect(copy.slides.every(slide => slide.visualSubject!.includes("의학 드라마"))).toBe(true);
});
test("tips copy rejects duplicate visual subjects", () => {
  const tips = { ...COPY, slides: COPY.slides.map((slide, index) =>
    index === 1 ? { ...slide, visualSubject: COPY.slides[0]!.visualSubject } : slide) };
  expect(() => parseCardCopy(JSON.stringify(tips), [])).toThrow("duplicate_visual_subject");
});
test("news copy falls back to the displayed phrase or title for a missing visual subject", () => {
  const { visualSubject: _subject, ...hook } = NEWS_SELECTION.hook;
  const slides = NEWS_SELECTION.slides.map((slide, index) => index === 0 ? { ...slide, visualSubject: " " } : slide);
  const takeaway = { ...NEWS_SELECTION.takeaway, visualSubject: "" };
  const copy = parseNewsCardCopy(JSON.stringify({ ...NEWS_SELECTION, hook, slides, takeaway }), TREND);
  expect([copy.slides[0]?.visualSubject, copy.slides[1]?.visualSubject, copy.slides.at(-1)?.visualSubject])
    .toEqual([hook.phrase, slides[0]?.title, takeaway.text]);
});
test("judge sees actual generated pixels and subject; no regenerates before an accepted candidate", async () => {
  let judgments = 0;
  const run = fixture(async (messages, signal) => {
    expect(signal).toBeInstanceOf(AbortSignal);
    const user = messages[1]!.content;
    expect(Array.isArray(user)).toBe(true);
    if (typeof user === "string") throw new Error("image required");
    const image = user[1]!;
    expect(image.type).toBe("image_url");
    if (image.type !== "image_url") throw new Error("image required");
    expect(image.image_url.url).toBe(`data:image/png;base64,${Buffer.from(syntheticBackground(judgments)).toString("base64")}`);
    expect(JSON.stringify(user)).toContain(COPY.slides[judgments === 0 ? 0 : judgments - 1]!.visualSubject!);
    return { relevant: judgments++ !== 0 };
  });
  const card = await generateCardNews(config, [], run.ports);
  expect(run.prompts).toHaveLength(6);
  expect(judgments).toBe(6);
  expect(run.rendered()).toBe(1);
  expect(card.images).toHaveLength(5);
  for (const [index, prompt] of run.prompts.entries()) {
    const slide = COPY.slides[index === 0 ? 0 : index - 1]!;
    expect(prompt).toContain(`Required focal subject and props: ${slide.visualSubject}.`);
    expect(prompt).not.toContain("Translate it into this assigned scene type");
    expect(prompt).not.toContain("texture-close-up");
  }
  expect(run.prompts[1]).toContain("photo unrelated to the story world");
});
test("persistent unrelated photos exhaust the shared retry limit, then the photo-less allowance, and never render", async () => {
  const run = fixture(async () => ({ relevant: false }));
  await expect(generateCardNews(config, [], run.ports)).rejects.toMatchObject({ reason: "unrelated_background" });
  // The cover never takes the photo-less panel: its first photo, shared retries and one literal attempt end the card.
  expect(run.prompts).toHaveLength(1 + CARD_BACKGROUND_RETRIES + 1);
  expect(run.rendered()).toBe(0);
});
test.each(["transport", "invalid JSON", '{"relevant":"yes"}', '{"relevant":[true]}', '{"relevant":true,"extra":1}', '{"relevant":"maybe"}', '{"relevant":false,"reason":"bogus"}'])(
  "judge failure fails closed without offering a candidate: %s", response => {
    return (async () => {
      const run = fixture(async () => {
        if (response === "transport") throw new Error("judge unavailable");
        return response === "invalid JSON" ? response : JSON.parse(response);
      });
      await expect(generateCardNews(config, [], run.ports)).rejects.toMatchObject({ reason: "background_judge_failed" });
      expect(run.prompts).toHaveLength(1);
      expect(run.rendered()).toBe(0);
    })();
  });
test("each slide keeps its own relevance retry allowance and receives structured rejection feedback plus story literal context", async () => {
  const slideCalls = new Map<string, number>();
  const log = spyOn(console, "error").mockImplementation(() => {});
  const run = fixture(async messages => {
    const payload = JSON.parse((messages[1]!.content as readonly { type: string; text: string }[])[0]!.text);
    const title = payload.slide.title as string;
    const count = (slideCalls.get(title) ?? 0) + 1;
    slideCalls.set(title, count);
    if (title === COPY.slides[0]!.title && count <= CARD_BACKGROUND_RETRIES) {
      return { relevant: false, reason: count === 1 ? "visible_text" : "visible_people" };
    }
    if (title === COPY.slides[1]!.title && count <= CARD_BACKGROUND_RETRIES + 1) {
      return { relevant: false, reason: count === 1 ? "non_photo" : "unrelated" };
    }
    return { relevant: true, reason: "ok" };
  });
  try {
    const card = await generateCardNews(config, [], run.ports);
    expect(card.images).toHaveLength(5);
    expect(card.provenance.photolessSlides).toBeUndefined();
    expect(run.prompts[1]).toContain("showed readable lettering");
    expect(run.prompts[2]).toContain("included a person, silhouette or crowd");
    expect(run.prompts[4]).toContain("looked illustrated, rendered or synthetic");
    expect(run.prompts[5]).toContain("photo unrelated to the story world");
    expect(run.prompts[6]).toStartWith("Create a plain, literal photograph");
    expect(run.prompts[6]).toContain(JSON.stringify({ noun: literalSubjectNoun(COPY.slides[1]!.visualSubject!), context: COPY.topic }));
    const events = log.mock.calls.map(([line]) => String(line))
      .filter(line => line.includes("card_background_rejected"))
      .map(line => JSON.parse(line) as { event: string; index: number; attempt: number; literal: boolean; reason: string });
    expect(events).toEqual([
      { event: "card_background_rejected", index: 1, attempt: 1, literal: false, reason: "visible_text" },
      { event: "card_background_rejected", index: 1, attempt: 2, literal: false, reason: "visible_people" },
      { event: "card_background_rejected", index: 2, attempt: 1, literal: false, reason: "non_photo" },
      { event: "card_background_rejected", index: 2, attempt: 2, literal: false, reason: "unrelated" },
      { event: "card_background_rejected", index: 2, attempt: 3, literal: false, reason: "unrelated" },
    ]);
  } finally { log.mockRestore(); }
});
test("hot-story judge gets downloaded article facts rather than only a keyword", async () => {
  let judged = false;
  const run = fixture(async messages => {
    if (!judged) {
      judged = true;
      const data = JSON.stringify(messages[1]!.content);
      expect(data).toContain("가을극장 영화제가 새 상영작을 소개하면서");
      expect(data).toContain("영화제 상영관의 빈 객석");
    }
    return { relevant: false };
  });
  await expect(generateCardNews({ ...config, mode: "hot" }, [], {
    ...run.ports, complete: async () => NEWS_SELECTION,
    trends: { now: () => NEWS_NOW, fetch: async () => new Response(rss(CULTURE_ITEM)) }, articles: ARTICLE_PORTS,
  })).rejects.toMatchObject({ reason: "unrelated_background" });
  expect(run.rendered()).toBe(0);
});
test("judge execution consumes the existing background deadline", async () => {
  const timing = cardClock();
  const run = fixture(async () => { timing.advance(30_000); return { relevant: true }; });
  await expect(generateCardNews({ ...config, backgroundBudgetMs: 30_000 }, [], {
    ...run.ports, timing,
  })).rejects.toMatchObject({ reason: "background_budget_exhausted" });
  expect(run.rendered()).toBe(0);
});
