/// <reference lib="dom" />
/// <reference lib="dom.iterable" />
import type { BrowserCandidate } from "./browser-dom";

const ORIGIN = "https://www.threads.com";
const POST_PATH = /^\/@([\w.]+)\/post\/([\w-]+)$/;
const NUMERIC_ID = /^[1-9]\d{0,63}$/;
const USER = /^[a-z0-9._]{1,30}$/;
const PERMALINK = /^https:\/\/www\.threads\.com\/@([a-z0-9._]{1,30})\/post\/[\w-]+$/;

/** Canonical evidence that `commenter` replied to the owner's own original post. */
export type CommenterProof = {
  readonly commenter: string;
  /** Canonically observed commenter PK in the Threads web namespace. */
  readonly commenterWebId?: string;
  readonly parentId: string;
  readonly parentPermalink: string;
  readonly replyId: string;
  readonly replyPermalink: string;
  /** Provider publication time of the reply. */
  readonly repliedAt: number;
  /** Local time at which the proof was collected. */
  readonly observedAt: number;
};
export type CommenterEvidence = Omit<CommenterProof, "observedAt">;
/** A canonical incoming comment: proof fields and the comment's own body side by side, so the body never enters a persisted proof. */
export type IncomingComment = {
  readonly evidence: CommenterEvidence;
  readonly body: string;
  /** Text of the canonically verified direct owner parent. Absent means unknown; "" means verified captionless. Never persisted. */
  readonly parentText?: string;
  /** Provider-proven ancestry depth from this read; absent depth never authorizes an automatic reply. */
  readonly replyLevel?: number;
};
/** The same canonical read plus whether the viewer may reply to it and has not replied yet. */
export type IncomingCommentState = { readonly comment: IncomingComment; readonly replyable: boolean; readonly replyLevel?: number };
export type ReplyCard = { readonly commenter: string; readonly replyPath: string; readonly cardAt: number };
export type ReplyFact = {
  readonly code: string;
  readonly id: string;
  readonly username: string;
  readonly text: string;
  readonly takenAt: number;
  readonly isReply: boolean;
  readonly replyTo: string | null;
  readonly replyLevel?: number;
};
export type ReplyCards = { readonly owner: string | null; readonly cards: number; readonly replies: readonly ReplyCard[] };
export type ReplyReading = {
  readonly owner: string | null;
  readonly path: string;
  readonly anchors: readonly string[];
  readonly facts: readonly ReplyFact[];
  /** Per fact: the viewer can reply and has not replied yet; null when the page omits either flag. */
  readonly replyable: readonly (boolean | null)[];
};
export type ReplyRejection = { readonly status: "rejected"; readonly reason: string };

const timestamp = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value > 0;

/** Strict structural parse for journal persistence and run-level admission. */
export function parseCommenterProof(value: unknown): CommenterProof | null {
  if (typeof value !== "object" || value === null || Array.isArray(value) ||
    Object.keys(value).length !== 7 + Number("commenterWebId" in value)) return null;
  const { commenter, commenterWebId, parentId, parentPermalink, replyId, replyPermalink, repliedAt, observedAt } = Object.fromEntries(Object.entries(value));
  if ("commenterWebId" in value && (typeof commenterWebId !== "string" || !NUMERIC_ID.test(commenterWebId))) return null;
  if (typeof commenter !== "string" || !USER.test(commenter) || typeof parentId !== "string" || !NUMERIC_ID.test(parentId) ||
    typeof replyId !== "string" || !NUMERIC_ID.test(replyId) || parentId === replyId ||
    typeof parentPermalink !== "string" || typeof replyPermalink !== "string" || parentPermalink === replyPermalink ||
    PERMALINK.exec(replyPermalink)?.[1] !== commenter || (PERMALINK.exec(parentPermalink)?.[1] ?? commenter) === commenter ||
    !timestamp(repliedAt) || !timestamp(observedAt) || repliedAt > observedAt) return null;
  return { commenter, ...(typeof commenterWebId === "string" ? { commenterWebId } : {}),
    parentId, parentPermalink, replyId, replyPermalink, repliedAt, observedAt };
}

// Runs inside the owned page: one card per actor whose only post link is that actor's own (reply) permalink.
export function readReplyCards(input: { readonly owner: string }): ReplyCards {
  const profiles = [...document.querySelectorAll('a:has(svg[aria-label="Profile"]),a:has(svg[aria-label="프로필"])')];
  const owners = [...new Set(profiles.map(a => /^\/@([\w.]+)\/?$/.exec(a.getAttribute("href") ?? "")?.[1]?.toLowerCase()))];
  const links = [...document.querySelectorAll<HTMLAnchorElement>('a[href^="/@"]')].flatMap(a => {
    const name = /^\/@([\w.]+)\/?$/.exec(a.getAttribute("href") ?? "")?.[1]?.toLowerCase();
    return name && name !== input.owner && a.textContent?.trim().toLowerCase() === name ? [{ a, name }] : [];
  });
  const seen = new Set<string>(), replies: ReplyCard[] = [];
  let cards = 0;
  for (const link of links) {
    let card: Element | null = null;
    for (let root = link.a.parentElement; root; root = root.parentElement) {
      const times = root.querySelectorAll("time").length;
      if (new Set(links.filter(other => root.contains(other.a)).map(other => other.name)).size > 1 || times > 1) break;
      if (times === 1) card = root;
    }
    if (!card) continue;
    cards += 1;
    const posts = [...new Set([...card.querySelectorAll("a")].map(a => a.getAttribute("href") ?? "").filter(h => /^\/@[\w.]+\/post\/[\w-]+$/.test(h)))];
    const path = posts[0], at = Date.parse(card.querySelector("time")?.getAttribute("datetime") ?? "");
    if (posts.length !== 1 || !path || path.split("/")[1]?.toLowerCase() !== `@${link.name}` || !Number.isFinite(at) || seen.has(path)) continue;
    seen.add(path);
    replies.push({ commenter: link.name, replyPath: path, cardAt: at });
  }
  return { owner: owners.length === 1 ? owners[0] ?? null : null, cards, replies };
}

// Runs inside the owned page: raw facts only; every trust decision is made by `replyParentPath`.
// Thread ancestors hydrate after the post itself (observed live), so a reply page waits, bounded, for the anchor before it
// (for `parent`, until exactly that anchor directly precedes it).
export function readReplyPage(input: { readonly path: string; readonly code: string; readonly waitMs: number; readonly parent?: string }):
  Promise<ReplyReading> {
  const record = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
  const read = (): ReplyReading => {
  const profiles = [...document.querySelectorAll('a:has(svg[aria-label="Profile"]),a:has(svg[aria-label="프로필"])')];
  const owners = [...new Set(profiles.map(a => /^\/@([\w.]+)\/?$/.exec(a.getAttribute("href") ?? "")?.[1]?.toLowerCase()))];
  const facts: ReplyFact[] = [], replyable: (boolean | null)[] = [];
  const visit = (value: unknown): void => {
    if (Array.isArray(value)) { value.forEach(visit); return; }
    if (!record(value)) return;
    const user = value["user"], caption = value["caption"], info = value["text_post_app_info"], id = value["fbid"], taken = value["taken_at"];
    if (value["code"] === input.code && typeof id === "string" && record(user) && typeof user["username"] === "string" &&
      record(caption) && typeof caption["text"] === "string" && typeof taken === "number" && record(info)) {
      const to = info["reply_to_author"];
      facts.push({ code: input.code, id, username: user["username"], text: caption["text"], takenAt: taken,
        isReply: info["is_reply"] === true, replyTo: record(to) && typeof to["username"] === "string" ? to["username"] : null,
        ...(typeof info["reply_level"] === "number" && Number.isSafeInteger(info["reply_level"]) && info["reply_level"] >= 1
          ? { replyLevel: info["reply_level"] } : {}) });
      const can = info["can_reply"], replied = info["has_viewer_replied"];
      replyable.push(typeof can === "boolean" && typeof replied === "boolean" ? can && !replied : null);
    }
    Object.values(value).filter(v => typeof v === "object" && v !== null).forEach(visit);
  };
  for (const script of document.querySelectorAll('script[type="application/json"]')) {
    if (!script.textContent?.includes(input.code)) continue;
    try { visit(JSON.parse(script.textContent)); } catch (error) { if (!(error instanceof SyntaxError)) throw error; }
  }
  const anchors = [...new Set([...document.querySelectorAll("a")].filter(a => a.querySelector("time"))
    .map(a => a.getAttribute("href") ?? "").filter(h => /^\/@[\w.]+\/post\/[\w-]+$/.test(h)))];
  return { owner: owners.length === 1 ? owners[0] ?? null : null, path: location.pathname.replace(/\/$/, ""), anchors, facts, replyable };
  };
  const settled = (reading: ReplyReading) => {
    const index = reading.anchors.indexOf(input.path);
    return input.parent === undefined ? index > 0 : index > 0 && reading.anchors[index - 1] === input.parent;
  };
  const initial = read();
  // A page that is not a reply never gains an ancestor: do not wait on it.
  if (!initial.facts.some(fact => fact.isReply) || settled(initial)) return Promise.resolve(initial);
  return new Promise(resolve => {
    const finish = () => { observer.disconnect(); clearTimeout(timer); resolve(read()); };
    const observer = new MutationObserver(() => { if (settled(read())) finish(); });
    const timer = setTimeout(finish, input.waitMs);
    observer.observe(document.body, { childList: true, subtree: true });
  });
}

/** The reply page must prove an actual reply from this commenter to the owner, directly under one owner post. */
export function replyParentPath(owner: string, card: ReplyCard, reading: ReplyReading):
  { readonly status: "ok"; readonly fact: ReplyFact; readonly parentPath: string } | ReplyRejection {
  const reject = (reason: string): ReplyRejection => ({ status: "rejected", reason });
  if (reading.owner !== owner) return reject("identity_mismatch");
  const code = POST_PATH.exec(card.replyPath)?.[2];
  const [fact] = reading.facts;
  if (reading.path !== card.replyPath || !code || !fact || reading.facts.some(other => JSON.stringify(other) !== JSON.stringify(fact))) {
    return reject("reply_page_association");
  }
  if (fact.code !== code || !NUMERIC_ID.test(fact.id) || fact.username.toLowerCase() !== card.commenter || !card.replyPath.startsWith(`/@${card.commenter}/post/`) ||
    !fact.isReply || fact.replyTo?.toLowerCase() !== owner || !timestamp(fact.takenAt)) return reject("not_reply_to_owner");
  const index = reading.anchors.indexOf(card.replyPath), parentPath = reading.anchors[index - 1];
  if (index < 1 || !parentPath) return reject("parent_unavailable");
  if (!parentPath.startsWith(`/@${owner}/post/`) || !POST_PATH.test(parentPath)) return reject("parent_not_owner_post");
  return { status: "ok", fact, parentPath };
}

/** Right before a reply under it: the comment page must still show exactly the proven comment (numeric ID, commenter, time, body,
 * own parent) written to the owner and open for the viewer's first reply. `ancestors` are the thread paths shown above the composer. */
export function incomingCommentCheck(owner: string, comment: IncomingComment, reading: ReplyReading):
  { readonly status: "ok"; readonly ancestors: readonly string[] } | ReplyRejection {
  const { evidence } = comment, path = new URL(evidence.replyPermalink).pathname;
  const proved = replyParentPath(owner, { commenter: evidence.commenter, replyPath: path, cardAt: 0 }, reading);
  if (proved.status === "rejected") return proved;
  if (proved.fact.id !== evidence.replyId || proved.fact.takenAt * 1000 !== evidence.repliedAt ||
    `${ORIGIN}${proved.parentPath}` !== evidence.parentPermalink) return { status: "rejected", reason: "incoming_comment_changed" };
  if (proved.fact.text !== comment.body) return { status: "rejected", reason: "incoming_body_changed" };
  if (reading.replyable.length === 0 || reading.replyable.some(open => open !== true)) {
    return { status: "rejected", reason: "reply_unavailable_or_already_sent" };
  }
  return { status: "ok", ancestors: reading.anchors.slice(0, reading.anchors.indexOf(path) + 1) };
}

/** The receipt: a fresh canonical own child with the exact text whose immediate parent is exactly the incoming comment. */
export function nestedReplyReceipt(owner: string, sent: { readonly comment: IncomingComment; readonly text: string; readonly since: number;
  readonly path: string }, reading: ReplyReading): { readonly status: "ok"; readonly permalink: string } | ReplyRejection {
  const reject = (reason: string): ReplyRejection => ({ status: "rejected", reason });
  if (reading.owner !== owner) return reject("identity_mismatch");
  const code = POST_PATH.exec(sent.path), [fact] = reading.facts, { evidence } = sent.comment;
  if (!code || code[1]?.toLowerCase() !== owner || reading.path !== sent.path || !fact ||
    reading.facts.some(other => JSON.stringify(other) !== JSON.stringify(fact))) return reject("reply_page_association");
  if (fact.code !== code[2] || !NUMERIC_ID.test(fact.id) || fact.id === evidence.replyId || fact.username.toLowerCase() !== owner ||
    fact.text !== sent.text || !fact.isReply || fact.replyTo?.toLowerCase() !== evidence.commenter || !timestamp(fact.takenAt) ||
    fact.takenAt * 1000 < sent.since) return reject("not_fresh_own_reply");
  const index = reading.anchors.indexOf(sent.path);
  if (index < 1 || reading.anchors[index - 1] !== new URL(evidence.replyPermalink).pathname) return reject("parent_mismatch");
  return { status: "ok", permalink: `${ORIGIN}${sent.path}` };
}

/** Binds the reply to the separately read, current original own post. */
export function commenterEvidence(owner: string, card: ReplyCard, found: {
  readonly fact: ReplyFact; readonly parentPath: string; readonly parent: BrowserCandidate;
}): CommenterEvidence | ReplyRejection {
  const { fact, parentPath, parent } = found, repliedAt = fact.takenAt * 1000;
  if (parent.username !== owner || parent.permalink !== `${ORIGIN}${parentPath}` || !NUMERIC_ID.test(parent.id) ||
    parent.id === fact.id || !parent.evidence || parent.evidence.publishedAt > repliedAt) return { status: "rejected", reason: "parent_mismatch" };
  return { commenter: card.commenter, parentId: parent.id, parentPermalink: parent.permalink, replyId: fact.id,
    replyPermalink: `${ORIGIN}${card.replyPath}`, repliedAt };
}
