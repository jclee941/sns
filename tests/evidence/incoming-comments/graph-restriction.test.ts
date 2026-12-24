import { afterEach, beforeEach, expect, test } from "bun:test";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { runIncomingComments } from "../../../src/engagement/incoming-comments";
import { createDiscoveryStore } from "../../../src/engagement/incoming-discovery";
import { createReciprocityStore } from "../../../src/engagement/reciprocity-journal";
import { createThreadsHttp } from "../../../src/integrations/threads-http";
import { createOfficialIncoming } from "../../../src/engagement/official-incoming";
import { NOW, OWNER, wireFixture } from "../web-api/fixture";
import { APP_ID } from "../official-incoming/fixture";

let fixture: Awaited<ReturnType<typeof wireFixture>>;
beforeEach(async () => { fixture = await wireFixture(); });
afterEach(async () => { await fixture.dispose(); });

function restrictedOfficial(failAt: "identity" | "ownPosts") {
  const reads: string[] = [];
  const fetch = async (request: Request) => {
    const path = new URL(request.url).pathname.replace(/^\/v1\.0\//, "");
    reads.push(path);
    if (failAt === "identity" || path !== "me") {
      return Response.json({ error: { code: 10, error_subcode: 2207051 } }, { status: 403 });
    }
    return Response.json({ id: APP_ID, username: OWNER.username });
  };
  const http = createThreadsHttp({ token: "fixture-token", expectedAppId: APP_ID,
    expectedUsername: OWNER.username, fetch, now: () => NOW });
  return { official: createOfficialIncoming(http, OWNER.username, () => NOW), reads };
}

test.each(["identity", "ownPosts"] as const)("Graph restriction during %s pauses the batch and preserves only real journal evidence", async failAt => {
  const graph = restrictedOfficial(failAt);
  const journal = createReciprocityStore(fixture.dir, "70007");
  const discovery = createDiscoveryStore(fixture.dir, "70007");
  const before = await journal.read();
  let restricted: string[] = [];
  const result = await runIncomingComments({ owner: OWNER.username, limit: 1, execute: true }, {
    browser: fixture.api, official: graph.official, store: journal, discovery,
    now: () => NOW, writeReply: async () => ({ text: "고마워요", source: "model" }),
    onRestricted: async reason => { restricted.push(reason); },
  });
  expect(result).toMatchObject({ code: 1, value: { status: "paused", reason: "account_restricted" } });
  expect(restricted).toEqual(["meta_activity_restriction_2207051"]);
  expect(graph.reads).toEqual(failAt === "identity" ? ["me"] : ["me", `${APP_ID}/threads`]);
  expect(fixture.effects).toEqual([]);
  expect(await journal.read()).toEqual(before);
  expect(await Bun.file(join(fixture.dir, "incoming-discovery-70007.json")).exists()).toBe(false);
});

test("Graph restriction in a dry run pauses without calling the callback or writing state", async () => {
  const graph = restrictedOfficial("identity");
  const journal = createReciprocityStore(fixture.dir, "70007");
  const before = await journal.read();
  let callbacks = 0;
  const result = await runIncomingComments({ owner: OWNER.username, limit: 1, execute: false }, {
    browser: fixture.api, official: graph.official, store: journal,
    discovery: createDiscoveryStore(fixture.dir, "70007"), now: () => NOW,
    writeReply: async () => ({ text: "고마워요", source: "model" }),
    onRestricted: async () => { callbacks++; },
  });
  expect(result).toMatchObject({ code: 1, value: { status: "paused", reason: "account_restricted" } });
  expect(callbacks).toBe(0);
  expect(fixture.effects).toEqual([]);
  expect(await journal.read()).toEqual(before);
  expect(await Bun.file(join(fixture.dir, "incoming-discovery-70007.json")).exists()).toBe(false);
});
