import { expect, spyOn, test } from "bun:test";
import { runIncomingComments } from "../../../src/engagement/incoming-comments";
import { runIncomingCommentsCommand } from "../../../src/engagement/incoming-cli";
import { createDiscoveryStore } from "../../../src/engagement/incoming-discovery";
import { createReciprocityStore, unresolvedRecord } from "../../../src/engagement/reciprocity-journal";
import { createThreadsHttp } from "../../../src/integrations/threads-http";
import { createOfficialIncoming } from "../../../src/engagement/official-incoming";
import { ACTOR, NOW, OWNER, wireFixture } from "../web-api/fixture";
import { writeIncomingReply } from "../../../src/content/incoming-reply";

const deadlineAt = NOW + 600_000, startBefore = deadlineAt - 240_000;
const options = { owner: OWNER.username, limit: 5, execute: true };
const binding = { persona: "eunji", accountId: "70007", accountNamespace: "app", username: OWNER.username } as const;
const env = { SNS_BROWSER_ACCOUNT_ID: OWNER.webId };

test("scheduled native comments stop admitting work 45 seconds after FIFO entry", async () => {
  const fixture = await wireFixture(), store = createReciprocityStore(fixture.dir, "70007");
  const previous = process.env.SNS_PUBLISH_ENTERED_AT;
  process.env.SNS_PUBLISH_ENTERED_AT = String(NOW);
  let at = NOW + 10_000, closed = false;
  try {
    const result = await runIncomingCommentsCommand({ env, binding, store, limit: 5, execute: false }, {
      environment: async () => env, dataDir: fixture.dir, now: () => at,
      webApi: async () => { throw new Error("not the scheduled transport"); },
      nativeApi: async () => {
        at = NOW + 45_000;
        return { ...fixture.api, identity: async () => { throw new Error("late identity read"); },
          close: async () => { closed = true; } } as unknown as Awaited<ReturnType<NonNullable<
            Parameters<typeof runIncomingCommentsCommand>[1]["nativeApi"]>>>;
      },
    });
    expect(result).toMatchObject({ code: 0, value: { status: "no_action", stopReason: "deadline" } });
    expect(closed).toBe(true);
    expect(fixture.effects).toEqual([]);
  } finally {
    if (previous === undefined) delete process.env.SNS_PUBLISH_ENTERED_AT;
    else process.env.SNS_PUBLISH_ENTERED_AT = previous;
    await fixture.dispose();
  }
});

test("uncontended flock preserves useful starts through the existing 360-second window", async () => {
  const fixture = await wireFixture(), store = createReciprocityStore(fixture.dir, "70007");
  const previous = process.env.SNS_COMMENTS_DEADLINE_AT;
  process.env.SNS_COMMENTS_DEADLINE_AT = String(deadlineAt);
  let at = NOW;
  try {
    const result = await runIncomingCommentsCommand({ env, binding, store, limit: 1, execute: true }, {
      environment: async () => env, dataDir: fixture.dir, now: () => at,
      webApi: async () => { at = NOW + 345_000; return { ...fixture.api,
        latestPost: async () => ({ status: "blocked", reason: "missing_data", detail: "no return target" }),
      }; },
      writeReply: async () => ({ source: "model", text: "함께 이야기 나누자" }),
    });
    expect(result).toMatchObject({ code: 0, value: { liked: 1, replied: 1 } });
    expect(fixture.effects).toHaveLength(2);
  } finally {
    if (previous === undefined) delete process.env.SNS_COMMENTS_DEADLINE_AT;
    else process.env.SNS_COMMENTS_DEADLINE_AT = previous;
    await fixture.dispose();
  }
});

test("maximum official settlement uses seven serial 30-second requests and leaves cleanup margin", async () => {
  const fixture = await wireFixture(), target = fixture.comment();
  let at = startBefore - 1, pages = 0, running = 0, peak = 0;
  const since = at, requests: string[] = [], timeouts: number[] = [];
  const timeout = spyOn(AbortSignal, "timeout").mockImplementation(milliseconds => {
    timeouts.push(milliseconds);
    return new AbortController().signal;
  });
  try {
    const http = createThreadsHttp({ token: "fixture-token", expectedAppId: "70007", expectedUsername: OWNER.username,
      now: () => at, fetch: async request => {
        running++; peak = Math.max(peak, running);
        const url = new URL(request.url), path = url.pathname.replace("/v1.0/", "");
        requests.push(`${request.method} ${path}`);
        at += 29_999;
        const reply = { id: "91001", username: OWNER.username, text: "fixture reply", is_reply: true,
          replied_to: { id: target.evidence.replyId }, root_post: { id: target.evidence.parentId },
          permalink: `https://www.threads.com/@${OWNER.username}/post/OwnReply`, timestamp: new Date(since).toISOString() };
        let response: Response;
        if (request.method === "POST") response = Response.json({ id: "91000" });
        else if (path === "91000") response = Response.json({ ...reply, id: "91000", text: "not the receipt" });
        else {
          expect(path).toBe(`${target.evidence.replyId}/replies`);
          pages++;
          response = Response.json({ data: [pages === 5 ? reply : { id: String(92000 + pages), username: ACTOR.username }],
            ...(pages < 5 ? { paging: { cursors: { after: `cursor${pages}` } } } : {}) });
        }
        await Promise.resolve();
        running--;
        return response;
      } });
    const official = createOfficialIncoming(http, OWNER.username, () => at);
    expect(await official.reply({ comment: target, rootId: target.evidence.parentId }, "fixture reply"))
      .toMatchObject({ status: "done" });
    expect(requests).toEqual(["POST 70007/threads", "GET 91000", ...Array(5).fill(`GET ${target.evidence.replyId}/replies`)]);
    expect(timeouts).toEqual(Array(7).fill(30_000));
    expect(peak).toBe(1);
    expect(deadlineAt - at).toBe(30_008);
  } finally { timeout.mockRestore(); await fixture.dispose(); }
});

test("299 seconds of lock wait and setup share the deadline; a confirmed like drains without starting a reply", async () => {
  const fixture = await wireFixture(), store = createReciprocityStore(fixture.dir, "70007");
  let at = NOW + 299_000;
  const starts: number[] = [];
  try {
    const browser = { ...fixture.api,
      identity: async () => { at = startBefore - 1; return { status: "ok" as const, value: OWNER.username }; },
      likeComment: async () => { starts.push(at); at += 30_000; return { status: "done" as const }; },
      replyToComment: async () => { starts.push(at); return { status: "done" as const,
        permalink: `https://www.threads.com/@${OWNER.username}/post/OwnReply` }; },
    };
    const result = await runIncomingComments(options, {
      browser, store, deadlineAt, discovery: createDiscoveryStore(fixture.dir, "70007"), now: () => at,
      writeReply: async () => { throw new Error("no new reply work inside settlement reserve"); },
    });
    expect(result).toMatchObject({ code: 0, value: { liked: 1, replied: 0, stopReason: "deadline" } });
    expect(starts).toEqual([startBefore - 1]);
    const state = await store.read();
    expect(state.commentLikes).toMatchObject([{ status: "succeeded", completedAt: startBefore + 29_999 }]);
    expect(state.acknowledgements ?? []).toEqual([]);
    expect(unresolvedRecord(state)).toBeUndefined();
    expect(await store.lock()).toBe(true);
    await store.unlock();
    expect(at).toBeLessThan(deadlineAt);
  } finally { await fixture.dispose(); }
});

test("a comment liked inside the 45-second start window is still answered after the window closes", async () => {
  const fixture = await wireFixture(), store = createReciprocityStore(fixture.dir, "70007");
  const admitBefore = NOW + 45_000;
  let at = NOW + 10_000;
  const budgets: (number | undefined)[] = [];
  try {
    const browser = { ...fixture.api,
      likeComment: async () => { at = admitBefore + 1_000; return { status: "done" as const }; },
    };
    const result = await runIncomingComments(options, {
      browser, store, deadlineAt, startBefore: admitBefore, discovery: createDiscoveryStore(fixture.dir, "70007"), now: () => at,
      writeReply: async (_body, context) => { budgets.push(context.timeoutMs); return { source: "model", text: "함께 이야기 나누자" }; },
    });
    expect(result).toMatchObject({ value: { liked: 1, replied: 1 } });
    expect(budgets).toEqual([Math.min(300_000, startBefore - (admitBefore + 1_000))]);
    expect((await store.read()).acknowledgements).toMatchObject([{ status: "succeeded" }]);
  } finally { await fixture.dispose(); }
});

test("CLI adapter setup consumes the inherited deadline and closes before starting comment work", async () => {
  const fixture = await wireFixture(), store = createReciprocityStore(fixture.dir, "70007");
  const previous = process.env.SNS_COMMENTS_DEADLINE_AT;
  process.env.SNS_COMMENTS_DEADLINE_AT = String(deadlineAt);
  let at = NOW + 299_000, identities = 0, closed = 0;
  try {
    const result = await runIncomingCommentsCommand({ env, binding, store, limit: 5, execute: true }, {
      environment: async () => env, dataDir: fixture.dir, now: () => at,
      webApi: async () => { at = startBefore; return { ...fixture.api,
        identity: async () => { identities++; return { status: "ok" as const, value: OWNER.username }; },
        close: async () => { closed++; },
      }; },
      writeReply: async () => { throw new Error("deadline must include setup"); },
    });
    expect(result).toMatchObject({ code: 0, value: { status: "no_action", stopReason: "deadline" } });
    expect(identities).toBe(0);
    expect(closed).toBe(1);
    expect(fixture.effects).toEqual([]);
    expect((await store.read()).entries).toEqual([]);
  } finally {
    if (previous === undefined) delete process.env.SNS_COMMENTS_DEADLINE_AT;
    else process.env.SNS_COMMENTS_DEADLINE_AT = previous;
    await fixture.dispose();
  }
});

test("an immediate owed return defers its whole bundle when settlement cannot be bounded", async () => {
  const fixture = await wireFixture(), store = createReciprocityStore(fixture.dir, "70007");
  const previous = process.env.SNS_COMMENTS_DEADLINE_AT;
  process.env.SNS_COMMENTS_DEADLINE_AT = String(deadlineAt);
  let at = NOW + 299_000;
  const effects: { kind: string; at: number }[] = [];
  try {
    const result = await runIncomingCommentsCommand({ env, binding, store, limit: 1, execute: true }, {
      environment: async () => env, dataDir: fixture.dir, now: () => at,
      webApi: async () => ({ ...fixture.api,
        replyToComment: async (...args) => {
          const sent = await fixture.api.replyToComment(...args);
          at = startBefore - 1;
          return sent;
        },
        plan: async () => ({ status: "ok", value: { follow: "ready", like: "ready" } }),
        planRepost: async () => ({ status: "ok", value: "ready" }),
        follow: async () => { effects.push({ kind: "follow", at }); at += 30_000; return { status: "done" }; },
        like: async () => { effects.push({ kind: "like", at }); return { status: "done" }; },
        repost: async () => { effects.push({ kind: "repost", at }); return { status: "done" }; },
      }),
      writeReply: async () => ({ source: "model", text: "편하게 이야기하자" }),
    });
    expect(effects).toEqual([]);
    const state = await store.read();
    expect(state.acknowledgements).toMatchObject([{ status: "succeeded", comment: { text: "편하게 이야기하자" } }]);
    expect(state.entries).toEqual([]);
    expect(unresolvedRecord(state)).toBeUndefined();
    expect(result).toMatchObject({ code: 0, value: { returns: [
      { status: "deferred", reason: "deadline", detail: "bundle_settlement_unbounded", owed: 1 },
    ] } });
    expect(await store.lock()).toBe(true);
    await store.unlock();
    expect(at).toBeLessThan(deadlineAt);
  } finally {
    if (previous === undefined) delete process.env.SNS_COMMENTS_DEADLINE_AT;
    else process.env.SNS_COMMENTS_DEADLINE_AT = previous;
    await fixture.dispose();
  }
});

test("a batch finishing at the start cutoff leaves fresh owed returns for exchange", async () => {
  const fixture = await wireFixture(), store = createReciprocityStore(fixture.dir, "70007");
  const previous = process.env.SNS_COMMENTS_DEADLINE_AT;
  process.env.SNS_COMMENTS_DEADLINE_AT = String(deadlineAt);
  let at = NOW + 299_000, returnReads = 0;
  try {
    const result = await runIncomingCommentsCommand({ env, binding, store, limit: 1, execute: true }, {
      environment: async () => env, dataDir: fixture.dir, now: () => at,
      webApi: async () => ({ ...fixture.api,
        replyToComment: async (...args) => { const sent = await fixture.api.replyToComment(...args); at = startBefore; return sent; },
        latestPost: async (...args) => { returnReads++; return fixture.api.latestPost(...args); },
      }),
      writeReply: async () => ({ source: "model", text: "소식 나누니 반가워" }),
    });
    expect(result.value).toMatchObject({ replied: 1, stopReason: "deadline" });
    expect(returnReads).toBe(0);
    expect((await store.read()).entries).toEqual([]);
    expect((await store.read()).acknowledgements).toMatchObject([{ status: "succeeded" }]);
  } finally {
    if (previous === undefined) delete process.env.SNS_COMMENTS_DEADLINE_AT;
    else process.env.SNS_COMMENTS_DEADLINE_AT = previous;
    await fixture.dispose();
  }
});

test.each([{ elapsed: 0, budget: 300_000 }, { elapsed: 345_000, budget: 15_000 }])(
  "reply generation after $elapsed ms gets only the time left before the settlement reserve", async ({ elapsed, budget }) => {
    const fixture = await wireFixture(), store = createReciprocityStore(fixture.dir, "70007");
    const previous = process.env.SNS_COMMENTS_DEADLINE_AT;
    process.env.SNS_COMMENTS_DEADLINE_AT = String(deadlineAt);
    let at = NOW;
    const budgets: (number | undefined)[] = [];
    try {
      await runIncomingCommentsCommand({ env, binding, store, limit: 1, execute: true }, {
        environment: async () => env, dataDir: fixture.dir, now: () => at,
        webApi: async () => { at = NOW + elapsed; return { ...fixture.api,
          latestPost: async () => ({ status: "blocked", reason: "missing_data", detail: "no return target" }),
        }; },
        writeReply: async (_body, context) => { budgets.push(context.timeoutMs); return { source: "model", text: "함께 이야기 나누자" }; },
      });
      expect(budgets).toEqual([budget]);
    } finally {
      if (previous === undefined) delete process.env.SNS_COMMENTS_DEADLINE_AT;
      else process.env.SNS_COMMENTS_DEADLINE_AT = previous;
      await fixture.dispose();
    }
  },
);

test("an exhausted reply budget abandons the model call as the run's deadline, not a model outage", async () => {
  const result = await writeIncomingReply({ body: "좋은 글이네", persona: "eunji", originalPostText: "오늘 산책",
    personaContext: async () => undefined, timeoutMs: 1 }, async (_messages, options) => {
    const signal = options?.signal;
    if (signal === undefined) throw new Error("unbounded model call");
    if (!signal.aborted) await new Promise(resolve => signal.addEventListener("abort", resolve, { once: true }));
    throw signal.reason;
  });
  expect(result).toEqual({ source: "no_reply", reason: "deadline" });
});
