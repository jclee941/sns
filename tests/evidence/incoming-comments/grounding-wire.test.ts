import { expect, test } from "bun:test";
import { writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import type { groundedComment } from "../../../src/content/comment-grounding";
import { expectStrictChat } from "../shared/chat-format";
import { createTempDir, removeTempDir } from "../shared/temp-dir";

type Evidence = Pick<Parameters<typeof groundedComment>[0], "original" | "reply" | "deal">;
const CLEAN = { grounded: true, unsupported: "", dealClaims: [], recordLowSourceLine: "", calendar: [] } as const;
const ORDINARY = { original: "공원에서 쉬고 있어", reply: "잠깐 쉬어가는구나" } as const;
const LOW_LINE = "역대 최저가야";
const DEAL = { original: `광고\n${LOW_LINE}\n평균가보다 저렴해`, reply: "고정댓글 링크가 역대 최저가야" } as const;

async function check(verdict: unknown, evidence: Evidence = ORDINARY) {
  const root = await createTempDir("comment-grounding-wire-");
  const requests: unknown[] = [];
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request) {
    requests.push(await request.json());
    return Response.json({ choices: [{ message: { content: JSON.stringify(verdict) } }] });
  } });
  try {
    const envPath = join(root, "runtime.env");
    await writeFile(envPath, `SNS_LLM_BASE_URL=${server.url.origin}\nSNS_LLM_MODEL=grounding-fixture\nSNS_LLM_FALLBACK_MODELS=grounding-fixture\nCLIPROXY_API_KEY=fixture-only\n`);
    const program = `
      const { groundedComment } = await import(${JSON.stringify(resolve(import.meta.dir, "../../../src/content/comment-grounding.ts"))});
      const { InvalidChatOutput } = await import(${JSON.stringify(resolve(import.meta.dir, "../../../src/content/chat-schema.ts"))});
      const { PERSONAS, speakerIdentity } = await import(${JSON.stringify(resolve(import.meta.dir, "../../../src/config/personas.ts"))});
      try {
        const accepted = await groundedComment({ ...${JSON.stringify(evidence)}, speaker: speakerIdentity(PERSONAS.eunji),
          today: { date: "2026-11-14", weekday: "토요일", timeKst: "00:05" } });
        console.log(JSON.stringify({ accepted }));
      } catch (error) {
        if (!(error instanceof InvalidChatOutput)) throw error;
        console.log(JSON.stringify({ rejected: error.reason }));
      }`;
    const child = Bun.spawn([process.execPath, "--eval", program], {
      env: { ...process.env, SNS_ENV_PATH: envPath }, stdin: "ignore", stdout: "pipe", stderr: "pipe",
    });
    const [exitCode, stdout, stderr] = await Promise.all([
      child.exited, new Response(child.stdout).text(), new Response(child.stderr).text(),
    ]);
    expect({ exitCode, diagnostic: exitCode === 0 ? "" : stderr }).toEqual({ exitCode: 0, diagnostic: "" });
    expect(requests).toHaveLength(1);
    return { result: JSON.parse(stdout), request: requests[0] };
  } finally {
    await server.stop(true);
    await removeTempDir(root);
  }
}

test("an empty semantic check accepts ordinary copy and uses a closed structured verdict on the wire", async () => {
  const { result, request } = await check(CLEAN);
  expect(result).toEqual({ accepted: true });
  expectStrictChat(request, "comment_grounding", {
    grounded: { type: "boolean" }, unsupported: { type: "string" },
    dealClaims: { type: "array", items: { type: "string", enum: ["pinned_link", "record_low"] } },
    recordLowSourceLine: { type: "string" },
    calendar: { type: "array", items: { type: "object", properties: {
      dayOffset: { type: "string" }, weekday: { type: "string" },
    } } },
  });
});

test.each([
  { name: "no source quote", original: DEAL.original, line: "" },
  { name: "an invented source line", original: "광고 · 평균가보다 저렴해", line: LOW_LINE },
  { name: "a fragment cut from a negation", original: "역대 최저가는 아니야", line: "역대 최저가" },
  { name: "a partial line cut from a question", original: "역대 최저가야?", line: LOW_LINE },
])("verified price alone cannot authorize a record-low claim with $name", async ({ original, line }) => {
  const verdict = { ...CLEAN, dealClaims: ["record_low"], recordLowSourceLine: line };
  const evidence = { ...DEAL, original, deal: { pinned: true, allTimeLow: true } };
  expect((await check(verdict, evidence)).result).toEqual({ accepted: false });
});

test.each([
  { name: "a geographic claim cited as unsupported despite true grounded", grounded: true, unsupported: "서울숲이야", reply: "서울숲이야" },
  { name: "ordinary copy judged ungrounded despite no cited claim", grounded: false, unsupported: "", reply: ORDINARY.reply },
])("conflicting semantic verdicts reject $name", async ({ grounded, unsupported, reply }) => {
  expect((await check({ ...CLEAN, grounded, unsupported }, { ...ORDINARY, reply })).result).toEqual({ accepted: false });
});

test("a quoted record low with no declared claim cannot bypass a missing price receipt", async () => {
  expect((await check({ ...CLEAN, recordLowSourceLine: LOW_LINE }, DEAL)).result).toEqual({ accepted: false });
});

test.each([
  { name: "pin claim without deal evidence", claims: ["pinned_link"], deal: undefined, accepted: false },
  { name: "price claim without deal evidence", claims: ["record_low"], deal: undefined, accepted: false },
  { name: "both claims without deal evidence", claims: ["pinned_link", "record_low"], deal: undefined, accepted: false },
  { name: "pin claim with unverified pin", claims: ["pinned_link"], deal: { pinned: false, allTimeLow: true }, accepted: false },
  { name: "price claim with unverified price", claims: ["record_low"], deal: { pinned: true, allTimeLow: false }, accepted: false },
  { name: "both claims with only verified pin", claims: ["pinned_link", "record_low"], deal: { pinned: true, allTimeLow: false }, accepted: false },
  { name: "both claims with only verified price", claims: ["pinned_link", "record_low"], deal: { pinned: false, allTimeLow: true }, accepted: false },
  { name: "both verified claims", claims: ["pinned_link", "record_low"], deal: { pinned: true, allTimeLow: true }, accepted: true },
  { name: "ordinary copy without deal claims or capabilities", claims: [], deal: { pinned: false, allTimeLow: false }, accepted: true },
])("deal evidence independently gates $name", async ({ claims, deal, accepted }) => {
  const evidence = { ...(claims.length === 0 ? ORDINARY : DEAL), ...(deal === undefined ? {} : { deal }) };
  const verdict = { ...CLEAN, dealClaims: claims, recordLowSourceLine: claims.some(claim => claim === "record_low") ? LOW_LINE : "" };
  expect((await check(verdict, evidence)).result).toEqual({ accepted });
});

test.each([
  { offset: "0", weekday: "토요일", accepted: true },
  { offset: "9", weekday: "월요일", accepted: true },
  { offset: "9", weekday: "일요일", accepted: false },
  { offset: "-10", weekday: "수요일", accepted: true },
  { offset: "-10", weekday: "목요일", accepted: false },
  { offset: "18", weekday: "수요일", accepted: true },
  { offset: "", weekday: "토요일", accepted: false },
  { offset: "1.5", weekday: "일요일", accepted: false },
  { offset: "1e0", weekday: "일요일", accepted: false },
  { offset: "nine", weekday: "월요일", accepted: false },
  { offset: "9007199254740993", weekday: "토요일", accepted: false },
])("calendar offset $offset with $weekday is independently checked", async ({ offset, weekday, accepted }) => {
  expect((await check({ ...CLEAN, calendar: [{ dayOffset: offset, weekday }] })).result).toEqual({ accepted });
});

test("every declared calendar claim must match even when deal evidence and the first day match", async () => {
  const verdict = { ...CLEAN, dealClaims: ["pinned_link", "record_low"], recordLowSourceLine: LOW_LINE, calendar: [
    { dayOffset: "9", weekday: "월요일" }, { dayOffset: "-10", weekday: "목요일" },
  ] };
  expect((await check(verdict, { ...DEAL, deal: { pinned: true, allTimeLow: true } })).result).toEqual({ accepted: false });
});

test.each([
  { name: "legacy verdict missing semantic arrays", verdict: { grounded: true, unsupported: "" } },
  { name: "missing source quote", verdict: { grounded: true, unsupported: "", dealClaims: [], calendar: [] } },
  { name: "unknown deal claim", verdict: { ...CLEAN, dealClaims: ["discount"] } },
  { name: "numeric offset", verdict: { ...CLEAN, calendar: [{ dayOffset: 9, weekday: "월요일" }] } },
  { name: "missing weekday", verdict: { ...CLEAN, calendar: [{ dayOffset: "9" }] } },
  { name: "extra calendar field", verdict: { ...CLEAN, calendar: [{ dayOffset: "9", weekday: "월요일", verified: true }] } },
])("malformed wire verdict fails closed: $name", async ({ verdict }) => {
  expect((await check(verdict)).result).toEqual({ rejected: "schema_mismatch" });
});
