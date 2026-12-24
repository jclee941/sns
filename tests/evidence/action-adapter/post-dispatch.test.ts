import { afterEach, expect, test } from "bun:test";
import { createThreadsBrowser } from "../../../src/engagement/browser";
import type { BrowserCandidate, Page, Sdk, ThreadsBrowser } from "../../../src/engagement/browser";
import { inspect } from "../../../src/engagement/browser-dom";
import { completeRepostInput, dispatchPostAction, locateRepostControl } from "../../../src/engagement/browser-repost";
import { executeCommentFirstReciprocity, planBrowserReciprocity, resumableCommentFirst, resumeCommentFirst } from "../../../src/engagement/reciprocity-browser";
import { createReciprocityStore, unresolvedRecord } from "../../../src/engagement/reciprocity-journal";
import { setRuntime } from "../shared/fixture-loader";
import { createTempDir, removeTempDir } from "../shared/temp-dir";

const OWNER = "fixture_owner", NOW = 1793773800000;
const CANDIDATE: BrowserCandidate = {
  id: "8001", username: "fixture_target", text: "fixture invitation",
  permalink: "https://www.threads.com/@fixture_target/post/Fixture1",
};
type Point = NonNullable<Awaited<ReturnType<typeof locateRepostControl>>>;
type Scenario = {
  readonly point: Point | null;
  readonly confirmation?: Point | null;
  readonly trustedClicks?: readonly boolean[];
};

// Only Page/CDP service results are scripted. The dispatcher, pointer sequence,
// adapter uncertainty set and reciprocity journal all run their real code.
function fixture(scenario: Scenario) {
  const controls: unknown[] = [], mouse: Readonly<Record<string, unknown>>[] = [];
  let completed = 0, inspections = 0, disposed = 0;
  const locator: ReturnType<Page["locator"]> = {
    first() { return locator; }, async waitFor() {}, async fill() { throw new Error("Unexpected composer fill"); },
  };
  const page: Page = {
    async goto() {},
    locator: () => locator,
    async resolveSessionId() { return "fixture-session"; },
    cdp: { async send(method, params, sessionId) {
      expect(sessionId).toBe("fixture-session");
      if (method === "Input.dispatchMouseEvent") mouse.push(params);
      else expect(method).toBe("Network.enable");
    } },
    async evaluate<T, A>(fn: (arg: A) => T, arg: A): Promise<T> {
      let result: unknown;
      const operation: unknown = fn;
      if (operation === locateRepostControl) {
        const input = arg as Parameters<typeof locateRepostControl>[0];
        expect(input.owner).toBe(OWNER);
        expect(input.candidate).toMatchObject(CANDIDATE);
        controls.push(input.control);
        result = input.control === "follow-confirm" ? scenario.confirmation ?? null : scenario.point;
      } else if (operation === completeRepostInput) {
        result = scenario.trustedClicks?.[completed] ?? true;
        completed++;
      } else if (operation === inspect) {
        inspections++;
        // No provider effect is asserted by this read-only, pre-dispatch fixture.
        result = { owner: OWNER, candidate: CANDIDATE, original: true, state: "ready",
          links: [new URL(CANDIDATE.permalink).pathname], authors: [CANDIDATE.username], clicked: false };
      } else throw new Error(`Unexpected page function: ${fn.name}`);
      return result as T;
    },
  };
  const sdk: Sdk = {
    async connect() { return { cdp: { async close() {} } }; },
    createAgentTabs() {
      return { async create() { return { targetId: "fixture-tab", page }; }, async close() {}, async dispose() {} };
    },
    createNetworkSnoop() {
      return {
        // Absence is deliberate: these tests never manufacture a provider receipt.
        async waitFor() { throw new Error("No fixture provider observation"); },
        pop: () => [],
        dispose() { disposed++; },
      };
    },
  };
  return { page, sdk, controls, mouse, counts: () => ({ completed, inspections, disposed }) };
}
const input = { owner: OWNER, candidate: CANDIDATE, action: "follow" } as const;
const avatar: Point = { x: 40, y: 50, followDialog: true };
const confirmation: Point = { x: 60, y: 70 };
const opened: ThreadsBrowser[] = [];
const directories: string[] = [];
async function open(f: ReturnType<typeof fixture>): Promise<ThreadsBrowser> {
  setRuntime(f.sdk);
  const browser = await createThreadsBrowser({ cdpUrl: "fixture", expectedUsername: OWNER,
    loaderPath: new URL("../shared/fixture-loader.ts", import.meta.url).pathname });
  opened.push(browser);
  return browser;
}
afterEach(async () => {
  for (const browser of opened.splice(0)) await browser.close();
  setRuntime(null);
  for (const path of directories.splice(0)) await removeTempDir(path);
});

test("the exact author's available confirmation dispatches one trusted click per control", async () => {
  const f = fixture({ point: avatar, confirmation });
  expect(await dispatchPostAction(f.page, input)).toEqual({ status: "dispatched" });
  expect(f.controls).toEqual(["follow", "follow-confirm"]);
  expect(f.mouse).toEqual([avatar, confirmation].flatMap(({ x, y }) => [
    { type: "mouseMoved", x, y, button: "none", buttons: 0 },
    { type: "mousePressed", x, y, button: "left", buttons: 1, clickCount: 1 },
    { type: "mouseReleased", x, y, button: "left", buttons: 0, clickCount: 1 },
  ]));
  expect(f.counts().completed).toBe(2);
});

test("a delivered Follow click with no exact confirmation stays uncertain", async () => {
  const f = fixture({ point: avatar });
  expect(await dispatchPostAction(f.page, input)).toEqual({ status: "uncertain" });
  expect(f.controls).toEqual(["follow", "follow-confirm"]);
  expect(f.mouse).toHaveLength(3);
  expect(f.counts().completed).toBe(1);
});

test("a missing control before any click remains a safe pre-dispatch rejection", async () => {
  const f = fixture({ point: null });
  expect(await dispatchPostAction(f.page, input)).toEqual({
    status: "blocked", reason: "missing_data", detail: "action_control_unavailable",
  });
  expect(f.controls).toEqual(["follow"]);
  expect(f.mouse).toEqual([]);
  expect(f.counts().completed).toBe(0);
});

test("a cancelled trusted avatar click keeps the existing preview rejection", async () => {
  const f = fixture({ point: avatar, trustedClicks: [false] });
  expect(await dispatchPostAction(f.page, input)).toEqual({
    status: "blocked", reason: "missing_data", detail: "follow_preview_cancelled",
  });
  expect(f.controls).toEqual(["follow"]);
  expect(f.counts().completed).toBe(1);
});

test("a failed trusted direct Follow click stays uncertain", async () => {
  const f = fixture({ point: { x: 40, y: 50 }, trustedClicks: [false] });
  expect(await dispatchPostAction(f.page, input)).toEqual({ status: "uncertain" });
  expect(f.controls).toEqual(["follow"]);
  expect(f.counts().completed).toBe(1);
});

test("a failed trusted confirmation click stays uncertain", async () => {
  const f = fixture({ point: avatar, confirmation, trustedClicks: [true, false] });
  expect(await dispatchPostAction(f.page, input)).toEqual({ status: "uncertain" });
  expect(f.controls).toEqual(["follow", "follow-confirm"]);
  expect(f.counts().completed).toBe(2);
});

test("the real adapter retains missing-confirmation uncertainty and never replays the author", async () => {
  const f = fixture({ point: avatar }), browser = await open(f);
  expect(await browser.follow(CANDIDATE)).toEqual({ status: "uncertain" });
  const counts = f.counts();
  expect(await browser.follow(CANDIDATE)).toEqual({ status: "uncertain" });
  expect(await browser.follow({ ...CANDIDATE, id: "8002", permalink: CANDIDATE.permalink.replace("Fixture1", "Fixture2") }))
    .toEqual({ status: "uncertain" });
  expect(f.counts()).toEqual(counts);
  expect(counts.disposed).toBe(1);
  expect(f.mouse).toHaveLength(3);
});

test("a supplied web actor ID that the canonical page cannot reconfirm prevents a press", async () => {
  const f = fixture({ point: avatar }), browser = await open(f);
  expect(await browser.follow({ ...CANDIDATE, webActorId: "200" }))
    .toMatchObject({ status: "blocked", detail: "post_id_association" });
  expect(f.mouse).toEqual([]);
  expect(f.counts().disposed).toBe(0);
});

test("a confirmed-comment bundle holds its follow and suffix until readback without guessing another actor's identity", async () => {
  const f = fixture({ point: avatar }), browser = await open(f), calls: string[] = [];
  // Simulate only the independent comment receipt; Follow uses the real adapter.
  browser.reply = async () => { calls.push("reply"); return { status: "done",
    permalink: `https://www.threads.com/@${OWNER}/post/FixtureReply` }; };
  browser.like = async () => { calls.push("like"); throw new Error("Like must not dispatch"); };
  browser.repost = async () => { calls.push("repost"); throw new Error("Repost must not dispatch"); };
  const dir = await createTempDir("post-dispatch-");
  directories.push(dir);
  const store = createReciprocityStore(dir, "7001"), ports = { browser, store, owner: OWNER, now: () => NOW };
  expect(await executeCommentFirstReciprocity({ ...CANDIDATE, source: "discovery" }, "fixture comment", ports))
    .toMatchObject({ status: "recorded", entry: { status: "uncertain", comment: { status: "done" },
      actions: { follow: "uncertain", like: "pending", repost: "pending" } } });
  expect(calls).toEqual(["reply"]);
  const saved = await store.read(), record = unresolvedRecord(saved);
  expect(resumableCommentFirst(record)).toBe(true);
  expect(f.mouse).toHaveLength(3);
  const freshStore = createReciprocityStore(dir, "7001");
  const other = { ...CANDIDATE, source: "discovery" as const, id: "8003", username: "another_fixture",
    permalink: "https://www.threads.com/@another_fixture/post/Fixture3" };
  const counts = f.counts();
  expect(await planBrowserReciprocity(other, { ...ports, store: freshStore })).toMatchObject({ status: "blocked",
    outcome: { reason: "missing_data", detail: "pending_actor_identity_unavailable" } });
  expect(f.counts()).toEqual(counts);
  browser.persistedReply = async () => {
    calls.push("readback");
    return { status: "blocked", reason: "missing_data", detail: "fixture_readback_unavailable" };
  };
  expect(await resumeCommentFirst({ ...ports, store: freshStore })).toMatchObject({ status: "blocked",
    outcome: { reason: "missing_data", detail: "fixture_readback_unavailable" } });
  expect(await freshStore.read()).toEqual(saved);
  expect(await planBrowserReciprocity(other, { ...ports, store: freshStore })).toMatchObject({ status: "blocked",
    outcome: { reason: "missing_data", detail: "pending_actor_identity_unavailable" } });
  expect(calls).toEqual(["reply", "readback"]);
  expect(f.mouse).toHaveLength(3);
});
