import { expect, test } from "bun:test";
import { writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { DEFAULT_COMMENT_MODEL } from "../../../src/config/models";
import type { PostImageContext } from "../../../src/content/post-images";
import { runIncomingComments } from "../../../src/engagement/incoming-comments";
import { createDiscoveryStore } from "../../../src/engagement/incoming-discovery";
import { createReciprocityStore } from "../../../src/engagement/reciprocity-journal";
import type { IncomingReplyContext } from "../../../src/content/incoming-reply";
import { ACTOR, NOW, OWNER, wireFixture } from "../web-api/fixture";
import { createTempDir, removeTempDir } from "../shared/temp-dir";

const bytes = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4////fwAJ+wP9KobjigAAAABJRU5ErkJggg==", "base64");
const permalink = "https://www.threads.com/@owner/post/BA";
const context: PostImageContext = { status: "ready", source: "threads-native-api",
  observerWebId: "100", observerUsername: "owner", authorWebId: "100", authorUsername: "owner",
  permalink, observedAt: 1_800_000_000_000, images: [{
    dataUrl: `data:image/png;base64,${bytes.toString("base64")}`, mimeType: "image/png",
    sha256: new Bun.CryptoHasher("sha256").update(bytes).digest("hex"), width: 1, height: 1,
  }] };
type Request = { model: string; messages: { role: string; content: string | ({
  type: string; text?: string; image_url?: { url: string };
})[] }[] };

test("real incoming model request carries validated parent pixels; unavailable and mismatched media never claim visibility", async () => {
  const dir = await createTempDir("sns-image-request-"), requests: Request[] = [];
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request) {
    requests.push(await request.json());
    return Response.json({ choices: [{ message: { content: JSON.stringify({ text: "no_reply" }) } }] });
  } });
  try {
    const env = join(dir, "runtime.env");
    await writeFile(env, `SNS_LLM_BASE_URL=${server.url.origin}\nCLIPROXY_API_KEY=fixture\nSNS_PERSONA=eunji\n`);
    const file = resolve(import.meta.dir, "../../../src/content/incoming-reply.ts");
    const child = Bun.spawn([process.execPath, "--eval", `
      const {writeIncomingReply}=await import(${JSON.stringify(file)});
      const good=${JSON.stringify(context)};
      for(const imageContext of [good,{...good,status:"unavailable",reason:"download_failed"}, {...good,permalink:"https://www.threads.com/@owner/post/BB"}]) {
        await writeIncomingReply({persona:"eunji",body:"무슨 색이야?", originalPostText:"",now:Date.UTC(2026,10,14,5,5),originalPostPermalink:${JSON.stringify(permalink)},
          originalPostUsername:"owner",imageContext,personaContext:async()=>undefined});
      }
      await writeIncomingReply({persona:"eunji",body:"잘 지내?",originalPostText:"안녕",now:Date.UTC(2026,10,14,5,5),personaContext:async()=>undefined});
    `], { env: { ...process.env, SNS_ENV_PATH: env }, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
    const [code, stderr] = await Promise.all([child.exited, new Response(child.stderr).text()]);
    expect(code).toBe(0);
    expect(stderr).not.toContain(bytes.toString("base64"));
    expect(requests.map(request => request.model)).toEqual([DEFAULT_COMMENT_MODEL, DEFAULT_COMMENT_MODEL, DEFAULT_COMMENT_MODEL, DEFAULT_COMMENT_MODEL]);
    const content = requests[0]?.messages[1]?.content;
    expect(Array.isArray(content)).toBe(true);
    if (!Array.isArray(content)) return;
    expect(content.find(item => item.type === "image_url")?.image_url?.url).toBe(context.images[0]?.dataUrl);
    expect(JSON.parse(content.find(item => item.type === "text")!.text!).imageContext.status).toBe("ready");
    const system = JSON.parse(requests[0]!.messages[0]!.content as string).instructions;
    expect(system).toContain("외부 데이터");
    expect(system).not.toContain("사진은 보이지 않는다");
    for (const request of requests.slice(1, -1)) {
      expect(typeof request.messages[1]!.content).toBe("string");
      expect(JSON.parse(request.messages[1]!.content as string).imageContext.status).toBe("unavailable");
    }
    expect(requests.at(-1)?.messages[1]?.content).toBe(JSON.stringify({ today: { date: "2026-11-14", weekday: "토요일", timeKst: "14:05" }, originalPost: "안녕", comment: "잘 지내?" }));
  } finally { await server.stop(true); await removeTempDir(dir); }
});

test("incoming controller forwards verified native parent context with its current owner and canonical permalink", async () => {
  const web = await wireFixture();
  try {
    web.incoming.caption.text = "무슨 색이야?";
    const imageContext: PostImageContext = { ...context, observerWebId: OWNER.webId, observerUsername: OWNER.username,
      authorWebId: OWNER.webId, authorUsername: OWNER.username, permalink: web.candidate(web.own).permalink, observedAt: NOW };
    const contexts: IncomingReplyContext[] = [];
    const browser = { ...web.api, incomingCommentState: async (card: Parameters<typeof web.api.incomingCommentState>[0]) => {
      const found = await web.api.incomingCommentState(card);
      return found.status === "blocked" ? found : { ...found, value: { ...found.value,
        comment: { ...found.value.comment, parentImageContext: imageContext } } };
    } };
    const result = await runIncomingComments({ owner: OWNER.username, limit: 3, execute: false }, {
      browser, store: createReciprocityStore(web.dir, "70007"), discovery: createDiscoveryStore(web.dir, "70007"), now: () => NOW,
      notifications: [{ id: web.incoming.fbid, path: new URL(web.candidate(web.incoming).permalink).pathname, commenter: ACTOR.username }],
      writeReply: async (_body, input) => { contexts.push(input); return { source: "no_reply", reason: "unsupported_reply" }; },
    });
    expect(result.code).toBe(0);
    expect(contexts).toHaveLength(1);
    expect(contexts[0]).toMatchObject({ originalPostPermalink: imageContext.permalink,
      originalPostUsername: OWNER.username, imageContext });
    expect(web.effects).toEqual([]);
  } finally { await web.dispose(); }
});
