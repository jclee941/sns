import { expect, test } from "bun:test";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { NANO_BANANA_IMAGE_MODEL } from "../../../src/config/models";
import { generateWebtoon } from "../../../src/content/webtoon-generate";
import { renderWebtoonImage, webtoonImageConfig } from "../../../src/content/webtoon-image";
import { parseWebtoonScript, webtoonAsksReader, writeWebtoonScript } from "../../../src/content/webtoon";
import { graphWorld, sha256 } from "../approved-graph/fixture";
import { syntheticBackground } from "../card-news/fixture";

const script = {
  topic: "출근길 알람", caption: "눈 뜨자마자 내릴 역이었어. 다들 지하철에서 자?",
  continuity: {
    supportingCast: [{ character: "Seatmate with a grey bob and narrow glasses", outfit: "Plum cardigan with pearl buttons" }],
    recurringProps: ["A yellow phone case with a crescent sticker"],
    settingPalette: "Cream bedroom walls and teal train seats, warm morning light with yellow accents",
  },
  outfits: [
    { context: "off-duty", description: "Soft grey pajamas and house slippers" },
    { context: "commute", description: "Green zip jacket and navy trousers with a canvas bag" },
  ],
  panels: ["오늘은 안 잘 거야", "눈만 잠깐 감자", "다음 역이 어디야?", "잠은 안 잤고 꿈만 꿨어"].map((text, index) => ({
    outfit: index === 0 ? "1" : "2",
    scene: ["Eunji silences the alarm on her phone", "Eunji closes her eyes on the teal train seat",
      "The seatmate reaches for the vibrating yellow phone", "The seatmate smiles as Eunji jumps to her feet"][index]!,
    dialogue: [{ speaker: "eunji" as const, text }],
  })),
};
const seriesHeading = "은지의 썰 만화\n\n";
const episode = "눈만 감고 있었는데 안내 방송에 벌떡 일어났어. 옆자리 분이 내 알람 소리를 듣고 먼저 내릴 준비를 하더라.";

test("a new story from the current scope becomes four ordered panels and a series caption", async () => {
  const priorTopic = "구내식당 종소리";
  const history = [{ id: "previous", createdAt: "2026-12-01T12:00:00Z", kind: "normal" as const, topic: priorTopic,
    main: priorTopic, reply: "", links: [], images: [], status: "published" as const }];
  const caption = "내 알람에 옆자리까지 벌떡 일어났어.";
  const fetcher = Object.assign(async (_input: RequestInfo | URL, init?: RequestInit) => {
    const request = JSON.parse(String(init?.body));
    const source = JSON.parse(request.messages[1].content);
    if (request.response_format.json_schema.name === "fiction_story") {
      expect(source.recentTopics).toEqual([priorTopic]);
      expect(source.topic).toContain("출퇴근");
      return Response.json({ choices: [{ message: { content: JSON.stringify({ main: episode }) } }] });
    }
    if (source.story !== episode) throw new Error("The storyboard is missing the generated episode");
    return Response.json({ choices: [{ message: { content: JSON.stringify({ ...script, caption }) } }] });
  }, { preconnect: fetch.preconnect });
  const result = await writeWebtoonScript(history, {
    environment: { SNS_LLM_BASE_URL: "https://cpa.invalid/v1" }, signal: AbortSignal.timeout(1_000), fetch: fetcher,
  });
  expect(result.panels.map(panel => panel.dialogue)).toEqual(script.panels.map(panel => panel.dialogue));
  expect(result.caption).toBe(seriesHeading + caption);
});

test.each([
  { ...script, caption: "출근했어요. 다들 뭐 해?" },
  { ...script, caption: "오늘도 회사에 갔어." },
  { ...script, caption: "오늘은, 회의했어. 다들 뭐 해?" },
  { ...script, caption: "AI한테 물었어. 다들 뭐 해?" },
  { ...script, caption: "고정 댓글로 같이 보자. 다들 어때?" },
  { ...script, outfits: script.outfits.slice(0, 1) },
  { ...script, outfits: [{ context: "off-duty", description: "Grey pajamas and an employee badge" }, script.outfits[1]] },
  { ...script, panels: script.panels.slice(0, 3) },
  { ...script, panels: script.panels.map(panel => ({ ...panel, dialogue: [] })) },
  { ...script, panels: script.panels.map((panel, index) => index === 0
    ? { ...panel, dialogue: [{ speaker: "other", text: "맞팔해요" }] } : panel) },
  { ...script, panels: script.panels.map(panel => ({ ...panel, dialogue: [{ speaker: "eunji", text: "가".repeat(29) }] })) },
  { ...script, panels: script.panels.map(panel => ({ ...panel, dialogue: [{ speaker: "eunji", text: "그랬어" }] })) },
])("malformed public scripts cannot cross the content boundary %#", input => {
  expect(() => parseWebtoonScript(JSON.stringify(input))).toThrow();
});

test("only every third episode asks the reader and the others must end on a statement", () => {
  expect([0, 1, 2, 3].map(webtoonAsksReader)).toEqual([true, false, false, true]);
  const statement = { ...script, caption: "눈 뜨자마자 내릴 역이었어. 내일은 서서 간다." };
  expect(parseWebtoonScript(JSON.stringify(statement), [], false).caption).toBe(seriesHeading + statement.caption);
  expect(() => parseWebtoonScript(JSON.stringify(script), [], false)).toThrow("invalid_caption");
  expect(() => parseWebtoonScript(JSON.stringify(statement), [], true)).toThrow("invalid_caption");
});

test("a solo episode can have no supporting cast or recurring prop and a missing visual design is rejected", () => {
  const continuity = { ...script.continuity, supportingCast: [], recurringProps: [] };
  expect(parseWebtoonScript(JSON.stringify({ ...script, continuity })).continuity).toEqual(continuity);
  for (const invalid of [{ ...continuity, settingPalette: " " }, { ...continuity, recurringProps: ["a".repeat(241)] },
    { ...continuity, supportingCast: [{ character: "Seatmate with round glasses", outfit: "" }] }])
    expect(() => parseWebtoonScript(JSON.stringify({ ...script, continuity: invalid }))).toThrow("invalid_continuity");
});

test("the public series heading counts toward the 300-character caption limit", () => {
  const caption = "가".repeat(300 - seriesHeading.length);
  expect(parseWebtoonScript(JSON.stringify({ ...script, caption }), [], false).caption).toBe(seriesHeading + caption);
  expect(() => parseWebtoonScript(JSON.stringify({ ...script, caption: caption + "나" }), [], false)).toThrow("invalid_caption");
  expect(() => parseWebtoonScript(JSON.stringify({ ...script, caption: " " }), [], false)).toThrow("invalid_caption");
});

test("punctuation and spacing do not disguise a recent webtoon topic", () => {
  expect(() => parseWebtoonScript(JSON.stringify(script), ["출근길-알람"])).toThrow("invalid_topic");
});

test.each(["default Nano Banana", "explicit GPT"])("%s carries episode designs and the identity reference through four camera setups and an outfit change", async provider => {
  const world = await graphWorld();
  const directory = join(world.dataDir, "review-reference");
  const reference = syntheticBackground(1), output = syntheticBackground(2);
  const redditPost = { name: "t3_a1", title: "The other alarm", selftext: "Two people reacted to the same alarm" };
  await mkdir(directory, { recursive: true });
  await writeFile(join(directory, "webtoon-eunji.png"), reference);
  const prompts: string[] = [];
  const fetcher: typeof fetch = Object.assign(async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    if (request.url.endsWith("/chat/completions")) {
      const body = await request.json();
      const source = JSON.parse(body.messages[1].content);
      if (body.response_format.json_schema.name === "fiction_story") {
        expect(source.inspiration).toEqual([{ title: redditPost.title, excerpt: redditPost.selftext }]);
        return Response.json({ choices: [{ message: { content: JSON.stringify({ main: episode }) } }] });
      }
      if (source.story !== episode) throw new Error("The storyboard is missing the generated episode");
      return Response.json({ choices: [{ message: { content: JSON.stringify(script) } }] });
    }
    if (provider === "default Nano Banana") {
      expect(request.url).toBe(`https://cpa.invalid/v1beta/models/${NANO_BANANA_IMAGE_MODEL}:generateContent`);
      const body = await request.json();
      expect(body.generationConfig).toEqual({ candidateCount: 1, responseModalities: ["TEXT", "IMAGE"],
        imageConfig: { aspectRatio: "1:1", imageSize: "2K" } });
      const [description, image] = body.contents[0].parts;
      expect(image.inlineData).toEqual({ mimeType: "image/png", data: Buffer.from(reference).toString("base64") });
      prompts.push(description.text);
      return Response.json({ candidates: [{ content: { parts: [{ inlineData: {
        mimeType: "image/png", data: Buffer.from(output).toString("base64"),
      } }] } }] });
    }
    expect(request.url).toBe("https://cpa.invalid/v1/images/edits");
    const form = await request.formData();
    const image = form.get("image[]");
    if (!(image instanceof File)) throw new Error("reference was not attached");
    expect(image.type).toBe("image/png");
    expect(sha256(new Uint8Array(await image.arrayBuffer()))).toBe(sha256(reference));
    expect([form.get("model"), form.get("n"), form.get("size"), form.get("quality")])
      .toEqual(["gpt-image-2.6-sunburst", "1", "1024x1024", "high"]);
    prompts.push(String(form.get("prompt")));
    return Response.json({ data: [{ b64_json: Buffer.from(output).toString("base64") }] });
  }, { preconnect: fetch.preconnect });
  await expect(generateWebtoon(await world.store.read(), {
    dataDir: world.dataDir, now: world.clock.now,
    env: { CLIPROXY_API_KEY: "synthetic-key", SNS_LLM_BASE_URL: "https://cpa.invalid/v1",
      ...(provider === "explicit GPT" ? { SNS_WEBTOON_IMAGE_MODEL: "gpt-image-2.6-sunburst" } : {}) },
  }, { fetch: fetcher, reddit: { fetch: async () => Response.json({ data: { children: [{ data: redditPost }] } }) } }))
    .rejects.toThrow("duplicate_background");
  expect(prompts).toHaveLength(4);
  const [seatmate] = script.continuity.supportingCast;
  const cameraSetups = [/\bwide\b/iu, /\bmedium\b/iu, /\bdetail\b/iu, /\bclose\b/iu];
  for (const [index, panel] of script.panels.entries()) {
    const prompt = prompts.find(value => value.includes(panel.scene));
    for (const design of [seatmate.character, seatmate.outfit, ...script.continuity.recurringProps, script.continuity.settingPalette])
      expect(prompt).toContain(design);
    expect(prompt).toMatch(cameraSetups[index]);
    expect(prompt).toContain(script.outfits[index === 0 ? 0 : 1]!.description);
    expect(prompt).not.toContain(script.outfits[index === 0 ? 1 : 0]!.description);
  }
});

test("a Nano Banana response that repeats the reference is refused", async () => {
  const world = await graphWorld(), directory = join(world.dataDir, "review-reference");
  const reference = syntheticBackground(1);
  await mkdir(directory, { recursive: true });
  await writeFile(join(directory, "webtoon-eunji.png"), reference);
  const config = await webtoonImageConfig(world.dataDir, {});
  let requests = 0;
  const image = await renderWebtoonImage({ index: 0, scene: "At the bus stop", outfit: "a blue jacket", continuity: script.continuity }, config, {
    apiKey: "synthetic-key", now: () => new Date(world.clock.now), readFile: async () => reference,
    fetch: async () => {
      requests++;
      return Response.json({ candidates: [{ content: { parts: [{ inlineData: {
        mimeType: "image/png", data: Buffer.from(reference).toString("base64"),
      } }] } }] });
    },
  });
  expect(image).toMatchObject({ status: "failed", stage: "provider", reason: "identical_to_reference" });
  expect(requests).toBe(1);
});

test("missing reference fails before script or image provider access", async () => {
  const world = await graphWorld();
  await expect(generateWebtoon(await world.store.read(), {
    dataDir: world.dataDir, env: { CLIPROXY_API_KEY: "synthetic-key" }, now: world.clock.now,
  }, { fetch: Object.assign(async () => { throw new Error("unexpected provider call"); }, { preconnect: fetch.preconnect }) }))
    .rejects.toThrow("config_reference_unreadable");
});
