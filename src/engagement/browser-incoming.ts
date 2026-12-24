/// <reference lib="dom" />
/// <reference lib="dom.iterable" />
import type { BrowserActionResult, BrowserBlocked, BrowserCommentResult, BrowserResult, IncomingComment, Page, ReplyCard, Sdk } from "./browser";
import type { IncomingCommentState } from "./browser-comments";
import type { IncomingWeb } from "./incoming-comment-types";
import { readReplyPage } from "./browser-comments";
import { observeMutation } from "./browser-network";
import { dispatchPostAction } from "./browser-repost";
import { replyToPost } from "./browser-post-actions";
import { validAcknowledgementText } from "./reciprocity-comment";

import { probeNativeIncoming } from "./browser-incoming-dom";
import type { NativePost, NativeReading, Probe } from "./browser-incoming-dom";

const origin = "https://www.threads.com";
const missing = (detail: string): BrowserBlocked => ({ status: "blocked", reason: "missing_data", detail });

/** Shares the adapter's one owned tab, serialization gate and uncertainty set; it owns no extra state store. */
export function createNativeIncomingPort(input: {
  readonly page: Page; readonly sdk: Sdk; readonly owner: string; readonly browserId: string;
  readonly navigate: (url: string, selector?: string) => Promise<void>;
  readonly run: <T>(work: () => Promise<BrowserResult<T>>) => Promise<BrowserResult<T>>;
  readonly uncertain: Set<string>; readonly now: () => number;
  readonly onRateLimit?: (retryAt: number) => Promise<void>;
}): Pick<IncomingWeb, "identity" | "incomingComment" | "incomingCommentState" | "incomingRepliesPage" | "likeComment" | "replyToComment"> {
  let retryAt = 0, rateLimited = false;
  async function read(path: string, mode: Probe["mode"] = "post", after: string | null = null): Promise<BrowserResult<NativeReading>> {
    if (rateLimited || retryAt > input.now()) return { status: "blocked", reason: "rate_limit", detail: "native_provider_wait", retryAt };
    let result: BrowserResult<NativeReading>;
    const observedAt = input.now();
    try {
      await input.navigate(`${origin}${path}`);
      result = await input.page.evaluate(probeNativeIncoming,
        { owner: input.owner, browserId: input.browserId, path, mode, after, now: observedAt });
    } catch (error) {
      if (!(error instanceof Error)) throw error;
      return { status: "blocked", reason: "browser_error", detail: "native_incoming_read" };
    }
    if (result.status === "blocked" && result.reason === "rate_limit") {
      rateLimited = true;
      const delay = Math.max(0, (result.retryAt ?? observedAt) - observedAt);
      retryAt = input.now() + delay;
      if (delay > 0) await input.onRateLimit?.(retryAt);
      return { ...result, retryAt };
    }
    return result;
  }
  async function comment(card: ReplyCard): Promise<BrowserResult<IncomingCommentState & { readonly post: NativePost }>> {
    if (!/^[a-z0-9._]{1,30}$/.test(card.commenter) || card.commenter === input.owner ||
      !new RegExp(`^/@${card.commenter.replaceAll(".", "\\.")}/post/[\\w-]+$`).test(card.replyPath))
      return { status: "blocked", reason: "invalid_input", detail: "native_reply_card" };
    const child = await read(card.replyPath);
    if (child.status === "blocked") return child;
    const { post, parent } = child.value;
    if (!post || !post.isReply || post.replyTo !== input.owner || post.level === null || !parent ||
      parent.username !== input.owner || parent.userId !== input.browserId) return missing("native_comment_parent");
    const fresh = await read(new URL(parent.permalink).pathname);
    if (fresh.status === "blocked") return fresh;
    const current = fresh.value.post;
    if (!current || current.id !== parent.id || current.mediaId !== parent.mediaId || current.providerId !== parent.providerId ||
      current.userId !== input.browserId || current.username !== input.owner || current.text !== parent.text ||
      current.publishedAt !== parent.publishedAt || current.level !== parent.level ||
      current.isReply !== parent.isReply || current.replyTo !== parent.replyTo) return missing("native_parent_changed");
    return { status: "ok", value: { post, replyable: post.replyable, replyLevel: post.level, comment: { body: post.text, parentText: current.text, replyLevel: post.level,
      evidence: { commenter: post.username, commenterWebId: post.userId,
        replyId: post.id, replyPermalink: post.permalink, repliedAt: post.publishedAt,
        parentId: current.id, parentPermalink: current.permalink } } } };
  }
  const same = (a: IncomingComment, b: IncomingComment) => a.body === b.body &&
    (a.parentText === undefined || a.parentText === b.parentText) &&
    Object.entries(a.evidence).every(([key, value]) => Reflect.get(b.evidence, key) === value);
  async function effect<T extends BrowserActionResult | BrowserCommentResult>(key: string,
    work: (attempt: () => void) => Promise<BrowserResult<T>>): Promise<T | BrowserBlocked | { readonly status: "uncertain" }> {
    if (input.uncertain.has(key)) return { status: "uncertain" };
    let attempted = false;
    const found = await input.run(() => work(() => { attempted = true; input.uncertain.add(key); }));
    if (found.status === "blocked") return attempted ? { status: "uncertain" } : found;
    if (found.value.status !== "uncertain") input.uncertain.delete(key);
    return found.value;
  }
  return {
    identity: () => input.run(async () => {
      const found = await read(`/@${input.owner}`, "identity");
      return found.status === "blocked" ? found : { status: "ok", value: found.value.username };
    }),
    incomingComment: card => input.run(async () => {
      const found = await comment(card);
      return found.status === "blocked" ? found : { status: "ok", value: found.value.comment };
    }),
    incomingCommentState: card => input.run(async () => {
      const found = await comment(card);
      return found.status === "blocked" ? found : { status: "ok", value: {
        comment: found.value.comment, replyable: found.value.replyable, replyLevel: found.value.replyLevel } };
    }),
    incomingRepliesPage: (permalink, after) => input.run(async () => {
      if (!/^https:\/\/www\.threads\.com\/@[a-z0-9._]{1,30}\/post\/[\w-]+$/.test(permalink) ||
        after !== null && !/^[\x21-\x7e]{1,4096}$/.test(after)) return missing("native_replies_input");
      const found = await read(new URL(permalink).pathname, "replies", after);
      return found.status === "blocked" ? found : found.value.page === null ? missing("native_replies_page") :
        { status: "ok", value: found.value.page };
    }),
    likeComment: target => effect<BrowserActionResult>(`like:${target.evidence.replyId}`, async attempt => {
      const path = new URL(target.evidence.replyPermalink).pathname;
      const fresh = await comment({ commenter: target.evidence.commenter, replyPath: path, cardAt: target.evidence.repliedAt });
      if (fresh.status === "blocked") return fresh;
      if (!same(target, fresh.value.comment)) return missing("native_comment_changed");
      if (fresh.value.post.liked) return { status: "ok", value: { status: "already" } };
      const current = await read(path);
      if (current.status === "blocked") return current;
      if (JSON.stringify(current.value.post) !== JSON.stringify(fresh.value.post) ||
        current.value.parent?.id !== target.evidence.parentId ||
        current.value.parent?.permalink !== target.evidence.parentPermalink ||
        target.parentText !== undefined && current.value.parent?.text !== target.parentText) return missing("native_comment_changed");
      using receipt = await observeMutation(input.sdk, input.page, "like");
      attempt();
      const dispatch = await dispatchPostAction(input.page, { owner: input.owner, action: "like",
        candidate: { id: target.evidence.replyId, username: target.evidence.commenter, text: target.body, permalink: target.evidence.replyPermalink } });
      if (dispatch.status === "blocked") return { status: "ok", value: dispatch };
      if (dispatch.status === "uncertain") return { status: "ok", value: { status: "uncertain" } };
      const ack = await receipt.outcome;
      const after = await comment({ commenter: target.evidence.commenter, replyPath: path, cardAt: target.evidence.repliedAt });
      return { status: "ok", value: ack !== "rejected" && after.status === "ok" && same(target, after.value.comment) && after.value.post.liked
        ? { status: ack === "accepted" ? "done" : "already" } : { status: "uncertain" } };
    }),
    replyToComment: (target, text) => effect<BrowserCommentResult>(`reply:${target.evidence.replyId}`, async attempt => {
      if (!validAcknowledgementText(text)) return missing("acknowledgement_text");
      const path = new URL(target.evidence.replyPermalink).pathname;
      const fresh = await comment({ commenter: target.evidence.commenter, replyPath: path, cardAt: target.evidence.repliedAt });
      if (fresh.status === "blocked") return fresh;
      if (!same(target, fresh.value.comment) || !fresh.value.replyable) return missing("native_reply_unavailable");
      const current = await read(path);
      if (current.status === "blocked") return current;
      if (JSON.stringify(current.value.post) !== JSON.stringify(fresh.value.post) ||
        current.value.parent?.id !== target.evidence.parentId ||
        current.value.parent?.permalink !== target.evidence.parentPermalink ||
        target.parentText !== undefined && current.value.parent?.text !== target.parentText) return missing("native_comment_changed");
      const reading = await input.page.evaluate(readReplyPage, { path, code: path.split("/").at(-1) ?? "", waitMs: 10_000 });
      const at = reading.anchors.indexOf(path);
      if (reading.owner !== input.owner || at < 0) return missing("native_composer_context");
      const since = input.now() - 300_000;
      attempt();
      const sent = await replyToPost(input.page, input.sdk, { owner: input.owner, text, incoming: target,
        candidate: { id: target.evidence.replyId, username: target.evidence.commenter, text: target.body, permalink: target.evidence.replyPermalink },
        ancestors: reading.anchors.slice(0, at + 1) });
      if (sent.status !== "done" && sent.status !== "already") return { status: "ok", value: sent };
      const receipt = await read(new URL(sent.permalink).pathname);
      const child = receipt.status === "ok" ? receipt.value.post : null, parent = receipt.status === "ok" ? receipt.value.parent : null;
      return { status: "ok", value: child && parent && child.userId === input.browserId && child.username === input.owner &&
        child.text === text && child.isReply && child.publishedAt >= since && child.publishedAt <= input.now() &&
        parent.id === target.evidence.replyId && parent.permalink === target.evidence.replyPermalink &&
        parent.text === target.body && parent.publishedAt === target.evidence.repliedAt ? sent : { status: "uncertain" } };
    }),
  };
}
