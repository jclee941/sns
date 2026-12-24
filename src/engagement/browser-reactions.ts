/// <reference lib="dom" />
/// <reference lib="dom.iterable" />
import type { BrowserCandidate } from "./browser-dom";

const ORIGIN = "https://www.threads.com";
const USER = /^[a-z0-9._]{1,30}$/;
const NUMERIC_ID = /^[1-9]\d{0,63}$/;
const PERMALINK = /^https:\/\/www\.threads\.com\/@([a-z0-9._]{1,30})\/post\/[\w-]+$/;
const POST_PATH = /^\/@([\w.]+)\/post\/[\w-]+$/;
/** The label of the provider data every reaction proof was read from. */
export const REACTION_SOURCE = "threads-activity-card";
export const WEB_REACTION_SOURCE = "threads-web-api-notification";

type Observed = {
  readonly source: typeof REACTION_SOURCE | typeof WEB_REACTION_SOURCE;
  /** Lowercase username of the actor named on the activity card. */
  readonly actor: string;
  /** Provider time printed on the activity card. */
  readonly cardAt: number;
  /** Local time at which the proof was collected. */
  readonly observedAt: number;
};
/** Immutable evidence that `actor` liked/reposted an owner-authored post or reply, or follows the owner.
 * A like/repost carries the separately read parent; a follow carries the actor's own profile relation (`followed_by`). */
export type ReactionProof = Observed & (
  | { readonly kind: "like" | "repost"; readonly parentId: string; readonly parentPermalink: string }
  | { readonly kind: "follow"; readonly followedBy: true }
);
type Unobserved<T> = T extends unknown ? Omit<T, "observedAt"> : never;
export type ReactionEvidence = Unobserved<ReactionProof>;

/** A classified activity card. Replies reuse the canonical commenter proof; the others carry what the card itself exposes. */
export type ReactionCard =
  | { readonly kind: "reply"; readonly actor: string; readonly replyPath: string; readonly cardAt: number }
  | { readonly kind: "like" | "repost"; readonly actor: string; readonly parentPath: string; readonly cardAt: number; readonly others: number }
  | { readonly kind: "follow"; readonly actor: string; readonly cardAt: number; readonly others: number };
export type IgnoreReason = "actor" | "ambiguous_actor" | "time_missing" | "badge_missing" | "badge_unrecognized" | "reply_shape" |
  "parent_unavailable" | "foreign_parent" | "quote" | "follow_unverified" | "duplicate" |
  "notification_bucket" | "notification_type" | "notification_shape";
export type ActivityScan = {
  readonly cards: number;
  readonly items: readonly ReactionCard[];
  readonly ignored: readonly { readonly actor: string; readonly reason: IgnoreReason }[];
};
export type RawActivityCard = {
  readonly actor: string;
  readonly at: number | null;
  readonly posts: readonly string[];
  readonly profiles: readonly string[];
  readonly badge: string | null;
  readonly lines: readonly string[];
};
export type RawActivity = { readonly owner: string | null; readonly cards: readonly RawActivityCard[] };
export type FollowReading = { readonly owner: string | null; readonly path: string; readonly facts: readonly boolean[] };
export type ReactionRejection = { readonly status: "rejected"; readonly reason: string };

// Observed activity-badge fingerprints (first path commands of the card's leading icon; its aria-label/title are empty).
// Each was seen on live cards of both authenticated owners. Anything else, including a missing badge, never qualifies.
const BADGES: readonly { readonly kind: "like" | "follow" | "reply" | "repost"; readonly prefix: string }[] = [
  { kind: "like", prefix: "M5 8.33956C5 6.84296 6.07645" },
  { kind: "follow", prefix: "M5.81283 13C5.55932 13 5.35968" },
  { kind: "reply", prefix: "M8.62523 12.5C8.5337 12.5 8.44836" },
  { kind: "repost", prefix: "M9.60636 4.15993C9.39068 3.94669" },
];
// Exact English follow labels observed on live cards; unobserved localizations stay unqualified.
const FOLLOW_LABELS: readonly string[] = ["Followed you", "Followed from your post"];

const timestamp = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value > 0;

/** Strict structural parse for journal persistence and run-level admission. */
export function parseReactionProof(value: unknown): ReactionProof | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const size = Object.keys(value).length;
  const { source, kind, actor, cardAt, observedAt, parentId, parentPermalink, followedBy } = Object.fromEntries(Object.entries(value));
  if ((source !== REACTION_SOURCE && source !== WEB_REACTION_SOURCE) || typeof actor !== "string" || !USER.test(actor) || !timestamp(cardAt) || !timestamp(observedAt) ||
    cardAt > observedAt) return null;
  const base: Observed = { source, actor, cardAt, observedAt };
  if (kind === "follow") return size === 6 && followedBy === true ? { ...base, kind, followedBy } : null;
  if ((kind === "like" || kind === "repost") && size === 7 && typeof parentId === "string" && NUMERIC_ID.test(parentId) &&
    typeof parentPermalink === "string") {
    const author = PERMALINK.exec(parentPermalink)?.[1];
    return author !== undefined && author !== actor ? { ...base, kind, parentId, parentPermalink } : null;
  }
  return null;
}

/** The same actor reacting the same way again: a follow is one relation, a like/repost is one per parent post. */
export function sameReaction(a: ReactionProof | undefined, b: ReactionProof | undefined): boolean {
  if (a === undefined || b === undefined || a.kind !== b.kind || a.actor !== b.actor) return false;
  return a.kind === "follow" || (b.kind !== "follow" && a.parentId === b.parentId);
}
/** Cheap pre-verification identity of an observed event; it matches `reactionProofKey` for the proof it earns. */
export function reactionCardKey(card: ReactionCard): string {
  switch (card.kind) {
    case "reply": return `reply:${card.replyPath}`;
    case "like": case "repost": return `${card.kind}:${card.actor}:${card.parentPath}`;
    case "follow": return `follow:${card.actor}`;
    default: { const impossible: never = card; throw new TypeError(`Unexpected card: ${typeof impossible}`); }
  }
}
export function reactionProofKey(proof: ReactionProof): string {
  return proof.kind === "follow" ? `follow:${proof.actor}` : `${proof.kind}:${proof.actor}:${new URL(proof.parentPermalink).pathname}`;
}

// Runs inside the owned page: raw facts per activity card; every trust decision is made by `classifyActivity`.
export function readActivityCards(input: { readonly owner: string }): RawActivity {
  const profiles = [...document.querySelectorAll('a:has(svg[aria-label="Profile"]),a:has(svg[aria-label="프로필"])')];
  const owners = [...new Set(profiles.map(a => /^\/@([\w.]+)\/?$/.exec(a.getAttribute("href") ?? "")?.[1]?.toLowerCase()))];
  const links = [...document.querySelectorAll<HTMLAnchorElement>('a[href^="/@"]')].flatMap(a => {
    const name = /^\/@([\w.]+)\/?$/.exec(a.getAttribute("href") ?? "")?.[1]?.toLowerCase();
    return name && name !== input.owner && a.textContent?.trim().toLowerCase() === name ? [{ a, name }] : [];
  });
  const cards: RawActivityCard[] = [];
  for (const link of links) {
    let card: Element | null = null;
    for (let root = link.a.parentElement; root; root = root.parentElement) {
      const times = root.querySelectorAll("time").length;
      if (new Set(links.filter(other => root.contains(other.a)).map(other => other.name)).size > 1 || times > 1) break;
      if (times === 1) card = root;
    }
    if (!card) continue;
    const hrefs = [...card.querySelectorAll("a")].map(a => a.getAttribute("href") ?? "");
    const at = Date.parse(card.querySelector("time")?.getAttribute("datetime") ?? "");
    const text = card instanceof HTMLElement ? card.innerText : card.textContent ?? "";
    cards.push({
      actor: link.name,
      at: Number.isFinite(at) ? at : null,
      posts: [...new Set(hrefs.filter(h => /^\/@[\w.]+\/post\/[\w-]+$/.test(h)))],
      profiles: [...new Set(hrefs.flatMap(h => /^\/@([\w.]+)\/?$/.exec(h)?.[1]?.toLowerCase() ?? []))],
      badge: card.querySelector("svg path")?.getAttribute("d")?.slice(0, 48) ?? null,
      lines: text.split("\n").map(line => line.trim()).filter(Boolean).slice(0, 12),
    });
  }
  return { owner: owners.length === 1 ? owners[0] ?? null : null, cards };
}

/** Turns raw cards into typed events. Order is preserved (newest first); a repeated event keeps its first card. */
export function classifyActivity(owner: string, raw: readonly RawActivityCard[]): ActivityScan {
  const items: ReactionCard[] = [], ignored: { actor: string; reason: IgnoreReason }[] = [], seen = new Set<string>();
  const first = (path: string) => path.split("/")[1]?.toLowerCase();
  for (const card of raw) {
    const { actor } = card;
    const skip = (reason: IgnoreReason) => { ignored.push({ actor, reason }); };
    if (!USER.test(actor) || actor === owner) { skip("actor"); continue; }
    if (card.profiles.some(profile => profile !== actor)) { skip("ambiguous_actor"); continue; }
    if (card.at === null || !timestamp(card.at)) { skip("time_missing"); continue; }
    if (card.badge === null) { skip("badge_missing"); continue; }
    const badge = card.badge, kind = BADGES.find(entry => badge.startsWith(entry.prefix))?.kind;
    if (kind === undefined) { skip("badge_unrecognized"); continue; }
    const others = Number(card.lines.map(line => /^and (\d+) others?$/i.exec(line)?.[1]).find(count => count !== undefined) ?? 0);
    const path = card.posts[0];
    let item: ReactionCard | null = null;
    switch (kind) {
      case "reply":
        if (card.posts.length === 1 && path !== undefined && first(path) === `@${actor}`) item = { kind, actor, replyPath: path, cardAt: card.at };
        else { skip("reply_shape"); continue; }
        break;
      case "like": case "repost":
        if (card.posts.length !== 1 || path === undefined) { skip("parent_unavailable"); continue; }
        if (first(path) === `@${owner}`) item = { kind, actor, parentPath: path, cardAt: card.at, others };
        else { skip(kind === "repost" && first(path) === `@${actor}` ? "quote" : "foreign_parent"); continue; }
        break;
      case "follow":
        if (card.posts.length === 0 && card.lines.some(line => FOLLOW_LABELS.includes(line))) item = { kind, actor, cardAt: card.at, others };
        else { skip("follow_unverified"); continue; }
        break;
      default: { const impossible: never = kind; throw new TypeError(`Unexpected badge: ${typeof impossible}`); }
    }
    const key = reactionCardKey(item);
    if (seen.has(key)) { skip("duplicate"); continue; }
    seen.add(key);
    items.push(item);
  }
  return { cards: raw.length, items, ignored };
}

// Runs inside the owned page: the actor's profile relation to the viewer, read only from objects naming that actor.
export function readFollowFact(input: { readonly actor: string }): FollowReading {
  const record = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
  const profiles = [...document.querySelectorAll('a:has(svg[aria-label="Profile"]),a:has(svg[aria-label="프로필"])')];
  const owners = [...new Set(profiles.map(a => /^\/@([\w.]+)\/?$/.exec(a.getAttribute("href") ?? "")?.[1]?.toLowerCase()))];
  const facts: boolean[] = [];
  const visit = (value: unknown): void => {
    if (Array.isArray(value)) { value.forEach(visit); return; }
    if (!record(value)) return;
    const name = value["username"], relation = value["friendship_status"];
    if (typeof name === "string" && name.toLowerCase() === input.actor && record(relation) && typeof relation["followed_by"] === "boolean") {
      facts.push(relation["followed_by"]);
    }
    Object.values(value).filter(v => typeof v === "object" && v !== null).forEach(visit);
  };
  for (const script of document.querySelectorAll('script[type="application/json"]')) {
    if (!script.textContent?.toLowerCase().includes(input.actor)) continue;
    try { visit(JSON.parse(script.textContent)); } catch (error) { if (!(error instanceof SyntaxError)) throw error; }
  }
  return { owner: owners.length === 1 ? owners[0] ?? null : null, path: location.pathname.replace(/\/$/, "").toLowerCase(), facts };
}

/** A follow is proven by the actor's own profile reporting that it follows the viewer, not by the card label alone. */
export function followEvidence(owner: string, card: Extract<ReactionCard, { readonly kind: "follow" }>, reading: FollowReading):
  ReactionEvidence | ReactionRejection {
  const reject = (reason: string): ReactionRejection => ({ status: "rejected", reason });
  if (reading.owner !== owner) return reject("identity_mismatch");
  const [fact] = reading.facts;
  if (reading.path !== `/@${card.actor}`) return reject("profile_association");
  if (fact === undefined) return reject("follower_unavailable");
  if (reading.facts.some(other => other !== fact)) return reject("follower_conflict");
  return fact ? { source: REACTION_SOURCE, kind: "follow", actor: card.actor, cardAt: card.cardAt, followedBy: true } : reject("not_a_follower");
}

/** A like/repost is proven against the separately read owner-authored post or reply the card links to. */
export function parentEvidence(owner: string, card: Extract<ReactionCard, { readonly kind: "like" | "repost" }>, parent: BrowserCandidate):
  ReactionEvidence | ReactionRejection {
  const permalink = `${ORIGIN}${card.parentPath}`;
  if (!POST_PATH.test(card.parentPath) || card.parentPath.split("/")[1]?.toLowerCase() !== `@${owner}` || parent.username !== owner ||
    parent.permalink !== permalink || !NUMERIC_ID.test(parent.id) || !parent.evidence || parent.evidence.publishedAt > card.cardAt) {
    return { status: "rejected", reason: "parent_mismatch" };
  }
  return { source: REACTION_SOURCE, kind: card.kind, actor: card.actor, cardAt: card.cardAt, parentId: parent.id, parentPermalink: permalink };
}
