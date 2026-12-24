import { expect, test } from "bun:test";
import { writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { expectUnavailableUsage } from "../model-usage/fixture";
import { createTempDir, removeTempDir } from "../shared/temp-dir";

test("real model requests carry two verified original texts for the same question without private biography", async () => {
  const root = await createTempDir("sns-context-request-");
  const requests: { messages: { role: string; content: string }[] }[] = [];
  let groundingCalls = 0;
  // Fixed service responses, never an echo or an invented semantic model.
  const outputs = ["서울숲이야", "부산 시민공원이야", "서울숲이야", "보라매공원이야", "스하리 서울숲 산책 좋겠다", "스하리 부산 산책 좋겠다"];
  const verdicts = [
    { grounded: true, unsupported: "" }, { grounded: true, unsupported: "" },
    { grounded: false, unsupported: "서울숲이야" }, { grounded: true, unsupported: "보라매공원이야" },
    { grounded: true, unsupported: "" }, { grounded: true, unsupported: "" },
  ];
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request) {
    const body = await request.json();
    if (body.response_format?.json_schema?.name === "comment_grounding") {
      const verdict = { ...verdicts[groundingCalls++], dealClaims: [], recordLowSourceLine: "", calendar: [] };
      return Response.json({ choices: [{ message: { content: JSON.stringify(verdict) } }] });
    }
    requests.push(body);
    return Response.json({ choices: [{ message: { content: JSON.stringify({ text: outputs[requests.length - 1] }) } }] });
  } });
  try {
    const path = join(root, "runtime.env");
    await writeFile(path, `SNS_LLM_BASE_URL=${server.url.origin}\nCLIPROXY_API_KEY=fixture-only\nSNS_PERSONA=eunji\n`);
    const writer = resolve(import.meta.dir, "../../../src/content/writer.ts");
    const reply = resolve(import.meta.dir, "../../../src/content/incoming-reply.ts");
    const program = `
      const {writeIncomingReply}=await import(${JSON.stringify(reply)});
      const {writeReciprocityComment}=await import(${JSON.stringify(writer)});
      const results=[];
      for(const originalPostText of ["서울숲에서 산책 중","부산 시민공원에서 산책 중",""]) {
        results.push(await writeIncomingReply({persona:"eunji",body:"어디야?",originalPostText,now:Date.UTC(2026,10,14,5,5)}));
      }
      results.push(await writeIncomingReply({persona:"eunji",body:"어디야?",now:Date.UTC(2026,10,14,5,5)}));
      for(const postText of ["서울숲 산책하며 스하리 같이 하자","부산 산책하며 스하리 같이 하자"]) {
        results.push(await writeReciprocityComment({persona:"eunji",postText,previousComments:[],phase:"before-actions"}));
      }
      console.log(JSON.stringify(results));`;
    const child = Bun.spawn([process.execPath, "--eval", program], {
      env: { ...process.env, SNS_ENV_PATH: path }, stdin: "ignore", stdout: "pipe", stderr: "pipe",
    });
    const [code, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
    expect(code).toBe(0);
    expectUnavailableUsage(stderr, requests.length + groundingCalls, "interaction");
    expect(JSON.parse(stdout)).toEqual([
      { text: "서울숲이야", source: "model" }, { text: "부산 시민공원이야", source: "model" },
      { source: "no_reply", reason: "unsupported_reply" }, { source: "no_reply", reason: "missing_context" },
      outputs[4], outputs[5],
    ]);
    expect(requests).toHaveLength(6);
    expect(groundingCalls).toBe(6);
    expect(requests.slice(0, 3).map(row => JSON.parse(row.messages[1]!.content))).toEqual([
      { today: { date: "2026-11-14", weekday: "토요일", timeKst: "14:05" }, originalPost: "서울숲에서 산책 중", comment: "어디야?" },
      { today: { date: "2026-11-14", weekday: "토요일", timeKst: "14:05" }, originalPost: "부산 시민공원에서 산책 중", comment: "어디야?" },
      { today: { date: "2026-11-14", weekday: "토요일", timeKst: "14:05" }, originalPost: "", comment: "어디야?" },
    ]);
    expect(requests.slice(4).map(row => JSON.parse(row.messages[1]!.content).post))
      .toEqual(["서울숲 산책하며 스하리 같이 하자", "부산 산책하며 스하리 같이 하자"]);
    for (const request of requests) {
      const system = JSON.parse(request.messages[0]!.content);
      // The persona's own names and fictional setting are sent so the model knows who is addressed; facts still come from the post.
      const { life, ...identity } = system.speaker;
      expect(Object.keys(identity).sort()).toEqual(["aliases", "bio", "name", "profile", "username", "voice"]);
      if (life !== undefined) expect(life).toEqual(expect.arrayContaining([expect.any(String)]));
      expect(system.instructions).toContain("너 자신을 부르는 이름");
      expect(system.instructions).toContain("질문");
      expect(system.instructions).toContain("사진");
    }
  } finally {
    await server.stop(true);
    await removeTempDir(root);
  }
});
