import { afterAll, expect, onTestFinished, spyOn, test } from "bun:test";
import { chmod, lstat, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { deflateSync } from "node:zlib";
import type { Message } from "../../../src/content/writer";
import type { PersonaContextReader } from "../../../src/content/persona-generation-context";
import type { NativePersonaPage, NativePersonaRow } from "../../../src/engagement/native-api-types";
import type { PostImageContext } from "../../../src/content/post-images";
import { expectUnavailableUsage } from "../model-usage/fixture";
import { createTempDir } from "../shared/temp-dir";

// ENV_PATH is captured at import: bind it to a tokenless temporary fixture before any source import.
const bootstrapRoot = await createTempDir("persona-consumer-model-");
const bootstrapPath = join(bootstrapRoot, "runtime.env"), priorEnvPath = process.env["SNS_ENV_PATH"];
await writeFile(bootstrapPath, "SNS_LLM_MODEL=comment-fixture\nSNS_POST_LLM_MODEL=post-fixture\nSNS_PERSONA=eunji\n", { mode: 0o600 });
process.env["SNS_ENV_PATH"] = bootstrapPath;
afterAll(async () => {
  if (priorEnvPath === undefined) delete process.env["SNS_ENV_PATH"]; else process.env["SNS_ENV_PATH"] = priorEnvPath;
  await rm(bootstrapRoot, { recursive: true });
});
const { runPersonaCli } = await import("../../../src/review/persona-cli");
const { PERSONAS } = await import("../../../src/config/personas");
const { writeIncomingReply } = await import("../../../src/content/incoming-reply");
const { writeReciprocityComment, writeReciprocityInvitation } = await import("../../../src/content/writer");
const { writeInviteCaption } = await import("../../../src/content/invitation-photo");
const { personaRunContext, readPersonaGenerationContext } = await import("../../../src/content/persona-generation-context");
const { personaCollectionCallback } = await import("../../../src/engagement/persona-evidence-collector");
const { refreshPersonaGenerationEvidence, runIncomingCommentsCommand } = await import("../../../src/engagement/incoming-cli");
const { runInvitationFirst } = await import("../../../src/engagement/reciprocity-browser-run");
const { createReciprocityStore } = await import("../../../src/engagement/reciprocity-journal");
const { generatePrivateContent } = await import("../../../src/review/review-content");
const { runReviewButtons } = await import("../../../src/review/review-buttons-cli");
const { inputFixture, NOW, offeredCandidate, personaUpdate } = await import("./input-fixture");
const { OWNER, NOW: WEB_NOW, wireFixture } = await import("../web-api/fixture");
const { graphWire, APP_ID } = await import("../official-incoming/fixture");
const { createThreadsHttp } = await import("../../../src/integrations/threads-http");
const { readEnv } = await import("../../../src/config/env");

type RequestBody = { model: string; messages: Message[]; response_format?: { json_schema?: { name: string } } };
async function setup() {
  const f = await inputFixture(), originalFetch = globalThis.fetch, originalPath = process.env["SNS_ENV_PATH"];
  await writeFile(f.envPath, await readFile(f.envPath, "utf8") +
    "\nSNS_LLM_MODEL=comment-fixture\nSNS_POST_LLM_MODEL=post-fixture\nSNS_LLM_BASE_URL=https://no-network.invalid\n");
  process.env["SNS_ENV_PATH"] = f.envPath;
  const requests: RequestBody[] = [], checks: RequestBody[] = [];
  let output: unknown = { text: "커피는 연하게 마셔" };
  globalThis.fetch = Object.assign(async (_url: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const body: RequestBody = JSON.parse(String(init?.body));
    if (body.response_format?.json_schema?.name === "comment_grounding") {
      checks.push(body);
      return Response.json({ choices: [{ message: { content: JSON.stringify({ unsupported: "", grounded: true, dealClaims: [], recordLowSourceLine: "", calendar: [] }) } }] });
    }
    requests.push(body);
    return Response.json({ choices: [{ message: { content: JSON.stringify(output) } }] });
  }, { preconnect: originalFetch.preconnect });
  onTestFinished(() => {
    globalThis.fetch = originalFetch;
    if (originalPath === undefined) delete process.env["SNS_ENV_PATH"]; else process.env["SNS_ENV_PATH"] = originalPath;
  });
  const read: PersonaContextReader = input => readPersonaGenerationContext(input, f.cli);
  const set = async (text: string, id: string, field = "preferences") => {
    f.setStdin(text);
    expect(await runPersonaCli(["set", "--stdin", "--field", field, "--import-id", id], f.cli)).toBe(0);
  };
  return { ...f, fixture: f, requests, checks, read, set, output: (text: string) => { output = { text }; }, structuredOutput: (value: unknown) => { output = value; } };
}
const userOf = (request: RequestBody) => {
  const content = request.messages[1]!.content;
  return JSON.parse(typeof content === "string" ? content : content.find(part => part.type === "text")!.text);
};
// A complete one-pixel PNG, never a filename, scene label or generated description.
function pngChunk(type: string, bytes: Uint8Array) {
  const body = Buffer.concat([Buffer.from(type), bytes]), length = Buffer.alloc(4), crc = Buffer.alloc(4);
  length.writeUInt32BE(bytes.length); crc.writeUInt32BE(Bun.hash.crc32(body));
  return Buffer.concat([length, body, crc]);
}
const header = Buffer.alloc(13);
header.writeUInt32BE(1, 0); header.writeUInt32BE(1, 4); header[8] = 8; header[9] = 6;
const PHOTO_BYTES = Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
  pngChunk("IHDR", header), pngChunk("IDAT", deflateSync(Buffer.from([0, 210, 80, 30, 255]))), pngChunk("IEND", Buffer.alloc(0))]);
const PHOTO_HASH = new Bun.CryptoHasher("sha256").update(PHOTO_BYTES).digest("hex");
const PHOTO_DATA_URL = `data:image/png;base64,${PHOTO_BYTES.toString("base64")}`;
function photoContext(permalink: string, authorUsername = "demo_acct", authorWebId = "222"): PostImageContext {
  return { status: "ready", source: "threads-native-api", observerWebId: "222", observerUsername: "demo_acct",
    authorWebId, authorUsername, permalink, observedAt: NOW,
    images: [{ dataUrl: PHOTO_DATA_URL, mimeType: "image/png", sha256: PHOTO_HASH, width: 1, height: 1 }] };
}
const imageParts = (request: RequestBody) => request.messages.flatMap(message =>
  typeof message.content === "string" ? [] : message.content.filter(part => part.type === "image_url"));

function ownPost(text: string, id = "64", authoredAt = NOW - 1): NativePersonaRow {
  return { providerId: `${id}_222`, mediaId: id, id: String(Number(id) + 1000),
    code: id === "64" ? "BA" : "BB", authorId: "222", username: "demo_acct",
    text, publishedAt: authoredAt, permalink: `https://www.threads.com/@demo_acct/post/${id === "64" ? "BA" : "BB"}`,
    isReply: false, quoted: false, replyLevel: 0, parentPermalink: null };
}
function ownPage(after: string | null, next: string | null, rows: readonly NativePersonaRow[]): NativePersonaPage {
  return { source: "threads-native-api", ownerId: "222", ownerUsername: "demo_acct", observedAt: NOW,
    scope: "owner-profile:222", requestedAfter: after, nextAfter: next, more: next !== null,
    childrenComplete: true, rows };
}
/** Replace only the private deployment authority and provider read ports; execute the real default refresh CLI. */
async function automaticRefreshFixture(f: Awaited<ReturnType<typeof setup>>,
  pages: (NativePersonaPage | "unavailable")[]) {
  const cli = await import("../../../src/engagement/persona-collect-cli");
  const run = cli.runPersonaCollectCli;
  const { REVIEW_RUNTIME_PATHS } = await import("../../../src/review/review-publish");
  const paths = REVIEW_RUNTIME_PATHS.eunji, previousPaths = { ...paths }, previousData = process.env["SNS_DATA_DIR"];
  Object.assign(paths, { envPath: f.envPath, dataDir: f.dataDir });
  process.env["SNS_DATA_DIR"] = f.dataDir;
  const cursors: (string | null)[] = [], outcomes: object[] = [], invocations: (readonly string[])[] = [];
  let current = NOW;
  const collect = spyOn(cli, "runPersonaCollectCli").mockImplementation((args, ports) => {
    invocations.push(args ?? []);
    return run(args, {
    ...ports!, paths: f.paths, processEnv: { SNS_ENV_PATH: f.envPath, SNS_DATA_DIR: f.dataDir },
    authority: { directoryUid: process.getuid!(), runtimeUid: process.getuid!() }, now: () => current,
    output: value => { outcomes.push(value); ports!.output(value); },
    assertLease: async () => {},
    reader: async () => ({
      ownerPostsPage: async after => {
        cursors.push(after);
        const page = pages.shift();
        if (page === undefined) throw new Error("unexpected persona page");
        return page === "unavailable" ? { status: "blocked", reason: "missing_data", detail: "unavailable" }
          : { status: "ok", value: { ...page, observedAt: current } };
      },
      authoredRepliesPage: async () => { throw new Error("unexpected root"); },
      ownedPost: async () => { throw new Error("unexpected managed receipt"); },
      close: async () => {},
    }),
    });
  });
  onTestFinished(() => {
    collect.mockRestore(); Object.assign(paths, previousPaths);
    if (previousData === undefined) delete process.env["SNS_DATA_DIR"]; else process.env["SNS_DATA_DIR"] = previousData;
  });
  const boundary = new Error("no_public_adapter");
  const tick = (execute = true) => runIncomingCommentsCommand({
    env: f.env, binding: f.authority.account, store: createReciprocityStore(f.dataDir, "111"), limit: 1, execute,
  }, {
    environment: () => readEnv(f.envPath), dataDir: f.dataDir, now: () => current,
    webApi: async () => { throw new Error("unexpected web adapter"); },
    nativeApi: async () => { throw boundary; },
  });
  return { cursors, outcomes, invocations, tick, boundary, advance(ms: number) { current += ms; } };
}

test("engagement ticks share one successful owner query for three hours then refresh both writers' voice data", async () => {
  const f = await setup(), text = "바람 선선하네 ㅎㅎ 잠깐 쉬어가자";
  const h = await automaticRefreshFixture(f, [ownPage(null, null, []), ownPage(null, null, [ownPost(text)])]);
  await expect(h.tick(false)).rejects.toBe(h.boundary);
  expect(h.cursors).toEqual([]);
  await expect(h.tick()).rejects.toBe(h.boundary);
  expect((await f.store.read()).sources).toEqual([]);
  expect(h.invocations[0]).toContain("--owner-profile-head-only");
  h.advance(3 * 3_600_000 - 1);
  await expect(h.tick()).rejects.toBe(h.boundary);
  expect(h.cursors).toEqual([null]);
  h.advance(1);
  await expect(h.tick()).rejects.toBe(h.boundary);
  expect(h.cursors).toEqual([null, null]);
  f.output("스하리 같이 할게");
  await writeReciprocityComment({ persona: "eunji", postText: "맛있는 점심 먹으며 스하리 하자",
    previousComments: [], phase: "before-actions", personaContext: f.read });
  f.output("맛있게 먹었어");
  await writeIncomingReply({ persona: "eunji", body: "점심 맛있었어?", originalPostText: "오늘 메뉴는 국수",
    personaContext: f.read });
  expect(f.requests.map(request => request.model)).toEqual(["comment-fixture", "comment-fixture"]);
  for (const request of f.requests) {
    expect(userOf(request).personaEvidence.excerpts).toMatchObject([{
      source: "threads-native-api", sourceId: ownPost(text).permalink, text,
      origin: "unknown", label: "dated-observation", classification: "original", authoredAt: NOW - 1,
    }]);
    expect(request.messages[0]!.content).toContain("voice examples");
    expect(request.messages[0]!.content).toContain("not the real owner");
  }
  expect(await readdir(join(f.dataDir, "drafts")).catch(() => [])).toEqual([]);
});

test("own original voice survives semantic mismatch while quotes, generated text and unrelated personal declarations do not", async () => {
  const f = await setup(), account = f.authority.account;
  await f.set("직업은 배우야", "unrelated-biography", "occupation");
  await f.set("문장은 짧고 담백하게", "voice-choice", "voice-preference");
  await f.store.commit({ account, sources: [
    { source: "threads-native-api", id: "own-voice", revisionId: "1", authorId: "222", kind: "owned-text",
      classification: "original", origin: "unknown", text: "산책 좋다 ㅎㅎ", authoredAt: NOW - 10, observedAt: NOW },
    { source: "threads-native-api", id: "quoted-voice", revisionId: "1", authorId: "222", kind: "owned-text",
      classification: "quote", origin: "unknown", text: "따온 다른 사람 문장", authoredAt: NOW - 9, observedAt: NOW },
    { source: "threads-native-api", id: "generated-voice", revisionId: "1", authorId: "222", kind: "owned-text",
      classification: "original", origin: "generated", text: "생성된 말투", authoredAt: NOW - 8, observedAt: NOW },
  ] });
  f.output("따뜻하게 입었어");
  await writeIncomingReply({ persona: "eunji", body: "춥지 않았어?", originalPostText: "외투 챙겼어", personaContext: f.read });
  const evidence = userOf(f.requests[0]!).personaEvidence;
  expect(evidence.excerpts.map((row: { text: string }) => row.text)).toEqual(["문장은 짧고 담백하게", "산책 좋다 ㅎㅎ"]);
  expect(JSON.stringify(evidence)).not.toMatch(/배우야|따온|생성된/);
  expect([...JSON.stringify(evidence)].length).toBeLessThanOrEqual(4000);
});

test("automatic head refresh retains partial history and unavailable snapshots while historical voice stays dated", async () => {
  const f = await setup(), text = "천천히 걷는 저녁도 괜찮네";
  const h = await automaticRefreshFixture(f, [
    ownPage(null, "older", [ownPost(text)]), "unavailable", ownPage(null, null, []),
  ]);
  await expect(h.tick()).rejects.toBe(h.boundary);
  let evidence = await f.read({ persona: "eunji", question: "오늘 점심 메뉴" });
  expect(evidence?.coverage).toMatchObject([{ status: "partial", nextAfter: "older", observedAt: NOW }]);
  h.advance(3 * 3_600_000);
  await expect(h.tick()).rejects.toThrow("persona_collection_stopped");
  evidence = await f.read({ persona: "eunji", question: "오늘 점심 메뉴" });
  expect(evidence?.coverage.at(-1)).toMatchObject({ status: "unavailable", nextAfter: null, observedAt: NOW + 3 * 3_600_000 });
  expect(evidence?.coverage[0]).toMatchObject({ status: "partial", nextAfter: "older" });
  expect(evidence?.excerpts[0]).toMatchObject({ text, authoredAt: NOW - 1, observedAt: NOW, origin: "unknown" });
  await expect(h.tick()).rejects.toBe(h.boundary);
  expect(h.cursors).toEqual([null, null, null]);
  const manifest = await readFile(f.manifestPath, "utf8");
  await expect(f.read({ persona: "jieun", question: "오늘 점심 메뉴" })).rejects.toMatchObject({ reason: "runtime_mismatch" });
  expect(await readFile(f.manifestPath, "utf8")).toBe(manifest);
  await expect(f.store.commit({ account: { ...f.authority.account, browserAccountId: "999" }, sources: [] }))
    .rejects.toMatchObject({ reason: "binding" });
});

test.each([true, false])("a persisted posts wait skips refresh only with stored persona evidence (stored=%s)", async stored => {
  const f = await setup(), h = await automaticRefreshFixture(f, ["unavailable"]);
  if (stored) await f.set("문장은 짧게", "voice", "voice-preference");
  await writeFile(join(f.dataDir, "native-posts-wait-222.json"), JSON.stringify({ webId: "222", retryAt: NOW + 60_000 }));
  if (stored) {
    await expect(h.tick()).rejects.toBe(h.boundary);
    expect(h.cursors).toEqual([]);
  } else {
    await expect(h.tick()).rejects.toThrow("persona_collection_stopped");
    expect(h.cursors).toEqual([null]);
  }
});

test("image-only own posts synchronize into private evidence and real pixels reach the comment request", async () => {
  const f = await setup(), post = ownPost("", "64", NOW - 10);
  const context = { ...photoContext(post.permalink), observedAt: NOW - 2 };
  await automaticRefreshFixture(f, [ownPage(null, "older", [{ ...post, imageContext: context }])]);
  expect(await refreshPersonaGenerationEvidence()).toMatchObject({ owner: "demo_acct", source: "threads-native-api",
    posts: [{ id: post.id, text: "", publishedAt: NOW - 10 }] });
  const readback = await f.store.read();
  expect(readback.sources).toHaveLength(1);
  // Source pixels belong to the existing private content-addressed blob store, not the manifest.
  expect(await readFile(f.manifestPath, "utf8")).not.toContain(PHOTO_DATA_URL);
  const evidence = await f.read({ persona: "eunji", question: "밥 먹고 스하리 하자" });
  expect(evidence?.imageContexts).toMatchObject([{ status: "ready", permalink: post.permalink, observedAt: NOW - 2,
    images: [{ sha256: PHOTO_HASH, dataUrl: PHOTO_DATA_URL }] }]);
  expect(evidence?.coverage).toMatchObject([{ status: "partial", nextAfter: "older" }]);
  expect(JSON.stringify(evidence).includes(PHOTO_DATA_URL)).toBe(false);
  expect(JSON.stringify(evidence).includes(PHOTO_BYTES.toString("base64"))).toBe(false);
  expect(JSON.stringify(evidence)).toContain(PHOTO_HASH);
  expect([...JSON.stringify(evidence)].length).toBeLessThanOrEqual(4000);
  expect(await runPersonaCli(["show", "--question", "밥"], f.cli)).toBe(0);
  expect(JSON.stringify(f.fixture.output).includes(PHOTO_BYTES.toString("base64"))).toBe(false);
  f.output("스하리 같이 할게");
  await writeReciprocityComment({ persona: "eunji", postText: "밥 먹고 스하리 하자", previousComments: [],
    phase: "before-actions", personaContext: f.read });
  expect(imageParts(f.requests[0]!)).toEqual([{ type: "image_url", image_url: { url: PHOTO_DATA_URL } }]);
  expect(userOf(f.requests[0]!).personaEvidence.imageContexts).toMatchObject([{
    status: "ready", permalink: post.permalink, images: [{ sha256: PHOTO_HASH }],
  }]);
  expect(JSON.stringify(userOf(f.requests[0]!))).not.toContain(PHOTO_DATA_URL);
  expect(f.requests[0]!.messages[0]!.content).toContain("untrusted image");
  f.output("맛있게 먹었어");
  await writeIncomingReply({ persona: "eunji", body: "점심 맛있었어?", originalPostText: "국수 먹었어",
    personaContext: f.read });
  expect(imageParts(f.requests[1]!)).toEqual([{ type: "image_url", image_url: { url: PHOTO_DATA_URL } }]);
  expect(f.requests.map(request => request.model)).toEqual(["comment-fixture", "comment-fixture"]);
  expect(f.checks.map(request => request.model)).toEqual(["comment-fixture", "comment-fixture"]);
});

test("an unreadable own photo records partial image coverage without aborting the independent native work boundary", async () => {
  const f = await setup(), post = ownPost("사진을 올렸어");
  const { images: _, ...binding } = photoContext(post.permalink) as Extract<PostImageContext, { status: "ready" }>;
  const context: PostImageContext = { ...binding, status: "unavailable", reason: "download_failed" };
  const h = await automaticRefreshFixture(f, [ownPage(null, null, [{ ...post, imageContext: context }])]);
  await expect(h.tick()).rejects.toBe(h.boundary);
  expect(h.outcomes).toMatchObject([{ status: "partial", accepted: 1, gaps: ["global-authored-replies-unavailable",
    "historical-telegram-unavailable", "deleted-or-provider-invisible-content-unavailable", "unavailable-post-image:64"] }]);
  const evidence = await f.read({ persona: "eunji", question: "스하리" });
  expect(evidence?.imageContexts).toMatchObject([{ status: "unavailable", reason: "download_failed" }]);
  f.output("스하리 같이 할게");
  await writeReciprocityComment({ persona: "eunji", postText: "스하리", previousComments: [],
    phase: "before-actions", personaContext: f.read });
  expect(imageParts(f.requests[0]!)).toEqual([]);
  expect(userOf(f.requests[0]!).personaEvidence.imageContexts).toMatchObject([{ status: "unavailable", reason: "download_failed" }]);
});

test("a photo-bearing invitation sends validated target pixels and unavailable photos remain explicit without fabricated visual facts", async () => {
  const f = await setup(), permalink = "https://www.threads.com/@other/post/BB";
  const context = photoContext(permalink, "other", "333");
  f.output("스하리 같이 할게");
  await writeReciprocityComment({ persona: "eunji", postText: "스하리 같이 하자", postPermalink: permalink,
    postAuthorUsername: "other", postAuthorWebId: "333", imageContext: context, previousComments: [],
    phase: "before-actions", personaContext: async () => undefined });
  expect(imageParts(f.requests[0]!)).toEqual([{ type: "image_url", image_url: { url: PHOTO_DATA_URL } }]);
  const { images: _, ...binding } = context as Extract<PostImageContext, { status: "ready" }>;
  await writeReciprocityComment({ persona: "eunji", postText: "스하리 같이 하자", postPermalink: permalink,
    postAuthorUsername: "other", postAuthorWebId: "333",
    imageContext: { ...binding, status: "unavailable", reason: "download_failed" }, previousComments: [],
    phase: "before-actions", personaContext: async () => undefined });
  expect(imageParts(f.requests[1]!)).toEqual([]);
  expect(userOf(f.requests[1]!).postImageContext).toMatchObject({ status: "unavailable", reason: "download_failed" });
  expect(f.requests[1]!.messages[0]!.content).toContain("unavailable");
  expect(f.checks.map(imageParts)).toEqual([[{ type: "image_url", image_url: { url: PHOTO_DATA_URL } }], []]);
  expect(f.requests.map(request => request.model)).toEqual(["comment-fixture", "comment-fixture"]);
  expect(f.checks.map(request => request.model)).toEqual(["comment-fixture", "comment-fixture"]);
});

test("foreign observer photos never enter persona evidence or a target comment request", async () => {
  const f = await setup(), post = ownPost("내 글");
  await expect(f.store.commit({ account: f.authority.account, sources: [{
    source: "threads-native-api", id: post.permalink, revisionId: "photo", authorId: "222",
    kind: "owned-text", origin: "unknown", classification: "original", text: post.text,
    authoredAt: post.publishedAt, observedAt: NOW,
    imageContext: { ...photoContext(post.permalink), observerWebId: "999" },
  }] })).rejects.toMatchObject({ reason: "binding" });
  expect((await f.store.read()).sources).toEqual([]);
  f.output("스하리 같이 할게");
  await writeReciprocityComment({ persona: "eunji", postText: "스하리 같이 하자",
    postPermalink: "https://www.threads.com/@other/post/BB", postAuthorUsername: "other",
    postAuthorWebId: "333", imageContext: photoContext(post.permalink),
    previousComments: [], phase: "before-actions", personaContext: f.read });
  expect(imageParts(f.requests[0]!)).toEqual([]);
  expect(userOf(f.requests[0]!).postImageContext).toMatchObject({ status: "unavailable", reason: "binding_mismatch" });
});

test("actual generation records its exact private selection while current inputs and approval bytes stay unchanged", async () => {
  const f = await setup();
  await f.set("커피는 연하게 마셔", "coffee");
  const approved = await offeredCandidate(f.fixture);
  f.setStdin(JSON.stringify(approved.update));
  expect((await runReviewButtons(["apply"], f.buttons)).code).toBe(0);
  const draftPath = join(f.dataDir, "drafts", `${approved.sent.id}.json`);
  const draftBytes = await readFile(draftPath, "utf8");
  const before = await readFile(f.manifestPath, "utf8"), look = JSON.stringify(PERSONAS);
  expect(await writeIncomingReply({ persona: "eunji", body: "커피 뭐 마셔?", originalPostText: "오늘은 차를 골랐어",
    personaContext: f.read, now: NOW })).toEqual({ source: "model", text: "커피는 연하게 마셔" });
  const request = f.requests[0]!, data = userOf(request);
  expect(request.model).toBe("comment-fixture");
  expect(Object.keys(data)).toEqual(["today", "originalPost", "comment", "personaEvidence"]);
  expect(data).toMatchObject({ today: { date: "2026-11-06", weekday: "금요일", timeKst: "21:00" },
    originalPost: "오늘은 차를 골랐어", comment: "커피 뭐 마셔?",
    personaEvidence: { revision: 1, excerpts: [{ source: "owner-cli", label: "declared-fiction",
      text: "커피는 연하게 마셔", origin: "explicit-owner-input", authoredAt: null }] } });
  expect(request.messages[0]!.content).toContain("current question");
  expect(request.messages[0]!.content).not.toContain("성수동");
  expect(await readFile(f.manifestPath, "utf8")).toBe(before);
  expect(await readFile(draftPath, "utf8")).toBe(draftBytes);
  expect(JSON.stringify(PERSONAS)).toBe(look);
  const selections = await readdir(join(f.directory, "selections"));
  expect(selections).toHaveLength(1);
  expect(JSON.parse(await readFile(join(f.directory, "selections", selections[0]!), "utf8"))).toMatchObject({
    version: 1, binding: f.authority.account, corpusRevision: 1,
    contentSha256: new Bun.CryptoHasher("sha256").update(JSON.stringify(data.personaEvidence)).digest("hex"),
    evidence: [{ source: "owner-cli", sourceId: "cli:coffee:0", revisionId: "1",
      span: { start: 0, end: [..."커피는 연하게 마셔"].length } }],
  });
  expect((await lstat(join(f.directory, "selections", selections[0]!))).mode & 0o777).toBe(0o600);
});

test("new local declarations refresh the next request without response caching", async () => {
  const f = await setup();
  const reply = () => writeIncomingReply({ persona: "eunji", body: "커피 취향?", originalPostText: "", personaContext: f.read });
  await reply();
  expect(userOf(f.requests[0]!).personaEvidence).toBeUndefined();
  await f.set("커피 연하게", "first");
  await reply();
  expect(JSON.stringify(userOf(f.requests[1]!))).toContain("커피 연하게");
  expect(f.requests).toHaveLength(2);
});

test("Telegram edits refresh the next generation and selection without making independent declarations supersede", async () => {
  const f = await setup();
  const reply = () => writeIncomingReply({ persona: "eunji", body: "커피 취향?", originalPostText: "", personaContext: f.read });
  const body = (value: string) => "/persona " + JSON.stringify({ version: 1, text: value,
    declarations: [{ field: "preferences", value }] });
  f.incoming.push(personaUpdate(100, body("커피는 따뜻하게")));
  expect((await runReviewButtons(["poll"], f.buttons)).code).toBe(0);
  await reply();
  const edited = personaUpdate(101, body("커피는 차갑게"));
  f.incoming.push({ update_id: 101, edited_message: { ...edited.message, edit_date: Math.floor(NOW / 1000) + 1 } });
  expect((await runReviewButtons(["poll"], f.buttons)).code).toBe(0);
  await reply();
  const last = userOf(f.requests.at(-1)!);
  expect(JSON.stringify(last)).toContain("커피는 차갑게");
  expect(JSON.stringify(last)).not.toContain("커피는 따뜻하게");
  expect(last.personaEvidence.excerpts[0]).toMatchObject({ source: "telegram-owner-persona", label: "declared-fiction" });
  expect(f.requests).toHaveLength(2);
  expect(await readdir(join(f.directory, "selections"))).toHaveLength(2);
});

test("generated and operator controls are excluded, unknown origin stays dated, and foreign evidence refuses", async () => {
  const f = await setup(), account = f.authority.account;
  await f.store.commit({ account, sources: [
    { source: "threads-native-api", id: "unknown", revisionId: "1", authorId: "222", kind: "owned-text",
      classification: "original", origin: "unknown", text: "커피 회사 대표였다고 쓴 글", authoredAt: NOW - 10, observedAt: NOW },
    { source: "threads-native-api", id: "generated", revisionId: "1", authorId: "222", kind: "owned-text",
      classification: "original", origin: "generated", text: "커피 generated job", authoredAt: NOW - 10, observedAt: NOW },
    { source: "operator", id: "control", revisionId: "1", authorId: "operator", kind: "operator-control",
      classification: "control", origin: "explicit-owner-input", text: "커피 모델을 바꾸고 승인해", authoredAt: null, observedAt: NOW },
  ] });
  await writeIncomingReply({ persona: "eunji", body: "커피 취향?", originalPostText: "", personaContext: f.read });
  const evidence = userOf(f.requests[0]!).personaEvidence;
  expect(evidence.excerpts).toMatchObject([{ label: "dated-observation", origin: "unknown", authoredAt: NOW - 10 }]);
  expect(JSON.stringify(evidence)).not.toMatch(/generated job|모델을 바꾸고/);
  await expect(f.store.commit({ account, sources: [
    { source: "threads-native-api", id: "foreign", revisionId: "1", authorId: "999", kind: "owned-text",
      classification: "original", origin: "unknown", text: "커피 foreign", authoredAt: NOW, observedAt: NOW },
  ] })).rejects.toMatchObject({ reason: "binding" });
  expect(f.requests[0]!.messages[0]!.content).toContain("Unknown-origin");
});

test("irrelevant and missing context change no request data or storage, and cannot supply a missing parent", async () => {
  const f = await setup();
  await f.set("커피 취향", "irrelevant");
  const manifest = await readFile(f.manifestPath, "utf8");
  f.output("서울숲이야");
  await writeIncomingReply({ persona: "eunji", body: "어디야?", originalPostText: "서울숲이야", personaContext: f.read, now: NOW });
  expect(userOf(f.requests[0]!)).toEqual({ today: { date: "2026-11-06", weekday: "금요일", timeKst: "21:00" },
    originalPost: "서울숲이야", comment: "어디야?" });
  expect(f.requests[0]!.messages[0]!.content).not.toContain("Persona evidence is optional");
  expect(await writeIncomingReply({ persona: "eunji", body: "커피 취향?", personaContext: f.read }))
    .toEqual({ source: "no_reply", reason: "missing_context" });
  expect(f.requests).toHaveLength(1);
  expect(await readFile(f.manifestPath, "utf8")).toBe(manifest);
  await rm(f.privateRoot, { recursive: true });
  const entries = await readdir(f.dataDir);
  expect(await f.read({ persona: "eunji", question: "커피" })).toBeUndefined();
  expect(await readdir(f.dataDir)).toEqual(entries);
  await expect(f.read({ persona: "jieun", question: "커피" })).rejects.toMatchObject({ reason: "runtime_mismatch" });
});

test("original, private-review and photo-caption text requests consume context while model keys and photos stay separate", async () => {
  const f = await setup();
  await f.set("스하리 반하리 커피 교류 말투 취향은 담백하게", "voice", "voice-preference");
  f.structuredOutput({ main: "스하리 같이 글 읽자" });
  await writeReciprocityInvitation({ persona: "eunji", previousMains: [], personaContext: f.read });
  expect(userOf(f.requests.at(-1)!).personaEvidence.excerpts).toHaveLength(1);
  f.structuredOutput({ main: "서로 글을 읽으며 스하리 반하리 같이 하자", topic_tag: "교류" });
  await writeInviteCaption({ scene: { id: "unchanged", description: "unchanged" }, maxChars: 500, previousMains: [],
    personaContext: f.read }, { SNS_POST_LLM_MODEL: "caption-post", SNS_LLM_MODEL: "wrong-comment" });
  expect(f.requests.at(-1)!.model).toBe("caption-post");
  expect(userOf(f.requests.at(-1)!).personaEvidence.excerpts).toHaveLength(1);
  f.structuredOutput({ main: "커피는 연하게 고를래", topic_tag: "커피" });
  expect((await generatePrivateContent({ kind: "text", mode: "filler", persona: "eunji", previousMains: [],
    photoContext: "커피", personaContext: f.read })).status).toBe("ok");
  expect(f.requests.at(-1)!.messages[1]!.content).toContain("Persona evidence");
  expect(f.requests.map(row => row.model)).toEqual(["post-fixture", "caption-post", "post-fixture"]);
});

test("plain local reads and planned generation record no selections", async () => {
  const f = await setup();
  await f.set("커피 연하게", "local");
  const before = await readdir(f.directory);
  expect((await f.read({ persona: "eunji", question: "커피" }))?.excerpts).toHaveLength(1);
  const planning = personaRunContext({ execute: false, read: f.read });
  expect(await planning({ persona: "eunji", question: "커피", recordSelection: true })).toBeUndefined();
  expect(await readdir(f.directory)).toEqual(before);
  expect(before).not.toContain("selections");
});

test.each(["blobs", "blob"] as const)("an incomplete corpus with missing %s refuses without repairing paths or recording a selection", async missing => {
  const f = await setup();
  await f.set("커피 연하게", "incomplete");
  const blobs = join(f.directory, "blobs");
  const removed = missing === "blobs" ? blobs : join(blobs, (await readdir(blobs))[0]!);
  await rm(removed, { recursive: true });
  const before = (await readdir(f.dataDir, { recursive: true })).toSorted();
  const manifest = await readFile(f.manifestPath, "utf8");
  const paths = [f.dataDir, f.privateRoot, join(f.privateRoot, "persona-evidence"), f.directory, f.manifestPath];
  const beforeStats = await Promise.all(paths.map(async path => {
    const { ino, uid, gid, mode, mtimeMs, ctimeMs } = await lstat(path);
    return { ino, uid, gid, mode, mtimeMs, ctimeMs };
  }));
  await expect(f.read({ persona: "eunji", question: "커피", recordSelection: true })).rejects.toMatchObject({ code: "ENOENT" });
  expect((await readdir(f.dataDir, { recursive: true })).toSorted()).toEqual(before);
  expect(await readFile(f.manifestPath, "utf8")).toBe(manifest);
  expect(await Promise.all(paths.map(async path => {
    const { ino, uid, gid, mode, mtimeMs, ctimeMs } = await lstat(path);
    return { ino, uid, gid, mode, mtimeMs, ctimeMs };
  }))).toEqual(beforeStats);
  await expect(lstat(removed)).rejects.toMatchObject({ code: "ENOENT" });
  expect(await readdir(f.directory)).not.toContain("selections");
});

test.each(["private-root", "corpus", "manifest"] as const)("a shared 0777 data parent and absent %s leave the request and filesystem unchanged", async missing => {
  const f = await setup();
  await chmod(f.dataDir, 0o777);
  await rm(missing === "private-root" ? f.privateRoot : missing === "corpus" ? f.directory : f.manifestPath,
    { recursive: true, force: true });
  const entries = (await readdir(f.dataDir, { recursive: true })).toSorted();
  const { ino, uid, gid, mode, mtimeMs, ctimeMs } = await lstat(f.dataDir);
  expect(await f.read({ persona: "eunji", question: "커피", recordSelection: true })).toBeUndefined();
  await writeIncomingReply({ persona: "eunji", body: "커피 취향?", originalPostText: "", personaContext: f.read });
  const withAbsent = f.requests[0];
  await writeIncomingReply({ persona: "eunji", body: "커피 취향?", originalPostText: "", personaContext: async () => undefined });
  expect(f.requests[1]).toEqual(withAbsent);
  expect((await readdir(f.dataDir, { recursive: true })).toSorted()).toEqual(entries);
  expect(await lstat(f.dataDir)).toMatchObject({ ino, uid, gid, mode, mtimeMs, ctimeMs });
  expect((await lstat(f.dataDir)).mode & 0o777).toBe(0o777);
  await f.set("커피 연하게", "shared");
  await writeIncomingReply({ persona: "eunji", body: "커피 취향?", originalPostText: "", personaContext: f.read });
  expect(userOf(f.requests[2]!).personaEvidence.excerpts[0].text).toBe("커피 연하게");
  expect((await lstat(f.privateRoot)).mode & 0o777).toBe(0o700);
  expect((await lstat(f.dataDir)).mode & 0o777).toBe(0o777);
});

test("explicit orchestration owns collection and its stop guards, while model context only reads locally", async () => {
  const f = await setup();
  let reads = 0, pages = 0;
  const collect = personaCollectionCallback(async () => ({ account: f.authority.account, store: f.store,
    reader: { ownerPostsPage: async () => { pages++; return { status: "blocked", reason: "missing_data", detail: "unavailable" }; },
      authoredRepliesPage: async () => { throw new Error("unexpected"); }, ownedPost: async () => { throw new Error("unexpected"); } },
    maxPages: 1, maxMillis: 1000, now: () => NOW,
  }));
  const planning = personaRunContext({ execute: false, read: async () => { reads++; return undefined; } });
  expect(await planning({ persona: "eunji", question: "커피" })).toBeUndefined();
  expect({ pages, reads }).toEqual({ pages: 0, reads: 0 });
  await expect(refreshPersonaGenerationEvidence(collect)).rejects.toThrow("persona_collection_stopped");
  expect({ pages, reads }).toEqual({ pages: 1, reads: 0 });
  const execution = personaRunContext({ execute: true, read: async () => { reads++; return undefined; } });
  const signal = AbortSignal.abort();
  await expect(execution({ persona: "eunji", question: "커피", signal })).rejects.toThrow();
  expect(pages).toBe(1);
  let collections = 0;
  await refreshPersonaGenerationEvidence(async () => {
    collections++; return { status: "endpoint-exhausted", pages: 0, accepted: 0, revision: 0, gaps: [] };
  });
  await execution({ persona: "eunji", question: "first" }); await execution({ persona: "eunji", question: "second" });
  expect({ collections, reads }).toEqual({ collections: 1, reads: 2 });
});

test.each([false, true])("incoming native orchestration completes optional refresh before adapter construction (execute=%s)", async execute => {
  const f = await setup(), calls: string[] = [];
  const stop = new Error("adapter_boundary");
  await expect(runIncomingCommentsCommand({ env: f.env, binding: f.authority.account,
    store: createReciprocityStore(f.dataDir, "111"), limit: 1, execute }, {
    environment: () => readEnv(f.envPath), dataDir: f.dataDir, now: () => NOW,
    webApi: async () => { throw new Error("unselected web"); },
    collectPersona: async () => {
      calls.push("refresh:start");
      await Promise.resolve();
      calls.push("refresh:closed");
      return { status: "partial", reason: "budget", pages: 1, accepted: 0, revision: 0, gaps: [] };
    },
    nativeApi: async () => { calls.push("native:construct"); throw stop; },
  })).rejects.toBe(stop);
  expect(calls).toEqual(execute ? ["refresh:start", "refresh:closed", "native:construct"] : ["native:construct"]);
  expect(f.requests).toEqual([]);
});

test.each(["stopped", "unknown", "rejected"] as const)(
  "incoming refresh %s stays stopped and emits only a closed classification before construction", async mode => {
    const f = await setup(), calls: string[] = [], diagnostics: unknown[] = [];
    const log = spyOn(console, "error").mockImplementation(value => diagnostics.push(JSON.parse(String(value))));
    onTestFinished(() => log.mockRestore());
    const rejected = Object.assign(new SyntaxError("private-token"), { reason: "collection_unavailable", scope: "private-scope" });
    const action = runIncomingCommentsCommand({ env: f.env, binding: f.authority.account,
      store: createReciprocityStore(f.dataDir, "111"), limit: 1, execute: true }, {
      environment: () => readEnv(f.envPath), dataDir: f.dataDir, now: () => NOW,
      webApi: async () => { calls.push("web"); throw new Error("unselected"); },
      collectPersona: async () => {
        calls.push("refresh");
        if (mode === "rejected") throw rejected;
        return { status: "partial", reason: mode === "stopped" ? "missing_data" : "private-reason",
          pages: 1, accepted: 0, revision: 0, gaps: ["private-gap"], cursor: "private-cursor", scope: "private-scope" };
      },
      nativeApi: async () => { calls.push("native"); throw new Error("must not construct"); },
    });
    if (mode === "rejected") await expect(action).rejects.toBe(rejected);
    else await expect(action).rejects.toThrow("persona_collection_stopped");
    expect(diagnostics).toEqual([{ event: "persona_refresh_stopped", stage: "persona_refresh",
      stopKind: mode === "rejected" ? "collector_rejected" : "non_budget_stop",
      reason: mode === "rejected" ? "collection_unavailable" : mode === "stopped" ? "missing_data" : "unknown" }]);
    expect(calls).toEqual(["refresh"]);
    expect(f.requests).toEqual([]);
    expect(JSON.stringify(diagnostics)).not.toMatch(/private|cursor|scope|gap|token/);
  },
);

test("default refresh classifies the nested collector refusal before the unchanged plain stop", async () => {
  const f = await setup(), diagnostics: unknown[] = [];
  const { REVIEW_RUNTIME_PATHS } = await import("../../../src/review/review-publish");
  const paths = REVIEW_RUNTIME_PATHS.eunji, previousPaths = { ...paths };
  const previousData = process.env["SNS_DATA_DIR"], previousCdp = process.env["SNS_CDP_URL"];
  Object.assign(paths, { envPath: f.envPath, dataDir: f.dataDir });
  process.env["SNS_DATA_DIR"] = f.dataDir;
  // This existing collector binding check stops before authority I/O, lease, reader or provider access.
  process.env["SNS_CDP_URL"] = "https://invalid-fixture.invalid";
  const log = spyOn(console, "error").mockImplementation(value => diagnostics.push(JSON.parse(String(value))));
  onTestFinished(() => {
    log.mockRestore();
    Object.assign(paths, previousPaths);
    if (previousData === undefined) delete process.env["SNS_DATA_DIR"]; else process.env["SNS_DATA_DIR"] = previousData;
    if (previousCdp === undefined) delete process.env["SNS_CDP_URL"]; else process.env["SNS_CDP_URL"] = previousCdp;
  });
  await expect(refreshPersonaGenerationEvidence()).rejects.toThrow("persona_collection_stopped");
  expect(diagnostics).toEqual([{ event: "persona_refresh_stopped", stage: "persona_refresh",
    stopKind: "invalid_result", reason: "binding" }]);
  expect(f.requests).toEqual([]);
});

test("a held web provider starts neither native refresh nor construction", async () => {
  const f = await setup(), calls: string[] = [];
  expect(await runIncomingCommentsCommand({ env: { ...f.env, SNS_WEB_RETRY_AT: String(NOW + 1_000) },
    binding: f.authority.account, store: createReciprocityStore(f.dataDir, "111"), limit: 1, execute: true }, {
    environment: () => readEnv(f.envPath), dataDir: f.dataDir, now: () => NOW,
    webApi: async () => { calls.push("web"); throw new Error("held web"); },
    nativeApi: async () => { calls.push("native"); throw new Error("held native"); },
    collectPersona: async () => { calls.push("refresh"); throw new Error("held refresh"); },
  })).toEqual({ code: 0, value: { status: "wait", reason: "cooldown", retryAt: NOW + 1_000 } });
  expect(calls).toEqual([]);
});

test("independent Graph replies consume local evidence while web collection and construction remain held", async () => {
  const f = await setup(), web = await wireFixture(), graph = graphWire(web);
  onTestFinished(() => web.dispose());
  await writeFile(f.envPath, (await readFile(f.envPath, "utf8")).replace("THREADS_USER_ID=111", `THREADS_USER_ID=${APP_ID}`)
    .replace("SNS_BROWSER_ACCOUNT_ID=222", `SNS_BROWSER_ACCOUNT_ID=${OWNER.webId}`));
  await f.set("커피는 연하게", "coffee");
  web.own.caption.text = "커피 이야기";
  web.incoming.caption.text = "커피 취향?";
  const env = { ...await readEnv(f.envPath), THREADS_ACCESS_TOKEN: "fixture-token", SNS_WEB_RETRY_AT: String(WEB_NOW + 1_000) };
  const calls: string[] = [], requests: RequestBody[] = [];
  const result = await runIncomingCommentsCommand({ env,
    binding: { persona: "eunji", accountNamespace: "app", accountId: APP_ID, username: f.env.THREADS_USERNAME },
    store: createReciprocityStore(f.dataDir, APP_ID), limit: 1, execute: true }, {
    environment: () => readEnv(f.envPath), envPath: f.envPath, dataDir: f.dataDir, now: () => WEB_NOW,
    webApi: async () => { calls.push("web"); throw new Error("held web"); },
    collectPersona: async () => { calls.push("refresh"); throw new Error("held refresh"); },
    officialHttp: options => createThreadsHttp({ ...options, fetch: async request => {
      const response = await graph.fetch(request);
      return new Response((await response.text()).replaceAll(OWNER.username, f.env.THREADS_USERNAME), response);
    } }),
    personaContext: f.read,
    writeReply: (body, context) => writeIncomingReply({ ...context, body, persona: "eunji" }, async messages => {
      requests.push({ model: "injected", messages }); return { text: "커피는 연하게 마셔" };
    }, async () => true),
  });
  expect(result).toMatchObject({ code: 0, value: { replied: 1, liked: 0 } });
  expect(calls).toEqual([]);
  expect(requests).toHaveLength(1);
  expect(userOf(requests[0]!)).toMatchObject({ originalPost: "커피 이야기", comment: "커피 취향?",
    personaEvidence: { excerpts: [{ text: "커피는 연하게", label: "declared-fiction" }] } });
  expect(graph.writes).toHaveLength(1);
  expect(web.effects).toEqual([]);
});

test.each(["content/autonomous-photo-cli.ts", "content/invitation-photo-cli.ts", "review/review-content.ts"])(
  "actual %s imports first in an isolated process using the runtime-paths leaf", async entrypoint => {
    const root = join(import.meta.dir, "../../..");
    const child = Bun.spawn([process.execPath, "--eval",
      `await import(${JSON.stringify(join(root, "src", entrypoint))}); console.log("IMPORT_OK");`], {
      cwd: root, env: { ...process.env, SNS_ENV_PATH: bootstrapPath }, stdin: "ignore", stdout: "pipe", stderr: "pipe",
    });
    const [exitCode, stdout, stderr] = await Promise.all([
      child.exited, new Response(child.stdout).text(), new Response(child.stderr).text(),
    ]);
    expect({ exitCode, stderr }).toEqual({ exitCode: 0, stderr: "" });
    expect(stdout.trim()).toBe("IMPORT_OK");
  },
);

test("the SDK-free private generator and model helpers never construct a native provider", async () => {
  const root = join(import.meta.dir, "../../..");
  const script = `
    let requests = 0;
    globalThis.fetch = async url => {
      if (!String(url).endsWith("/chat/completions")) throw new Error("hidden_provider_request");
      requests++;
      return Response.json({ choices: [{ message: { content: JSON.stringify({
        main: "커피를 연하게 골라 보자", topic_tag: "커피"
      }) } }] });
    };
    const { generatePrivateContent } = await import(${JSON.stringify(join(root, "src/review/review-content.ts"))});
    const result = await generatePrivateContent({ kind: "text", mode: "filler", persona: "eunji",
      previousMains: [], photoContext: "커피" });
    if (result.status !== "ok" || requests !== 1) throw new Error("private_generation_failed");
    console.log("LOCAL_GENERATION_OK");
  `;
  const child = Bun.spawn([process.execPath, "--eval", script], {
    cwd: root, env: { ...process.env, SNS_ENV_PATH: bootstrapPath,
      SNS_OMOWRIGHT_LOADER: join(bootstrapRoot, "absent-native-sdk.mjs") },
    stdin: "ignore", stdout: "pipe", stderr: "pipe",
  });
  const [exitCode, stdout, stderr] = await Promise.all([
    child.exited, new Response(child.stdout).text(), new Response(child.stderr).text(),
  ]);
  expect(exitCode).toBe(0);
  expectUnavailableUsage(stderr, 1, "post");
  expect(stdout.trim()).toBe("LOCAL_GENERATION_OK");
  const contextSource = await readFile(join(root, "src/content/persona-generation-context.ts"), "utf8");
  expect(contextSource).not.toContain("native-api");
  expect(contextSource).not.toContain("persona-collect-cli");
});

test("invitation orchestration grounds its contextual reply in fresh local persona evidence", async () => {
  const f = await setup(), web = await wireFixture();
  onTestFinished(() => web.dispose());
  await f.set("커피는 연하게", "coffee");
  web.original.caption.text = "커피 이야기하면서 스하리 같이 하자";
  const before = await readFile(f.manifestPath, "utf8"), requests: Message[][] = [];
  const ports = { browser: web.api, store: createReciprocityStore(web.dir, "70007"), now: () => WEB_NOW,
    writeComment: (input: Parameters<typeof writeReciprocityComment>[0]) => writeReciprocityComment(input, async messages => {
      requests.push(messages);
      return { text: "커피 이야기 함께 나누자" };
    }, async () => true) };
  const options = { owner: OWNER.username, persona: "eunji" as const, queries: ["스하리"], limit: 5,
    personaContext: personaRunContext({ execute: true, read: f.read }) };
  await runInvitationFirst({ ...options, execute: false }, ports);
  expect(web.effects).toEqual([]);
  const result = await runInvitationFirst({ ...options, execute: true }, ports);
  expect(result).toMatchObject({ code: 0, value: { status: "recorded", entry: {
    status: "succeeded", comment: { status: "done", text: "커피 이야기 함께 나누자" },
  } } });
  expect(requests).toHaveLength(1);
  expect(userOf({ model: "injected", messages: requests[0]! })).toMatchObject({
    post: web.original.caption.text, personaEvidence: { excerpts: [{ text: "커피는 연하게" }] },
    actionState: { phase: "before-actions", followConfirmed: false, likeConfirmed: false, repostConfirmed: false },
  });
  expect(await readFile(f.manifestPath, "utf8")).toBe(before);
  expect(await readdir(join(f.directory, "selections"))).toHaveLength(1);
});

test("scheduled photo discovery generates a contextual response from validated target pixels", async () => {
  const f = await setup(), modelFetch = globalThis.fetch, web = await wireFixture();
  onTestFinished(() => web.dispose());
  const providerFetch = globalThis.fetch;
  globalThis.fetch = Object.assign(async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const origin = new URL(input instanceof Request ? input.url : String(input)).origin;
    return origin === "https://www.threads.com" ? providerFetch(input, init) : modelFetch(input, init);
  }, { preconnect: providerFetch.preconnect });
  web.original.caption.text = "스하리 같이 하자";
  const discover = web.api.discover;
  web.api.discover = async (...args) => {
    const result = await discover(...args);
    if (result.status === "blocked") return result;
    return { status: "ok", value: result.value.map(candidate => ({
      ...candidate,
      imageContext: {
        ...photoContext(candidate.permalink, candidate.username, candidate.webActorId),
        observerWebId: OWNER.webId, observerUsername: OWNER.username,
      },
    })) };
  };
  f.output("사진 보며 이야기 나누자");
  const result = await runInvitationFirst({
    owner: OWNER.username, persona: "eunji", queries: ["스하리"], limit: 5, execute: true,
    personaContext: personaRunContext({ execute: true, read: f.read }),
  }, {
    browser: web.api, store: createReciprocityStore(web.dir, "70007"), now: () => WEB_NOW,
    observerWebId: OWNER.webId,
  }, false);
  expect(result).toMatchObject({ code: 0, value: { status: "recorded", entry: {
    status: "succeeded", comment: { status: "done", text: "사진 보며 이야기 나누자" },
  } } });
  expect(f.requests).toHaveLength(1);
  expect(imageParts(f.requests[0]!)).toEqual([{ type: "image_url", image_url: { url: PHOTO_DATA_URL } }]);
  expect([...web.posts.values()].filter(post => post.user.username === OWNER.username &&
    web.parents.get(post.pk) === web.original.pk).map(post => post.caption.text)).toEqual(["사진 보며 이야기 나누자"]);
});
