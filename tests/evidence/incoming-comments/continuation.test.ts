import { expect, onTestFinished, test } from "bun:test";
import { join } from "node:path";
import { runIncomingCommentsCommand, POLL_INTERVAL_MS } from "../../../src/engagement/incoming-cli";
import { runIncomingComments } from "../../../src/engagement/incoming-comments";
import { createDiscoveryStore } from "../../../src/engagement/incoming-discovery";
import { incomingPollClock } from "../../../src/engagement/incoming-poll";
import { createReciprocityStore } from "../../../src/engagement/reciprocity-journal";
import type { NativeApiPort } from "../../../src/engagement/native-api-types";
import { ACTOR, NOW, OWNER, wireFixture } from "../web-api/fixture";

const id = "70007";
async function world() {
  const f = await wireFixture(), store = createReciprocityStore(f.dir, id);
  const saved = process.env.SNS_PUBLISH_ENTERED_AT;
  onTestFinished(async () => {
    if (saved === undefined) delete process.env.SNS_PUBLISH_ENTERED_AT;
    else process.env.SNS_PUBLISH_ENTERED_AT = saved;
    await f.dispose();
  });
  f.incoming.caption.text = "점심 먹고 산책했어";
  const path = new URL(f.candidate(f.incoming).permalink).pathname;
  const target = { path, commenter: ACTOR.username, id: null, cardAt: NOW - 1000 };
  const clock = incomingPollClock(f.dir, id, OWNER.username);
  let inventories = 0, opened = 0, canonical = 0, now = NOW;
  const run = async (at: number, held = false) => {
    now = at;
    process.env.SNS_PUBLISH_ENTERED_AT = String(at);
    return runIncomingCommentsCommand({
      env: { SNS_BROWSER_ACCOUNT_ID: OWNER.webId, ...(held ? { SNS_WEB_RETRY_AT: String(at + 180_000) } : {}) },
      binding: { persona: "eunji", accountNamespace: "app", accountId: id, username: OWNER.username },
      store, limit: 5, execute: true,
    }, { dataDir: f.dir, environment: async () => ({}), now: () => now,
      webApi: async () => { throw new Error("unexpected web route"); },
      nativeApi: async () => {
        opened++;
        return { ...f.api, close: async () => {},
          activityCards: async (limit: number) => {
            inventories++;
            const result = await f.api.activityCards(limit);
            if (inventories === 1) now += 45_000;
            return result;
          },
          incomingCommentState: async (card: Parameters<NativeApiPort["incomingCommentState"]>[0]) => {
            canonical++;
            return f.api.incomingCommentState!(card);
          } } as NativeApiPort;
      }, writeReply: async body => {
        expect(body).toBe(f.incoming.caption.text);
        return { source: "model", text: "산책하기 좋은 점심이네" };
      },
    });
  };
  return { f, clock, target, store, run, stats: () => ({ inventories, opened, canonical }) };
}

test("a delayed fresh activity card gets a new canonical read on the next native tick without another inventory or later replay", async () => {
  const { f, clock, target, run, stats } = await world();
  expect(await run(NOW)).toMatchObject({ code: 0, value: { checked: 0, stopReason: "deadline" } });
  expect((await clock.read(NOW + 45_000)).remaining).toEqual([target]);
  expect(f.effects).toEqual([]);
  f.incoming.caption.text = "점심 먹고 산책 다녀왔어";
  expect(await run(NOW + 60_000)).toMatchObject({ code: 0, value: { checked: 1, liked: 1, replied: 1, continuedCards: 1 } });
  expect(await run(NOW + 120_000)).toMatchObject({ value: { reason: "poll_interval", nextPollAt: NOW + POLL_INTERVAL_MS } });
  expect(stats()).toEqual({ inventories: 1, opened: 2, canonical: 1 });
  expect(f.effects.map(x => x.kind)).toEqual(["like", "reply"]);
  await clock.mark(NOW, [target]); // A leftover hint after a crash cannot authorize or even re-probe an attempted effect.
  await run(NOW + 180_000);
  expect(stats().opened).toBe(2);
  await run(NOW + POLL_INTERVAL_MS);
  expect(stats().inventories).toBe(2);
  expect(f.effects).toHaveLength(2);
});

test("an account hold and path deferral preclude the early turn without opening a transport", async () => {
  const { f, clock, target, run, stats } = await world();
  await clock.mark(NOW, [target]);
  expect((await run(NOW + 60_000, true)).value).toMatchObject({ status: "wait" });
  const discovery = createDiscoveryStore(f.dir, id);
  await discovery.save({ ...await discovery.read(), deferred: [{ path: target.path, until: NOW + 300_000 }] });
  expect((await run(NOW + 120_000)).value).toMatchObject({ reason: "poll_interval" });
  expect(stats().opened).toBe(0);
  expect(f.effects).toEqual([]);
});

test("poll hints are short-lived, owner-bound and stripped of content. The previous poll clock remains readable", async () => {
  const { f, clock, target } = await world();
  const file = join(f.dir, `incoming-poll-${id}.json`);
  await Bun.write(file, JSON.stringify({ version: 1, polledAt: NOW }));
  expect(await clock.read(NOW)).toEqual({ polledAt: NOW, remaining: [] });
  const privateCard = { ...target, body: "must never be stored" };
  await clock.mark(NOW, [privateCard, privateCard, { ...target, commenter: "other" }, { ...target, cardAt: NOW + 1 },
    { ...target, path: "/@fixture_actor/post/Old", cardAt: NOW - 3_600_001 }, { ...target, path: "/@fixture_actor/post/Unknown", cardAt: 0 }]);
  expect(await Bun.file(file).text()).not.toContain("must never be stored");
  expect((await clock.read(NOW)).remaining).toEqual([target]);
  expect((await incomingPollClock(f.dir, id, "different_owner").read(NOW)).remaining).toEqual([]);
  expect((await clock.read(NOW + POLL_INTERVAL_MS)).remaining).toEqual([]);
  expect((await clock.read(NOW - 1)).remaining).toEqual([]);
});

test("only the unused budget can carry unvisited signed replies. No prior attempt or historical cursor row gets an early turn", async () => {
  const { f, store, target, clock } = await world();
  const discovery = createDiscoveryStore(f.dir, id);
  const item = (n: number) => ({ path: "/@reader/post/R" + n, id: String(500 + n), commenter: "reader" });
  await discovery.save({ ...await discovery.read(), pending: [item(9)] });
  let at = NOW;
  const result = await runIncomingComments({ owner: OWNER.username, limit: 2, execute: true }, {
    store, discovery, now: () => at, startBefore: NOW + 45_000, browser: f.api, replyTransport: "web",
    notifications: [{ path: target.path, commenter: target.commenter, id: f.incoming.fbid }, item(1), item(2)],
    writeReply: async () => {
      at += 50_000;
      return { text: "산책 다녀왔구나", source: "model" };
    },
    saveUnvisited: rows => clock.mark(NOW, rows, at),
  });
  expect(result).toMatchObject({ code: 0, value: { checked: 1, replied: 1, stopReason: "deadline" } });
  expect((await clock.read(NOW + 60_000)).remaining).toEqual([{ ...item(1), cardAt: 0 }]);
  expect((await discovery.read()).pending).toEqual([item(9), item(1), item(2)]);
  expect(f.effects.map(entry => entry.kind)).toEqual(["like", "reply"]);
});
