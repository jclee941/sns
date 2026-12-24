import { apiOriginalMatches, createApiOriginalReader } from "../engagement/api-text";
import type { ApiReviewSettings } from "../engagement/api-text";
import { photoDispatchMatches } from "../engagement/photo-dispatch";
import { postReference, sameWebPost, WEB_ID, WEB_USERNAME } from "../engagement/web-api-contracts";
import type { WebPost } from "../engagement/web-api-data";
import { loadThreadsSession } from "../integrations/threads-session";
import { createThreadsWebHttp } from "../integrations/threads-web-http";
import type { ReaderOptions, ReceiptReader } from "./review-receipts";

/** Read-only API reconciliation. Photo observations never manufacture selected-asset/hash evidence. */
export async function createApiReceiptReader(options: ReaderOptions, settings: ApiReviewSettings): Promise<ReceiptReader> {
  const { publication, attemptedAt, photoDispatch, permalink } = options;
  const account = { webId: publication.account.browserUserId, username: publication.account.username };
  if (!WEB_ID.test(account.webId) || !WEB_USERNAME.test(account.username)) throw new TypeError("Invalid API receipt account");
  const now = settings.now ?? Date.now;
  const session = await loadThreadsSession(settings.sessionPath, account, now());
  const reader = createApiOriginalReader(createThreadsWebHttp(session, settings), account, now);
  let closed = false;

  function matches(post: WebPost): boolean {
    return apiOriginalMatches(post, account, publication.main, attemptedAt, now()) &&
      (publication.kind === "text" ? post.candidate.evidence.textOnly === true :
        post.candidate.evidence.mediaType === 1 && post.photo !== undefined);
  }
  function boundPermalink(): string | null | undefined {
    if (publication.kind === "text") return photoDispatch === undefined ? permalink : null;
    if (publication.media === null) return null;
    if (photoDispatch === undefined) return permalink ?? null;
    if (!photoDispatchMatches(photoDispatch, {
      imageSha256: publication.media.sha256, authorId: account.webId, attemptedAt,
    }) || permalink !== undefined && permalink !== photoDispatch.permalink) return null;
    return photoDispatch.permalink;
  }
  return {
    async read() {
      if (closed || !Number.isSafeInteger(attemptedAt) || attemptedAt <= 0 || now() < attemptedAt) return null;
      let target = boundPermalink();
      if (target === null) return null;
      let listed: WebPost | undefined;
      if (target === undefined) {
        const found = await reader.posts(account.username);
        if (found.status !== "ok") return null;
        const matching = found.value.filter(matches);
        if (matching.length !== 1) return null;
        listed = matching[0];
        if (listed === undefined) return null;
        target = listed.candidate.permalink;
      }
      const ref = postReference(target);
      if (ref === null || ref.username !== account.username) return null;
      const fresh = await reader.post(target);
      if (closed || fresh.status !== "ok" || !matches(fresh.value) ||
        listed !== undefined && !sameWebPost(listed, fresh.value)) return null;
      const post = fresh.value, { id, permalink: canonical, evidence } = post.candidate;
      if (publication.kind === "text") return { status: "published", id, permalink: canonical };
      if (photoDispatch !== undefined && id !== photoDispatch.postId || post.photo === undefined) return null;
      return { id, permalink: canonical, authorId: account.webId, takenAt: evidence.publishedAt, imageUrl: post.photo.imageUrl };
    },
    async close() { closed = true; },
  };
}
