import { afterAll, afterEach, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { join } from "node:path";
import { setRuntime } from "../shared/fixture-loader";
import { createThreadsBrowser } from "../../../src/engagement/browser";
import type { BrowserCandidate, Sdk, ThreadsBrowser } from "../../../src/engagement/browser";
import { resolveBrowserTestLoader } from "../shared/browser-loader";
import { createTempDir, removeTempDir } from "../shared/temp-dir";

// Real headless Chrome against a local page: a missing preflight control must say which exact control was
// observed (action, count, disabled, effective labels, same-inspection timing) without clicking or leaking the DOM.
type Connection = Awaited<ReturnType<Sdk["connect"]>> & { close(): Promise<void>; attachPage(id: string): Promise<unknown> };
type FixtureSdk = Omit<Sdk, "connect"> & { connect(url: string): Promise<Connection>; connectPipe(options: {
  readonly browserPath: string; readonly browserArgs: readonly string[]; readonly storageRoot: string;
}): Promise<Connection> };
const OWNER = "demo_acct_2", TARGET = "fixture_actor_2", CODE = "FixturePost07", ID = "18000000000000041";
const PATH = `/@${TARGET}/post/${CODE}`, TEXT = "target body", ORIGIN = "https://www.threads.com";
const SECRET = "session-token-should-never-appear";
const cdpUrl = process.env.SNS_TEST_CONTROL_CDP_URL;
const fixtureHost = process.env.SNS_TEST_CONTROL_HTTP_HOST;
const CANDIDATE: BrowserCandidate = { id: ID, username: TARGET, text: TEXT, permalink: `${ORIGIN}${PATH}` };
let controls = "";
let posts = 0;
const opened: ThreadsBrowser[] = [];
let root: string, sdk: FixtureSdk, chrome: Connection, server: ReturnType<typeof Bun.serve>;
let suiteTabs: ReturnType<Sdk["createAgentTabs"]>;
setDefaultTimeout(120_000);

const NOW_SECONDS = 1_793_548_800;
const iso = (seconds: number) => new Date(seconds * 1000).toISOString();
function html(): string {
  const now = NOW_SECONDS;
  const data = { code: CODE, fbid: ID, user: { username: TARGET, friendship_status: { following: false } }, caption: { text: TEXT },
    taken_at: now - 3600, media_type: 19, carousel_media: null,
    text_post_app_info: { reply_to_author: null, is_reply: false, can_reply: true, has_viewer_replied: false,
      share_info: { reposted_post: null, quoted_post: null, quoted_attachment_post: null, is_reposted_by_viewer: false } } };
  return `<!doctype html><html><body data-token="${SECRET}"><a href="/@${OWNER}"><svg aria-label="Profile" width="10" height="10"></svg></a>
    <article><a href="${PATH}"><time datetime="${iso(now - 3600)}">1h</time></a><p>${TEXT}</p>${controls}</article>
    <script type="application/json">${JSON.stringify(data)}</script>
    <script>document.querySelectorAll('[data-act]').forEach(b => b.addEventListener('click', () => fetch('/click', { method: 'POST' })));</script>
    </body></html>`;
}
const button = (act: string, label: string, extra = "") =>
  `<div role="button" tabindex="0" data-act="${act}" aria-label="${label}" ${extra}><svg width="14" height="14"></svg>x</div>`;
async function open(): Promise<ThreadsBrowser> {
  const api = await createThreadsBrowser({ cdpUrl: "fixture", loaderPath: new URL("../shared/fixture-loader.ts", import.meta.url).pathname,
    expectedUsername: OWNER });
  opened.push(api);
  return api;
}
beforeAll(async () => {
  root = await createTempDir("control-observation-");
  const loaderPath = resolveBrowserTestLoader(process.env.SNS_TEST_CONTROL_LOADER_PATH);
  const loader: { loadOmowright(): Promise<{ omowright: FixtureSdk }> } = await import(loaderPath);
  sdk = (await loader.loadOmowright()).omowright;
  server = Bun.serve({ hostname: fixtureHost ? "0.0.0.0" : "127.0.0.1", port: 0, fetch: request => {
    if (request.method === "POST") { posts++; return new Response("{}"); }
    return new Response(html(), { headers: { "content-type": "text/html; charset=utf-8" } });
  } });
  chrome = cdpUrl ? await sdk.connect(cdpUrl) : await sdk.connectPipe({ browserPath: "/usr/bin/google-chrome",
    browserArgs: ["--headless", "--no-sandbox", "--no-first-run", "--disable-background-networking",
      `--user-data-dir=${join(root, "profile")}`, `--disk-cache-dir=${join(root, "cache")}`],
    storageRoot: join(root, "sdk") });
  suiteTabs = sdk.createAgentTabs(chrome);
  const fixtureUrl = new URL(server.url);
  if (fixtureHost) fixtureUrl.hostname = fixtureHost;
  setRuntime({
    connect: async () => ({ cdp: { async close() {} } }),
    createAgentTabs() {
      const tabs = suiteTabs;
      return {
        async create() {
          const owned = await tabs.create(new URL("/bootstrap", fixtureUrl).href), real = owned.page;
          return { targetId: owned.targetId, page: {
            cdp: real.cdp, resolveSessionId: () => real.resolveSessionId(),
            goto: (url, options) => real.goto(new URL(new URL(url).pathname, fixtureUrl).href, options),
            evaluate: (fn, arg) => real.evaluate(fn, arg),
            locator: selector => real.locator(selector),
          } };
        },
        close: id => tabs.close(id), async dispose() {},
      };
    },
    createNetworkSnoop: (page, options) => sdk.createNetworkSnoop(page, options),
  });
});
afterEach(async () => { for (const api of opened.splice(0)) await api.close(); });
afterAll(async () => {
  setRuntime(null);
  try {
    await suiteTabs?.dispose({ closeOwned: false });
    if (cdpUrl) await chrome?.cdp.close();
    else await chrome?.close();
  } finally { await server?.stop(true); if (root) await removeTempDir(root); }
});

async function missing(): Promise<string> {
  posts = 0;
  const outcome = await (await open()).plan(CANDIDATE);
  expect(outcome).toMatchObject({ status: "blocked", reason: "missing_data" });
  if (outcome.status !== "blocked") throw new TypeError("expected a blocked plan");
  expect(outcome.reason).toBe("missing_data");
  expect(posts).toBe(0);
  expect(outcome.detail).not.toContain(SECRET);
  expect(outcome.detail).not.toContain("<");
  expect(outcome.detail.length).toBeLessThan(300);
  return outcome.detail;
}

test("an absent Follow control names the follow action with a zero count", async () => {
  controls = button("like", "Like");
  const detail = await missing();
  expect(detail).toMatch(/^unambiguous_action_control action=follow count=0 disabled=0 labels=\[\] at=\d+ms document=\w+$/);
});
test("a disabled Like control reports its effective label and disabled state, and is never clicked", async () => {
  controls = button("follow", "Follow") + button("like", "Like", 'aria-disabled="true"');
  const detail = await missing();
  expect(detail).toMatch(/^unambiguous_action_control action=like count=1 disabled=1 labels=\["Like"\] at=\d+ms document=\w+$/);
});
test("an ambiguous Like control reports every effective label within the bound", async () => {
  controls = button("follow", "Follow") + button("like", "Like") + button("like", "Unlike") + button("like", "Like") +
    button("like", "Like") + button("like", "Like");
  const detail = await missing();
  expect(detail).toMatch(/^unambiguous_action_control action=like count=5 disabled=0 labels=\["Like","Unlike","Like","Like"\] at=\d+ms document=\w+$/);
});
