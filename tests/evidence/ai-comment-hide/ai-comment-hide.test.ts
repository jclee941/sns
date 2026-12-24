import { afterEach, expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { createAiHideLedger, mentionsAi, sweepAiComments } from "../../../src/engagement/ai-comment-hides";
import { createOfficialIncoming } from "../../../src/engagement/official-incoming";
import { createThreadsHttp } from "../../../src/integrations/threads-http";
import { createTempDir, removeTempDir } from "../shared/temp-dir";

const dirs: string[] = [];
afterEach(async () => { for (const dir of dirs.splice(0)) await removeTempDir(dir); });

async function fixture() {
  const dir = await createTempDir("ai-hide-"); dirs.push(dir);
  const ledger = createAiHideLedger(dir, "1");
  const state = { text: "AI같아", hideStatus: "NOT_HUSHED", writes: 0, reads: 0, readFails: false,
    malformedWrite: false, rateLimited: false, omitHideStatus: false, paths: [] as string[] };
  const fetch = async (request: Request): Promise<Response> => {
    const url = new URL(request.url);
    const path = url.pathname.replace("/v1.0/", "");
    state.paths.push(path);
    if (path === "2/replies") return Response.json({ data: [{ id: "3", username: "guest", is_reply: true,
      replied_to: { id: "2" }, text: state.text, ...(!state.omitHideStatus ? { hide_status: state.hideStatus } : {}) }] });
    if (path === "3/manage_reply") {
      expect(request.method).toBe("POST");
      expect(await request.text()).toContain("hide=true");
      state.writes++;
      if (state.rateLimited) return Response.json({ error: { code: 4 } }, { status: 429, headers: { "retry-after": "60" } });
      state.hideStatus = "HIDDEN";
      return Response.json(state.malformedWrite ? {} : { success: true });
    }
    if (path === "3" && url.searchParams.get("fields") === "hide_status") {
      state.reads++;
      return state.readFails ? Response.json({ error: { code: 1 } }, { status: 500 }) : Response.json({ hide_status: state.hideStatus });
    }
    throw new Error(`unexpected fake request: ${path}`);
  };
  const http = createThreadsHttp({ token: "test", expectedAppId: "1", expectedUsername: "owner", fetch, now: () => 100 });
  const official = createOfficialIncoming(http, "owner", () => 100);
  const run = (postIds: readonly string[] = ["2"]) =>
    sweepAiComments({ official, ledger, owner: "owner", postIds, pagesPerPost: 1, execute: true, now: () => 100 });
  return { state, run, ledger, dir };
}

test.each([
  ["AI같아", true], ["이거 ai 사진?", true], ["AI!", true], ["(ＡＩ)", true], ["ai1", true],
  ["에이아이 같은데", true], ["인공지능이야?", true], ["챗GPT로 썼어?", true], ["gpt 사진", true], ["GPT?", true], ["chatgpt 같음", true],
  ["said", false], ["mail", false], ["AIR", false], ["Aiden", false], ["aAI", false], ["éAI", false], ["egpts", false], ["오늘 점심 맛있겠다", false],
])("standalone normalized AI detection: %s", (text, expected) => {
  expect(mentionsAi(text)).toBe(expected);
});

test("only the given daily-life posts are read; no other post is listed or moderated", async () => {
  const f = await fixture();
  expect((await f.run([])).hides).toEqual([]);
  expect(f.state.paths).toEqual([]);
  await f.run();
  expect(f.state.paths.every(path => !path.endsWith("/threads"))).toBe(true);
});

test("sweep dispatches a hide and records only the read-back HIDDEN state", async () => {
  const f = await fixture();
  const result = await f.run();
  expect(result.hides).toEqual([{ replyId: "3", excerpt: "AI같아", hideStatus: "HIDDEN" }]);
  expect(f.state.writes).toBe(1);
  expect(JSON.parse(await readFile(join(f.dir, "ai-comment-hides-1.json"), "utf8")).entries)
    .toEqual([{ replyId: "3", postId: "2", excerpt: "AI같아", attemptedAt: 100, status: "hidden" }]);
  await f.run();
  expect(f.state.writes).toBe(1);
});

test("already hidden and nonmatching replies never dispatch", async () => {
  const f = await fixture();
  f.state.hideStatus = "HIDDEN";
  expect((await f.run()).hides).toEqual([]);
  f.state.hideStatus = "NOT_HUSHED"; f.state.text = "said mail AIR Aiden";
  expect((await f.run()).hides).toEqual([]);
  expect(f.state.writes).toBe(0);
});

test("an unknown write is reconciled before retry and is not dispatched again when hidden", async () => {
  const f = await fixture();
  f.state.malformedWrite = true; f.state.readFails = true;
  expect((await f.run()).hides).toEqual([]);
  expect((await f.ledger.read()).entries[0]?.status).toBe("unknown");
  f.state.readFails = false;
  expect((await f.run()).hides).toEqual([{ replyId: "3", excerpt: "AI같아", hideStatus: "HIDDEN" }]);
  expect((await f.ledger.read()).entries[0]?.status).toBe("hidden");
  expect(f.state.writes).toBe(1);
});

test("rate-limited hides stop without another Graph request and leave an unknown receipt", async () => {
  const f = await fixture();
  f.state.rateLimited = true;
  expect(await f.run()).toMatchObject({ blocked: { status: "blocked", reason: "rate_limit" }, hides: [] });
  expect(f.state.reads).toBe(0);
  expect((await f.ledger.read()).entries[0]?.status).toBe("unknown");
});

test("a previously hidden reply that becomes visible is read and hidden again", async () => {
  const f = await fixture();
  await f.run();
  f.state.hideStatus = "NOT_HUSHED";
  await f.run();
  expect(f.state.writes).toBe(2);
  expect(f.state.reads).toBe(3);
});

test("an unknown attempt is settled by a direct status read when the reply list omits status", async () => {
  const f = await fixture();
  f.state.readFails = true;
  await f.run();
  f.state.readFails = false; f.state.omitHideStatus = true;
  expect((await f.run()).hides).toHaveLength(1);
  expect((await f.ledger.read()).entries[0]?.status).toBe("hidden");
  expect(f.state.writes).toBe(1);
});
