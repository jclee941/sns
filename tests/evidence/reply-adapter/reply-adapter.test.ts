import { afterAll, afterEach, beforeAll, beforeEach, expect, setDefaultTimeout, test } from "bun:test";
import { join } from "node:path";
import { setRuntime } from "../shared/fixture-loader";
import { createThreadsBrowser } from "../../../src/engagement/browser";
import { dispatchRepost, inspectComposer } from "../../../src/engagement/browser-post-actions";
import { locateRepostControl } from "../../../src/engagement/browser-repost";
import type { BrowserCandidate, Sdk, ThreadsBrowser } from "../../../src/engagement/browser";
import { resolveBrowserTestLoader } from "../shared/browser-loader";
import { createTempDir, removeTempDir } from "../shared/temp-dir";

// Real headless Chrome against a local fixture shaped like the observed live event (Job sns-invitation-legacy-apply-mvq71ynx):
// the inline composer's Reply is found and clicked, the reply is created, and the parent permalink page (Top ranking) does NOT
// list it, while the author's own /replies tab and the canonical child page do.
type Connection = Awaited<ReturnType<Sdk["connect"]>> & { close(): Promise<void>; attachPage(id: string): Promise<unknown> };
type FixtureSdk = Sdk & { connectPipe(options: {
  readonly browserPath: string; readonly browserArgs: readonly string[]; readonly storageRoot: string;
}): Promise<Connection> };
const OWNER = "demo_acct", ORIGIN = "https://www.threads.com";
const PARENT_USER = "fixture_actor_5", PARENT_CODE = "FixturePost08", PARENT_ID = "18000000000000031";
const PARENT_PATH = `/@${PARENT_USER}/post/${PARENT_CODE}`, PARENT_TEXT = "스하리 반하리 같이 해요";
const CHILD_CODE = "ChildCode1", CHILD_ID = "18400000000000001", CHILD_PATH = `/@${OWNER}/post/${CHILD_CODE}`;
const TWIN_CODE = "ChildCode2", TWIN_ID = "18400000000000002";
const TEXT = "스레드 특유의 복작복작하고 따뜻한 맛이 확실히 있지! 여기서는 주로 어떤 얘기 나누고 싶어?";
const CANDIDATE: BrowserCandidate = { id: PARENT_ID, username: PARENT_USER, text: PARENT_TEXT, permalink: `${ORIGIN}${PARENT_PATH}` };
type Scenario = {
  readonly topShowsChild?: boolean;
  readonly own?: "match" | "otherParent" | "twin" | "none";
  readonly stale?: boolean;
  readonly dialog?: boolean;
  readonly lostAfterSubmit?: boolean;
  readonly childJsonText?: string;
  readonly mediaLink?: string;
  readonly repost?: boolean;
  readonly shiftTrigger?: boolean;
  readonly shiftChoice?: boolean;
  readonly parentLateLoads?: number;
  readonly childJsonParent?: boolean;
  readonly ownLateLoads?: number;
};
let scenario: Scenario = {}, released = 0, dispatches = 0, submitCalls = 0, posts: string[] = [];
let mediaNavigations = 0, childLoads = 0, ownLoads = 0;
let pointObserved: ReturnType<typeof Promise.withResolvers<void>> | undefined;
let replyDispatched: ReturnType<typeof Promise.withResolvers<void>> | undefined;
const opened: ThreadsBrowser[] = [];
let root: string, sdk: FixtureSdk, chrome: Connection, server: ReturnType<typeof Bun.serve>;
setDefaultTimeout(120_000);

const iso = (seconds: number) => new Date(seconds * 1000).toISOString();
const fresh = () => 1_793_548_800;
const post = (code: string, id: string, user: string, text: string, takenAt: number, info: Record<string, unknown>) => ({
  code, fbid: id, user: { username: user, friendship_status: { following: false } }, caption: { text }, taken_at: takenAt,
  media_type: 19, carousel_media: null,
  text_post_app_info: { reply_to_author: null, is_reply: false, can_reply: true, has_viewer_replied: false,
    share_info: { reposted_post: null, quoted_post: null, quoted_attachment_post: null, is_reposted_by_viewer: false }, ...info },
});
const reply = (code: string, id: string, text: string, replyTo: string, takenAt: number) =>
  post(code, id, OWNER, text, takenAt, { is_reply: true, reply_to_author: { username: replyTo } });
const shell = (body: string, data: unknown, script = "") => `<!doctype html><html><body>
  <a href="/@${OWNER}"><svg aria-label="Profile" width="10" height="10"></svg></a>${body}
  <script type="application/json">${JSON.stringify(data)}</script><script>${script}</script></body></html>`;
// Label-bearing icon whose <title> also puts the name into textContent (the selector shape proven live by the clicked Job).
const REPLY_CONTROL = '<div role="button" tabindex="0" data-submit="1"><svg aria-label="Reply" width="14" height="14"><title>Reply</title></svg></div>';
const COMPOSER_SCRIPT = `
  const editor = document.querySelector('[role=textbox]'), slot = document.getElementById('slot');
  editor.addEventListener('input', () => {
    slot.innerHTML = (editor.textContent || '').trim() !== '' ? ${JSON.stringify(REPLY_CONTROL)} : '';
    slot.querySelectorAll('[data-submit]').forEach(b => b.addEventListener('click',
      () => fetch('/api/v1/media/configure_text_only_post/', { method: 'POST' })));
  });`;
const article = (path: string, text: string, seconds: number) =>
  `<article><a href="${path}"><time datetime="${iso(seconds)}">t</time></a><p>${text}</p></article>`;
function html(path: string): string {
  const now = fresh(), made = dispatches > 0;
  if (path === PARENT_PATH) {
    const listed = made && scenario.topShowsChild ? article(CHILD_PATH, TEXT, now) : "";
    return shell(`<article><a href="${PARENT_PATH}"><time datetime="${iso(now - 3600)}">1h</time></a><p>${PARENT_TEXT}</p>
      ${scenario.mediaLink ? `<a href="${scenario.mediaLink}">media</a>` : ""}
      ${scenario.mediaLink || scenario.repost ? '<button id="repost-icon" aria-label="Repost" aria-haspopup="dialog">Repost</button>' : ""}
      <div><div contenteditable="true" role="textbox" aria-placeholder="Reply to ${PARENT_USER}..."><p><br></p></div>
      <div id="le"><div role="button" tabindex="0" aria-label="Expand composer"><svg width="14" height="14"></svg></div><div id="slot"></div></div>
      </div></article>${listed}${scenario.dialog ? '<div role="dialog">Create thread</div>' : ""}`,
    [post(PARENT_CODE, PARENT_ID, PARENT_USER, PARENT_TEXT, now - 3600, scenario.repost && posts.includes(`/api/v1/media/${PARENT_ID}/repost/`)
      ? { share_info: { reposted_post: null, quoted_post: null, quoted_attachment_post: null, is_reposted_by_viewer: true } } : {})],
    // Like the live control, the popup and the commit react only to genuine pointer input; a script-synthesized click is ignored.
    COMPOSER_SCRIPT + `
      const trigger = document.getElementById('repost-icon');
      if (${scenario.shiftTrigger === true}) trigger?.addEventListener('pointermove', event => {
        if (!event.isTrusted) return;
        const media = document.createElement('a'); media.href = ${JSON.stringify(`${PARENT_PATH}/media`)};
        media.textContent = 'media'; Object.assign(media.style, { display: 'block', height: '200px' });
        trigger.before(media);
      }, { once: true });
      document.getElementById('repost-icon')?.addEventListener('click', event => {
        if (!event.isTrusted || document.querySelector('[role=menu]')) return;
        const menu = document.createElement('div'); menu.setAttribute('role', 'menu');
        for (const [label, counter, route] of [['Repost', 'reposts', 'repost'], ['Quote', 'quotes', 'quote']]) {
          const item = document.createElement('button'); item.setAttribute('role', 'menuitem'); item.textContent = label;
          item.addEventListener('click', choice => {
            if (!choice.isTrusted) return;
            document.body.dataset[counter] = String(Number(document.body.dataset[counter] || 0) + 1);
            fetch('/api/v1/media/${PARENT_ID}/' + route + '/', { method: 'POST' });
          });
          if (${scenario.shiftChoice === true} && label === 'Repost') item.addEventListener('pointermove', event => {
            if (event.isTrusted) menu.appendChild(item);
          }, { once: true });
          menu.appendChild(item);
        }
        document.body.appendChild(menu);
      });`);
  }
  if (path === `/@${OWNER}/replies`) {
    const target = scenario.own === "otherParent" ? "someone_else" : PARENT_USER;
    const listed = ++ownLoads > (scenario.ownLateLoads ?? 0);
    const items = !made || !listed || scenario.own === "none" || scenario.own === undefined ? [reply("Older1", "18300000000000009", "예전 댓글", PARENT_USER, now - 86400)]
      : [reply(CHILD_CODE, CHILD_ID, TEXT, target, now), ...(scenario.own === "twin" ? [reply(TWIN_CODE, TWIN_ID, TEXT, target, now)] : [])];
    return shell(items.map(i => article(`/@${OWNER}/post/${i.code}`, i.caption.text, now)).join(""), items);
  }
  if (path === CHILD_PATH) {
    const taken = scenario.stale ? now - 3600 : now;
    childLoads++;
    const parentLink = childLoads > (scenario.parentLateLoads ?? 0) ? `<a href="${PARENT_PATH}"><time datetime="${iso(now - 3600)}">1h</time></a>` : "";
    return shell(`<article>${parentLink}
      <a href="${CHILD_PATH}"><time datetime="${iso(taken)}">1m</time></a><p>${TEXT}</p></article>`,
    [reply(CHILD_CODE, CHILD_ID, scenario.childJsonText ?? TEXT, PARENT_USER, taken),
      ...(scenario.childJsonParent ? [post(PARENT_CODE, PARENT_ID, PARENT_USER, PARENT_TEXT, now - 3600, {})] : [])]);
  }
  return shell("", []);
}
async function open(): Promise<ThreadsBrowser> {
  const api = await createThreadsBrowser({ cdpUrl: "fixture", loaderPath: new URL("../shared/fixture-loader.ts", import.meta.url).pathname,
    expectedUsername: OWNER, now: () => fresh() * 1000 });
  opened.push(api);
  return api;
}
beforeAll(async () => {
  root = await createTempDir("reply-adapter-");
  const loaderPath = resolveBrowserTestLoader();
  const loader: { loadOmowright(): Promise<{ omowright: FixtureSdk }> } = await import(loaderPath);
  sdk = (await loader.loadOmowright()).omowright;
  server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: request => {
    if (new URL(request.url).pathname === "/__repost_point_probe") {
      pointObserved?.resolve();
      return new Response("{}");
    }
    if (request.method === "POST") {
      dispatches++;
      posts.push(new URL(request.url).pathname);
      if (new URL(request.url).pathname === "/api/v1/media/configure_text_only_post/") replyDispatched?.resolve();
      return new Response("{}", { headers: { "content-type": "application/json" } });
    }
    if (new URL(request.url).pathname === `${PARENT_PATH}/media`) mediaNavigations++;
    return new Response(html(new URL(request.url).pathname), { headers: { "content-type": "text/html; charset=utf-8" } });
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
            evaluate: async (fn, arg) => {
              const result = await real.evaluate(fn, arg);
              const submit = Object.is(fn, inspectComposer) && typeof arg === "object" && arg !== null && "submit" in arg && arg.submit === true;
              if (submit) submitCalls++;
              // The click already ran in the page; only the answer is lost on the way back.
              if (submit && scenario.lostAfterSubmit) throw new Error("Target closed");
              return result;
            },
            locator: selector => real.locator(selector),
          } };
        },
        close: id => tabs.close(id), dispose: options => tabs.dispose(options),
      };
    },
    createNetworkSnoop: (page, options) => sdk.createNetworkSnoop(page, options),
  });
});
beforeEach(() => { scenario = {}; released = 0; dispatches = 0; submitCalls = 0; posts = []; mediaNavigations = 0; childLoads = 0; ownLoads = 0; replyDispatched = undefined; });
afterEach(async () => {
  const readers = opened.splice(0);
  for (const api of readers) await api.close();
  expect(released).toBe(readers.length);
});
afterAll(async () => {
  setRuntime(null);
  try { await chrome?.close(); } finally { await server?.stop(true); if (root) await removeTempDir(root); }
});

test("a reply the parent page does not list is settled from the author's own replies and verified on its canonical page", async () => {
  scenario = { own: "match" };
  const api = await open();
  const result = await api.reply(CANDIDATE, TEXT);
  expect(result).toMatchObject({ status: "done" });
  expect(result.status === "done" ? new URL(result.permalink).pathname : null).toBe(CHILD_PATH);
  expect(dispatches).toBe(1);
});
test("a reply listed on the parent page is still settled there", async () => {
  scenario = { topShowsChild: true };
  const api = await open();
  const result = await api.reply(CANDIDATE, TEXT);
  expect(result.status === "done" ? new URL(result.permalink).pathname : result).toBe(CHILD_PATH);
  expect(dispatches).toBe(1);
});
test.each([
  ["no own reply carries the text", { own: "none" }],
  ["the own reply answers a different parent", { own: "otherParent" }],
  ["two own replies carry the text", { own: "twin" }],
  ["the canonical child is older than this dispatch", { own: "match", stale: true }],
  ["the canonical child body differs", { own: "match", childJsonText: `${TEXT} (edited)` }],
] satisfies readonly (readonly [string, Scenario])[])("a dispatched reply stays uncertain when %s", async (_name, chosen) => {
  scenario = chosen;
  const api = await open();
  expect(await api.reply(CANDIDATE, TEXT)).toEqual({ status: "uncertain" });
  expect(await api.reply(CANDIDATE, TEXT)).toEqual({ status: "uncertain" });
  expect(dispatches).toBe(1);
});
test("a lost answer after the click stays uncertain and is never retried", async () => {
  scenario = { lostAfterSubmit: true };
  replyDispatched = Promise.withResolvers<void>();
  const api = await open();
  const result = await api.reply(CANDIDATE, TEXT);
  await replyDispatched.promise;
  expect(result).toEqual({ status: "uncertain" });
  expect(await api.reply(CANDIDATE, TEXT)).toEqual({ status: "uncertain" });
  expect([dispatches, submitCalls]).toEqual([1, 1]);
});
test("a lost reply receipt is read back only from one own reply on its canonical child bound to the exact parent", async () => {
  const api = await open();
  const read = (parentId = PARENT_ID) =>
    api.persistedReply?.({ parentUsername: PARENT_USER, parentId, text: TEXT, since: (fresh() - 60) * 1000 });
  dispatches = 1;
  scenario = { own: "match" };
  expect(await read()).toMatchObject({ status: "ok", value: { permalink: `${ORIGIN}${CHILD_PATH}`, parent: { id: PARENT_ID, username: PARENT_USER } } });
  for (const [chosen, detail] of [[{ own: "none" }, "own_reply_absent"], [{ own: "otherParent" }, "own_reply_absent"], [{ own: "twin" }, "own_reply_absent"],
    [{ own: "match", stale: true }, "own_reply_unverified"], [{ own: "match", childJsonText: `${TEXT} (edited)` }, "own_reply_unverified"]] as const) {
    scenario = chosen;
    expect(await read()).toEqual({ status: "blocked", reason: "missing_data", detail });
  }
  scenario = { own: "match" };
  expect(await read("18000000000000032")).toEqual({ status: "blocked", reason: "missing_data", detail: "own_reply_parent_id" });
  expect([dispatches, submitCalls]).toEqual([1, 0]);
});
test("a reply page whose parent link misses one load is read once more, never a third time", async () => {
  const api = await open();
  const read = () => api.persistedReply?.({ parentUsername: PARENT_USER, parentId: PARENT_ID, text: TEXT, since: (fresh() - 60) * 1000 });
  dispatches = 1;
  scenario = { own: "match", parentLateLoads: 1 };
  expect(await read()).toMatchObject({ status: "ok", value: { permalink: `${ORIGIN}${CHILD_PATH}`, parent: { id: PARENT_ID } } });
  expect(childLoads).toBe(2);
  childLoads = 0;
  scenario = { own: "match", parentLateLoads: 2 };
  expect(await read()).toEqual({ status: "blocked", reason: "missing_data", detail: "own_reply_parent" });
  expect(childLoads).toBe(2);
  expect([dispatches, submitCalls]).toEqual([1, 0]);
});
test("a reply the own replies tab lists only from its second load is confirmed in the same run with one dispatch", async () => {
  scenario = { own: "match", ownLateLoads: 1 };
  const api = await open();
  const result = await api.reply(CANDIDATE, TEXT);
  expect(result.status === "done" ? new URL(result.permalink).pathname : result).toBe(CHILD_PATH);
  expect([ownLoads, childLoads, dispatches, submitCalls]).toEqual([2, 1, 1, 1]);
});
test("a canonical child whose parent link appears only on its second load is confirmed in the same run with one dispatch", async () => {
  scenario = { own: "match", parentLateLoads: 1 };
  const api = await open();
  const result = await api.reply(CANDIDATE, TEXT);
  expect(result.status === "done" ? new URL(result.permalink).pathname : result).toBe(CHILD_PATH);
  expect([childLoads, dispatches, submitCalls]).toEqual([2, 1, 1]);
});
test.each([
  ["the own replies tab never lists the reply", { own: "match", ownLateLoads: 99 }, [3, 0]],
  ["the canonical child never shows its parent link", { own: "match", parentLateLoads: 99 }, [1, 3]],
] satisfies readonly (readonly [string, Scenario, readonly [number, number]])[])("a dispatched reply stays uncertain after the bounded re-reads when %s", async (_name, chosen, loads) => {
  scenario = chosen;
  const api = await open();
  expect(await api.reply(CANDIDATE, TEXT)).toEqual({ status: "uncertain" });
  expect([ownLoads, childLoads]).toEqual(loads);
  expect([dispatches, submitCalls]).toEqual([1, 1]);
});
test("a posted reply whose page never renders the parent link is confirmed from its embedded data with one dispatch", async () => {
  scenario = { own: "match", parentLateLoads: 99, childJsonParent: true };
  const api = await open();
  const result = await api.reply(CANDIDATE, TEXT);
  expect(result.status === "done" ? new URL(result.permalink).pathname : result).toBe(CHILD_PATH);
  expect([dispatches, submitCalls]).toEqual([1, 1]);
});
test("a reply page that never renders the parent link is bound to the parent id through its embedded data", async () => {
  const api = await open();
  const read = () => api.persistedReply?.({ parentUsername: PARENT_USER, parentId: PARENT_ID, text: TEXT, since: (fresh() - 60) * 1000 });
  dispatches = 1;
  scenario = { own: "match", parentLateLoads: 99, childJsonParent: true };
  expect(await read()).toMatchObject({ status: "ok", value: { permalink: `${ORIGIN}${CHILD_PATH}`, parent: { id: PARENT_ID, username: PARENT_USER } } });
  expect(childLoads).toBe(2);
  scenario = { own: "match", parentLateLoads: 99, childJsonParent: true, childJsonText: `${TEXT} (edited)` };
  expect(await read()).toEqual({ status: "blocked", reason: "missing_data", detail: "own_reply_parent" });
  expect([dispatches, submitCalls]).toEqual([1, 0]);
});
test("a visible standalone dialog keeps the inline composer blocked before any dispatch", async () => {
  scenario = { dialog: true };
  const api = await open();
  expect(await api.reply(CANDIDATE, TEXT)).toEqual({ status: "blocked", reason: "missing_data", detail: "empty_parent_reply_composer" });
  expect([dispatches, submitCalls]).toEqual([0, 0]);
});
test("a repost needs genuine pointer input on the trigger and the Repost choice and publishes exactly once, never a quote", async () => {
  scenario = { repost: true };
  const api = await open();
  const result = await api.repost(CANDIDATE);
  // The fixture's mutation URL is not a threads.com response, so settlement comes from the fresh readback ("already"), never "uncertain".
  expect(result).toEqual({ status: "already" });
  expect(posts).toEqual([`/api/v1/media/${PARENT_ID}/repost/`]);
  expect(dispatches).toBe(1);
});
test.each([
  ["trigger", { repost: true, shiftTrigger: true }],
  ["choice", { repost: true, shiftChoice: true }],
] satisfies readonly (readonly [string, Scenario])[])("a repost cancels a shifted %s before any wrong-target effect", async (_name, chosen) => {
  scenario = chosen;
  const api = await open();
  const expected = "shiftTrigger" in chosen
    ? { status: "blocked", reason: "missing_data", detail: "repost_preview_cancelled" } as const
    : { status: "uncertain" } as const;
  expect(await api.repost(CANDIDATE)).toEqual(expected);
  if ("shiftChoice" in chosen) expect(await api.repost(CANDIDATE)).toEqual({ status: "uncertain" });
  expect(posts).toEqual([]);
  expect(mediaNavigations).toBe(0);
});
test("a repost choice waits for its actual hit target before returning coordinates", async () => {
  pointObserved = Promise.withResolvers<void>();
  const connection: Pick<Connection, "cdp" | "attachPage"> = { cdp: chrome.cdp, attachPage: (id: string) => chrome.attachPage(id) };
  const tabs = sdk.createAgentTabs(connection), owned = await tabs.create(new URL(PARENT_PATH, server.url).href);
  try {
    await owned.page.goto(new URL(PARENT_PATH, server.url).href, { waitUntil: "load" });
    await owned.page.evaluate(() => {
      const choice = document.createElement("div");
      choice.setAttribute("role", "menuitem");
      choice.id = "pending-repost-choice";
      choice.innerHTML = "<span>Repost</span>";
      Object.assign(choice.style, { position: "fixed", left: "200px", top: "200px", width: "224px", height: "40px", pointerEvents: "none" });
      choice.addEventListener("click", () => { document.body.dataset.reposts = "1"; });
      document.body.appendChild(choice);
      const nativeHit = document.elementFromPoint.bind(document);
      let notified = false;
      document.elementFromPoint = (x, y) => {
        const hit = nativeHit(x, y);
        if (!notified) { notified = true; void fetch("/__repost_point_probe", { method: "POST" }); }
        return hit;
      };
    }, null);
    const finding = owned.page.evaluate(locateRepostControl, { owner: OWNER, candidate: CANDIDATE, control: "choice" as const });
    await pointObserved.promise;
    await owned.page.evaluate(() => {
      const choice = document.getElementById("pending-repost-choice");
      if (choice) choice.style.pointerEvents = "auto";
    }, null);
    const point = await finding;
    if (point === null) throw new TypeError("The mounted choice was still not an actual hit target");
    const session = await owned.page.resolveSessionId();
    await owned.page.cdp.send("Input.dispatchMouseEvent", { type: "mousePressed", x: point.x, y: point.y, button: "left", clickCount: 1 }, session);
    await owned.page.cdp.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: point.x, y: point.y, button: "left", clickCount: 1 }, session);
    expect(await owned.page.evaluate(() => Number(document.body.dataset.reposts || 0), null)).toBe(1);
  } finally {
    pointObserved = undefined;
    await tabs.close(owned.targetId);
    await tabs.dispose({ closeOwned: false });
  }
});
test.each([
  [`${PARENT_PATH}/media`, true],
  ["/@someone_else/post/Other/media", false],
] as const)("media descendant repost scoping: %s", async (mediaLink, expected) => {
  scenario = { mediaLink };
  const connection: Pick<Connection, "cdp" | "attachPage"> = { cdp: chrome.cdp, attachPage: (id: string) => chrome.attachPage(id) };
  const tabs = sdk.createAgentTabs(connection), owned = await tabs.create(new URL(PARENT_PATH, server.url).href);
  try {
    await owned.page.goto(new URL(PARENT_PATH, server.url).href, { waitUntil: "load" });
    expect(await dispatchRepost(owned.page, { owner: OWNER, candidate: CANDIDATE })).toMatchObject({ status: expected ? "dispatched" : "blocked" });
    expect(await owned.page.evaluate(() => Number(document.body.dataset.reposts || 0), null)).toBe(Number(expected));
  } finally { await tabs.close(owned.targetId); await tabs.dispose({ closeOwned: false }); }
});
