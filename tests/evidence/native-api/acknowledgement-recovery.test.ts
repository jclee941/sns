import { expect, onTestFinished, spyOn, test } from "bun:test";
import { createReciprocityStore, evaluateAcknowledgement, evaluateReciprocity } from "../../../src/engagement/reciprocity-journal";
import { runReciprocityCli } from "../../../src/engagement/reciprocity-cli";
import { createThreadsHttp } from "../../../src/integrations/threads-http";
import { createTempDir, removeTempDir } from "../shared/temp-dir";

test.each([false, true])("native scheduled gate reconciles the exact acknowledgement with newer pending work=%s", async newerPending => {
  const dir = await createTempDir("acknowledgement-cli-");
  onTestFinished(() => removeTempDir(dir));
  const now = Date.parse("2026-11-06T23:00:00Z");
  const attemptedAt = Date.parse("2026-11-06T20:24:17.547Z");
  const owner = "demo_acct", text = "그날따라 딱딱이 입에 붙었음 ㅋㅋㅋ";
  const proof = {
    commenter: "fixture_actor_7", parentId: "18000000000000021",
    parentPermalink: `https://www.threads.com/@${owner}/post/FixturePost13`,
    replyId: "18000000000000022",
    replyPermalink: "https://www.threads.com/@fixture_actor_7/post/FixturePost09",
    repliedAt: Date.parse("2026-11-06T19:38:08Z"), observedAt: attemptedAt - 100,
  };
  const incomingText = "단단하다 하지 않나";
  const store = createReciprocityStore(dir, "7001");
  expect(await store.lock()).toBe(true);
  try {
    const plan = evaluateAcknowledgement(await store.read(), {
      accountId: "7001", proof, incomingText, text, now: attemptedAt,
    });
    if (plan.status !== "planned") throw new Error("fixture acknowledgement");
    await store.save(plan.journal);
    await store.save({ ...plan.journal, acknowledgements: [{
      ...plan.acknowledgement, status: "uncertain", comment: { status: "uncertain", text },
    }] });
  } finally { await store.unlock(); }
  if (newerPending) {
    expect(await store.lock()).toBe(true);
    try {
      const plan = evaluateReciprocity(await store.read(), { accountId: "7001", source: "inbound",
        targetUsername: "independent", postId: "9002", now: attemptedAt + 1, cap: null });
      if (plan.status !== "planned") throw new Error("independent fixture reservation");
      await store.save(plan.journal, { cap: plan.limit });
    } finally { await store.unlock(); }
  }
  const before = await store.read();
  const original = before.acknowledgements?.[0];
  if (original === undefined) throw new Error("missing fixture acknowledgement");
  const receipt = {
    id: "18000000000000023", username: owner, text,
    permalink: `https://www.threads.com/@${owner}/post/FixturePost14`,
    timestamp: "2026-11-06T20:24:33+0000", is_reply: true,
    replied_to: { id: proof.replyId }, root_post: { id: proof.parentId },
  };
  const incoming = {
    id: proof.replyId, username: proof.commenter, text: incomingText,
    permalink: proof.replyPermalink, timestamp: "2026-11-06T19:38:08+0000",
    is_reply: true, replied_to: { id: proof.parentId }, root_post: { id: proof.parentId },
  };
  const noEffects = async (): Promise<never> => { throw new Error("unexpected social adapter"); };
  const outputs: unknown[] = [];
  const log = spyOn(console, "log").mockImplementation(value => outputs.push(JSON.parse(String(value))));
  onTestFinished(() => log.mockRestore());
  const result = await runReciprocityCli(["run", "--native-api", "--followers-only", "--execute"], {
    dataDir: dir, now: () => now, browser: noEffects, nativeApi: noEffects, webApi: noEffects,
    environment: async () => ({
      SNS_PERSONA: "eunji", THREADS_USERNAME: owner, THREADS_USER_ID: "7001",
      SNS_BROWSER_ACCOUNT_ID: "100", THREADS_ACCESS_TOKEN: "fixture-token",
      SNS_REACTOR_RETURNS_ENABLED: "true", SNS_OPERATION_MODE: "review",
    }),
    officialHttp: options => createThreadsHttp({ ...options, fetch: async request => {
      if (request.method !== "GET") throw new Error("unexpected provider mutation");
      const url = new URL(request.url), path = url.pathname;
      if (path.endsWith("/me")) return Response.json({ id: "7001", username: owner });
      if (path.endsWith(`/${proof.replyId}/replies`)) return Response.json(
        url.searchParams.has("after") ? { data: [] } : {
          data: [receipt], paging: { cursors: { after: "fixture-next" } },
        },
      );
      if (path.endsWith(`/${proof.replyId}`)) return Response.json(incoming);
      if (path.endsWith(`/${receipt.id}`)) return Response.json(receipt);
      if (path.endsWith(`/${proof.parentId}`)) return Response.json({
        id: proof.parentId, username: owner, text: "원글", permalink: proof.parentPermalink,
        timestamp: "2026-11-06T18:00:00+0000", is_reply: false,
      });
      throw new Error(`unexpected provider read ${path}`);
    } }),
  });
  expect(result).toBe(0);
  expect(outputs.at(-1)).toMatchObject({ status: "recorded" });
  const after = await store.read();
  expect(after.acknowledgements).toEqual([{
    ...original, status: "succeeded", completedAt: now,
    comment: { status: "already", text, permalink: receipt.permalink },
  }]);
  expect({ ...after, updatedAt: 0, acknowledgements: [] })
    .toEqual({ ...before, updatedAt: 0, acknowledgements: [] });
});
