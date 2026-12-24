import type { WebAccount } from "../integrations/threads-session";
import type { ReciprocityStore } from "./reciprocity-journal";
import type { createWebApiReader } from "./web-api-read";
import type { ThreadsBrowser } from "./browser";

/** Read only: no action adapter is accepted. Hold the account lock across observation and any receipt update. */
export async function reconcileCommentLike(input: {
  readonly expect: string; readonly execute: boolean; readonly account: WebAccount;
}, ports: {
  readonly store: ReciprocityStore;
  readonly now: () => number;
} & (
  { readonly reader: Pick<ReturnType<typeof createWebApiReader>, "post" | "parent"> } |
  { readonly observe: NonNullable<ThreadsBrowser["observeCommentLike"]> }
)): Promise<object> {
  if (!/^[1-9]\d{0,63}$/.test(input.expect)) throw new TypeError("invalid_expect");
  if (!await ports.store.lock()) return { status: "busy" };
  try {
    const journal = await ports.store.read();
    const likes = journal.commentLikes ?? [];
    const matches = likes.filter(like => like.proof.replyId === input.expect && like.status === "uncertain");
    const like = matches[0];
    if (matches.length !== 1 || like === undefined) return { status: "not_found" };
    const observedAt = ports.now();
    if (!Number.isSafeInteger(observedAt) || observedAt <= 0 || observedAt < journal.updatedAt)
      return { status: "clock_rollback", retryAt: journal.updatedAt };
    if ("observe" in ports) {
      const found = await ports.observe({ commenter: like.proof.commenter,
        replyPath: new URL(like.proof.replyPermalink).pathname, cardAt: like.proof.repliedAt });
      if (found.status === "blocked") return found;
      const { evidence, liked, owner } = found.value, proof = like.proof;
      if (liked !== true || owner.webId !== input.account.webId || owner.username !== input.account.username ||
        evidence.commenter !== proof.commenter || evidence.replyId !== proof.replyId ||
        evidence.replyPermalink !== proof.replyPermalink || evidence.repliedAt !== proof.repliedAt ||
        evidence.parentId !== proof.parentId || evidence.parentPermalink !== proof.parentPermalink)
        return { status: "unresolved", reason: "comment_mismatch_or_unliked" };
    } else {
      const child = await ports.reader.post(like.proof.replyPermalink);
      if (child.status === "blocked") return child;
      const c = child.value, proof = like.proof;
      if (c.candidate.id !== proof.replyId || c.candidate.permalink !== proof.replyPermalink ||
        c.user.username !== proof.commenter || c.candidate.username !== proof.commenter ||
        c.candidate.evidence.publishedAt !== proof.repliedAt || !c.isReply ||
        c.replyToUsername !== input.account.username || c.candidate.evidence.liked !== true)
        return { status: "unresolved", reason: "comment_mismatch_or_unliked" };
      const parent = await ports.reader.parent(c);
      if (parent.status === "blocked") return parent;
      const p = parent.value;
      if (p.candidate.id !== proof.parentId || p.candidate.permalink !== proof.parentPermalink ||
        p.user.id !== input.account.webId || p.user.username !== input.account.username ||
        p.candidate.username !== input.account.username)
        return { status: "unresolved", reason: "parent_mismatch" };
    }
    const completedAt = ports.now();
    if (!Number.isSafeInteger(completedAt) || completedAt < journal.updatedAt || completedAt < observedAt || completedAt <= 0)
      return { status: "clock_rollback", retryAt: journal.updatedAt };
    const resolved = { ...like, status: "succeeded" as const, result: "already" as const, completedAt };
    if (input.execute) await ports.store.save({ ...journal, updatedAt: completedAt,
      commentLikes: likes.map(item => item === like ? resolved : item) });
    return { status: input.execute ? "recorded" : "planned", like: resolved };
  } finally { await ports.store.unlock(); }
}
