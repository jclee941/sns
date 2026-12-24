import { afterAll, afterEach, beforeAll, beforeEach, expect, setDefaultTimeout, test } from "bun:test";
import { join } from "node:path";
import { setRuntime } from "../shared/fixture-loader";
import { createThreadsBrowser } from "../../../src/engagement/browser";
import type { BrowserCandidate, Sdk, ThreadsBrowser } from "../../../src/engagement/browser";
import { resolveBrowserTestLoader } from "../shared/browser-loader";
import { createTempDir, removeTempDir } from "../shared/temp-dir";

// Real headless Chrome + the real SDK network snoop against a local page shaped like the observed live event
// (Job sns-jieun-return-verify-mvq8541d): the click is dispatched, the relation persists, and the response is not
// an observable mutation response, so the old adapter returned "uncertain" before any fresh readback.
type Connection = Awaited<ReturnType<Sdk["connect"]>> & { close(): Promise<void>; attachPage(id: string): Promise<unknown> };
type FixtureSdk = Sdk & { connectPipe(options: {
  readonly browserPath: string; readonly browserArgs: readonly string[]; readonly storageRoot: string;
}): Promise<Connection> };
const OWNER = "demo_acct_2", TARGET = "fixture_actor_2", CODE = "FixturePost07", ID = "18000000000000041";
const PATH = `/@${TARGET}/post/${CODE}`, TEXT = "target body", ORIGIN = "https://www.threads.com";
const CANDIDATE: BrowserCandidate = { id: ID, username: TARGET, text: TEXT, permalink: `${ORIGIN}${PATH}` };
type Route = "mutation" | "rest" | "rejected";
type Scenario = {
  readonly kind: "follow" | "like";
  readonly route: Route;
  readonly persist: boolean;
  readonly optimistic?: boolean;
  readonly foreignAfter?: boolean;
  readonly likedMetadata?: boolean;
  readonly trustedInput?: boolean;
  readonly followDialog?: "target" | "foreign";
  readonly profileActionRow?: "target" | "foreign";
};
let scenario: Scenario = { kind: "follow", route: "mutation", persist: true };
let posts = 0, following = false, liked = false, released = 0;
const opened: ThreadsBrowser[] = [];
let root: string, sdk: FixtureSdk, chrome: Connection, server: ReturnType<typeof Bun.serve>;
setDefaultTimeout(120_000);

const NAME = { follow: "useBarcelonaFollowMutation", like: "useBarcelonaLikeMutation" } as const;
const NOW_SECONDS = 1_793_548_800;
const iso = (seconds: number) => new Date(seconds * 1000).toISOString();
function html(): string {
  const now = NOW_SECONDS, owner = scenario.foreignAfter && posts > 0 ? "someone_else" : OWNER;
  const data = { code: CODE, fbid: ID, user: { username: TARGET, friendship_status: { following } }, caption: { text: TEXT },
    taken_at: now - 3600, media_type: 19, carousel_media: null,
    ...(scenario.likedMetadata ? { has_liked: liked } : {}),
    text_post_app_info: { reply_to_author: null, is_reply: false, can_reply: true, has_viewer_replied: false,
      share_info: { reposted_post: null, quoted_post: null, quoted_attachment_post: null, is_reposted_by_viewer: false } } };
  const post = `<article><a href="${PATH}"><time datetime="${iso(now - 3600)}">1h</time></a><p>${TEXT}</p>
    <div role="button" tabindex="0" data-act="follow" aria-label="${following ? "Following" : "Follow"}"><svg ${scenario.followDialog ? 'aria-label="Follow"' : ""} width="14" height="14"></svg>x</div>
    <div role="button" tabindex="0" data-act="like" aria-label="${liked ? "Unlike" : "Like"}"><svg width="14" height="14"></svg>x</div></article>
    ${scenario.profileActionRow ? `<aside><a href="/@${scenario.profileActionRow === "target" ? TARGET : "other_actor"}">author</a>
      <button id="profile-follow">Follow back</button><button>Message</button></aside>` : ""}`;
  const script = `const url = ${JSON.stringify(scenario.route === "rest" ? "/api/v1/friendships/create/1/" : "/graphql/query")};
    document.querySelectorAll('[data-act]').forEach(b => b.addEventListener('click', event => {
      if (${scenario.trustedInput === true} && !event.isTrusted) return;
      const kind = b.getAttribute('data-act'), names = ${JSON.stringify(NAME)};
      if (kind === 'follow' && ${scenario.followDialog !== undefined}) {
        const dialog = document.createElement('div'); dialog.setAttribute('role', 'dialog');
        const link = document.createElement('a'); link.href = ${JSON.stringify(`/@${scenario.followDialog === "foreign" ? "other_actor" : TARGET}`)};
        link.textContent = ${JSON.stringify(scenario.followDialog === "foreign" ? "other_actor" : TARGET)};
        const confirm = document.createElement('button'); confirm.textContent = 'Follow';
        confirm.addEventListener('click', event => {
          if (event.isTrusted) fetch(url, { method: 'POST', headers: { 'x-fb-friendly-name': names.follow } });
        });
        dialog.append(link, confirm); document.body.appendChild(dialog); return;
      }
      fetch(url, { method: 'POST', headers: url.startsWith('/graphql') ? { 'x-fb-friendly-name': names[kind] } : {} });
      if (${JSON.stringify(scenario.optimistic === true)}) b.setAttribute('aria-label', kind === 'follow' ? 'Following' : 'Unlike');
    }));
    document.getElementById('profile-follow')?.addEventListener('click', event => {
      if (event.isTrusted) fetch(url, { method: 'POST', headers: { 'x-fb-friendly-name': ${JSON.stringify(NAME.follow)} } });
    });`;
  return `<!doctype html><html><body><a href="/@${owner}"><svg aria-label="Profile" width="10" height="10"></svg></a>${post}
    <script type="application/json">${JSON.stringify(data)}</script><script>${script}</script></body></html>`;
}
async function open(): Promise<ThreadsBrowser> {
  const api = await createThreadsBrowser({ cdpUrl: "fixture", loaderPath: new URL("../shared/fixture-loader.ts", import.meta.url).pathname,
    expectedUsername: OWNER });
  opened.push(api);
  return api;
}
beforeAll(async () => {
  root = await createTempDir("action-adapter-");
  const loaderPath = resolveBrowserTestLoader();
  const loader: { loadOmowright(): Promise<{ omowright: FixtureSdk }> } = await import(loaderPath);
  sdk = (await loader.loadOmowright()).omowright;
  server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: request => {
    if (request.method === "POST") {
      posts++;
      if (scenario.persist) { if (scenario.kind === "follow") following = true; else liked = true; }
      return new Response("{}", { status: scenario.route === "rejected" ? 500 : 200, headers: { "content-type": "application/json" } });
    }
    return new Response(html(), { headers: { "content-type": "text/html; charset=utf-8" } });
  } });
  chrome = await sdk.connectPipe({ browserPath: "/usr/bin/google-chrome",
    browserArgs: ["--headless", "--no-sandbox", "--no-first-run", "--disable-background-networking",
      `--user-data-dir=${join(root, "profile")}`, `--disk-cache-dir=${join(root, "cache")}`],
    storageRoot: join(root, "sdk") });
  setRuntime({
    connect: async () => ({ cdp: { async close() { released++; } } }),
    createAgentTabs() {
      const connection: Pick<Connection, "cdp" | "attachPage"> = { cdp: chrome.cdp, attachPage: (id: string) => chrome.attachPage(id) };
      const tabs = sdk.createAgentTabs(connection);
      return {
        async create() {
          const owned = await tabs.create(new URL("/bootstrap", server.url).href), real = owned.page;
          return { targetId: owned.targetId, page: {
            cdp: real.cdp, resolveSessionId: () => real.resolveSessionId(),
            goto: (url, options) => real.goto(new URL(new URL(url).pathname, server.url).href, options),
            evaluate: (fn, arg) => real.evaluate(fn, arg),
            locator: selector => real.locator(selector),
          } };
        },
        close: id => tabs.close(id), dispose: options => tabs.dispose(options),
      };
    },
    // The fixture serves http://127.0.0.1; present its requests to the production matcher under the Threads origin it requires.
    createNetworkSnoop: (page, options) => sdk.createNetworkSnoop(page, { ...options,
      match: entry => options.match({ ...entry, url: entry.url.replace(server.url.origin, ORIGIN) }) }),
  });
});
beforeEach(() => { posts = 0; following = false; liked = false; released = 0; });
afterEach(async () => {
  const readers = opened.splice(0);
  for (const api of readers) await api.close();
  expect(released).toBe(readers.length);
});
afterAll(async () => {
  setRuntime(null);
  try { await chrome?.close(); } finally { await server?.stop(true); if (root) await removeTempDir(root); }
});

test("an observed mutation response with fresh persisted relation settles as done", async () => {
  scenario = { kind: "follow", route: "mutation", persist: true };
  expect(await (await open()).follow(CANDIDATE)).toEqual({ status: "done" });
  expect(posts).toBe(1);
});
test("a like with an observed response and fresh persisted label still settles as done", async () => {
  scenario = { kind: "like", route: "mutation", persist: true };
  expect(await (await open()).like(CANDIDATE)).toEqual({ status: "done" });
  expect(posts).toBe(1);
});
test.each(["follow", "like"] as const)("a %s requiring trusted input persists exactly once", async kind => {
  scenario = { kind, route: "mutation", persist: true, likedMetadata: true, trustedInput: true };
  const api = await open();
  expect(await api[kind](CANDIDATE)).toEqual({ status: "done" });
  expect(await api[kind](CANDIDATE)).toEqual({ status: "already" });
  expect(posts).toBe(1);
});
test("a follow avatar opens the exact author's dialog and submits its Follow once", async () => {
  scenario = { kind: "follow", route: "mutation", persist: true, trustedInput: true, followDialog: "target" };
  const api = await open();
  expect(await api.follow(CANDIDATE)).toEqual({ status: "done" });
  expect(await api.follow(CANDIDATE)).toEqual({ status: "already" });
  expect(posts).toBe(1);
});
test("a follow avatar never submits the dialog of another author", async () => {
  scenario = { kind: "follow", route: "mutation", persist: true, trustedInput: true, followDialog: "foreign" };
  expect(await (await open()).follow(CANDIDATE)).toEqual({ status: "uncertain" });
  expect(posts).toBe(0);
});
test("the exact author's Follow back row is used instead of an unprepared avatar dialog", async () => {
  scenario = { kind: "follow", route: "mutation", persist: true, trustedInput: true, followDialog: "foreign", profileActionRow: "target" };
  expect(await (await open()).follow(CANDIDATE)).toEqual({ status: "done" });
  expect(posts).toBe(1);
});
test("a suggested author's Follow back row is never used", async () => {
  scenario = { kind: "follow", route: "mutation", persist: true, trustedInput: true, followDialog: "foreign", profileActionRow: "foreign" };
  expect(await (await open()).follow(CANDIDATE)).toMatchObject({ status: "uncertain" });
  expect(posts).toBe(0);
});
test("an unobserved follow response is settled as already when the fresh page persists following, with no second click", async () => {
  scenario = { kind: "follow", route: "rest", persist: true };
  const api = await open();
  expect(await api.follow(CANDIDATE)).toEqual({ status: "already" });
  expect(await api.follow(CANDIDATE)).toEqual({ status: "already" });
  expect(posts).toBe(1);
});
test("an unobserved follow response without persisted following stays uncertain and is never replayed", async () => {
  scenario = { kind: "follow", route: "rest", persist: false, optimistic: true };
  const api = await open();
  expect(await api.follow(CANDIDATE)).toEqual({ status: "uncertain" });
  expect(await api.follow(CANDIDATE)).toEqual({ status: "uncertain" });
  expect(posts).toBe(1);
});
test("an unobserved like never settles from the button label alone", async () => {
  scenario = { kind: "like", route: "rest", persist: true };
  const api = await open();
  expect(await api.like(CANDIDATE)).toEqual({ status: "uncertain" });
  expect(await api.like(CANDIDATE)).toEqual({ status: "uncertain" });
  expect(posts).toBe(1);
});
test("provider-liked readback settles an unobserved like without a second click", async () => {
  scenario = { kind: "like", route: "rest", persist: true, likedMetadata: true };
  const api = await open();
  expect(await api.like(CANDIDATE)).toEqual({ status: "already" });
  expect(await api.like(CANDIDATE)).toEqual({ status: "already" });
  expect(posts).toBe(1);
});
test("provider-liked false refuses an optimistic like even after an unobserved response", async () => {
  scenario = { kind: "like", route: "rest", persist: false, optimistic: true, likedMetadata: true };
  const api = await open();
  expect(await api.like(CANDIDATE)).toEqual({ status: "uncertain" });
  expect(await api.like(CANDIDATE)).toEqual({ status: "uncertain" });
  expect(posts).toBe(1);
});
test("a rejected mutation response stays uncertain even when the relation reads as persisted", async () => {
  scenario = { kind: "follow", route: "rejected", persist: true };
  expect(await (await open()).follow(CANDIDATE)).toEqual({ status: "uncertain" });
  expect(posts).toBe(1);
});
test("an accepted response with only an optimistic button stays uncertain", async () => {
  scenario = { kind: "follow", route: "mutation", persist: false, optimistic: true };
  expect(await (await open()).follow(CANDIDATE)).toEqual({ status: "uncertain" });
  expect(posts).toBe(1);
});
test("a readback by a different signed-in actor stays uncertain even when following reads as persisted", async () => {
  scenario = { kind: "follow", route: "rest", persist: true, foreignAfter: true };
  expect(await (await open()).follow(CANDIDATE)).toEqual({ status: "uncertain" });
  expect(posts).toBe(1);
});
