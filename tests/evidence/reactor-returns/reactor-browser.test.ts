import { afterAll, afterEach, beforeAll, beforeEach, expect, setDefaultTimeout, test } from "bun:test";
import { join } from "node:path";
import { setRuntime } from "../shared/fixture-loader";
import { createThreadsBrowser } from "../../../src/engagement/browser";
import type { ReactionCard, Sdk, ThreadsBrowser } from "../../../src/engagement/browser";
import { resolveBrowserTestLoader } from "../shared/browser-loader";
import { createTempDir, removeTempDir } from "../shared/temp-dir";

type Connection = Awaited<ReturnType<Sdk["connect"]>> & { close(): Promise<void>; attachPage(id: string): Promise<unknown> };
type FixtureSdk = Sdk & { connectPipe(options: {
  readonly browserPath: string; readonly browserArgs: readonly string[]; readonly storageRoot: string;
}): Promise<Connection> };
const OWNER = "demo_acct", ORIGIN = "https://www.threads.com", T0 = 1793000000, T1 = 1793063000, T2 = T1 + 100;
const OWN = `/@${OWNER}/post/`;
// Fingerprints are the leading icon path commands observed on live cards of both owners.
const PATH = { like: "M5 8.33956C5 6.84296 6.07645 5.75 7.48174 5.75C8.0", follow: "M5.81283 13C5.55932 13 5.35968 12.9466 5.2139 12.8",
  reply: "M8.62523 12.5C8.5337 12.5 8.44836 12.4796 8.3692 1", repost: "M9.60636 4.15993C9.39068 3.94669 9.041 3.94669 8.82532 4.15994" };
type Scenario = { readonly viewer?: string; readonly noCards?: boolean; readonly wrongNestedParent?: boolean };
let scenario: Scenario = {}, released = 0;
let nestedMade = false, nestedText = "", nestedPosts = 0;
const opened: ThreadsBrowser[] = [];
let root: string, sdk: FixtureSdk, chrome: Connection, server: ReturnType<typeof Bun.serve>;
setDefaultTimeout(60_000);

const iso = (seconds: number) => new Date(seconds * 1000).toISOString();
const post = (code: string, id: string, user: string, text: string, takenAt: number, info: Record<string, unknown> = {}) => ({
  code, fbid: id, user: { username: user, friendship_status: { following: false } }, caption: { text },
  taken_at: takenAt, media_type: 19, carousel_media: null,
  text_post_app_info: { reply_to_author: null, is_reply: false, can_reply: true, has_viewer_replied: false,
    share_info: { reposted_post: null, quoted_post: null, quoted_attachment_post: null, is_reposted_by_viewer: false }, ...info },
});
const shell = (body: string, data: readonly unknown[]) => `<!doctype html><html><body>
  <a href="/@${scenario.viewer ?? OWNER}"><svg aria-label="Profile" width="10" height="10"></svg></a>${body}
  <script type="application/json">${JSON.stringify(data)}</script></body></html>`;
type CardSpec = { readonly name: string; readonly seconds: number; readonly badge?: keyof typeof PATH | "unknown" | null; readonly lead?: string;
  readonly links?: readonly string[]; readonly lines?: readonly string[]; readonly datetime?: string; readonly extraProfile?: string };
function card(spec: CardSpec): string {
  const icon = spec.badge === null || spec.badge === undefined ? "" :
    `<svg aria-label="" role="img" viewBox="0 0 18 18"><title></title><path d="${spec.badge === "unknown" ? "M1 1L2 2 3 3 4 4 5 5 6 6 7 7 8 8" : PATH[spec.badge]}"></path></svg>`;
  const links = (spec.links ?? []).map(link => `<a href="${link}"><span>open</span></a>`).join("");
  const lines = (spec.lines ?? []).map(line => `<p>${line}</p>`).join("");
  return `<div class="card"><a href="/@${spec.name}"><img alt=""></a><div>${icon}<a href="/@${spec.name}">${spec.name}</a>${spec.lead ?? ""}` +
    `<time datetime="${spec.datetime ?? iso(spec.seconds)}">2h</time></div><div>${lines}${links}${spec.extraProfile ? `<a href="/@${spec.extraProfile}">@${spec.extraProfile}</a>` : ""}</div></div>`;
}
const others = (n: number) => `<div>and ${n} others</div>`;
const cards: readonly CardSpec[] = [
  { name: "alice", seconds: T1, badge: "like", lead: others(5), links: [`${OWN}Own1`], lines: ["부모 글입니다"] },
  { name: "bob", seconds: T1 - 10, badge: "repost", links: [`${OWN}Own1`], lines: ["부모 글입니다"] },
  { name: "carol", seconds: T1 - 20, badge: "follow", lines: ["Followed you", "Following"] },
  { name: "dave", seconds: T1 - 30, badge: "follow", lead: others(2), lines: ["Followed from your post", "부모 글입니다"] },
  { name: "erin", seconds: T1 - 40, badge: "reply", links: ["/@erin/post/RepE"], lines: ["부모 글입니다", "답글"] },
  { name: "alice", seconds: T1 - 50, badge: "like", links: [`${OWN}Own1`], lines: ["부모 글입니다"] },
  { name: "gina", seconds: T1 - 60, badge: "like", links: ["/@zed/post/Z1"], lines: ["남의 글"] },
  { name: "hank", seconds: T1 - 70, badge: "repost", links: ["/@hank/post/Q1"], lines: ["인용 글입니다"] },
  { name: "ivy", seconds: T1 - 80, badge: "follow", lines: ["Suggested for you", "Follow"] },
  { name: "judy", seconds: T1 - 90, badge: "unknown", links: [`${OWN}Own1`] },
  { name: "kim", seconds: T1 - 100, badge: null, links: [`${OWN}Own1`] },
  { name: "leo", seconds: T1 - 110, badge: "like", datetime: "garbage", links: [`${OWN}Own1`] },
  { name: "mia", seconds: T1 - 120, badge: "like", links: [`${OWN}Own1`], extraProfile: "someone_else" },
  { name: "nina", seconds: T1 - 130, badge: "like", links: [`${OWN}Own1`, `${OWN}Own2`] },
  { name: "omar", seconds: T1 - 140, badge: "like", links: [`${OWN}OwnReply`] },
  { name: "pete", seconds: T1 - 150, badge: "like", links: [`${OWN}Own2`] },
  { name: "carol", seconds: T1 - 160, badge: "follow", lines: ["Followed you"] },
];
const profile = (name: string, relations: readonly { readonly user: string; readonly followedBy: boolean }[]) =>
  shell(`<main>${name}</main>`, relations.map(r => ({ user: { username: r.user, friendship_status: { followed_by: r.followedBy, following: false } } })));
function html(path: string): string {
  if (path === "/activity") {
    if (scenario.noCards) return shell('<main><a href="/@sunny_bean">sunny_bean</a></main>', []);
    return shell(`<main>${cards.map(card).join("")}</main><aside><a href="/@sunny_bean">sunny_bean</a><button>Follow</button></aside>`, []);
  }
  const posts: Record<string, ReturnType<typeof post>> = {
    [`${OWN}Own1`]: post("Own1", "5001", OWNER, "부모 글입니다 열 글자 이상 본문", T0),
    [`${OWN}Own2`]: post("Own2", "5003", OWNER, "카드보다 늦게 쓴 글입니다 본문", T1 + 100),
    [`${OWN}OwnReply`]: post("OwnReply", "5002", OWNER, "내가 쓴 답글입니다 본문", T0 + 10, { is_reply: true, reply_to_author: { username: "zed" } }),
    "/@zed/post/Z1": post("Z1", "5100", "zed", "남의 글입니다 열 글자 이상 본문", T0),
  };
  if (path === `${OWN}Missing`) return shell(`<a href="${path}"><time datetime="${iso(T0)}">t</time></a>`, []);
  if (path === "/@erin/post/RepNested") return shell(
    `<a href="${OWN}OwnReply"><time datetime="${iso(T0 + 10)}">parent</time></a>
     <a href="/@erin/post/RepNested"><time datetime="${iso(T1)}">reply</time></a>
     <div><div contenteditable="true" role="textbox" aria-placeholder="Reply to erin..."></div>
     <div><div role="button" aria-label="Expand composer">expand</div><span id="send"></span></div></div>
     ${nestedMade ? `<article><a href="${OWN}NestedResponse"><time datetime="${iso(T2)}">response</time></a><p>${nestedText}</p></article>` : ""}
     <script>
     const editor=document.querySelector('[role=textbox]'),send=document.getElementById('send');
     editor.addEventListener('input',()=>{send.innerHTML='<div role="button"><svg aria-label="Reply" width="14" height="14"><title>Reply</title></svg></div>';
     send.firstElementChild.addEventListener('click',()=>fetch('/api/v1/media/configure_text_only_post/',{method:'POST',body:editor.textContent}));});
     </script>`,
    [post("RepNested", "6001", "erin", "스하리 했어 반하리 부탁해", T1,
      { is_reply: true, reply_to_author: { username: OWNER }, has_viewer_replied: nestedMade })],
  );
  if (path === `${OWN}NestedResponse`) return shell(
    `<a href="${OWN}OwnReply"><time datetime="${iso(T0 + 10)}">parent</time></a>
     <a href="/@erin/post/RepNested"><time datetime="${iso(T1)}">incoming</time></a>
     ${scenario.wrongNestedParent ? `<a href="/@someone_else/post/Wrong"><time datetime="${iso(T1)}">other</time></a>` : ""}
     <a href="${OWN}NestedResponse"><time datetime="${iso(T2)}">response</time></a><p>${nestedText}</p>`,
    [post("NestedResponse", "6100", OWNER, nestedText, T2,
      { is_reply: true, reply_to_author: { username: "erin" } })],
  );
  const found = posts[path];
  if (found) return shell(`<a href="${path}"><time datetime="${iso(found.taken_at)}">t</time></a>`, [found]);
  switch (path) {
    case "/@carol": return profile("carol", [{ user: "carol", followedBy: true }, { user: "suggested1", followedBy: false }]);
    case "/@dave": return profile("dave", [{ user: "dave", followedBy: false }, { user: "suggested2", followedBy: true }]);
    case "/@ivy": return shell("<main>ivy</main>", []);
    case "/@erin": return profile("erin", [{ user: "erin", followedBy: true }, { user: "erin", followedBy: false }]);
    default: return shell("", []);
  }
}
async function open(): Promise<ThreadsBrowser> {
  const api = await createThreadsBrowser({ cdpUrl: "fixture", loaderPath: new URL("../shared/fixture-loader.ts", import.meta.url).pathname,
    expectedUsername: OWNER, now: () => T2 * 1000 });
  opened.push(api);
  return api;
}
beforeAll(async () => {
  root = await createTempDir("reactor-returns-");
  const loaderPath = resolveBrowserTestLoader();
  const loader: { loadOmowright(): Promise<{ omowright: FixtureSdk }> } = await import(loaderPath);
  sdk = (await loader.loadOmowright()).omowright;
  server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: async request => {
    if (request.method === "POST") {
      nestedPosts++; nestedText = await request.text(); nestedMade = true;
      return Response.json({});
    }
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
            evaluate: (fn, arg) => real.evaluate(fn, arg),
            locator: selector => real.locator(selector),
          } };
        },
        close: id => tabs.close(id), dispose: options => tabs.dispose(options),
      };
    },
    createNetworkSnoop: (page, options) => sdk.createNetworkSnoop(page, { ...options,
      match: entry => options.match({ ...entry, url: entry.url.replace(server.url.origin, ORIGIN) }) }),
  });
});
beforeEach(() => { scenario = {}; released = 0; nestedMade = false; nestedText = ""; nestedPosts = 0; });
afterEach(async () => {
  const readers = opened.splice(0);
  for (const api of readers) await api.close();
  expect(released).toBe(readers.length);
});
afterAll(async () => {
  setRuntime(null);
  try { await chrome?.close(); } finally { await server?.stop(true); if (root) await removeTempDir(root); }
});

const scan = async (api: ThreadsBrowser) => {
  const result = await api.activityCards(50);
  if (result.status !== "ok") throw new TypeError(`scan blocked: ${result.detail}`);
  return result.value;
};
const like = (actor: string, parentPath: string, cardAt = T1 * 1000): ReactionCard => ({ kind: "like", actor, parentPath, cardAt, others: 0 });
const follow = (actor: string, cardAt = T1 * 1000): ReactionCard => ({ kind: "follow", actor, cardAt, others: 0 });
const at = (offset: number) => (T1 - offset) * 1000;

test("activity cards are typed by observed badge and shape; everything else is reported as ignored", async () => {
  const value = await scan(await open());
  expect(value.cards).toBe(cards.length);
  expect(value.items).toEqual([
    { kind: "like", actor: "alice", parentPath: `${OWN}Own1`, cardAt: at(0), others: 5 },
    { kind: "repost", actor: "bob", parentPath: `${OWN}Own1`, cardAt: at(10), others: 0 },
    { kind: "follow", actor: "carol", cardAt: at(20), others: 0 },
    { kind: "follow", actor: "dave", cardAt: at(30), others: 2 },
    { kind: "reply", actor: "erin", replyPath: "/@erin/post/RepE", cardAt: at(40) },
    { kind: "like", actor: "omar", parentPath: `${OWN}OwnReply`, cardAt: at(140), others: 0 },
    { kind: "like", actor: "pete", parentPath: `${OWN}Own2`, cardAt: at(150), others: 0 },
  ]);
  expect(value.ignored).toEqual([
    { actor: "alice", reason: "duplicate" }, { actor: "gina", reason: "foreign_parent" }, { actor: "hank", reason: "quote" },
    { actor: "ivy", reason: "follow_unverified" }, { actor: "judy", reason: "badge_unrecognized" }, { actor: "kim", reason: "badge_missing" },
    { actor: "leo", reason: "time_missing" }, { actor: "mia", reason: "ambiguous_actor" }, { actor: "nina", reason: "parent_unavailable" },
    { actor: "carol", reason: "duplicate" },
  ]);
});
test("the scan limit bounds typed items after classification, not the ignored report", async () => {
  const limited = await (await open()).activityCards(2);
  expect(limited.status === "ok" ? [limited.value.items.length, limited.value.ignored.length] : limited).toEqual([2, 10]);
});
test("a like or repost is proven against the separately read, current original owner post", async () => {
  const api = await open();
  expect(await api.reactionEvidence(like("alice", `${OWN}Own1`))).toEqual({ status: "ok", value: {
    source: "threads-activity-card", kind: "like", actor: "alice", cardAt: T1 * 1000, parentId: "5001", parentPermalink: `${ORIGIN}${OWN}Own1` } });
  expect(await api.reactionEvidence({ kind: "repost", actor: "bob", parentPath: `${OWN}Own1`, cardAt: at(10), others: 0 })).toMatchObject({
    status: "ok", value: { kind: "repost", actor: "bob", parentId: "5001" } });
});
test("all-reactor proof includes likes and reposts on the owner's own replies", async () => {
  const api = await open();
  expect(await api.reactionEvidence(like("omar", `${OWN}OwnReply`))).toMatchObject({
    status: "ok", value: { kind: "like", actor: "omar", parentId: "5002" },
  });
  expect(await api.reactionEvidence({ kind: "repost", actor: "bob", parentPath: `${OWN}OwnReply`, cardAt: at(10), others: 0 }))
    .toMatchObject({ status: "ok", value: { kind: "repost", actor: "bob", parentId: "5002" } });
});
test("all-reactor reply proof includes own replies only on explicit opt-in; legacy commenter proof stays original-only", async () => {
  const api = await open(), card = { commenter: "erin", replyPath: "/@erin/post/RepNested", cardAt: T1 * 1000 };
  expect(await api.commenterProof(card)).toEqual({
    status: "blocked", reason: "missing_data", detail: "non_original_post",
  });
  expect(await api.commenterProof(card, { includeOwnReplies: true })).toMatchObject({
    status: "ok", value: { commenter: "erin", parentId: "5002", replyId: "6001" },
  });
});
test("a short acknowledgement is submitted once under the exact incoming comment and canonically verified", async () => {
  const api = await open(), incoming = await api.incomingComment({ commenter: "erin", replyPath: "/@erin/post/RepNested", cardAt: T1 * 1000 });
  if (incoming.status !== "ok") throw new Error("Incoming fixture proof unavailable");
  const result = await api.replyToComment(incoming.value, "반하리~");
  expect(result).toEqual({
    status: "done", permalink: `${ORIGIN}${OWN}NestedResponse`,
  });
  expect(nestedPosts).toBe(1);
  expect((await api.replyToComment(incoming.value, "반하리~")).status).toBe("blocked");
  expect(nestedPosts).toBe(1);
});
test("a changed incoming body or wrong own parent is refused before any reply dispatch", async () => {
  const api = await open(), incoming = await api.incomingComment({ commenter: "erin", replyPath: "/@erin/post/RepNested", cardAt: T1 * 1000 });
  if (incoming.status !== "ok") throw new Error("Incoming fixture proof unavailable");
  expect((await api.replyToComment({ ...incoming.value, body: "다른 댓글" }, "반하리~")).status).toBe("blocked");
  expect((await api.replyToComment({ ...incoming.value, evidence: { ...incoming.value.evidence, parentId: "9999" } }, "반하리~")).status).toBe("blocked");
  expect(nestedPosts).toBe(0);
});
test("a receipt under a different immediate parent stays uncertain and is never replayed", async () => {
  scenario = { wrongNestedParent: true };
  const api = await open(), incoming = await api.incomingComment({ commenter: "erin", replyPath: "/@erin/post/RepNested", cardAt: T1 * 1000 });
  if (incoming.status !== "ok") throw new Error("Incoming fixture proof unavailable");
  expect(await api.replyToComment(incoming.value, "반하리~")).toEqual({ status: "uncertain" });
  expect(await api.replyToComment(incoming.value, "반하리~")).toEqual({ status: "uncertain" });
  expect(nestedPosts).toBe(1);
});
test.each([
  ["a parent published after the card time is refused", like("pete", `${OWN}Own2`), "parent_mismatch"],
  ["a parent authored by someone else is refused", like("gina", "/@zed/post/Z1"), "parent_mismatch"],
  ["an unreadable parent page is unavailable, not guessed", like("alice", `${OWN}Missing`), "matching_original_post_fbid"],
] as const)("%s", async (_name, card, detail) => {
  expect(await (await open()).reactionEvidence(card)).toEqual({ status: "blocked", reason: "missing_data", detail });
});
test("a follow is proven by the actor's own profile relation, never by suggestions on the same page", async () => {
  const api = await open();
  expect(await api.reactionEvidence(follow("carol"))).toEqual({ status: "ok", value: {
    source: "threads-activity-card", kind: "follow", actor: "carol", cardAt: T1 * 1000, followedBy: true } });
  expect(await api.reactionEvidence(follow("dave"))).toEqual({ status: "blocked", reason: "missing_data", detail: "not_a_follower" });
  expect(await api.reactionEvidence(follow("ivy"))).toEqual({ status: "blocked", reason: "missing_data", detail: "follower_unavailable" });
  expect(await api.reactionEvidence(follow("erin"))).toEqual({ status: "blocked", reason: "missing_data", detail: "follower_conflict" });
});
test.each([
  [{ kind: "reply", actor: "erin", replyPath: "/@erin/post/RepE", cardAt: 1 } as const, "reply_uses_commenter_proof"],
  [follow(OWNER), "reaction_card"], [like("Bad Name", `${OWN}Own1`), "reaction_card"],
])("a card that cannot be a reaction is refused before navigation: %j", async (card, detail) => {
  expect(await (await open()).reactionEvidence(card)).toEqual({ status: "blocked", reason: "invalid_input", detail });
});
test("a different logged-in viewer is an identity mismatch for both the scan and a follow proof", async () => {
  scenario = { viewer: "someone_else" };
  const api = await open();
  expect(await api.activityCards(10)).toEqual({ status: "blocked", reason: "identity_mismatch", detail: "someone_else" });
  expect(await api.reactionEvidence(follow("carol"))).toEqual({ status: "blocked", reason: "identity_mismatch", detail: "identity_mismatch" });
});
test("an activity page with no hydrated cards is unavailable rather than empty", async () => {
  scenario = { noCards: true };
  expect(await (await open()).activityCards(10)).toEqual({ status: "blocked", reason: "missing_data", detail: "activity_cards_unavailable" });
});
