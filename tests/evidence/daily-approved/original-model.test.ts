import { expect, test } from "bun:test";
import { writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { object } from "../../../src/engagement/api";
import { PERSONAS } from "../../../src/config/personas";
import { DEFAULT_COMMENT_MODEL, DEFAULT_MODEL_CHAIN, DEFAULT_POST_LLM_MODEL } from "../../../src/config/models";
import { validCaption, writeInviteCaption } from "../../../src/content/invitation-photo";
import { RETURN_PROMISE } from "../../../src/content/invitation-caption";
import { originalPostLength } from "../../../src/content/writer";
import { expectUnavailableUsage } from "../model-usage/fixture";
import { expectStrictChat } from "../shared/chat-format";
import { createTempDir, removeTempDir } from "../shared/temp-dir";

const EMPTY = { drafts: [], protectedMains: [] };
const LONG = "스하리 같이 할 스친 있으면 편하게 얘기하자. 서로 글 읽다가 할 말이 생기면 한마디씩 보태도 좋고.\n\n" +
  "길게 얘기하는 날도 있고 짧게 인사만 하는 날도 있겠지. 반하리로 천천히 알아가자.";
const WRITER = resolve(import.meta.dir, "../../../src/content/writer.ts");
const REPLY = resolve(import.meta.dir, "../../../src/content/incoming-reply.ts");
const CONTENT = resolve(import.meta.dir, "../../../src/review/review-content.ts");

/** Real runtime-file and HTTP boundaries; only the external model service is fake. */
async function modelRun(expression: string, outputs: readonly string[], postModel?: string, commentModel: string | null = "comment-model") {
  const root = await createTempDir("original-model-");
  const requests: Record<string, unknown>[] = [], checks: Record<string, unknown>[] = [];
  let index = 0;
  const server = Bun.serve({
    port: 0,
    async fetch(request) {
      if (new URL(request.url).pathname.endsWith("/models")) return new Response(null, { status: 404 });
      const body: unknown = await request.json();
      if (!object(body)) throw new TypeError("Invalid model request");
      const format = body.response_format;
      if (object(format) && object(format.json_schema) && format.json_schema.name === "comment_grounding") {
        checks.push(body);
        return Response.json({ choices: [{ message: { content: JSON.stringify({ unsupported: "", grounded: true, dealClaims: [], recordLowSourceLine: "", calendar: [] }) } }] });
      }
      requests.push(body);
      return Response.json({ choices: [{ message: { content: outputs[Math.min(index++, outputs.length - 1)] } }] });
    },
  });
  try {
    const envPath = join(root, "runtime.env");
    await writeFile(envPath, `SNS_PERSONA=eunji\nSNS_LLM_BASE_URL=${server.url.origin}\n${commentModel === null ? "" : `SNS_LLM_MODEL=${commentModel}\n`}` +
      `CLIPROXY_API_KEY=fixture-only\n${postModel === undefined ? "" : `SNS_POST_LLM_MODEL=${postModel}\n`}`);
    const program = `
      const writer = await import(${JSON.stringify(WRITER)});
      const { writeIncomingReply } = await import(${JSON.stringify(REPLY)});
      const { generatePrivateContent } = await import(${JSON.stringify(CONTENT)});
      try { console.log(JSON.stringify({ status: "ok", value: await (${expression}) })); }
      catch (error) { console.log(JSON.stringify({ status: "error", message: error.message, reason: error.reason })); }
    `;
    const child = Bun.spawn([process.execPath, "--eval", program], {
      env: { ...process.env, SNS_ENV_PATH: envPath }, stdin: "ignore", stdout: "pipe", stderr: "pipe",
    });
    const [code, stdout, stderr] = await Promise.all([
      child.exited, new Response(child.stdout).text(), new Response(child.stderr).text(),
    ]);
    expect(code).toBe(0);
    // A rejected comment is logged once per attempt, and a model that breaks the schema hands over with one fallback row.
    expectUnavailableUsage(stderr.split("\n").filter(line =>
      !line.includes('"comment_rejected"') && !line.includes('"model_fallback"')).join("\n"), requests.length + checks.length);
    const result: unknown = JSON.parse(stdout);
    return { result, models: requests.map(request => request.model), requests, checks };
  } finally {
    await server.stop(true);
    await removeTempDir(root);
  }
}

test.each([undefined, "owner-post-model"].flatMap(postModel =>
  [null, "", "owner-comment-model"].map(commentModel => ({ postModel, commentModel }))))(
  "originals and generated comments and replies select independent models: $postModel / $commentModel", async ({ postModel, commentModel }) => {
  const { result, models, requests, checks } = await modelRun(`(async () => {
    const filler = await generatePrivateContent({kind:"text",mode:"filler",persona:"eunji",previousMains:[]});
    const invitation = await writer.writeReciprocityInvitation({persona:"eunji",previousMains:[]});
    const comment = await writer.writeReciprocityComment({persona:"eunji",postText:"스하리 같이 하자",previousComments:[],phase:"before-actions"});
    const reply = await writeIncomingReply({persona:"eunji",body:"반가워",originalPostText:"같이 얘기하자"});
    return {filler,invitation,comment,reply};
  })()`, [
    JSON.stringify({ main: LONG, topic_tag: "스친교류" }),
    JSON.stringify({ main: LONG }), JSON.stringify({ text: "스하리 같이 가자[cite: 1]" }), JSON.stringify({ text: "댓글 반가워 [cite: 1]" }),
  ], postModel, commentModel);
  expect(models).toEqual([postModel ?? DEFAULT_POST_LLM_MODEL, postModel ?? DEFAULT_POST_LLM_MODEL,
    commentModel || DEFAULT_COMMENT_MODEL, commentModel || DEFAULT_COMMENT_MODEL]);
  expect(checks.map(check => check.model)).toEqual([commentModel || DEFAULT_COMMENT_MODEL, commentModel || DEFAULT_COMMENT_MODEL]);
  for (const check of checks) expectStrictChat(check, "comment_grounding");
  expectStrictChat(requests[0], "filler_post", { topic_tag: { maxLength: 50 } });
  expectStrictChat(requests[1], "reciprocity_invitation");
  expectStrictChat(requests[2], "reciprocity_comment", { text: { maxLength: 60 } });
  expectStrictChat(requests[3], "incoming_reply", { text: { maxLength: 20 } });
  expect(result).toMatchObject({ status: "ok", value: {
    filler: { status: "ok", main: LONG }, invitation: { main: `${LONG}\n${RETURN_PROMISE}` },
    comment: "스하리 같이 가자", reply: { text: "댓글 반가워", source: "model" },
  } });
});

test.each([60, 61])("Generated comments retain their independent limit at %s characters", async size => {
  const comment = "스하리" + "가".repeat(size - 3);
  const { result, models } = await modelRun(
    'writer.writeReciprocityComment({persona:"eunji",postText:"스하리 같이 하자",previousComments:[],phase:"before-actions"})',
    [JSON.stringify({ text: comment })], "owner-post-model", null);
  // An over-long comment is written once more before the target is skipped.
  expect(models).toEqual(size === 60 ? [DEFAULT_COMMENT_MODEL] : [DEFAULT_COMMENT_MODEL, DEFAULT_COMMENT_MODEL]);
  expect(result).toMatchObject(size === 60 ? { status: "ok", value: comment } : { status: "error", reason: "invalid_comment" });
});

test.each([20, 21])("Ordinary replies retain their independent limit at %s characters", async size => {
  const reply = "가".repeat(size);
  const { result, models } = await modelRun('writeIncomingReply({persona:"eunji",body:"반가워",originalPostText:"같이 얘기하자"})',
    [JSON.stringify({ text: reply })], "owner-post-model", null);
  expect(models).toEqual([DEFAULT_COMMENT_MODEL]);
  expect(result).toMatchObject({ status: "ok", value: size === 20
    ? { text: reply, source: "model" } : { source: "no_reply", reason: "unsupported_reply" } });
});

const BODY_CASES = (["filler", "invitation"] as const).flatMap(kind => [500, 501].map(size => ({ kind, size })));
test.each(BODY_CASES)("$kind enforces the provider body limit at $size characters", async ({ kind, size }) => {
    const prefix = kind === "invitation" ? "스하리 반하리 " : "편하게 얘기하자 ";
    const reserved = kind === "invitation" ? [...RETURN_PROMISE].length + 1 : 0;
    const main = prefix + "가".repeat(size - [...prefix].length - reserved);
    const output = JSON.stringify(kind === "filler" ? { main, topic_tag: "생활" } : { main });
    const expression = kind === "filler" ? 'writer.writeFillerPost([],[],{persona:"eunji"})'
      : 'writer.writeReciprocityInvitation({persona:"eunji",previousMains:[]})';
    const { result } = await modelRun(expression, [output]);
    expect(result).toMatchObject(size === 500
      ? { status: "ok", value: { main: kind === "invitation" ? `${main}\n${RETURN_PROMISE}` : main } }
      : { status: "error" });
});

test.each([{ emoji: "😀", bytes: 4 }, { emoji: "👩‍💻", bytes: 11 }])("original generation counts emoji bytes at the provider limit: $emoji", async ({ emoji, bytes }) => {
  const main = "가".repeat(500 - bytes) + emoji;
  const { result } = await modelRun('writer.writeFillerPost([],[],{persona:"eunji"})',
    [JSON.stringify({ main: `${main}가`, topic_tag: "생활" }), JSON.stringify({ main, topic_tag: "생활" })]);
  expect(result).toMatchObject({ status: "ok", value: { main } });
});

test.each(["가", "a"])("500 general characters remain valid independently of UTF-8 size: %s", async character => {
  const main = character.repeat(500);
  const { result } = await modelRun('writer.writeFillerPost([],[],{persona:"eunji"})',
    [JSON.stringify({ main: main + character, topic_tag: "생활" }), JSON.stringify({ main, topic_tag: "생활" })]);
  expect(result).toMatchObject({ status: "ok", value: { main } });
});

test.each([
  { postModel: undefined, maxChars: 500, previousMains: [] },
  { postModel: "owner-caption-model", maxChars: 280,
    previousMains: Array.from({ length: 25 }, (_, index) => `synthetic previous caption ${index}`) },
  { postModel: DEFAULT_POST_LLM_MODEL, maxChars: 500, previousMains: [] },
])("photo captions preserve their request and composition contract: $postModel / $maxChars", async ({ postModel, maxChars, previousMains }) => {
  const requests: unknown[] = [];
  const server = Bun.serve({ port: 0, async fetch(request) {
    if (new URL(request.url).pathname.endsWith("/models")) return new Response(null, { status: 404 });
    requests.push(await request.json());
    if (postModel === DEFAULT_POST_LLM_MODEL && requests.length === 1)
      return Response.json({ error: { message: "fixture unavailable" } }, { status: 503 });
    return Response.json({ choices: [{ message: { content: JSON.stringify({ main: LONG, topic_tag: "스친교류" }) } }] });
  } });
  try {
    const caption = validCaption(await writeInviteCaption({
      scene: { id: "synthetic-scene", description: "synthetic scene data" }, maxChars, previousMains, personaContext: async () => undefined,
    }, { SNS_LLM_BASE_URL: server.url.origin, SNS_LLM_MODEL: "comment-model",
      ...(postModel === undefined ? {} : { SNS_POST_LLM_MODEL: postModel }) }), EMPTY);
    expect(requests).toMatchObject(postModel === DEFAULT_POST_LLM_MODEL
      ? [{ model: DEFAULT_POST_LLM_MODEL }, { model: DEFAULT_MODEL_CHAIN[0] }] : [{ model: postModel ?? DEFAULT_POST_LLM_MODEL }]);
    for (const request of requests) expectStrictChat(request, "photo_invitation_caption", { topic_tag: { maxLength: 50 } });
    const request = requests[0];
    if (!object(request) || !Array.isArray(request["messages"])) throw new TypeError("Invalid caption request");
    const messages: unknown[] = request["messages"];
    expect(messages).toEqual([
      { role: "system", content: expect.any(String) },
      { role: "user", content: JSON.stringify({ previous: previousMains.slice(-20) }) },
    ]);
    const system = object(messages[0]) ? messages[0]["content"] : undefined;
    if (typeof system !== "string") throw new TypeError("Invalid caption system message");
    expect(system).toContain(`${maxChars - [...RETURN_PROMISE].length - 1}자`);
    expect(system).toContain(PERSONAS.eunji.name);
    for (const profileData of [
      ...PERSONAS.eunji.profile.split(/[.!?]\s*/u).filter(Boolean),
      ...PERSONAS.eunji.bio.split("\n"),
      PERSONAS.eunji.look,
    ]) {
      expect(system, "caption request excludes profile data").not.toContain(profileData);
    }
    expect(system).not.toContain("synthetic scene data");
    expect(caption).toEqual({ main: `${LONG}\n${RETURN_PROMISE}`, topicTag: "스친교류" });
    expect(caption.main.split(RETURN_PROMISE)).toHaveLength(2);
    expect(originalPostLength(caption.main)).toBeLessThanOrEqual(maxChars);
  } finally { await server.stop(true); }
});

test("short originals stay short without padding", async () => {
  const { result } = await modelRun('writer.writeFillerPost([],[],{persona:"eunji"})',
    [JSON.stringify({ main: "이 색 어때", topic_tag: "네일" })]);
  expect(result).toMatchObject({ status: "ok", value: { main: "이 색 어때" } });
});

test("non-JSON and wrong-shaped originals consume a retry without recycling raw output", async () => {
  const raw = '결과는 이래: {"main":"raw sentinel","topic_tag":"생활"}';
  const { result, requests } = await modelRun('writer.writeFillerPost([],[],{persona:"eunji"})',
    [raw, JSON.stringify({ main: "wrong shape", topic_tag: "생활", extra: 1 }), JSON.stringify({ main: "새 문장", topic_tag: "생활" })]);
  expect(result).toMatchObject({ status: "ok", value: { main: "새 문장" } });
  expect(requests).toHaveLength(3);
  requests.forEach(request => expectStrictChat(request, "filler_post"));
  expect(JSON.stringify(requests)).not.toContain("raw sentinel");
  expect(JSON.stringify(requests)).not.toContain("wrong shape");
});

test("invalid interaction output is discarded instead of becoming a published comment or reply", async () => {
  const { result } = await modelRun(`(async () => ({
    comment: await writer.writeReciprocityComment({persona:"eunji",postText:"스하리 같이 하자",previousComments:[]})
      .catch(error => error.reason),
    reply: await writeIncomingReply({persona:"eunji",body:"반가워",originalPostText:"같이 얘기하자"}),
  }))()`, ["스하리 같이 하자", '{"text":42}']);
  expect(result).toEqual({ status: "ok", value: {
    comment: "invalid_comment", reply: { source: "no_reply", reason: "unsupported_reply" },
  } });
});
