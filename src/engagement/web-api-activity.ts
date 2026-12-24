import { isRecord as object } from "../config/record";
import type { BrowserResult, FollowerScan } from "./browser";
import { reactionCardKey } from "./browser-reactions";
import type { ActivityScan, IgnoreReason, ReactionCard } from "./browser-reactions";
import { webPerson, webConnection } from "./web-api-data";
import type { WebPerson } from "./web-api-data";
import { WEB_ID, WEB_USERNAME, WEB_OPERATIONS, mediaIdFromCode, activityVariables, followerVariables, webBlocked, webFailure } from "./web-api-contracts";
import type { createThreadsWebHttp } from "../integrations/threads-web-http";
import type { WebAccount } from "../integrations/threads-session";
import { MAX_FOLLOWER_PAGES } from "./browser-followers";

const ok = <T>(value: T): BrowserResult<T> => ({ status: "ok", value });
const missing = (detail: string) => webBlocked("missing_data", detail);
/** Only the tuples and URI contracts actually observed from the provider qualify; unknown stories remain visible as ignored. */
export function parseWebNotifications(raw: unknown, account: WebAccount, now: number): ActivityScan | null {
  if (!object(raw)) return null;
  const owner = account.username;
  const feed = webConnection(raw.notifications);
  if (feed === null) return null;
  const items: ReactionCard[] = [], ignored: { actor: string; reason: IgnoreReason }[] = [], seen = new Set<string>();
  for (const edge of feed.edges) {
    const node = object(edge) ? edge.node : null;
    const skip = (reason: IgnoreReason, actor = "") => { ignored.push({ actor, reason }); };
    if (!object(node)) { skip("notification_shape"); continue; }
    if (node.__typename === "XTHNotifFeedBucketHeader") { skip("notification_bucket"); continue; }
    if (node.__typename !== "XTHNotificationFeedRow") { skip("notification_type"); continue; }
    const senders = object(node.sender_users) ? node.sender_users.edges : null;
    if (!Array.isArray(senders) || senders.length !== 1 || !object(senders[0]) || !object(senders[0].node)) {
      skip("ambiguous_actor"); continue;
    }
    const person = senders[0].node, actor = person.username;
    if (typeof actor !== "string" || !WEB_USERNAME.test(actor) || actor === owner ||
      typeof person.id !== "string" || !WEB_ID.test(person.id)) { skip("actor"); continue; }
    if (typeof node.timestamp !== "number" || !Number.isSafeInteger(node.timestamp) ||
      node.timestamp <= 0 || !Number.isSafeInteger(node.timestamp * 1000) || node.timestamp * 1000 > now) {
      skip("time_missing", actor); continue;
    }
    const cardAt = node.timestamp * 1000;
    let kind: ReactionCard["kind"];
    if (node.notif_name === "text_post_app_reply" && node.story_type === 948 && node.native_feed_type === 20) kind = "reply";
    else if (node.notif_name === "text_post_app_like" && node.story_type === 947 && node.native_feed_type === 20) kind = "like";
    else if (node.notif_name === "text_post_app_repost" && node.story_type === 976 && node.native_feed_type === 20) kind = "repost";
    else if (node.notif_name === "text_post_app_user_followed" && node.story_type === 946 && node.native_feed_type === 3) kind = "follow";
    else { skip("notification_type", actor); continue; }
    let destination: URL;
    try { destination = new URL(typeof node.destination === "string" ? node.destination : ""); }
    catch (error) { if (!(error instanceof TypeError)) throw error; skip("notification_shape", actor); continue; }
    if (destination.protocol !== "barcelona:" || destination.username || destination.password) {
      skip("notification_shape", actor); continue;
    }
    let card: ReactionCard;
    if (kind === "follow") {
      if (destination.hostname !== "follower_list") { skip("follow_unverified", actor); continue; }
      card = { kind, actor, cardAt, others: 0 };
    } else {
      const username = destination.searchParams.get("username"), code = destination.searchParams.get("shortcode");
      const composite = /^([1-9]\d{0,18})_([1-9]\d{0,63})$/.exec(destination.searchParams.get("id") ?? "");
      const mediaId = composite?.[1], authorId = composite?.[2];
      if (destination.hostname !== "media" || !username || !WEB_USERNAME.test(username) ||
        !code || !mediaId || !WEB_ID.test(mediaId) || mediaIdFromCode(code) !== mediaId) {
        skip("parent_unavailable", actor); continue;
      }
      const path = `/@${username}/post/${code}`;
      if (kind === "reply") {
        const media = node.ufi_media;
        // sender_users.node.id is an Instagram Graph node ID, not this author's web PK.
        if (username !== actor || !object(media) || media.pk !== mediaId || media.code !== code ||
          !object(media.user) || media.user.username !== actor || media.user.pk !== authorId || !object(media.text_post_app_info) ||
          media.text_post_app_info.is_reply !== true) { skip("reply_shape", actor); continue; }
        card = { kind, actor, cardAt, replyPath: path };
      } else {
        if (username !== owner || authorId !== account.webId) {
          skip(kind === "repost" && username === actor ? "quote" : "foreign_parent", actor); continue;
        }
        card = { kind, actor, cardAt, others: 0, parentPath: path };
      }
    }
    const key = reactionCardKey(card);
    if (seen.has(key)) { skip("duplicate", actor); continue; }
    seen.add(key); items.push(card);
  }
  return { cards: feed.edges.length, items, ignored };
}

export function createWebApiActivity(http: Pick<ReturnType<typeof createThreadsWebHttp>, "read" | "graphql">,
  account: WebAccount, identity: () => Promise<BrowserResult<string>>, now: () => number) {
  async function followers(maxPages: number): Promise<BrowserResult<FollowerScan>> {
    if (!Number.isInteger(maxPages) || maxPages < 1 || maxPages > MAX_FOLLOWER_PAGES) return webBlocked("invalid_input", "followers_pages");
    const verified = await identity();
    if (verified.status === "blocked") return verified;
    const rows = new Map<string, WebPerson>(), conflicts = new Set<string>(), cursors = new Set<string>();
    let pages = 0, complete = false, malformed = 0, after: string | null = null;
    while (pages < maxPages) {
      const found = await http.graphql(WEB_OPERATIONS.followers, {
        userID: account.webId, first: 20, after, ...followerVariables(),
      });
      if (found.status !== "ok") return webFailure(found, "followers");
      const user = object(found.value) ? found.value.user : null;
      if (!object(user) || user.id !== account.webId) return webBlocked("identity_mismatch", "web_followers_owner");
      const feed = webConnection(user.followers);
      if (feed === null) return missing("web_followers_shape");
      pages++;
      for (const edge of feed.edges) {
        const person = object(edge) ? webPerson(edge.node) : null;
        if (person === null) { malformed++; continue; }
        if (person.id === account.webId || person.username === account.username) continue;
        const previous = rows.get(person.id);
        if (previous !== undefined && JSON.stringify(previous) !== JSON.stringify(person)) conflicts.add(person.id);
        rows.set(person.id, person);
      }
      if (!feed.more) { complete = true; break; }
      if (feed.after === null || cursors.has(feed.after)) return missing("web_followers_pagination");
      cursors.add(feed.after); after = feed.after;
    }
    const names = new Map<string, number>();
    for (const row of rows.values()) names.set(row.username, (names.get(row.username) ?? 0) + 1);
    const members = [...rows.values()].filter(row => !conflicts.has(row.id) && names.get(row.username) === 1);
    malformed += rows.size - members.length;
    return ok({ ownerId: account.webId, ownerUsername: account.username, members, pages, complete, malformed });
  }
  async function activity(limit: number): Promise<BrowserResult<ActivityScan>> {
    if (!Number.isInteger(limit) || limit < 1 || limit > 50) return webBlocked("invalid_input", "activity_limit");
    const verified = await identity();
    if (verified.status === "blocked") return verified;
    const items: ReactionCard[] = [], ignored: ActivityScan["ignored"][number][] = [], seen = new Set<string>(), cursors = new Set<string>();
    let cards = 0, after: string | null = null;
    for (let page = 0; page < 3; page++) {
      const found = await http.graphql(WEB_OPERATIONS.activity, { ...activityVariables(), after });
      if (found.status !== "ok") return webFailure(found, "activity");
      const scan = parseWebNotifications(found.value, account, now());
      const feed = object(found.value) ? webConnection(found.value.notifications) : null;
      if (scan === null || feed === null) return missing("web_activity_shape");
      cards += scan.cards; ignored.push(...scan.ignored);
      for (const card of scan.items) {
        const key = reactionCardKey(card);
        if (seen.has(key)) ignored.push({ actor: card.actor, reason: "duplicate" });
        else { seen.add(key); items.push(card); }
      }
      if (!feed.more || items.length >= limit) return ok({ cards, items: items.slice(0, limit), ignored });
      if (feed.after === null || cursors.has(feed.after)) return missing("web_activity_pagination");
      cursors.add(feed.after); after = feed.after;
    }
    return ok({ cards, items: items.slice(0, limit), ignored });
  }
  return { followers, activity };
}
