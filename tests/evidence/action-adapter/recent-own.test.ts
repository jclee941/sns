import { expect, onTestFinished, setSystemTime, test } from "bun:test";
import { createThreadsBrowser, type Page, type Sdk } from "../../../src/engagement/browser";
import { setRuntime } from "../shared/fixture-loader";

test.each([false, true])("browser own live history uses the selected account proof: native incoming=%s", async native => {
  const owner = "fixture_owner", at = 1_793_548_800_000, path = `/@${owner}/post/Manual`;
  setSystemTime(at); onTestFinished(() => { setSystemTime(); });
  let identityChecks = 0, manualText = "직접 올린 서울숲 산책", mutations = 0;
  const locator: ReturnType<Page["locator"]> = { first() { return this; }, async waitFor() {}, async fill() { mutations++; } };
  const page: Page = {
    goto: async () => {}, locator: () => locator, resolveSessionId: async () => "owned", cdp: { send: async () => { mutations++; } },
    evaluate: async (fn, arg) => {
      let value: unknown;
      if (fn.name === "probeNativeIncoming") {
        identityChecks++;
        expect(arg).toMatchObject({ owner, browserId: "100", mode: "identity" });
        value = { status: "ok", value: { username: owner, post: null, parent: null, page: null } };
      } else if (fn.name === "inspect") value = { owner, links: [path, "/@foreign/post/Other"], original: true,
        candidate: { id: "9001", username: owner, text: manualText, permalink: `https://www.threads.com${path}`,
          evidence: { publishedAt: at - 1000, quoted: false } } };
      else throw new Error(`Unexpected function: ${fn.name}`);
      return value as Awaited<ReturnType<typeof fn>>;
    },
  };
  const sdk: Sdk = { connect: async () => ({ cdp: { close: async () => {} } }),
    createAgentTabs: () => ({ create: async () => ({ targetId: "own", page }), close: async () => {}, dispose: async () => {} }),
    createNetworkSnoop: () => { throw new Error("No mutation observer"); } };
  setRuntime(sdk);
  const browser = await createThreadsBrowser({ cdpUrl: "fixture", expectedUsername: owner,
    loaderPath: new URL("../shared/fixture-loader.ts", import.meta.url).pathname,
    ...(native ? { expectedBrowserId: "100", incomingComments: { now: () => at } } : {}) });
  try {
    expect(await browser.recentOwnPosts?.()).toMatchObject({ status: "ok", value: {
      owner, source: "threads-browser", posts: [{ id: "9001", text: manualText, publishedAt: at - 1000 }],
    } });
    manualText = "직접 고친 부산 산책";
    expect(await browser.recentOwnPosts?.()).toMatchObject({ status: "ok", value: { posts: [{ text: manualText }] } });
    expect(identityChecks).toBe(native ? 2 : 0);
    expect(mutations).toBe(0);
  } finally { await browser.close(); setRuntime(null); }
});
