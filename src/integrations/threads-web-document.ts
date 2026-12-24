import { isRecord as object } from "../config/record";
import type { WebAccount } from "./threads-session";

export type WebFollowerRelation = {
  readonly followedBy: boolean;
  readonly following: boolean;
  readonly outgoingRequest: boolean;
};
export type WebPostCandidate = {
  readonly id: string;
  readonly username: string;
  readonly webActorId?: string;
  readonly text: string;
  readonly permalink: string;
  readonly evidence: {
    readonly publishedAt: number;
    readonly textOnly: boolean;
    readonly mediaType?: 1 | 2 | 8 | 19;
    readonly quoted: boolean;
    readonly canReply: boolean;
    readonly replied: boolean;
    readonly reposted: boolean;
    readonly following?: boolean;
    readonly liked?: boolean;
  };
};
export type WebPerson = {
  readonly id: string;
  readonly username: string;
  readonly relation: WebFollowerRelation | null;
  readonly bio?: string;
  readonly followers?: number;
  readonly following?: number;
};
export type WebPost = {
  readonly candidate: WebPostCandidate;
  readonly mediaId: string;
  readonly providerId: string | null;
  readonly user: WebPerson;
  readonly isReply: boolean;
  readonly replyToUsername: string | null;
  readonly replyLevel: number | null;
  /** Observed original single-image URL, not proof of which local asset was dispatched. */
  readonly photo?: { readonly imageUrl: string };
};
export type WebDocument = {
  readonly viewer: WebAccount | null;
  readonly people: readonly WebPerson[];
  readonly posts: readonly WebPost[];
};

const ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
const identifier = (value: unknown): value is string => typeof value === "string" && /^[1-9]\d{0,63}$/.test(value);
const username = (value: unknown): value is string => typeof value === "string" && /^[a-z0-9._]{1,30}$/.test(value);

/** The inverse of shipped BarcelonaTappableElementLinkUtils.getInstagramShortcodeFromMediaID.
 * A shortcode encodes a media PK, NEVER a journal FBID. Canonical reads still bind the returned code and PK. */
export function mediaIdFromCode(code: string): string | null {
  if (!/^[A-Za-z0-9_-]{1,11}$/.test(code)) return null;
  let value = 0n;
  for (const character of code) value = value * 64n + BigInt(ALPHABET.indexOf(character));
  const id = value.toString();
  if (!/^[1-9]\d{0,18}$/.test(id)) return null;
  let rest = value, encoded = "";
  while (rest > 0n) { encoded = ALPHABET[Number(rest % 64n)] + encoded; rest /= 64n; }
  return encoded === code ? id : null;
}

export function postReference(permalink: string): { readonly username: string; readonly code: string; readonly mediaId: string } | null {
  const match = /^https:\/\/www\.threads\.com\/@([a-z0-9._]{1,30})\/post\/([A-Za-z0-9_-]{1,11})$/.exec(permalink);
  if (!match?.[1] || !match[2]) return null;
  const mediaId = mediaIdFromCode(match[2]);
  return mediaId === null ? null : { username: match[1], code: match[2], mediaId };
}

export function webPerson(value: unknown): WebPerson | null {
  if (!object(value) || !identifier(value.pk) || !username(value.username)) return null;
  const relation = value.friendship_status;
  return { id: value.pk, username: value.username,
    relation: object(relation) && typeof relation.followed_by === "boolean" &&
      typeof relation.following === "boolean" && typeof relation.outgoing_request === "boolean"
      ? { followedBy: relation.followed_by, following: relation.following, outgoingRequest: relation.outgoing_request } : null };
}

export function webPost(value: unknown): WebPost | null {
  if (!object(value) || !identifier(value.fbid) || !identifier(value.pk) ||
    typeof value.code !== "string" || !/^[\w-]+$/.test(value.code) || !object(value.text_post_app_info)) return null;
  const user = webPerson(value.user), info = value.text_post_app_info, share = info.share_info;
  if (user === null || !object(share) || share.reposted_post !== null || info.is_post_unavailable === true ||
    typeof info.is_reply !== "boolean" || typeof info.can_reply !== "boolean" ||
    typeof info.has_viewer_replied !== "boolean" || typeof share.is_reposted_by_viewer !== "boolean" ||
    typeof value.has_liked !== "boolean" || typeof value.taken_at !== "number" ||
    !Number.isSafeInteger(value.taken_at) || value.taken_at <= 0 || !Number.isSafeInteger(value.taken_at * 1000)) return null;
  const replyAuthor = info.reply_to_author;
  if (info.is_reply ? !object(replyAuthor) || !username(replyAuthor.username) : replyAuthor !== null) return null;
  const media = value.media_type;
  if (media !== 1 && media !== 2 && media !== 8 && media !== 19) return null;
  const text = object(value.caption) && typeof value.caption.text === "string" ? value.caption.text :
    value.caption === null && media !== 19 && object(info.text_fragments) &&
      Array.isArray(info.text_fragments.fragments) && info.text_fragments.fragments.length === 0 ? "" : null;
  if (text === null) return null;
  let imageUrl: string | undefined;
  if (media === 1 && value.carousel_media === null && value.video_versions == null &&
    info.is_reply === false && info.reply_to_author === null && share.reposted_post === null &&
    share.quoted_post === null && share.quoted_attachment_post === null && object(value.image_versions2) &&
    Array.isArray(value.image_versions2.candidates)) {
    const image = value.image_versions2.candidates.find(item => {
      if (!object(item) || typeof item.url !== "string" || item.url.length > 4096 || typeof item.width !== "number" ||
        typeof item.height !== "number" || !Number.isSafeInteger(item.width) || !Number.isSafeInteger(item.height) ||
        item.width <= 0 || item.height <= 0 || item.width > 8192 || item.height > 8192 ||
        item.width * item.height > 16_000_000) return false;
      try {
        const url = new URL(item.url);
        return url.protocol === "https:" && !url.username && !url.password && !url.port && !url.hash;
      }
      catch (error) { if (!(error instanceof TypeError)) throw error; return false; }
    });
    if (object(image) && typeof image.url === "string") imageUrl = image.url;
  }
  return { mediaId: value.pk, providerId: typeof value.id === "string" ? value.id : null, user, isReply: info.is_reply,
    ...(imageUrl === undefined ? {} : { photo: { imageUrl } }),
    replyToUsername: object(info.reply_to_author) && username(info.reply_to_author.username) ? info.reply_to_author.username : null,
    replyLevel: typeof info.reply_level === "number" && Number.isSafeInteger(info.reply_level) && info.reply_level >= 0
      ? info.reply_level : null, candidate: {
    id: value.fbid, username: user.username, webActorId: user.id, text,
    permalink: `https://www.threads.com/@${user.username}/post/${value.code}`,
    evidence: { publishedAt: value.taken_at * 1000, mediaType: media,
      textOnly: media === 19 && value.carousel_media === null,
      quoted: share.quoted_post !== null || share.quoted_attachment_post !== null,
      canReply: info.can_reply, replied: info.has_viewer_replied, reposted: share.is_reposted_by_viewer,
      liked: value.has_liked, ...(user.relation ? { following: user.relation.following } : {}) },
  } };
}

/** Parse inert SSR JSON only. No scripts are evaluated, no request/authentication modules or tokens are inspected. */
export function parseWebDocument(html: string): WebDocument {
  const viewers = new Map<string, WebAccount>(), people = new Map<string, WebPerson>(), posts = new Map<string, WebPost>();
  const conflicts = new Set<string>();
  const visit = (value: unknown, depth: number): void => {
    if (depth > 80 || value === null || typeof value !== "object") return;
    if (Array.isArray(value)) {
      if (value[0] === "BarcelonaSharedData" && object(value[2]) && object(value[2].viewer)) {
        const viewer = value[2].viewer;
        if (identifier(viewer.id) && username(viewer.username)) {
          viewers.set(`${viewer.id}:${viewer.username}`, { webId: viewer.id, username: viewer.username });
        }
      }
      for (const item of value) visit(item, depth + 1);
      return;
    }
    if (!object(value)) return;
    const person = webPerson(value), post = webPost(value);
    if (person) people.set(`${person.id}:${person.username}`, person);
    if (post) {
      if (conflicts.has(post.candidate.id)) return;
      const prior = posts.get(post.candidate.id);
      if (prior === undefined || JSON.stringify(prior) === JSON.stringify(post)) posts.set(post.candidate.id, post);
      else { posts.delete(post.candidate.id); conflicts.add(post.candidate.id); }
    }
    for (const item of Object.values(value)) visit(item, depth + 1);
  };
  for (const script of html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)) {
    const attributes = script[1], body = script[2];
    if (attributes === undefined || body === undefined || !/\btype=["']application\/json["']/i.test(attributes)) continue;
    try { visit(JSON.parse(body), 0); }
    catch (error) { if (!(error instanceof SyntaxError)) throw error; }
  }
  return { viewer: viewers.size === 1 ? [...viewers.values()][0] ?? null : null,
    people: [...people.values()], posts: [...posts.values()] };
}

/** Only full provider posts qualify. The opaque Relay ID and journal FBID are retained separately from media PK. */
export function canonicalWebPost(raw: unknown): WebPost | null {
  const post = webPost(raw);
  if (post === null || post.providerId === null || post.providerId === "" ||
    postReference(post.candidate.permalink)?.mediaId !== post.mediaId) return null;
  return post;
}

type WebConnection = { readonly edges: readonly unknown[]; readonly more: boolean; readonly after: string | null };
export function webConnection(value: unknown): WebConnection | null {
  if (!object(value) || !Array.isArray(value.edges) || !object(value.page_info) ||
    typeof value.page_info.has_next_page !== "boolean") return null;
  const more = value.page_info.has_next_page, end = value.page_info.end_cursor;
  if (more && (typeof end !== "string" || !end)) return null;
  if (end !== null && typeof end !== "string") return null;
  return { edges: value.edges, more, after: typeof end === "string" ? end : null };
}
