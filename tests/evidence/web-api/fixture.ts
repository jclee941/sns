import { chmod } from "node:fs/promises";
import { join } from "node:path";
import { createThreadsWebApi } from "../../../src/engagement/web-api";
import { canonicalWebPost } from "../../../src/engagement/web-api-read";
import type { BrowserCandidate, IncomingComment } from "../../../src/engagement/browser";
import { createTempDir, removeTempDir } from "../shared/temp-dir";

export const NOW = 1_793_548_800_000, OWNER = { webId: "10001", username: "fixture_owner" };
export const ACTOR = { id: "20002", username: "fixture_actor" };
const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
export function code(id: string): string {
  let value = BigInt(id), result = "";
  do { result = alphabet[Number(value % 64n)] + result; value /= 64n; } while (value);
  return result;
}
export function media(pk: string, fbid: string, user = ACTOR, parent: string | null = null, text = "fixture invitation body", level = 0) {
  return {
    pk, fbid, code: code(pk), id: `${pk}_${user.id}`, user: {
      pk: user.id, id: user.id, username: user.username,
      friendship_status: { followed_by: true, following: false, outgoing_request: false },
    },
    caption: { text }, taken_at: (NOW - 10_000 + level * 1000) / 1000, media_type: 19, carousel_media: null,
    image_versions2: { candidates: [] as { url: string; width: number; height: number }[] }, video_versions: null,
    has_liked: false,
    text_post_app_info: {
      is_reply: parent !== null, reply_level: level, reply_to_author: parent === null ? null : { username: level === 1 ? OWNER.username : ACTOR.username },
      can_reply: true, has_viewer_replied: false, is_post_unavailable: false,
      share_info: { reposted_post: null, quoted_post: null, quoted_attachment_post: null, is_reposted_by_viewer: false },
    },
  };
}
export type FixtureMedia = ReturnType<typeof media>;
const viewer = { user: { id: OWNER.webId } };
const connection = (nodes: readonly unknown[], more = false, cursor: string | null = null) => ({
  edges: nodes.map(node => ({ node, cursor: null })), page_info: { has_next_page: more, end_cursor: cursor },
});
const bootstrap = (viewerId: string = OWNER.webId) => '<script type="application/json">' + JSON.stringify({ define: [
  ["BarcelonaSharedData", [], { viewer: { id: viewerId, username: OWNER.username } }],
  ["CurrentUserInitialData", [], { USER_ID: "0" }],
  ["RelayAPIConfigDefaults", [], { actorID: "40004" }],
  ["DTSGInitialData", [], { token: "synthetic_dtsg" }],
  ["LSD", [], { token: "synthetic_lsd" }],
  ["InstagramSecurityConfig", [], { csrf_token: "synthetic_graph_csrf" }],
  ["SiteData", [], { comet_env: 29 }],
  ["SprinkleConfig", [], { param_name: "jazoest", should_randomize: false, version: 2 }],
] }) + "</script>";

export async function wireFixture() {
  const dir = await createTempDir("sns-web-api-"), path = join(dir, "session.json");
  await Bun.write(path, JSON.stringify({ version: 1, account: OWNER, capturedAt: NOW - 1000, expiresAt: NOW + 100_000,
    cookie: `sessionid=synthetic_session; csrftoken=synthetic_rest_csrf; ds_user_id=${OWNER.webId}` }));
  await chmod(path, 0o600);
  const original = media("1001", "90001"), own = media("1002", "90002", { id: OWNER.webId, username: OWNER.username });
  const incoming = media("1003", "90003", ACTOR, own.pk, "스하리 했어 반하리 부탁해", 1);
  const posts = new Map([original, own, incoming].map(post => [post.pk, post]));
  const parents = new Map([[incoming.pk, own.pk]]);
  const people = new Map([ACTOR, { id: OWNER.webId, username: OWNER.username }].map(person => [person.id, {
    pk: person.id, id: person.id, username: person.username,
    friendship_status: { followed_by: true, following: false, outgoing_request: false },
  }]));
  const requests: { readonly path: string; readonly method: string; readonly name: string | null; readonly variables: Record<string, unknown> }[] = [];
  const effects: { readonly kind: string; readonly target: string }[] = [];
  /** Page reads (GET paths); a fresh read of the owner page is the identity proof. */
  const pages: string[] = [];
  const scenario = {
    viewerMismatch: false, wrongTarget: false, wrongParent: false, likeLost: false, likeRejected: false,
    likeWrongAck: false, readbackMismatch: false, followRequested: false, followLost: false, replyLost: false,
    replyWrongParent: false, unknownActivity: false, followersMissing: false, followersCycle: false,
    repostRestricted: false, repostFriction: false, repostLost: false, repostWrongAck: false,
    searchMissing: false, searchEmpty: false, searchCycle: false,
    repliesTruncated: false, replyLast: false, replyPageSize: 0,
    profilePostsMode: undefined as "omitOwner" | "foreignOnly" | "wrongOwner" | undefined,
  };
  let beforeEffect: (() => Promise<void>) | undefined, nextPk = 1100;
  const clean = (post: FixtureMedia, level = false) => {
    const result = structuredClone(post);
    if (!level) Reflect.deleteProperty(result.text_post_app_info, "reply_level");
    const person = people.get(post.user.pk);
    if (person) result.user.friendship_status = structuredClone(person.friendship_status);
    return result;
  };
  const candidate = (post: FixtureMedia): BrowserCandidate => {
    const parsed = canonicalWebPost(clean(post));
    if (!parsed) throw new Error("fixture_media_invalid");
    return parsed.candidate;
  };
  const comment = (): IncomingComment => ({
    evidence: { commenter: ACTOR.username, parentId: own.fbid, parentPermalink: candidate(own).permalink,
      replyId: incoming.fbid, replyPermalink: candidate(incoming).permalink, repliedAt: incoming.taken_at * 1000 },
    body: incoming.caption.text, replyLevel: incoming.text_post_app_info.reply_level,
  });
  const originalFetch = globalThis.fetch;
  globalThis.fetch = Object.assign(async (input: string | URL | Request, init?: RequestInit) => {
    const request = input instanceof Request ? input : new Request(input, init);
    const url = new URL(request.url);
    if (url.origin !== "https://www.threads.com") throw new Error("unexpected_origin");
    if (request.method === "GET") {
      pages.push(url.pathname);
      // The session's account is the server-rendered page viewer; mismatch scenarios switch it like a real account change.
      return new Response(bootstrap(scenario.viewerMismatch || scenario.readbackMismatch && effects.length ? "77777" : OWNER.webId));
    }
    const form = new URLSearchParams(await request.text()), name = form.get("fb_api_req_friendly_name");
    const variables: Record<string, unknown> = name ? JSON.parse(form.get("variables") ?? "{}") : Object.fromEntries(form);
    requests.push({ path: url.pathname, method: request.method, name, variables });
    if (name === "BarcelonaUserDialogByUsernameQuery") return Response.json({ data: {
      user: [...people.values()].find(person => person.username === variables.username),
    } });
    if (name === "BarcelonaProfilePageDirectQuery") return Response.json({ data: { user: people.get(String(variables.userID)) } });
    if (name === "BarcelonaRepostMenuPopoverQuery") {
      const post = posts.get(String(variables.mediaID));
      return Response.json({ data: { media: post ? {
        pk: post.pk, id: post.id, user: { pk: post.user.pk },
        text_post_app_info: { share_info: { can_repost: !scenario.repostRestricted,
          is_reposted_by_viewer: post.text_post_app_info.share_info.is_reposted_by_viewer } },
        sharing_friction_info: { should_have_sharing_friction: scenario.repostFriction },
      } : null } });
    }
    if (name === "BarcelonaPostPageTargetQuery") {
      const post = posts.get(String(variables.postID));
      const result = post ? clean(post) : null;
      if (result && scenario.wrongTarget) result.fbid = "88888";
      return Response.json({ data: { media: result, viewer } });
    }
    if (name === "BarcelonaPostPageUpwardQuery") {
      const child = posts.get(String(variables.postID));
      if (!child) return Response.json({ data: { media: null, viewer } });
      const chain: FixtureMedia[] = [];
      let parent = parents.get(child.pk);
      while (parent) {
        const post = posts.get(scenario.wrongParent ? original.pk : parent);
        if (!post) throw new Error("fixture_parent_missing");
        chain.unshift(post); parent = parents.get(post.pk);
      }
      return Response.json({ data: { media: { id: child.id, user: { pk: child.user.pk },
        text_post_app_info: { is_reply: child.text_post_app_info.is_reply, reply_level: child.text_post_app_info.reply_level,
          containing_thread: { posts: connection(chain.map(post => clean(post, true))), post_ids: {
            edges: chain.map(post => ({ node: { pk: post.pk } })),
          } } } }, viewer } });
    }
    if (name === "BarcelonaPostPageDownwardQuery") {
      const parent = posts.get(String(variables.postID));
      const start = typeof variables.after === "string" ? Number(variables.after.replace("fixture_offset_", "")) : 0;
      const all = [...posts.values()].filter(post => parents.get(post.pk) === parent?.pk);
      const children = scenario.repliesTruncated && variables.after !== null ? [] :
        all.slice(start, scenario.replyPageSize > 0 ? start + scenario.replyPageSize : undefined).map(post => ({ posts: connection([clean(post)]) }));
      const more = scenario.repliesTruncated || (scenario.replyPageSize > 0 && start + children.length < all.length);
      const cursor = scenario.repliesTruncated ? "fixture_reply_page_" +
        requests.filter(item => item.name === "BarcelonaPostPageDownwardQuery").length :
        more ? `fixture_offset_${start + children.length}` : null;
      return Response.json({ data: { media: { id: parent?.id, text_post_app_info: {
        direct_replies: connection(children, more, cursor),
      } } } });
    }
    if (name === "BarcelonaProfileThreadsTabDirectQuery") {
      if (scenario.profilePostsMode === "omitOwner") {
        return Response.json({ data: {
          mediaData: connection([...posts.values()].filter(post => post.user.pk === variables.userID)
            .map(post => ({ thread_items: [{ post: clean(post) }] }))),
          viewer,
        } });
      }
      if (scenario.profilePostsMode === "foreignOnly") {
        return Response.json({ data: {
          mediaData: connection([{ thread_items: [{ post: clean(own) }] }]),
          viewer,
        } });
      }
      if (scenario.profilePostsMode === "wrongOwner") {
        return Response.json({ data: {
          mediaData: connection([]),
          xdt_text_app_user: { id: "999999" },
          viewer,
        } });
      }
      return Response.json({ data: {
        mediaData: connection([...posts.values()].filter(post => post.user.pk === variables.userID)
          .map(post => ({ thread_items: [{ post: clean(post) }] }))),
        xdt_text_app_user: { id: variables.userID }, viewer,
      } });
    }
    if (name === "BarcelonaSearchResultsRefetchableQuery") {
      if (scenario.searchMissing) return Response.json({ data: {} });
      return Response.json({ data: { searchResults: connection(scenario.searchEmpty ? [] : [...posts.values()].map(post => ({
        thread: { thread_items: [{ post: clean(post) }] },
      })), scenario.searchCycle, scenario.searchCycle ? "fixture_search_cursor" : null) } });
    }
    if (name === "BarcelonaFriendshipsFollowersTabQuery") return Response.json({ data: { user: {
      id: OWNER.webId, followers: scenario.followersMissing ? null : connection([people.get(ACTOR.id)],
        scenario.followersCycle, scenario.followersCycle ? "fixture_cursor" : null),
    } } });
    if (name === "BarcelonaActivityFeedV2ListPaginationQuery") {
      const row = (kind: "like" | "reply" | "repost" | "follow") => {
        const target = kind === "reply" ? incoming : own;
        return { __typename: "XTHNotificationFeedRow", timestamp: NOW / 1000 - 1, story_type: {
          like: 947, reply: 948, repost: 976, follow: 946,
        }[kind], native_feed_type: kind === "follow" ? 3 : 20, notif_name: "text_post_app_" + (kind === "follow" ? "user_followed" : kind),
        sender_users: connection([{ id: "17841420000000001", username: ACTOR.username }]),
        destination: kind === "follow" ? "barcelona://follower_list" :
          `barcelona://media?id=${target.pk}_${target.user.pk}&shortcode=${target.code}&username=${target.user.username}`,
        ufi_media: kind === "reply" ? clean(target) : null };
      };
      return Response.json({ data: { notifications: connection([
        { __typename: "XTHNotifFeedBucketHeader", bucket_type: "EARLIER" },
        ...(scenario.unknownActivity ? [] : scenario.replyLast
          ? [row("like"), row("repost"), row("follow"), row("reply")]
          : [row("reply"), row("like"), row("repost"), row("follow")]),
        { ...row("like"), story_type: 99999, notif_name: "text_post_app_people_you_may_follow" },
      ]) } });
    }
    if (name === "useTHLikeMutationLikeMutation") {
      await beforeEffect?.();
      effects.push({ kind: "like", target: String(variables.mediaID) });
      const target = posts.get(String(variables.mediaID));
      if (!target) throw new Error("fixture_like_target");
      target.has_liked = true;
      if (scenario.likeLost) throw new TypeError("synthetic_lost_response");
      if (scenario.likeRejected) return Response.json({ errors: [{ code: 1234 }] });
      return Response.json({ data: { record: { media: {
        id: scenario.likeWrongAck ? own.id : target.id, has_liked: true,
      } } } });
    }
    if (name === "useTHFollowMutationFollowMutation") {
      await beforeEffect?.();
      effects.push({ kind: "follow", target: String(variables.target_user_id) });
      const person = people.get(String(variables.target_user_id));
      if (!person) throw new Error("fixture_follow_target");
      person.friendship_status.following = !scenario.followRequested;
      person.friendship_status.outgoing_request = scenario.followRequested;
      if (scenario.followLost) throw new TypeError("synthetic_lost_response");
      return Response.json({ data: { data: { user: { id: person.id, friendship_status: person.friendship_status } } } });
    }
    if (name === "useTHCreateRepostMutation") {
      await beforeEffect?.();
      effects.push({ kind: "repost", target: String(variables.mediaID) });
      const post = posts.get(String(variables.mediaID));
      if (!post) throw new Error("fixture_repost_target");
      post.text_post_app_info.share_info.is_reposted_by_viewer = true;
      if (scenario.repostLost) throw new TypeError("synthetic_lost_response");
      return Response.json({ data: { record: { repost: { id: `1400_${OWNER.webId}`, text_post_app_info: {
        share_info: { reposted_post: { id: scenario.repostWrongAck ? own.id : post.id,
          text_post_app_info: { share_info: { is_reposted_by_viewer: true } } } },
      } } } } });
    }
    if (url.pathname === "/api/v1/media/configure_text_only_post/") {
      await beforeEffect?.();
      const info = JSON.parse(String(variables.text_post_app_info));
      effects.push({ kind: "reply", target: String(info.reply_id) });
      const parent = posts.get(String(info.reply_id));
      if (!parent) throw new Error("fixture_reply_target");
      const child = media(String(nextPk++), String(91000 + nextPk), { id: OWNER.webId, username: OWNER.username },
        parent.pk, String(variables.caption), parent.text_post_app_info.reply_level + 1);
      child.taken_at = NOW / 1000; child.text_post_app_info.reply_to_author = { username: parent.user.username };
      posts.set(child.pk, child); parents.set(child.pk, scenario.replyWrongParent ? own.pk : parent.pk);
      parent.text_post_app_info.has_viewer_replied = true;
      if (scenario.replyLost) throw new TypeError("synthetic_lost_response");
      return Response.json({ status: "ok", media: { pk: child.pk, code: child.code, permalink: candidate(child).permalink } });
    }
    throw new Error("unexpected_wire_operation");
  }, { preconnect: originalFetch.preconnect });
  const api = await createThreadsWebApi({ sessionPath: path, account: OWNER, now: () => NOW });
  return { dir, api, posts, parents, people, original, own, incoming, requests, pages, effects, scenario, candidate, comment,
    open: (extra: Partial<Parameters<typeof createThreadsWebApi>[0]> = {}) => createThreadsWebApi({ sessionPath: path, account: OWNER, now: () => NOW, ...extra }),
    beforeEffect: (callback: () => Promise<void>) => { beforeEffect = callback; },
    async dispose() { await api.close(); globalThis.fetch = originalFetch; await removeTempDir(dir); } };
}
