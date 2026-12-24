import { afterEach, expect, test } from "bun:test";
import { createThreadsBrowser, type Page, type Sdk, type ThreadsBrowser } from "../../../src/engagement/browser";
import { createNativeIncomingPort } from "../../../src/engagement/browser-incoming";
import { setRuntime } from "../shared/fixture-loader";

const owner = "fixture_owner", commenter = "fixture_actor", at = 1_793_548_800_000;
const rootPath = `/@${owner}/post/Root`, childPath = `/@${commenter}/post/Child`;
const origin = "https://www.threads.com";
const opened: ThreadsBrowser[] = [];
afterEach(async () => {
  for (const browser of opened.splice(0)) await browser.close();
  setRuntime(null);
});

test.each(["browser", "native-browser"] as const)("%s carries its verified parent text and rejects edits before dispatch", async transport => {
  let parentText = "서울숲에서 산책 중", mutations = 0;
  const root = () => ({ id: "1002", mediaId: "1002", providerId: "1002_10001", userId: "10001",
    username: owner, permalink: origin + rootPath, text: parentText, publishedAt: at - 2000,
    isReply: false, replyTo: null, level: 0, replyable: true, liked: false });
  const child = { ...root(), id: "1003", mediaId: "1003", providerId: "1003_20002", userId: "20002",
    username: commenter, permalink: origin + childPath, text: "어디야?", publishedAt: at - 1000,
    isReply: true, replyTo: owner, level: 1 };
  const locator: ReturnType<Page["locator"]> = { first() { return this; }, async waitFor() {}, async fill() { mutations++; } };
  const page: Page = {
    goto: async () => {}, locator: () => locator, resolveSessionId: async () => "owned",
    cdp: { send: async () => { mutations++; } },
    evaluate: async (fn, arg) => {
      let value: unknown;
      if (fn.name === "readReplyPage") value = { owner, path: childPath, anchors: [rootPath, childPath], replyable: [true],
        facts: [{ code: "Child", id: child.id, username: commenter, text: child.text,
          takenAt: child.publishedAt / 1000, isReply: true, replyTo: owner, replyLevel: 1 }] };
      else if (fn.name === "inspect") value = { owner, candidate: { id: root().id, username: owner, text: parentText,
        permalink: origin + rootPath, evidence: { publishedAt: root().publishedAt } }, original: true };
      else if (fn.name === "probeNativeIncoming") {
        const path = (arg as { path: string }).path;
        value = { status: "ok", value: { username: owner, post: path === rootPath ? root() : child,
          parent: path === rootPath ? null : root(), page: null } };
      } else throw new Error(`Unexpected operation: ${fn.name}`);
      return value as Awaited<ReturnType<typeof fn>>;
    },
  };
  const sdk: Sdk = {
    connect: async () => ({ cdp: { close: async () => {} } }),
    createAgentTabs: () => ({ create: async () => ({ targetId: "owned", page }), close: async () => {}, dispose: async () => {} }),
    createNetworkSnoop: () => { mutations++; throw new Error("No mutation observer should be armed"); },
  };
  setRuntime(sdk);
  const browser = transport === "browser" ? await createThreadsBrowser({ cdpUrl: "fixture", expectedUsername: owner,
    loaderPath: new URL("../shared/fixture-loader.ts", import.meta.url).pathname }) : null;
  if (browser) opened.push(browser);
  const port = browser ?? createNativeIncomingPort({ page, sdk, owner, browserId: "10001", navigate: async () => {},
    run: work => work(), uncertain: new Set(), now: () => at });
  const found = await port.incomingComment({ commenter, replyPath: childPath, cardAt: at });
  expect(found).toMatchObject({ status: "ok", value: { parentText, body: "어디야?" } });
  if (found.status !== "ok") throw new Error("Missing incoming context");
  parentText = "부산으로 이동했어";
  expect((await port.replyToComment(found.value, "서울숲이야")).status).toBe("blocked");
  expect(mutations).toBe(0);
});
