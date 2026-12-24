import { afterAll, afterEach, beforeAll, beforeEach, expect, setDefaultTimeout, test } from "bun:test";
import { join } from "node:path";
import { setRuntime } from "../shared/fixture-loader";
import { createThreadsBrowser } from "../../../src/engagement/browser";
import type { BrowserBlocked, BrowserResult, Page, Sdk, ThreadsBrowser } from "../../../src/engagement/browser";
import { completeProfileFollowInput, createFollowBackPort, inspectProfileFollow } from "../../../src/engagement/browser-followers";
import type { FollowBackPort } from "../../../src/engagement/browser-followers";
import { resolveBrowserTestLoader } from "../shared/browser-loader";
import { createTempDir, removeTempDir } from "../shared/temp-dir";

// Real headless Chrome, the real SDK network snoop and the real page-side collector/control inspector against local pages:
// the owner's follower list is served through a fake Relay runtime (the same module names the live page loads), and the
// follower profile is shaped like a profile header with a suggestion card beside it.
type Connection = Awaited<ReturnType<Sdk["connect"]>> & { close(): Promise<void>; attachPage(id: string): Promise<unknown> };
type FixtureSdk = Sdk & { connectPipe(options: {
  readonly browserPath: string; readonly browserArgs: readonly string[]; readonly storageRoot: string;
}): Promise<Connection> };
const OWNER = "demo_acct", VIEWER = "10000000001", TARGET = "fixture_actor_8", TARGET_ID = "10000000081", ORIGIN = "https://www.threads.com";
const PROFILE = 'a:has(svg[aria-label="Profile"])';
const MUTATION = "useBarcelonaFollowMutation";
type Rel = { followed_by: boolean; following: boolean; outgoing_request: boolean };
const rel = (over: Partial<Rel> = {}): Rel => ({ followed_by: true, following: false, outgoing_request: false, ...over });
const edge = (pk: string, username: string, status: unknown = rel()) => ({ node: { pk, username, friendship_status: status } });
const payload = (edges: unknown, end: string | null, more: boolean, id = VIEWER) =>
  ({ data: { user: { id, followers: { edges, page_info: { end_cursor: end, has_next_page: more } } } } });
type Profile = {
  readonly header?: boolean; readonly ids?: readonly string[] | "none"; readonly followedBy?: boolean;
  readonly route?: "mutation" | "rest" | "rejected"; readonly private?: boolean; readonly ownPosts?: number;
};
type Scenario = {
  readonly pages?: Record<string, unknown>; readonly viewer?: string; readonly modules?: boolean; readonly profile?: Profile;
  readonly followersControl?: boolean;
};
let scenario: Scenario = {};
let posts = 0, following = false, requested = false, released = 0;
let root: string, sdk: FixtureSdk, chrome: Connection, server: ReturnType<typeof Bun.serve>;
let tabs: ReturnType<Sdk["createAgentTabs"]>, owned: Awaited<ReturnType<ReturnType<Sdk["createAgentTabs"]>["create"]>>, page: Page;
setDefaultTimeout(120_000);

function profileHtml(): string {
  const p = scenario.profile ?? {}, label = following ? "Following" : requested ? "Requested" : "Follow";
  const ids = p.ids === undefined ? [TARGET_ID] : p.ids === "none" ? [] : p.ids;
  const objects = ids.length === 0 ? [{ username: TARGET, friendship_status: { followed_by: p.followedBy ?? true } }]
    : ids.map(pk => ({ username: TARGET, pk, friendship_status: { followed_by: p.followedBy ?? true } }));
  const url = p.route === "rest" ? "/api/v1/friendships/create/1/" : "/graphql/query";
  return `<!doctype html><html><head><style>button{width:90px;height:32px;display:block;margin:8px}</style></head><body>
    <a href="/@${scenario.viewer ?? OWNER}"><svg aria-label="Profile" width="10" height="10"></svg></a><main><div>
    ${p.header === false ? "" : `<header><h1>${TARGET}</h1><button id="f">${label}</button><button>Mention</button></header>`}
    <section>${Array.from({ length: p.ownPosts ?? 0 }, (_, index) => `<article><div><div><a href="/@${TARGET}/post/P${index}">post</a>
      <div role="button"><div role="button" style="width:16px;height:16px">Follow</div></div></div></div></article>`).join("")}</section></div>
    <aside><a href="/@suggested_person">suggested_person</a><button id="s">Follow</button></aside></main>
    <script type="application/json">${JSON.stringify({ objects })}</script>
    <script>document.getElementById('f')?.addEventListener('click', event => {
      if (event.isTrusted) fetch(${JSON.stringify(url)}, { method: 'POST', headers: ${p.route === "rest" ? "{}" : `{ 'x-fb-friendly-name': '${MUTATION}' }`} });
    });</script></body></html>`;
}
function ownerHtml(): string {
  const modules = scenario.modules !== false;
  return `<!doctype html><html><body><a href="/@${OWNER}"><svg aria-label="Profile" width="10" height="10"></svg></a>
    ${scenario.followersControl === false ? "" : `<div role="button" id="followers">22 followers</div>`}<script>
    const pages = ${JSON.stringify(scenario.pages ?? {})}, viewerId = ${JSON.stringify(VIEWER)};
    const registry = ${modules ? "true" : "false"} ? {
      BarcelonaSharedData: { viewer: { id: viewerId, username: ${JSON.stringify(scenario.viewer ?? OWNER)} } },
      RelayRuntime: { getRequest: query => query, createOperationDescriptor: (request, variables, options) => ({ variables, options }) },
      BarcelonaRelayEnvironment: { execute: ({ operation }) => ({ subscribe: observer => {
        const subscription = { unsubscribe() {} }, v = operation.variables;
        observer.start?.(subscription);
        const exact = Object.keys(v).sort().join() === 'after,first,userID' && typeof v.first === 'number' && v.userID === viewerId &&
          operation.options.force === true;
        observer.next(exact ? (pages[v.after ?? ''] ?? { data: { user: null } }) : { errors: [{ message: 'unexpected variables' }] });
        return subscription;
      } }) },
    } : {};
    document.getElementById('followers')?.addEventListener('click', () => {
      if (${modules ? "true" : "false"}) registry['BarcelonaFriendshipsFollowersTabQuery.graphql'] =
        { params: { name: 'BarcelonaFriendshipsFollowersTabQuery', operationKind: 'query' } };
      document.body.insertAdjacentHTML('beforeend', '<div role="dialog">Followers</div>');
    });
    window.require = name => registry[name];</script></body></html>`;
}
const navigate = async (url: string, selector = PROFILE): Promise<void> => {
  await page.goto(url);
  await page.locator(selector).first().waitFor({ state: "attached", timeout: 15_000 });
};
async function run<T>(work: () => Promise<BrowserResult<T>>): Promise<BrowserResult<T>> {
  try { return await work(); } catch (error) {
    if (!(error instanceof Error)) throw error;
    return { status: "blocked", reason: "browser_error", detail: error.name };
  }
}
const networkSdk = () => ({ createNetworkSnoop: ((target, options) => sdk.createNetworkSnoop(target, { ...options,
  match: entry => options.match({ ...entry, url: entry.url.replace(server.url.origin, ORIGIN) }) })) as Sdk["createNetworkSnoop"] });
function port(expectedBrowserId: string | null = null): FollowBackPort {
  return createFollowBackPort({ page, sdk: networkSdk(), expected: OWNER, expectedBrowserId, origin: server.url.origin, navigate, run, uncertain: new Set() });
}
const target = { id: TARGET_ID, username: TARGET };
const blockedWith = (reason: BrowserBlocked["reason"], detail: string): BrowserBlocked => ({ status: "blocked", reason, detail });
const need = <T>(value: T | undefined): T => { if (value === undefined) throw new TypeError("missing port member"); return value; };

beforeAll(async () => {
  root = await createTempDir("follow-back-browser-");
  const loaderPath = resolveBrowserTestLoader(process.env["SNS_EVIDENCE_OMOWRIGHT_LOADER"]);
  const loader: { loadOmowright(): Promise<{ omowright: FixtureSdk }> } = await import(loaderPath);
  sdk = (await loader.loadOmowright()).omowright;
  server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: request => {
    const path = new URL(request.url).pathname;
    if (request.method === "POST") {
      posts++;
      const route = scenario.profile?.route ?? "mutation";
      if (route !== "rejected") { if (scenario.profile?.private) requested = true; else following = true; }
      return new Response("{}", { status: route === "rejected" ? 500 : 200, headers: { "content-type": "application/json" } });
    }
    const html = path === `/@${OWNER}` ? ownerHtml() : path === `/@${TARGET}` ? profileHtml() :
      `<!doctype html><a href="/@${OWNER}"><svg aria-label="Profile" width="10" height="10"></svg></a>`;
    return new Response(html, { headers: { "content-type": "text/html; charset=utf-8" } });
  } });
  chrome = await sdk.connectPipe({ browserPath: "/usr/bin/google-chrome",
    browserArgs: ["--headless", "--no-sandbox", "--no-first-run", "--disable-background-networking",
      `--user-data-dir=${join(root, "profile")}`, `--disk-cache-dir=${join(root, "cache")}`],
    storageRoot: join(root, "sdk") });
  const connection: Pick<Connection, "cdp" | "attachPage"> = { cdp: chrome.cdp, attachPage: (id: string) => chrome.attachPage(id) };
  tabs = sdk.createAgentTabs(connection);
  owned = await tabs.create(new URL("/bootstrap", server.url).href);
  const real = owned.page;
  page = { cdp: real.cdp, resolveSessionId: () => real.resolveSessionId(), goto: (url, options) => real.goto(url, options),
    evaluate: (fn, arg) => real.evaluate(fn, arg), locator: selector => real.locator(selector) };
  setRuntime({
    connect: async () => ({ cdp: { async close() { released++; } } }),
    createAgentTabs() {
      return {
        async create() { return { targetId: "wiring", page: { ...page, goto: (url, options) => page.goto(new URL(new URL(url).pathname, server.url).href, options) } }; },
        async close() { return undefined; }, async dispose() { return undefined; },
      };
    },
    createNetworkSnoop: networkSdk().createNetworkSnoop,
  });
});
beforeEach(() => { posts = 0; following = false; requested = false; released = 0; scenario = {}; });
afterEach(() => { expect(released).toBe(0); });
afterAll(async () => {
  setRuntime(null);
  try { await tabs?.close(owned.targetId); await tabs?.dispose({ closeOwned: false }); await chrome?.close(); }
  finally { await server?.stop(true); if (root) await removeTempDir(root); }
});

test("a multi-page owner-bound follower list is collected, deduplicated and bounded by its own pagination", async () => {
  scenario = { pages: {
    "": payload([edge("8001", "Alice"), edge("not-an-id", "bad_row"), edge("8002", "partial", { followed_by: true, following: false })], "c1", true),
    c1: payload([edge("8003", "bob2", rel({ following: true })), edge(VIEWER, OWNER), edge("8001", "alice")], "c2", true),
    c2: payload([edge("8004", "carol", rel({ followed_by: false })), edge("8005", "dana", rel({ outgoing_request: true }))], null, false),
  } };
  const scan = await need(port(VIEWER).followers)(5);
  expect(scan).toEqual({ status: "ok", value: { ownerId: VIEWER, ownerUsername: OWNER, pages: 3, complete: true, malformed: 1, members: [
    { id: "8001", username: "alice", relation: { followedBy: true, following: false, outgoingRequest: false } },
    { id: "8002", username: "partial", relation: null },
    { id: "8003", username: "bob2", relation: { followedBy: true, following: true, outgoingRequest: false } },
    { id: "8004", username: "carol", relation: { followedBy: false, following: false, outgoingRequest: false } },
    { id: "8005", username: "dana", relation: { followedBy: true, following: false, outgoingRequest: true } },
  ] } });
  expect(await need(port().followers)(2)).toMatchObject({ status: "ok", value: { pages: 2, complete: false } });
});
test("conflicting duplicate rows and two IDs claiming one handle are dropped, never merged", async () => {
  scenario = { pages: {
    "": payload([edge("8001", "alice"), edge("8001", "alice", rel({ following: true })), edge("8002", "twin"), edge("8003", "twin"), edge("8004", "ok")], null, false),
  } };
  expect(await need(port().followers)(3)).toMatchObject({ status: "ok", value: { complete: true, malformed: 3, members: [{ id: "8004", username: "ok" }] } });
});
test("a list that is not provably the verified owner's is rejected as an identity mismatch", async () => {
  scenario = { pages: { "": payload([edge("8001", "alice")], null, false, "99999") } };
  expect(await need(port().followers)(3)).toEqual(blockedWith("identity_mismatch", "followers_owner_mismatch"));
  scenario = { viewer: "someone_else", pages: { "": payload([edge("8001", "alice")], null, false) } };
  expect(await need(port().followers)(3)).toEqual(blockedWith("identity_mismatch", "followers_identity_mismatch"));
  scenario = { pages: { "": payload([edge("8001", "alice")], null, false) } };
  expect(await need(port("10000000000000001").followers)(3)).toEqual(blockedWith("identity_mismatch", "followers_identity_mismatch"));
  expect(await need(port(VIEWER).followers)(3)).toMatchObject({ status: "ok", value: { ownerId: VIEWER } });
});
test("malformed provider data, errors and runaway pagination fail the whole read instead of yielding a partial list", async () => {
  const read = () => need(port().followers)(5);
  scenario = { pages: { "": { data: { user: { id: VIEWER, followers: { edges: "nope", page_info: { has_next_page: false } } } } } } };
  expect(await read()).toEqual(blockedWith("missing_data", "followers_malformed_response"));
  scenario = { pages: { "": { errors: [{ message: "boom" }], data: null } } };
  expect(await read()).toEqual(blockedWith("missing_data", "followers_graphql_errors"));
  scenario = { pages: { "": { data: { user: null } } } };
  expect(await read()).toEqual(blockedWith("missing_data", "followers_empty_response"));
  scenario = { pages: { "": payload([edge("8001", "alice")], "same", true), same: payload([edge("8002", "bob2")], "same", true) } };
  expect(await read()).toEqual(blockedWith("missing_data", "followers_pagination"));
  scenario = { pages: { "": payload([edge("8001", "alice")], null, true) } };
  expect(await read()).toEqual(blockedWith("missing_data", "followers_pagination"));
});
test("the follower list is read only after the profile's own Followers control loads its query module", async () => {
  scenario = { followersControl: false, pages: { "": payload([edge("8001", "alice")], null, false) } };
  expect(await need(port().followers)(3)).toEqual(blockedWith("missing_data", "followers_control_unavailable"));
});
test("an unloaded follower query module is an unavailable read, not an empty list", async () => {
  scenario = { modules: false };
  expect(await need(port().followers)(3)).toEqual(blockedWith("missing_data", "followers_module_unavailable"));
});
test("the profile header's own Follow control is pressed once with a trusted event and read back as done", async () => {
  const api = port();
  expect(await need(api.planFollowBack)(target)).toEqual({ status: "ok", value: "ready" });
  expect(posts).toBe(0);
  expect(await need(api.followBack)(target)).toEqual({ status: "done" });
  expect(posts).toBe(1);
  expect(await need(api.followBack)(target)).toEqual({ status: "already" });
  expect(await need(api.planFollowBack)(target)).toEqual({ status: "ok", value: "already" });
  expect(posts).toBe(1);
});
test("a private profile settles as requested, never as a confirmed follow", async () => {
  scenario = { profile: { private: true } };
  expect(await need(port().followBack)(target)).toEqual({ status: "requested" });
  expect(posts).toBe(1);
  expect(await need(port().planFollowBack)(target)).toEqual({ status: "ok", value: "requested" });
});
test("a profile that cannot be bound to the verified person is never pressed", async () => {
  const api = port();
  for (const [profile, detail] of [[{ ids: ["9999"] }, "profile_id_association"], [{ ids: [TARGET_ID, "9999"] }, "profile_id_association"],
    [{ ids: "none" }, "profile_id_unavailable"], [{ followedBy: false }, "profile_not_a_follower"]] as const) {
    scenario = { profile };
    expect(await need(api.followBack)(target)).toEqual(blockedWith("missing_data", detail));
  }
  scenario = { viewer: "someone_else" };
  expect(await need(api.followBack)(target)).toEqual(blockedWith("identity_mismatch", "someone_else"));
  expect(await need(api.followBack)({ id: TARGET_ID, username: OWNER })).toEqual(blockedWith("invalid_input", "follow_back_target"));
  expect(await need(api.followBack)({ id: "0", username: TARGET })).toEqual(blockedWith("invalid_input", "follow_back_target"));
  expect(posts).toBe(0);
});
test("the person's own post avatar Follow icons are not the profile control", async () => {
  scenario = { profile: { ownPosts: 3 } };
  const api = port();
  expect(await need(api.planFollowBack)(target)).toEqual({ status: "ok", value: "ready" });
  expect(await need(api.followBack)(target)).toEqual({ status: "done" });
  expect(posts).toBe(1);
});
test("a suggestion card's Follow button is not the profile control", async () => {
  scenario = { profile: { header: false } };
  expect(await need(port().planFollowBack)(target)).toEqual(blockedWith("missing_data", "profile_follow_control_missing"));
  expect(posts).toBe(0);
});
test.each(["owner", "path"] as const)("the native guard rechecks %s immediately before the trusted press", async changed => {
  await navigate(`${server.url.origin}/@${TARGET}`);
  await page.evaluate(() => {
    const original = document.getElementById("f");
    if (!original) throw new Error("missing fixture control");
    const control = original.cloneNode(true);
    original.replaceWith(control);
    Reflect.set(window, "__followPresses", 0);
    control.addEventListener("click", event => {
      if (event.isTrusted) Reflect.set(window, "__followPresses", Number(Reflect.get(window, "__followPresses")) + 1);
    });
  }, null);
  const reading = await page.evaluate(inspectProfileFollow, { owner: OWNER, username: TARGET, arm: true });
  const point = reading.point;
  if (point === null) throw new Error("fixture control was not armed");
  await page.evaluate(kind => {
    if (kind === "owner") {
      document.querySelector('a:has(svg[aria-label="Profile"])')?.setAttribute("href", "/@different_owner");
    } else {
      history.replaceState(null, "", "/@different_target");
    }
  }, changed);
  const sessionId = await page.resolveSessionId();
  await page.cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: point.x, y: point.y, button: "none", buttons: 0 }, sessionId);
  await page.cdp.send("Input.dispatchMouseEvent", { type: "mousePressed", x: point.x, y: point.y, button: "left", buttons: 1, clickCount: 1 }, sessionId);
  await page.cdp.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: point.x, y: point.y, button: "left", buttons: 0, clickCount: 1 }, sessionId);
  const accepted = await page.evaluate(completeProfileFollowInput, null);
  const presses = await page.evaluate(() => Reflect.get(window, "__followPresses"), null);
  expect({ accepted, presses }).toEqual({ accepted: false, presses: 0 });
});
test("a rejected response is uncertain and the same adapter never presses again", async () => {
  scenario = { profile: { route: "rejected" } };
  const api = port();
  expect(await need(api.followBack)(target)).toEqual({ status: "uncertain" });
  expect(await need(api.followBack)(target)).toEqual({ status: "uncertain" });
  expect(posts).toBe(1);
});
test("an unobserved response settles only from persisted provider state and then as already, not as our effect", async () => {
  scenario = { profile: { route: "rest" } };
  expect(await need(port().followBack)(target)).toEqual({ status: "already" });
  expect(posts).toBe(1);
});
test("createThreadsBrowser exposes the follow-back capability and forwards the configured web viewer", async () => {
  const browser: ThreadsBrowser = await createThreadsBrowser({ cdpUrl: "fixture", loaderPath: new URL("../shared/fixture-loader.ts", import.meta.url).pathname,
    expectedUsername: OWNER, expectedBrowserId: VIEWER });
  try {
    expect([typeof browser.followers, typeof browser.planFollowBack, typeof browser.followBack]).toEqual(["function", "function", "function"]);
    // The fixture page is served from loopback, so the production origin binding must refuse to read a list from it.
    expect(await need(browser.followers)(1)).toEqual(blockedWith("missing_data", "followers_navigation"));
  } finally { await browser.close(); }
  expect(released).toBe(1);
  released = 0;
});
