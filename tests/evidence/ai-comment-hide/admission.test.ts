import { afterEach, beforeEach, expect, test } from "bun:test";
import { runIncomingComments } from "../../../src/engagement/incoming-comments";
import { createAiHideLedger } from "../../../src/engagement/ai-comment-hides";
import { createDiscoveryStore } from "../../../src/engagement/incoming-discovery";
import { createOfficialIncoming, type OfficialIncoming } from "../../../src/engagement/official-incoming";
import { createReciprocityStore } from "../../../src/engagement/reciprocity-journal";
import { createThreadsHttp } from "../../../src/integrations/threads-http";
import { graphWire } from "../official-incoming/fixture";
import { NOW, OWNER, wireFixture } from "../web-api/fixture";

let web: Awaited<ReturnType<typeof wireFixture>>, graph: ReturnType<typeof graphWire>;
beforeEach(async () => { web = await wireFixture(); graph = graphWire(web); });
afterEach(async () => { await web.dispose(); });

const daily = () => [{ id: web.own.fbid, permalink: web.candidate(web.own).permalink }];
const run = (options: { official?: OfficialIncoming; dailyLife?: boolean } = {}) =>
  runIncomingComments({ owner: OWNER.username, limit: 5, execute: true }, {
    browser: { ...web.api, activityCards: async () => ({ status: "ok" as const, value: { cards: 0, ignored: [], items: [] } }) },
    official: options.official ?? graph.official(), store: createReciprocityStore(web.dir, "70007"),
    discovery: createDiscoveryStore(web.dir, "70007"),
    now: () => NOW, writeReply: async () => ({ text: "고마워요", source: "model" }),
    ...(options.dailyLife ? { aiHide: { ledger: createAiHideLedger(web.dir, "70007"), posts: daily() } } : {}),
  });

test("an AI comment on any post that is not a daily-life post is liked and answered as before", async () => {
  web.incoming.caption.text = "이거 AI 사진?";
  expect((await run()).value).toMatchObject({ liked: 1, replied: 1, hidden: 0, hides: [] });
});

test("an AI comment on a daily-life post is never liked or replied to", async () => {
  web.incoming.caption.text = "이거 챗GPT로 만든 사진?";
  const graphOnly = { ...graph.official(), moderationReplies: async () => ({ status: "ok" as const, value: { rows: [], after: null } }) };
  const result = await run({ official: graphOnly, dailyLife: true });
  expect(result.value).toMatchObject({ liked: 0, replied: 0, skipReasons: { ai_comment: 1 },
    receipts: [expect.objectContaining({ result: { status: "ai_comment" } })] });
  expect(web.effects).toEqual([]);
  expect(graph.writes).toEqual([]);
});

test("the daily-life sweep hides an AI comment exactly once, even one liked and answered earlier", async () => {
  web.incoming.caption.text = "Nice outfit";
  expect((await run()).value).toMatchObject({ liked: 1, replied: 1 });
  web.incoming.caption.text = "AI!";
  let status = "NOT_HUSHED", hides = 0;
  const fetch = async (request: Request) => {
    const url = new URL(request.url);
    if (url.pathname.endsWith(`/${web.own.fbid}/replies`) && url.searchParams.get("fields")?.includes("hide_status"))
      return Response.json({ data: [{ id: web.incoming.fbid, text: "AI!", username: "actor", is_reply: true,
        replied_to: { id: web.own.fbid }, hide_status: status }] });
    if (url.pathname.endsWith(`/${web.incoming.fbid}/manage_reply`)) {
      hides++; status = "HIDDEN"; return Response.json({ success: true });
    }
    if (url.pathname.endsWith(`/${web.incoming.fbid}`) && url.searchParams.get("fields") === "hide_status")
      return Response.json({ hide_status: status });
    return graph.fetch(request);
  };
  const http = createThreadsHttp({ token: "fixture-token", expectedAppId: "70007", expectedUsername: OWNER.username, fetch, now: () => NOW });
  const official = createOfficialIncoming(http, OWNER.username, () => NOW);
  expect((await run({ official, dailyLife: true })).value)
    .toMatchObject({ hidden: 1, hides: [{ replyId: web.incoming.fbid, excerpt: "AI!", hideStatus: "HIDDEN" }] });
  expect((await run({ official, dailyLife: true })).value).toMatchObject({ hidden: 0, hides: [] });
  expect(hides).toBe(1);
  expect(web.effects).toHaveLength(1);
  expect(graph.writes).toHaveLength(1);
});
