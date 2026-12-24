import { expect, test } from "bun:test";
import { writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { runIncomingComments } from "../../../src/engagement/incoming-comments";
import { createDiscoveryStore } from "../../../src/engagement/incoming-discovery";
import { createReciprocityStore } from "../../../src/engagement/reciprocity-journal";
import type { IncomingReplyText } from "../../../src/content/incoming-reply";
import { NOW, OWNER, media, wireFixture } from "../web-api/fixture";
import { expectUnavailableUsage } from "../model-usage/fixture";

test("ordinary and invitation reply requests retain owner history while the current question stays primary", async () => {
  const web = await wireFixture();
  const requests: { messages: { role: string; content: string }[] }[] = [];
  let groundingCalls = 0;
  const outputs = ["서울숲이었어", "한강이야", "한강 산책 얘기 나누자"];
  const service = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request) {
    const body = await request.json();
    if (body.response_format?.json_schema?.name === "comment_grounding") {
      groundingCalls++;
      return Response.json({ choices: [{ message: { content: JSON.stringify({ grounded: true, unsupported: "", dealClaims: [], recordLowSourceLine: "", calendar: [] }) } }] });
    }
    requests.push(body);
    return Response.json({ choices: [{ message: { content: JSON.stringify({ text: outputs[requests.length - 1] }) } }] });
  } });
  try {
    const envPath = join(web.dir, "model-fixture.env");
    await writeFile(envPath, `SNS_LLM_BASE_URL=${service.url.origin}\nCLIPROXY_API_KEY=fixture-only\n`);
    const manual = media("1400", "91400", { id: OWNER.webId, username: OWNER.username }, null, "어제 서울숲에서 산책했어");
    manual.taken_at -= 86_400; web.posts.set(manual.pk, manual);
    const replyPath = resolve(import.meta.dir, "../../../src/content/incoming-reply.ts");
    async function child(expression: string, expectedModelCalls = 2, expectedQualityDecisions = 0): Promise<unknown> {
      const processChild = Bun.spawn([process.execPath, "--eval", expression], {
        env: { ...process.env, SNS_ENV_PATH: envPath }, stdin: "ignore", stdout: "pipe", stderr: "pipe",
      });
      const [code, stdout, stderr] = await Promise.all([processChild.exited,
        new Response(processChild.stdout).text(), new Response(processChild.stderr).text()]);
      expect(code).toBe(0);
      const diagnostics = stderr.trim() ? stderr.trim().split("\n").map(line => JSON.parse(line)) : [];
      const quality = diagnostics.filter(row => row.event === "account_quality");
      expect(quality).toHaveLength(expectedQualityDecisions);
      for (const row of quality) expect(row).toEqual({ event: "account_quality",
        authorId: expect.stringMatching(/^(?:[1-9]\d{0,63}|username:[a-z0-9._]{1,30})$/),
        verdict: "unknown", score: 50, reasons: ["insufficient_evidence"] });
      expectUnavailableUsage(diagnostics.filter(row => row.event !== "account_quality").map(row => JSON.stringify(row)).join("\n"),
        expectedModelCalls, "interaction");
      return JSON.parse(stdout);
    }
    const run = () => runIncomingComments({ owner: OWNER.username, limit: 1, execute: false }, {
      browser: web.api, store: createReciprocityStore(web.dir, "70007"),
      discovery: createDiscoveryStore(web.dir, "70007"), now: () => NOW,
      writeReply: async (body, context) => {
        const value = await child(`const {writeIncomingReply}=await import(${JSON.stringify(replyPath)});
          console.log(JSON.stringify(await writeIncomingReply(${JSON.stringify({ persona: "eunji", body, ...context })})));`);
        return value as IncomingReplyText;
      },
    });
    web.own.caption.text = "어제 산책 글 궁금하면 물어봐";
    web.incoming.caption.text = "어제 산책 어디였어?";
    expect((await run()).code).toBe(0);
    web.own.caption.text = "지금은 한강에서 산책 중";
    web.incoming.caption.text = "지금 어디야?";
    expect((await run()).code).toBe(0);
    const target = "한강 산책하면서 스하리 같이 하자";
    // Initialize the runtime path before module import; env.ts intentionally binds ENV_PATH at import.
    const legacy = await child(`
      const networkFetch=globalThis.fetch;
      const {wireFixture,media,NOW,OWNER}=await import(${JSON.stringify(resolve(import.meta.dir, "../web-api/fixture.ts"))});
      const {runBrowserReciprocity}=await import(${JSON.stringify(resolve(import.meta.dir, "../../../src/engagement/reciprocity-browser-run.ts"))});
      const {createReciprocityStore}=await import(${JSON.stringify(resolve(import.meta.dir, "../../../src/engagement/reciprocity-journal.ts"))});
      const web=await wireFixture();
      try {
        web.original.caption.text=${JSON.stringify(target)};
        web.own.caption.text=${JSON.stringify(web.own.caption.text)};
        const manual=media("1400","91400",{id:OWNER.webId,username:OWNER.username},null,"어제 서울숲에서 산책했어");
        manual.taken_at-=86400;web.posts.set(manual.pk,manual);
        const fixtureFetch=globalThis.fetch;
        globalThis.fetch=Object.assign((input,init)=>{
          const url=input instanceof Request?input.url:String(input);
          return url.startsWith(${JSON.stringify(service.url.origin)})?networkFetch(input,init):fixtureFetch(input,init);
        },{preconnect:fixtureFetch.preconnect});
        const result=await runBrowserReciprocity({owner:OWNER.username,persona:"eunji",personaContext:async()=>undefined,
          queries:["스하리"],limit:3,execute:true},{
          browser:{...web.api,follow:async()=>({status:"blocked",reason:"missing_data",detail:"fixture_no_dispatch"})},
          store:createReciprocityStore(web.dir,"70007"),now:()=>NOW
        });
        console.log(JSON.stringify({effects:web.effects,status:result.value.status,comment:result.value.entry?.comment}));
      } finally {await web.dispose();}
    `, 2, 1);
    expect(legacy).toEqual({ effects: [], status: "recorded", comment: { status: "pending", text: "한강 산책 얘기 나누자" } });
    expect(requests).toHaveLength(3);
    expect(groundingCalls).toBe(3);
    const first = JSON.parse(requests[0]!.messages[1]!.content), second = JSON.parse(requests[1]!.messages[1]!.content);
    expect(first).toMatchObject({ originalPost: "어제 산책 글 궁금하면 물어봐", comment: "어제 산책 어디였어?",
      recentOwnPosts: { owner: OWNER.username, source: "threads-web-graphql", observedAt: NOW,
        posts: expect.arrayContaining([expect.objectContaining({ text: manual.caption.text, publishedAt: manual.taken_at * 1000 })]) } });
    expect(second).toMatchObject({ originalPost: "지금은 한강에서 산책 중", comment: "지금 어디야?" });
    expect(JSON.parse(requests[2]!.messages[1]!.content)).toMatchObject({ post: target, recentOwnPosts: {
      posts: expect.arrayContaining([expect.objectContaining({ text: manual.caption.text })]),
    } });
    for (const request of requests) {
      const system = JSON.parse(request.messages[0]!.content);
      expect(system.instructions).toContain("현재 대상 원글과 댓글의 질문이 최우선");
      expect(system.instructions).toContain("무관한 지난 글로 화제를 바꾸거나");
      expect(system.instructions).toContain("새로운 결과를 지어내지");
    }
    expect(web.effects).toEqual([]);
  } finally { await service.stop(true); await web.dispose(); }
});
