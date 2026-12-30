/// <reference lib="dom" />
import { expect, test } from "bun:test";
import { createBrowserGrowthCollector } from "../../../src/engagement/browser-growth";
import type { Page, Sdk } from "../../../src/engagement/browser";

const owner = "demo_acct";
const profilePayload = (user: unknown, query = "BarcelonaProfilePageDirectQueryRelayPreloader") =>
  JSON.stringify({ require: [["ScheduledServerJS", "handle", null, [{ __bbox: {
    require: [["RelayPrefetchedStreamCache", "next", null, [`adp_${query}_fixture`, {
      __bbox: { result: { data: { user } } },
    }]]],
  } }]]] });

// Minimized live structure; no production payload, account IDs, or counts.
const markup = (nav: string, label: string, payload: string) => `
<a href="/@${nav}" role="link" aria-current="page"><div><svg role="img" title="Profile"><title>Profile</title></svg></div></a>
<div><h1>Display Name</h1><span>${owner}</span><div role="button"><span>${label}</span></div></div>
<div><button>Edit profile</button></div>
<article><span>999 followers</span></article>
<script type="application/json" data-sjs>${payload}</script>`;

class ElementStub {
  parentElement: ElementStub | null = null;
  nextElementSibling: ElementStub | null = null;
  readonly children: ElementStub[] = [];
  constructor(readonly innerText = "", readonly attrs: Record<string, string> = {},
    readonly queries: Record<string, ElementStub[]> = {}) {}
  getClientRects() { return [1]; }
  getAttribute(attribute: string) { return this.attrs[attribute] ?? null; }
  querySelectorAll(selector: string) { return this.queries[selector] ?? []; }
  querySelector(selector: string) { return this.querySelectorAll(selector)[0] ?? null; }
}

async function reading(options: { nav?: string; label?: string; payload?: string; route?: string;
  failure?: "navigate" | "evaluate" } = {}) {
  const labels: string[] = [];
  let anchor: string | null = null, svgTitle: string | null = null, json = "";
  await new HTMLRewriter()
    .on('a[role="link"]', { element(e) { anchor = e.getAttribute("href"); } })
    .on("a svg", { element(e) { svgTitle = e.getAttribute("title"); } })
    .on('div[role="button"] span', { text(t) { labels.push(t.text); } })
    .on('script[type="application/json"][data-sjs]', { text(t) { json += t.text; } })
    .transform(new Response(markup(options.nav ?? owner, options.label ?? "1,234 followers", options.payload ?? ""))).text();
  const heading = new ElementStub("Display Name"), counter = new ElementStub(labels.join(""));
  const header = new ElementStub("", {}, { "*": [heading, new ElementStub(owner), counter], "a,button,div,span": [counter] });
  heading.parentElement = header;
  header.nextElementSibling = new ElementStub("", {}, { "*": [new ElementStub("Edit profile")] });
  const body = new ElementStub("", {}, { h1: [heading] });
  header.parentElement = body;
  const document = {
    body, querySelector: () => null,
    querySelectorAll(selector: string) {
      if (selector === 'script[type="application/json"][data-sjs]') return [{ textContent: json }];
      if (svgTitle && selector.includes(`[title="${svgTitle}"]`) && anchor) return [new ElementStub("", { href: anchor })];
      return [];
    },
  };
  const calls: string[] = [];
  const page: Pick<Page, "goto" | "evaluate" | "locator"> = {
    async goto(url, flags) {
      expect(url).toBe(`https://www.threads.com/@${owner}`);
      expect(flags?.waitUntil).toBe("load");
      if (options.failure === "navigate") throw new Error("navigation failed");
    },
    async evaluate(fn, arg) {
      if (options.failure === "evaluate") throw new Error("evaluation failed");
      // Recompile the callback without its module scope, as the CDP SDK does.
      return new Function("document", "location", "HTMLElement", "getComputedStyle", "arg", `return (${fn})(arg);`)(
        document, new URL(`https://www.threads.com${options.route ?? `/@${owner}`}`), ElementStub,
        () => ({ visibility: "visible" }), arg,
      );
    },
    locator() { throw new Error("must not gate inspection on a locator"); },
  };
  const sdk: Pick<Sdk, "connect" | "createAgentTabs"> = {
    async connect() { return { cdp: { async close() { calls.push("disconnect"); } } }; },
    createAgentTabs() {
      return {
        async create(url) { expect(url).toBe("about:blank"); return { targetId: "owned", page: page as Page }; },
        async close(id) { calls.push(id); },
        async dispose(flags) { expect(flags.closeOwned).toBe(false); calls.push("dispose"); },
      };
    },
  };
  const collector = await createBrowserGrowthCollector({ cdpUrl: "unused", loaderPath: "unused", expectedUsername: owner }, sdk);
  try { return await collector.collect(); }
  finally { await collector.close(); expect(calls).toEqual(["owned", "dispose", "disconnect"]); }
}

test("current SVG title proves the owner and the profile SSR result outranks the displayed count", async () => {
  expect(await reading({ payload: profilePayload({ username: owner, follower_count: 1236 }) }))
    .toEqual({ status: "available", followers: 1236 });
});

test("route, visible profile navigation, and direct profile payload must agree on the owner", async () => {
  const payload = profilePayload({ username: owner, follower_count: 1236 });
  for (const options of [{ nav: "wrong_owner", payload }, { route: "/@wrong_owner", payload },
    { payload: profilePayload({ username: "wrong_owner", follower_count: 1236 }) }]) {
    expect(await reading(options)).toEqual({ status: "unavailable", reason: "identity_mismatch" });
  }
});

test.each([["1,234 followers", 1234], ["팔로워 1,234명", 1234], ["팔로워 1.2천 명", 1200],
  ["팔로워 1.09만명", 10900], ["팔로워 2만", 20000]] as const)("reads %s from the scoped header", async (label, followers) => {
  const payload = profilePayload({ username: owner, follower_count: 789 }, "BarcelonaRecommendations");
  expect(await reading({ label, payload })).toEqual({ status: "available", followers });
});

test("absent and malformed measurements are not manufactured as zero", async () => {
  expect(await reading({ label: "—" })).toEqual({ status: "unavailable", reason: "missing_counter" });
  expect(await reading({ label: "팔로워 —명" })).toEqual({ status: "unavailable", reason: "invalid_counter" });
  expect(await reading({ payload: profilePayload({ username: owner, follower_count: "bad" }) }))
    .toEqual({ status: "unavailable", reason: "invalid_counter" });
});

test("transport failures report their stage without leaking the exception", async () => {
  expect(await reading({ failure: "navigate" })).toEqual({ status: "unavailable", reason: "navigation_error" });
  expect(await reading({ failure: "evaluate" })).toEqual({ status: "unavailable", reason: "inspection_error" });
});

async function scriptedReading(
  frames: readonly {
    readonly nav?: string | null;
    readonly label?: string;
    readonly payload?: string;
    readonly route?: string;
    readonly alert?: boolean;
    readonly heading?: boolean;
  }[],
  timing?: { readonly readyTimeoutMs?: number; readonly pollIntervalMs?: number },
) {
  let frameIndex = 0;
  let evaluates = 0;
  let clock = 1_795_900_000_000;
  const sleeps: number[] = [];

  const buildDocument = (frame: (typeof frames)[number]) => {
    const label = frame.label ?? "1,234 followers";
    const hasHeading = frame.heading ?? true;
    const heading = new ElementStub("Display Name");
    const counter = new ElementStub(label);
    const header = new ElementStub("", {}, {
      "*": [heading, new ElementStub(owner), counter],
      "a,button,div,span": [counter],
    });
    heading.parentElement = header;
    header.nextElementSibling = new ElementStub("", {}, { "*": [new ElementStub("Edit profile")] });
    const body = new ElementStub("", {}, {
      h1: hasHeading ? [heading] : [],
      '[role="alert"]': frame.alert ? [new ElementStub("Something went wrong")] : [],
    });
    header.parentElement = body;
    return {
      body,
      querySelector: () => null,
      querySelectorAll(selector: string) {
        if (selector === 'script[type="application/json"][data-sjs]') {
          return frame.payload === undefined ? [] : [{ textContent: frame.payload }];
        }
        if (selector.includes('[title="Profile"]')) {
          return frame.nav === null ? [] : [new ElementStub("", { href: `/@${frame.nav ?? owner}` })];
        }
        return [];
      },
    };
  };

  const page: Pick<Page, "goto" | "evaluate" | "locator"> = {
    async goto(url, flags) {
      expect(url).toBe(`https://www.threads.com/@${owner}`);
      expect(flags?.waitUntil).toBe("load");
    },
    async evaluate(fn, arg) {
      evaluates++;
      const frame = frames[Math.min(frameIndex, frames.length - 1)]!;
      frameIndex++;
      const doc = buildDocument(frame);
      return new Function("document", "location", "HTMLElement", "getComputedStyle", "arg", `return (${fn})(arg);`)(
        doc,
        new URL(`https://www.threads.com${frame.route ?? `/@${owner}`}`),
        ElementStub,
        () => ({ visibility: "visible" }),
        arg,
      );
    },
    locator() { throw new Error("must not gate inspection on a locator"); },
  };
  const sdk: Pick<Sdk, "connect" | "createAgentTabs"> = {
    async connect() { return { cdp: { async close() {} } }; },
    createAgentTabs() {
      return {
        async create(url) { expect(url).toBe("about:blank"); return { targetId: "owned", page: page as Page }; },
        async close() {},
        async dispose() {},
      };
    },
  };
  const collector = await createBrowserGrowthCollector(
    { cdpUrl: "unused", loaderPath: "unused", expectedUsername: owner },
    sdk,
    {
      readyTimeoutMs: timing?.readyTimeoutMs ?? 1_000,
      pollIntervalMs: timing?.pollIntervalMs ?? 250,
      now: () => clock,
      sleep: async ms => { sleeps.push(ms); clock += ms; },
    },
  );
  try {
    return { result: await collector.collect(), evaluates, sleeps };
  } finally {
    await collector.close();
  }
}

test("unmounted profile nav after load waits for hydration instead of misclassifying as identity_mismatch", async () => {
  const payload = profilePayload({ username: owner, follower_count: 1236 });
  const run = await scriptedReading([
    { nav: null, payload },
    { nav: null, payload },
    { nav: owner, payload },
  ]);
  expect(run.result).toEqual({ status: "available", followers: 1236 });
  expect(run.evaluates).toBe(3);
  expect(run.sleeps).toEqual([250, 250]);
});

test("hydration wait still fails closed immediately when wrong owner mounts, route redirects, or alert renders", async () => {
  const payload = profilePayload({ username: owner, follower_count: 1236 });

  const wrongMounted = await scriptedReading([{ nav: null, payload }, { nav: "wrong_owner", payload }]);
  expect(wrongMounted.result).toEqual({ status: "unavailable", reason: "identity_mismatch" });
  expect(wrongMounted.evaluates).toBe(2);

  const loginRedirect = await scriptedReading([{ nav: null, payload }, { nav: null, route: "/login", payload }]);
  expect(loginRedirect.result).toEqual({ status: "unavailable", reason: "identity_mismatch" });
  expect(loginRedirect.evaluates).toBe(2);

  const alertWhileLoading = await scriptedReading([{ nav: null, alert: true }]);
  expect(alertWhileLoading.result).toEqual({ status: "unavailable", reason: "page_error" });
  expect(alertWhileLoading.evaluates).toBe(1);
});

test("permanently unmounted profile nav times out honestly as loading without fabricating zero or identity_mismatch", async () => {
  const run = await scriptedReading([{ nav: null }], { readyTimeoutMs: 500, pollIntervalMs: 250 });
  expect(run.result).toEqual({ status: "unavailable", reason: "loading" });
  expect(run.evaluates).toBe(3);
  expect(run.sleeps).toEqual([250, 250]);
});

test("missing profile h1 without SSR waits for header hydration while mounted header with dash fails immediately", async () => {
  const mountedLater = await scriptedReading([
    { nav: owner, heading: false },
    { nav: owner, heading: true, label: "1,234 followers" },
  ]);
  expect(mountedLater.result).toEqual({ status: "available", followers: 1234 });
  expect(mountedLater.evaluates).toBe(2);

  const brokenCounter = await scriptedReading([{ nav: owner, heading: true, label: "—" }]);
  expect(brokenCounter.result).toEqual({ status: "unavailable", reason: "missing_counter" });
  expect(brokenCounter.evaluates).toBe(1);
});
