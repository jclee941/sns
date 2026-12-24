import { expect, test } from "bun:test";
import { FLOW_IMAGE_MODEL, NANO_BANANA_IMAGE_MODEL } from "../../../src/config/models";
import { PERSONAS, personaLife } from "../../../src/config/personas";
import type { NormalSnapshot } from "../../../src/content/normal-posts";
import { DAILY_LIFE_ANGLES, DAILY_LIFE_SCENES, DEFAULT_DAILY_IMAGE_MODEL, dailyLifeCaptionPrompt, dailyLifeContext, dailyLifeSeason, pickDailyLifeAngle, pickDailyLifeDetail, pickDailyLifeScene,
  renderDailyLifeScene, validDailyLifeCaption, type DailyLifeContext } from "../../../src/content/daily-life";
import { closingRepeats, postClosing } from "../../../src/content/post-closing";
import type { PhotoService } from "../../../src/review/review-image";

const EMPTY = { drafts: [], protectedMains: [] };
const desk = DAILY_LIFE_SCENES.find(scene => scene.id === "work")!;
const NOVEMBER = Date.parse("2026-11-21T21:00:00+09:00"), JULY = Date.parse("2026-07-15T21:00:00+09:00");
const SEASON_ONLY: DailyLifeContext = { ...dailyLifeSeason(NOVEMBER), weather: null };

test("the caption prompt carries the persona's first-person daily-life framing and the configured persona profile and the photographed scene", () => {
  const prompt = dailyLifeCaptionPrompt(desk, SEASON_ONLY, 500, false);
  for (const part of [PERSONAS.eunji.name, "커뮤니티 게시판", "1~4줄", "1인칭", "반말", PERSONAS.eunji.profile, desk.description, "허구 캐릭터",
    "실제 계정 주인", "사진에 실제로 보이는 것", "팁", "다른 사람 이야기"]) expect(prompt).toContain(part);
});

test("every scene is the persona's own face-free everyday moment for a GPT photo", () => {
  for (const scene of DAILY_LIFE_SCENES) {
    expect(scene.prompt).toContain(PERSONAS.eunji.name);
    expect(scene.prompt).toContain(PERSONAS.eunji.profile);
    expect(scene.prompt).toContain("No face");
  }
});

test("the scene is the photo's subject and legs stay incidental at the frame edge, never a centered close-up", () => {
  for (const scene of DAILY_LIFE_SCENES) {
    expect(scene.prompt).toContain("The scene itself is the subject of the photo");
    expect(scene.prompt).toContain("Her body is never the subject");
    expect(scene.prompt).toContain("at the edge of the frame");
    expect(scene.prompt).toContain("never centered, never a close-up");
    expect(scene.prompt).toContain("Only when such a body part happens to be visible");
    expect(scene.prompt).not.toContain("Only where a hand, arm or leg is requested");
  }
});

test("weekday posts rotate every weekday slot and weekends rotate every weekend slot", () => {
  const tuesday = Date.parse("2026-11-17T22:00:00+09:00"), sunday = Date.parse("2026-11-22T22:00:00+09:00");
  for (const [at, days] of [[tuesday, "weekday"], [sunday, "weekend"]] as const) {
    const pool = DAILY_LIFE_SCENES.filter(scene => scene.days === days).map(scene => scene.id);
    expect(pool.length).toBeGreaterThanOrEqual(5);
    expect(Array.from({ length: pool.length }, (_, n) => pickDailyLifeScene(at, n).id).toSorted()).toEqual(pool.toSorted());
  }
});

test("every scene draws on the persona's own life details and consecutive KST days never repeat one", () => {
  const start = Date.parse("2026-11-30T22:00:00+09:00");
  expect(new Set(PERSONAS.eunji.life.map(detail => detail.id)).size).toBe(PERSONAS.eunji.life.length);
  for (const scene of DAILY_LIFE_SCENES) {
    const pool = personaLife(PERSONAS.eunji, scene.areas);
    expect(pool.length).toBeGreaterThanOrEqual(4);
    const cycle = Array.from({ length: pool.length }, (_, n) => pickDailyLifeDetail(scene, start + n * 86_400_000));
    expect(new Set(cycle).size).toBeGreaterThanOrEqual(2);
    for (let index = 1; index < cycle.length; index++) expect(cycle[index]).not.toBe(cycle[index - 1]);
    for (const detail of cycle) expect(pool).toContain(detail!);
  }
  // 21:00 and 22:45 KST of one day share the detail, so a retry writes about the same thing.
  expect(pickDailyLifeDetail(desk, Date.parse("2026-11-30T21:00:00+09:00"))).toBe(pickDailyLifeDetail(desk, Date.parse("2026-11-30T22:45:00+09:00")));
});

test("a work lunch cannot become a weekend breakfast or a dinner at home", () => {
  const start = Date.parse("2026-12-01T22:00:00+09:00");
  for (const scene of DAILY_LIFE_SCENES.filter(item => ["dinner", "weekend-brunch", "weekend-cafe"].includes(item.id))) {
    for (let day = 0; day < 31; day++) {
      const detail = pickDailyLifeDetail(scene, start + day * 86_400_000);
      expect(["canteen", "fast-lunch"]).not.toContain(detail?.id);
      if (scene.id !== "dinner") expect(detail?.id).not.toBe("late-ramen");
    }
  }
});

test("the day's life detail reaches both the caption prompt and the photo prompt", async () => {
  const detail = pickDailyLifeDetail(desk, NOVEMBER)!;
  expect(dailyLifeCaptionPrompt(desk, SEASON_ONLY, 500, false, true, DAILY_LIFE_ANGLES[0], detail)).toContain(detail.text);
  expect(dailyLifeCaptionPrompt(desk, SEASON_ONLY, 500, false)).not.toContain(detail.text);
  const prompts: string[] = [];
  const service = (config: Pick<PhotoService, "apiKey" | "llmBaseUrl">): PhotoService => ({ ...config, now: () => new Date(0),
    readFile: async () => { throw new Error("no reference is ever read"); },
    fetch: async (_, init) => { prompts.push(String(JSON.parse(String(init.body)).contents[0].parts[0].text)); return new Response("{}", { status: 500 }); } });
  await renderDailyLifeScene(desk, SEASON_ONLY, { CLIPROXY_API_KEY: "synthetic" }, service, detail);
  expect(prompts).toHaveLength(1);
  expect(prompts[0]).toContain(detail.text);
});

test("each KST day gets the next angle, and only one angle of the cycle asks the reader a question", () => {
  const start = Date.parse("2026-11-30T22:00:00+09:00");
  const cycle = Array.from({ length: DAILY_LIFE_ANGLES.length }, (_, n) => pickDailyLifeAngle(start + n * 86_400_000));
  expect(new Set(cycle.map(angle => angle.id)).size).toBe(DAILY_LIFE_ANGLES.length);
  expect(cycle.filter(angle => angle.ask)).toHaveLength(1);
  // 21:00 and 22:45 KST of one day are the same angle; 00:10 KST is already the next day's.
  expect(pickDailyLifeAngle(Date.parse("2026-11-30T21:00:00+09:00"))).toBe(pickDailyLifeAngle(Date.parse("2026-11-30T22:45:00+09:00")));
  expect(pickDailyLifeAngle(Date.parse("2026-12-01T00:10:00+09:00"))).not.toBe(pickDailyLifeAngle(Date.parse("2026-11-30T22:45:00+09:00")));
});

test("a post's ending is read from its last line and compared with the newest earlier posts only", () => {
  expect(postClosing("책상 정리했다\n다들 이럴 때 뭐 해?")).toBe("reader_question");
  expect(postClosing("오늘은 길었다. 너희는 커피 몇 잔 마셔?")).toBe("reader_question");
  expect(postClosing("동해시에 공사가 시작됐어.\n\n지역경제에 어떤 변화가 올까?")).toBe("question");
  expect(postClosing("다들 뭐 해?\n가격 바뀌기 전에 고정댓글 눌러봐.")).toBe("statement");
  expect(closingRepeats("question", ["가?", "나", "다"], 2)).toBe(false);
  expect(closingRepeats("question", ["가", "나?", "다"], 2)).toBe(true);
});

const deskPhoto = { outputSha256: "b".repeat(64) };
const observation = { imageSha256: deskPhoto.outputSha256, phrase: "책상" };

test("a '다들 ...?' question is refused while either of the two newest daily-life posts already asked one", () => {
  const history = (...mains: string[]) => ({ protectedMains: [], drafts: mains.map((main, index) => ({ normalTheme: "daily-life", main,
    createdAt: new Date(NOVEMBER + index * 86_400_000).toISOString() })) }) as unknown as NormalSnapshot;
  const asking = "책상 정리하다 하루 다 갔네 다들 이럴 때 뭐 해?", plain = "책상 위에 텀블러만 세 개였어";
  expect(validDailyLifeCaption({ observation, main: asking, topicTag: "" }, deskPhoto, EMPTY).main).toBe(asking);
  expect(() => validDailyLifeCaption({ observation, main: asking, topicTag: "" }, deskPhoto, history("아침 출근길 추웠어 다들 뭐 입어?", "점심 맛있었다"))).toThrow();
  expect(validDailyLifeCaption({ observation, main: asking, topicTag: "" }, deskPhoto,
    history("아침 출근길 추웠어 다들 뭐 입어?", "점심 맛있었다", "퇴근길 노을이 예뻤다")).main).toBe(asking);
  expect(validDailyLifeCaption({ observation, main: plain, topicTag: "" }, deskPhoto, history("아침 출근길 추웠어 다들 뭐 입어?")).main).toBe(plain);
});

test("commas are removed and a short 반말 caption on one line is accepted", () => {
  expect(validDailyLifeCaption({ observation, main: "책상에 서류 꺼내놓고, 일 시작", topicTag: "" }, deskPhoto, EMPTY).main).toBe("책상에 서류 꺼내놓고 일 시작");
  expect(validDailyLifeCaption({ observation, main: "책상 위 커피 4,500원, 진짜 비싸네", topicTag: "" }, deskPhoto, EMPTY).main).toBe("책상 위 커피 4500원 진짜 비싸네");
});

test("sentences written on one over-long line are broken into lines, while one over-long sentence is still refused", () => {
  const oneLine = "낮엔 직원들한테 스트레칭하라고 잔소리해 놓고 책상에서 꼼짝도 안 했다. 퇴근해서 등 딱 대고 쉬는 이 저녁이 은근히 기분 좋다.";
  expect(validDailyLifeCaption({ observation, main: oneLine, topicTag: "" }, deskPhoto, EMPTY).main)
    .toBe("낮엔 직원들한테 스트레칭하라고 잔소리해 놓고 책상에서 꼼짝도 안 했다.\n퇴근해서 등 딱 대고 쉬는 이 저녁이 은근히 기분 좋다.");
});

test("a first-person 반말 caption naming what the photo shows is accepted", () => {
  expect(validDailyLifeCaption({ observation, main: "오늘도 책상 앞에 일찍 앉았어\n업무 정리하다 보니 벌써 점심이네", topicTag: "" }, deskPhoto, EMPTY))
    .toEqual({ main: "오늘도 책상 앞에 일찍 앉았어\n업무 정리하다 보니 벌써 점심이네", topicTag: "" });
});

test.each([
  ["polite ending", "책상 정리 끝냈어요"],
  ["not about the photo", "오늘 하루 진짜 길었다"],
  ["anchor substring inside tomorrow", "내일은 바다에서 수영할 거야"],
  ["generic tip", "책상 정리 꿀팁 알려줄게"],
  ["third-party hearsay", "옆자리 대리님이 책상 바꿨대"],
  ["exchange wording", "책상 앞에서 스하리 하면 반하리 갈게"],
  ["AI mention", "AI가 책상 정리해줬으면"],
  ["five lines", "책상 정리\n서류 닦기\n물 채우기\n한 모금 마시기\n이제 퇴근"],
  ["a long diary line", "오늘 아침 책상에 앉자마자 밀린 서류부터 꺼내서 정리하고 메일함도 한참 비워 내느라 정신이 없었다"],
  ["느끼 wording", "책상 위 서류 보니 느끼한 기분"],
  ["오글 wording", "책상 위 서류가 오글거린다"],
])("a caption that breaks the daily-life rules is refused: %s", (_, main) => {
  expect(() => validDailyLifeCaption({ observation, main, topicTag: "" }, deskPhoto, EMPTY)).toThrow();
});

test("a personal observation about tidying is accepted, but a visual observation from another photo is refused", () => {
  const caption = { main: "내 책상 위 노트를 정리해 뒀어", topicTag: "", observation };
  expect(validDailyLifeCaption(caption, deskPhoto, EMPTY).main).toBe(caption.main);
  expect(() => validDailyLifeCaption(caption, { outputSha256: "c".repeat(64) }, EMPTY)).toThrow();
});

test("a four-line text-only post can chat without a scene anchor but cannot imply an attachment", () => {
  const main = "오늘은 유난히 집에 가고 싶었어\n그냥 앉아만 있었는데도 길더라\n돌아오니까 좀 살 것 같네\n다들 이럴 때 뭐 해?";
  expect(validDailyLifeCaption({ main, topicTag: "" }, null, EMPTY).main).toBe(main);
  for (const invalid of ["사진 보면 딱 알겠지?", "오늘 퇴근 너무 늦었어 #퇴근", "다들 퇴근하고 뭐 해요?"])
    expect(() => validDailyLifeCaption({ main: invalid, topicTag: "" }, null, EMPTY)).toThrow();
});

test("daily-life scenes request one Nano Banana image and honor explicit GPT overrides", async () => {
  const requests: { url: string; body: Record<string, unknown> }[] = [];
  const service = (config: Pick<PhotoService, "apiKey" | "llmBaseUrl">): PhotoService => ({ ...config, now: () => new Date(0),
    readFile: async () => { throw new Error("no reference is ever read"); },
    fetch: async (url, init) => { requests.push({ url, body: JSON.parse(String(init.body)) }); return new Response("{}", { status: 500 }); } });
  const failed = await renderDailyLifeScene(desk, SEASON_ONLY, { CLIPROXY_API_KEY: "synthetic", SNS_LLM_BASE_URL: "https://cpa.example/v1",
    SNS_REVIEW_REFERENCE_IMAGE: "/nonexistent/eunji.png" }, service);
  expect(failed.status).toBe("failed");
  expect(requests).toHaveLength(1);
  expect(requests[0]!.url).toBe(`https://cpa.example/v1beta/models/${NANO_BANANA_IMAGE_MODEL}:generateContent`);
  expect(requests[0]!.body).toMatchObject({ generationConfig: { imageConfig: { aspectRatio: "3:4" } } });
  expect(DEFAULT_DAILY_IMAGE_MODEL).toBe(NANO_BANANA_IMAGE_MODEL);
  expect(JSON.stringify(requests[0]!.body.contents)).toContain(PERSONAS.eunji.name);
  expect(JSON.stringify(requests[0]!.body.contents)).toContain("No face");
  await renderDailyLifeScene(desk, SEASON_ONLY, { CLIPROXY_API_KEY: "synthetic", SNS_DAILY_IMAGE_MODEL: "gpt-image-2.5" }, service);
  expect(requests.at(-1)!.body["model"]).toBe("gpt-image-2.5");
  expect(await renderDailyLifeScene(desk, SEASON_ONLY, { CLIPROXY_API_KEY: "synthetic", SNS_DAILY_IMAGE_MODEL: FLOW_IMAGE_MODEL }, service))
    .toEqual({ status: "failed", stage: "config", reason: "invalid_model" });
  expect(await renderDailyLifeScene(desk, SEASON_ONLY, {}, service)).toEqual({ status: "failed", stage: "config", reason: "missing_credentials" });
  expect(requests).toHaveLength(2);
});

test("the season comes from the KST month: late November is 늦가을/초겨울 with coats and July is 여름 with short sleeves", () => {
  expect(dailyLifeSeason(NOVEMBER)).toMatchObject({ month: 11, season: { label: "늦가을/초겨울" } });
  expect(dailyLifeSeason(NOVEMBER).season.image).toContain("padded jackets");
  expect(dailyLifeSeason(JULY)).toMatchObject({ month: 7, season: { label: "여름" } });
  expect(dailyLifeSeason(JULY).season.image).toContain("short sleeves");
  // 2026-11-30 23:30 KST is already December in KST even though UTC is still November.
  expect(dailyLifeSeason(Date.parse("2026-11-30T15:30:00Z")).month).toBe(12);
  const summer = dailyLifeCaptionPrompt(desk, { ...dailyLifeSeason(JULY), weather: null }, 500, false);
  expect(summer).toContain("7월 여름");
  expect(summer).not.toContain("늦가을");
});

const openMeteo = (day: string, code: number, max: number, min: number) => Response.json({ daily: { time: [day],
  weather_code: [code], temperature_2m_max: [max], temperature_2m_min: [min] } });

test("today's Open-Meteo weather reaches the caption and photo prompts", async () => {
  const urls: string[] = [];
  const context = await dailyLifeContext(NOVEMBER, async url => { urls.push(url); return openMeteo("2026-11-21", 61, 8.6, 1.4); });
  expect(urls).toHaveLength(1);
  const url = new URL(urls[0]!);
  expect(url.origin + url.pathname).toBe("https://api.open-meteo.com/v1/forecast");
  expect(Object.fromEntries(url.searchParams)).toMatchObject({ latitude: "37.57", longitude: "126.98", timezone: "Asia/Seoul",
    start_date: "2026-11-21", end_date: "2026-11-21", daily: "weather_code,temperature_2m_max,temperature_2m_min" });
  expect(context.weather).toEqual({ day: "2026-11-21", label: "비", image: "rain, wet streets and raindrops on windows", min: 1, max: 9 });
  const prompt = dailyLifeCaptionPrompt(desk, context, 500, false);
  expect(prompt).toContain("11월 늦가을/초겨울");
  expect(prompt).toContain("오늘 우리 동네 실제 날씨: 비 최저 1도 최고 9도");
  const requests: string[] = [];
  const service = (config: Pick<PhotoService, "apiKey" | "llmBaseUrl">): PhotoService => ({ ...config, now: () => new Date(0),
    readFile: async () => { throw new Error("no reference is ever read"); },
    fetch: async (_, init) => { requests.push(String(JSON.parse(String(init.body)).contents[0].parts[0].text)); return new Response("{}", { status: 500 }); } });
  await renderDailyLifeScene(desk, context, { CLIPROXY_API_KEY: "synthetic" }, service);
  expect(requests[0]).toContain("Late autumn turning to early winter in Korea");
  expect(requests[0]).toContain("Today's actual weather there: rain, wet streets and raindrops on windows, 1 to 9 °C");
});

test.each([
  ["a network failure", async (): Promise<Response> => { throw new TypeError("fetch failed"); }],
  ["an HTTP error", async () => new Response("busy", { status: 503 })],
  ["another day's forecast", async () => openMeteo("2026-11-20", 0, 10, 2)],
  ["an unknown weather code", async () => openMeteo("2026-11-21", 42, 10, 2)],
  ["a missing temperature", async () => Response.json({ daily: { time: ["2026-11-21"], weather_code: [0] } })],
])("on %s the post keeps the season and makes no weather claim", async (_, fetcher) => {
  const context = await dailyLifeContext(NOVEMBER, fetcher);
  expect(context).toEqual(SEASON_ONLY);
  const prompt = dailyLifeCaptionPrompt(desk, context, 500, false);
  expect(prompt).toContain("오늘 날씨 정보는 없다");
  expect(prompt).not.toContain("실제 날씨");
  const requests: string[] = [];
  const service = (config: Pick<PhotoService, "apiKey" | "llmBaseUrl">): PhotoService => ({ ...config, now: () => new Date(0),
    readFile: async () => { throw new Error("no reference is ever read"); },
    fetch: async (_, init) => { requests.push(String(JSON.parse(String(init.body)).contents[0].parts[0].text)); return new Response("{}", { status: 500 }); } });
  await renderDailyLifeScene(desk, context, { CLIPROXY_API_KEY: "synthetic" }, service);
  expect(requests[0]).toContain("Season: Late autumn");
  expect(requests[0]).not.toContain("actual weather");
});
