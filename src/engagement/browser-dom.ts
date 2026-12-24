/// <reference lib="dom" />
/// <reference lib="dom.iterable" />
import type { PostImageContext } from "../content/post-images";
export type BrowserCandidate = {
  readonly id: string;
  readonly username: string;
  /** Canonically observed author PK in the Threads web namespace, never a Graph ID or post ID. */
  readonly webActorId?: string;
  readonly text: string;
  readonly permalink: string;
  readonly imageContext?: PostImageContext;
  readonly evidence?: {
    readonly publishedAt: number;
    readonly textOnly: boolean;
    /** Provider media_type, present only for the known values: 1 photo, 2 video, 8 carousel, 19 text. */
    readonly mediaType?: 1 | 2 | 8 | 19;
    readonly quoted: boolean;
    readonly canReply: boolean;
    readonly replied: boolean;
    readonly reposted: boolean;
    readonly following?: boolean;
    readonly liked?: boolean;
  };
};
export type Inspection = {
  readonly owner: string | null;
  readonly links: readonly string[];
  readonly authors: readonly string[];
  readonly candidate: BrowserCandidate | null;
  readonly original: boolean | null;
  readonly state: "ready" | "already" | "missing";
  readonly clicked: boolean;
  /** Bounded read-only metadata of the exact action controls found in this one inspection; null when no action was requested. */
  readonly control: ControlObservation | null;
};
export type ControlObservation = {
  readonly action: "follow" | "like" | "repost";
  readonly count: number;
  readonly disabled: number;
  /** At most four labels, each clipped; they already matched the fixed control vocabulary. */
  readonly labels: readonly string[];
  /** performance.now() in the page, rounded to ms, taken during this inspection. */
  readonly at: number;
  readonly documentState: string;
};
export type InspectInput = {
  readonly owner: string;
  readonly permalink: string;
  readonly action: "follow" | "like" | "repost" | null;
  readonly dispatch: boolean;
  readonly candidateId: string;
  /** Read-only owner-reaction proof may include the owner's own replies. Action targets remain original-only. */
  readonly includeOwnReplies?: boolean;
};

// Runs inside the owned page. Returned metadata is scoped to the exact post or notification.
export function inspect(input: InspectInput): Inspection {
  const record = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
  const profiles = [...document.querySelectorAll('a:has(svg[aria-label="Profile"]),a:has(svg[aria-label="프로필"])')];
  const owners = [...new Set(profiles.map(a => /^\/@([\w.]+)\/?$/.exec(a.getAttribute("href") ?? "")?.[1]?.toLowerCase()))];
  const owner = owners.length === 1 ? owners[0] ?? null : null;
  const anchors = [...document.querySelectorAll<HTMLAnchorElement>('a[href^="/@"]')];
  const dated = [...anchors].sort((a, b) => (Date.parse(b.querySelector("time")?.getAttribute("datetime") ?? "") || 0) -
    (Date.parse(a.querySelector("time")?.getAttribute("datetime") ?? "") || 0));
  const links = [...new Set(dated.map(a => a.getAttribute("href") ?? "").filter(h => /^\/@[\w.]+\/post\/[\w-]+$/.test(h)))];
  const authorLinks = anchors.flatMap(a => {
    const name = /^\/@([\w.]+)\/?$/.exec(a.getAttribute("href") ?? "")?.[1]?.toLowerCase();
    return name && name !== input.owner && a.textContent?.trim().toLowerCase() === name ? [{ a, name }] : [];
  });
  const authors = new Set<string>();
  if (location.pathname === "/activity") for (const author of authorLinks) {
    for (let root = author.a.parentElement; root; root = root.parentElement) {
      const localAuthors = new Set(authorLinks.filter(other => root.contains(other.a)).map(other => other.name));
      const times = root.querySelectorAll("time");
      if (localAuthors.size > 1 || times.length > 1) break;
      if (times.length !== 1) continue;
      const postLinks = [...root.querySelectorAll('a[href*="/post/"]')];
      const ownPost = postLinks.some(a => a.getAttribute("href")?.startsWith(`/@${input.owner}/post/`));
      const followed = postLinks.length === 0 &&
        /started following you|followed you|회원님을\s*팔로우(?:하기)?\s*시작/i.test(root.textContent ?? "");
      if (ownPost || followed) { authors.add(author.name); break; }
    }
  }
  const target = /^https:\/\/www\.threads\.com\/@([\w.]+)\/post\/([\w-]+)$/.exec(input.permalink);
  const username = target?.[1]?.toLowerCase(), code = target?.[2];
  const matches: BrowserCandidate[] = [];
  let original: boolean | null = null;
  function visit(value: unknown): void {
    if (Array.isArray(value)) { value.forEach(visit); return; }
    if (!record(value)) return;
    if (code && username && value["code"] === code && record(value["user"]) && value["user"]["username"] === username) {
      const info = value["text_post_app_info"], caption = value["caption"], id = value["fbid"];
      const share = record(info) ? info["share_info"] : null;
      original = record(info) && info["reply_to_author"] === null && record(share) && share["reposted_post"] === null;
      const ownReply = input.includeOwnReplies === true && input.action === null && !input.dispatch &&
        username === input.owner && record(info) &&
        info["is_reply"] === true && record(info["reply_to_author"]) &&
        typeof info["reply_to_author"]["username"] === "string" && record(share) && share["reposted_post"] === null;
      if (typeof id === "string" && /^[1-9]\d{0,63}$/.test(id) && record(caption) && typeof caption["text"] === "string" &&
        (original || ownReply)) {
        const takenAt = value["taken_at"], friendship = value["user"]["friendship_status"], rawMedia = value["media_type"];
        const mediaType: 1 | 2 | 8 | 19 | undefined = rawMedia === 1 || rawMedia === 2 || rawMedia === 8 || rawMedia === 19 ? rawMedia : undefined;
        const evidence = typeof takenAt === "number" && Number.isSafeInteger(takenAt) && takenAt > 0 &&
          record(info) && record(share) && typeof info["can_reply"] === "boolean" &&
          typeof info["has_viewer_replied"] === "boolean" && typeof share["is_reposted_by_viewer"] === "boolean"
          ? { publishedAt: takenAt * 1000, textOnly: value["media_type"] === 19 && value["carousel_media"] === null,
              ...(mediaType !== undefined ? { mediaType } : {}),
              quoted: share["quoted_post"] !== null || share["quoted_attachment_post"] !== null,
              canReply: info["can_reply"], replied: info["has_viewer_replied"], reposted: share["is_reposted_by_viewer"],
              ...(typeof value["has_liked"] === "boolean" ? { liked: value["has_liked"] } : {}),
              ...(record(friendship) && typeof friendship["following"] === "boolean" ? { following: friendship["following"] } : {}) }
          : undefined;
        const webActorId = value["user"]["pk"];
        matches.push({ id, username, text: caption["text"], permalink: input.permalink,
          ...(typeof webActorId === "string" && /^[1-9]\d{0,63}$/.test(webActorId) ? { webActorId } : {}),
          ...(evidence ? { evidence } : {}) });
      }
    }
    Object.values(value).filter(v => typeof v === "object" && v !== null).forEach(visit);
  }
  if (code) for (const script of document.querySelectorAll('script[type="application/json"]')) {
    if (!script.textContent?.includes(code)) continue;
    try { const value: unknown = JSON.parse(script.textContent); visit(value); }
    catch (error) { if (!(error instanceof SyntaxError)) throw error; }
  }
  const candidate = new Set(matches.map(c => c.id)).size === 1 &&
    new Set(matches.flatMap(c => c.webActorId === undefined ? [] : [c.webActorId])).size <= 1 ? matches[0] ?? null : null;
  const path = target ? `/@${target[1]}/post/${code}` : "";
  const visible = (el: Element): el is HTMLElement => el instanceof HTMLElement && el.getClientRects().length > 0;
  const controls = (root: Element) => [...root.querySelectorAll<HTMLElement>('button,[role="button"]')].filter(visible);
  const label = (el: Element) => el.getAttribute("aria-label") ?? el.querySelector("svg[aria-label]")?.getAttribute("aria-label") ??
    el.querySelector("svg[title]")?.getAttribute("title") ?? el.textContent?.trim() ?? "";
  let buttons: HTMLElement[] = [];
  if (input.action !== null && location.pathname.replace(/\/$/, "") === path) {
    for (const anchor of anchors.filter(a => a.getAttribute("href") === path && a.querySelector("time"))) {
      for (let root = anchor.parentElement; root; root = root.parentElement) {
        if (input.action === "follow" && root.getAttribute("role") === "region") break;
        const postLinks = [...root.querySelectorAll('a[href*="/post/"]')].map(a => a.getAttribute("href") ?? "");
        if (postLinks.some(h => !h.startsWith(`${path}/`) && h !== path)) break;
        const pattern = input.action === "follow" ? /^(Follow|Following|Requested|팔로우|팔로잉|요청됨)$/ :
          input.action === "repost" ? /^(Repost|Remove repost|리포스트|리포스트 취소)(\d.*)?$/ :
          /^(Like|Unlike|좋아요|좋아요 취소)(\d.*)?$/;
        const local = controls(root).filter(b => pattern.test(label(b)));
        if (local.length) {
          buttons = input.action === "follow" ? local.filter(b => !local.some(child => child !== b && b.contains(child))) : local;
          break;
        }
      }
      if (buttons.length) break;
    }
  }
  const button = buttons.length === 1 ? buttons[0] : undefined;
  const already = button && (/^(Following|Requested|팔로잉|요청됨|Unlike|좋아요 취소|Remove repost|리포스트 취소)/.test(label(button)) ||
    (input.action === "repost" && candidate?.evidence?.reposted === true));
  const following = input.action === "follow" && location.pathname.replace(/\/$/, "") === path && candidate?.evidence?.following === true;
  const state = following ? "already" : !button || button.getAttribute("aria-disabled") === "true" || button.hasAttribute("disabled")
    ? "missing" : already || button.getAttribute("aria-pressed") === "true" ? "already" : "ready";
  let clicked = false;
  if (input.action === "repost" && owner === input.owner && candidate?.id === input.candidateId && button) {
    button.setAttribute("data-sns-repost", input.candidateId);
  }
  if (input.dispatch && owner === input.owner && candidate?.id === input.candidateId && state === "ready" && button) {
    button.click();
    clicked = true;
  }
  const control: ControlObservation | null = input.action === null ? null : {
    action: input.action, count: buttons.length,
    disabled: buttons.filter(b => b.getAttribute("aria-disabled") === "true" || b.hasAttribute("disabled")).length,
    labels: buttons.slice(0, 4).map(b => label(b).replace(/\s+/g, " ").slice(0, 32)),
    at: Math.round(performance.now()), documentState: document.readyState,
  };
  return { owner, links, authors: [...authors], candidate, original, state, clicked, control };
}
