import { createThreadsHttp } from "../../../src/integrations/threads-http";
import { createOfficialIncoming } from "../../../src/engagement/official-incoming";
import { NOW, OWNER, media, wireFixture } from "../web-api/fixture";
import type { FixtureMedia } from "../web-api/fixture";

export const APP_ID = "70007";
type Web = Awaited<ReturnType<typeof wireFixture>>;

/** A wire-level Graph fake over the same canonical posts the web fixture serves: the Graph media ID is the web FBID, the
 * permalink names the same shortcode (on the threads.net host), and the direct parent is the level-bound web parent.
 * Each scenario breaks exactly one of those facts or one write outcome. */
export function graphWire(web: Web) {
  const scenario = {
    /** Graph IDs that differ from the web FBID of the same post. */
    ids: new Map<string, string>(),
    privateAuthors: new Set<string>(),
    replyRefused: false, replyLost: false, replyHidden: false, containerId: false, readsLimited: false, replySkewSeconds: 0,
    /** Rows per own-posts or conversation page, regardless of the requested limit. */
    pageSize: 50,
  };
  const writes: Record<string, string>[] = [], reads: string[] = [], hidden = new Set<string>();
  let nextPk = 5000;
  const graphId = (post: FixtureMedia) => scenario.ids.get(post.fbid) ?? post.fbid;
  const parentOf = (post: FixtureMedia) => {
    const pk = web.parents.get(post.pk);
    return pk === undefined ? undefined : web.posts.get(pk);
  };
  const rootOf = (post: FixtureMedia): FixtureMedia => { const parent = parentOf(post); return parent === undefined ? post : rootOf(parent); };
  const iso = (seconds: number) => new Date(seconds * 1000).toISOString().replace(".000Z", "+0000");
  const row = (post: FixtureMedia) => {
    const parent = parentOf(post);
    return { id: graphId(post),
      ...(scenario.privateAuthors.has(post.user.username) ? {} : {
        username: post.user.username, permalink: `https://www.threads.net/@${post.user.username}/post/${post.code}`,
      }),
      timestamp: iso(post.taken_at), media_type: post.media_type === 19 ? "TEXT_POST" : "IMAGE", is_reply: parent !== undefined,
      ...(post.caption?.text ? { text: post.caption.text } : {}),
      ...(parent === undefined ? {} : { replied_to: { id: graphId(parent) }, root_post: { id: graphId(rootOf(post)) } }) };
  };
  const visible = () => [...web.posts.values()].filter(post => !hidden.has(post.pk))
    .sort((a, b) => a.taken_at - b.taken_at || Number(a.pk) - Number(b.pk));
  const find = (id: string) => visible().find(post => graphId(post) === id);
  const paged = (rows: readonly object[], after: string | null) => {
    const start = after === null ? 0 : Number(after.replace("cursor-", "")), slice = rows.slice(start, start + scenario.pageSize);
    return Response.json({ data: slice, ...(slice.length > 0 ? { paging: { cursors: { after: `cursor-${start + slice.length}` } } } : {}) });
  };
  const fail = (status: number, code: number) => Response.json({ error: { code, message: "fixture" } }, { status });
  async function fetch(request: Request): Promise<Response> {
    const url = new URL(request.url), path = url.pathname.replace(/^\/v1\.0\//, ""), after = url.searchParams.get("after");
    if (url.origin !== "https://graph.threads.com" || request.headers.get("authorization") !== "Bearer fixture-token") throw new Error("unexpected_graph");
    if (request.method === "POST") {
      const body = Object.fromEntries(new URLSearchParams(await request.text()));
      writes.push(body);
      const parent = find(body["reply_to_id"] ?? "");
      if (path !== `${APP_ID}/threads` || body["auto_publish_text"] !== "true" || parent === undefined) throw new Error("unexpected_graph_write");
      if (scenario.replyRefused) return fail(400, 100);
      const child = media(String(nextPk++), String(95000 + nextPk), { id: OWNER.webId, username: OWNER.username }, parent.pk,
        String(body["text"]), parent.text_post_app_info.reply_level + 1);
      child.taken_at = NOW / 1000 + scenario.replySkewSeconds; child.text_post_app_info.reply_to_author = { username: parent.user.username };
      web.posts.set(child.pk, child); web.parents.set(child.pk, parent.pk);
      parent.text_post_app_info.has_viewer_replied = true;
      if (scenario.replyHidden) hidden.add(child.pk);
      if (scenario.replyLost) throw new TypeError("synthetic_lost_response");
      return Response.json({ id: scenario.containerId ? "777000" : graphId(child) });
    }
    reads.push(path);
    if (scenario.readsLimited) return fail(400, 4);
    if (path === "me") return Response.json({ id: APP_ID, username: OWNER.username });
    if (path === `${APP_ID}/threads`) return paged(visible().filter(post => post.user.pk === OWNER.webId && parentOf(post) === undefined).reverse().map(row), after);
    if (path === "777000") return Response.json({ id: "777000", status: "PUBLISHED" });
    const edge = /^(\d+)\/(conversation|replies)$/.exec(path);
    if (edge?.[1] !== undefined) {
      const target = find(edge[1]);
      if (target === undefined) return fail(400, 100);
      const rows = visible().filter(post => edge[2] === "replies" ? parentOf(post) === target :
        post !== target && rootOf(post) === target).map(row);
      return paged(rows, after);
    }
    const post = find(path);
    return post === undefined ? fail(400, 100) : Response.json(row(post));
  }
  const http = () => createThreadsHttp({ token: "fixture-token", expectedAppId: APP_ID, expectedUsername: OWNER.username, fetch, now: () => NOW });
  return { scenario, writes, reads, fetch, http, official: () => createOfficialIncoming(http(), OWNER.username, () => NOW) };
}
