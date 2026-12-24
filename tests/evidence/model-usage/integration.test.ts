import { expect, test } from "bun:test";
import { writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { object } from "../../../src/engagement/api";
import { createTempDir, removeTempDir } from "../shared/temp-dir";

test("real writers preserve usage and keep changing context after an invariant prefix without cache directives", async () => {
  const root = await createTempDir("model-usage-wire-");
  const requests: Record<string, unknown>[] = [];
  const outputs = [JSON.stringify({ text: "completion-output" }), JSON.stringify({ main: "스하리 같이 읽자 반하리로 얘기하자", topic_tag: "스하리" }),
    JSON.stringify({ main: "커피는 연하게 골라 보자", topic_tag: "커피" }),
    JSON.stringify({ main: "책은 얇은 쪽부터 골라 보자", topic_tag: "책" })];
  const usages = [
    { prompt_tokens: 512, completion_tokens: 20, total_tokens: 532, prompt_tokens_details: { cached_tokens: 128 } },
    { prompt_tokens: 400, completion_tokens: 30, total_tokens: 430, prompt_tokens_details: { cached_tokens: 0 } },
    { prompt_tokens: 724, completion_tokens: 10, total_tokens: 734 },
    { prompt_tokens: 841, completion_tokens: 41, total_tokens: 882 },
  ];
  const server = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    async fetch(request) {
      const body: unknown = await request.json();
      if (!object(body)) throw new TypeError("Invalid fixture request");
      const index = requests.length;
      requests.push(body);
      return Response.json({ usage: usages[index], choices: [{ message: { content: outputs[index] } }] });
    },
  });
  try {
    const envPath = join(root, "runtime.env");
    await writeFile(envPath, `SNS_PERSONA=eunji\nSNS_LLM_BASE_URL=${server.url.origin}\n` +
      "CLIPROXY_API_KEY=fixture-secret\nSNS_POST_LLM_MODEL=post-fixture\n", { mode: 0o600 });
    const script = `
      const {readEnv}=await import(${JSON.stringify(resolve(import.meta.dir, "../../../src/config/env.ts"))});
      const writer=await import(${JSON.stringify(resolve(import.meta.dir, "../../../src/content/writer.ts"))});
      const {writeInviteCaption}=await import(${JSON.stringify(resolve(import.meta.dir, "../../../src/content/invitation-photo.ts"))});
      const { chatSchema, fields, string } = await import(${JSON.stringify(resolve(import.meta.dir, "../../../src/content/chat-schema.ts"))}); const plain=await writer.complete([{role:"user",content:"private-request-sentinel"}],{purpose:"post",schema:chatSchema("usage_fixture",fields({text:string}))});
      const caption=await writeInviteCaption({scene:{id:"desk",description:"desk"},maxChars:500,previousMains:[]},await readEnv());
      const first=await writer.writeFillerPost([],[],{persona:"eunji",photoContext:"fixture-photo-A"});
      const second=await writer.writeFillerPost([],[],{persona:"eunji",photoContext:"fixture-photo-B"});
      console.log(JSON.stringify({plain,caption,first:first.main,second:second.main}));
    `;
    const child = Bun.spawn([process.execPath, "--no-env-file", "--eval", script], {
      env: { ...process.env, HOME: root, SNS_ENV_PATH: envPath },
      stdin: "ignore", stdout: "pipe", stderr: "pipe",
    });
    const [exit, stdout, stderr] = await Promise.all([
      child.exited, new Response(child.stdout).text(), new Response(child.stderr).text(),
    ]);
    expect(exit).toBe(0);
    expect(JSON.parse(stdout)).toEqual({ plain: JSON.parse(outputs[0]!),
      caption: { main: "스하리 같이 읽자 반하리로 얘기하자", topicTag: "스하리" },
      first: "커피는 연하게 골라 보자", second: "책은 얇은 쪽부터 골라 보자" });
    expect(stderr.trim().split("\n").map(line => JSON.parse(line))).toEqual([
      { event: "model_usage", purpose: "post", promptTokens: 512, completionTokens: 20, totalTokens: 532,
        cachedTokens: 128, cache: "hit" },
      { event: "model_usage", purpose: "photo-caption", promptTokens: 400, completionTokens: 30, totalTokens: 430,
        cachedTokens: 0, cache: "no_hit" },
      { event: "model_usage", purpose: "post", promptTokens: 724, completionTokens: 10, totalTokens: 734,
        cachedTokens: null, cache: "unavailable" },
      { event: "model_usage", purpose: "post", promptTokens: 841, completionTokens: 41, totalTokens: 882,
        cachedTokens: null, cache: "unavailable" },
    ]);
    expect(requests).toHaveLength(4);
    for (const request of requests) {
      expect(Object.keys(request).sort()).toEqual(["messages", "model", "response_format"]);
      expect(request["model"]).toBe("post-fixture");
    }
    const messages = (request: Record<string, unknown> | undefined) => {
      if (!request || !Array.isArray(request["messages"])) throw new TypeError("Missing fixture messages");
      return request["messages"].map(value => {
        if (!object(value) || typeof value["content"] !== "string") throw new TypeError("Missing fixture content");
        return value["content"];
      });
    };
    const first = messages(requests[2]), second = messages(requests[3]);
    expect(first[0]).toBe(second[0]);
    expect(first[0]).not.toContain("fixture-photo-A");
    expect(second[0]).not.toContain("fixture-photo-B");
    expect(first[1]).toContain("fixture-photo-A");
    expect(second[1]).toContain("fixture-photo-B");
    expect(stderr).not.toContain("fixture-secret");
    expect(stderr).not.toContain("private-request-sentinel");
    expect(stderr).not.toContain("completion-output");
  } finally {
    await server.stop(true);
    await removeTempDir(root);
  }
});
