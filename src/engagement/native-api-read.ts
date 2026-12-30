import type { ActivityScan, BrowserBlocked, BrowserResult, FollowBackTarget, ReplyCard } from "./browser";
import { scopedReadFailure } from "./browser";
import type { NativeApiContext, NativeApiIncoming, NativeApiParent, NativeApiPost, NativeApiReader, NativeApiReadPort, NativePersonaReadPort, NativePersonaResult, NativePersonaRow } from "./native-api-types";
import type { NativeNavigationObservation, NativeReadInput, NativeReadValue } from "./native-api-read-page";
import { createNativeReadRequest } from "./native-api-read-request";
export { NATIVE_READ_NAVIGATION_RETRY_MS, NATIVE_READ_TIMEOUT_BACKOFF_MS } from "./native-api-read-request";
import { createNativeApiReadFeeds } from "./native-api-read-feeds";
import { WEB_ID, WEB_ORIGIN, WEB_USERNAME, postReference, sameWebPost, webBlocked } from "./web-api-contracts";
import { parseWebNotifications } from "./web-api-activity";
import { reactionCardKey, WEB_REACTION_SOURCE } from "./browser-reactions";
import { recentOwnPosts } from "./recent-own-posts";
import { hydratePostImages, unavailablePostImages, type PostImageService } from "../content/post-images";
import { QUALITY_THRESHOLDS, type QualityPost } from "./account-quality";
import type { WebPerson } from "./web-api-data";
import { MAX_FOLLOWER_PAGES } from "./browser-followers";
import { ExchangeDeadline, exchangeRead } from "./exchange-budget";

const ok = <T>(value: T): BrowserResult<T> => ({ status: "ok", value });
const missing = (detail: string, scope: "target" | "instance") => scopedReadFailure(webBlocked("missing_data", `native_read_${detail}`), scope);
/** Read modes eligible for target isolation on another user's content. */
const TARGET_READ_MODES: readonly NativeReadInput["mode"][] = ["post", "upward", "profile", "menu", "replies", "posts"];
const cursor = (value: string | null) => value === null || /^[\x21-\x7e]{1,4096}$/.test(value);

// Keep the classification internal; the public blocked result and its diagnostics are unchanged.
const resourceTimeoutStops = new WeakSet<BrowserBlocked>();
export const isNativeReadResourceTimeout = (failure: BrowserBlocked): boolean => resourceTimeoutStops.has(failure);

type FreshIdentity = "not_attempted" | "ok" | "navigation" | "viewer_unavailable" | "identity_mismatch" | "rate_limit" |
  "provider_rejected" | "other_blocked" | "error";
type NavigationDiagnostic = NativeNavigationObservation & {
  readonly mode: NativeReadInput["mode"];
  readonly readKind: "own_identity" | "followers" | "feed" | "owner_thread" | "target_post" | "profile" | "activity";
  readonly navigationRetried: boolean;
  readonly freshIdentity: FreshIdentity;
};
const logNavigation = (diagnostic: NavigationDiagnostic) =>
  console.error(JSON.stringify({ event: "native_read_navigation_diagnostic", ...diagnostic }));

/** One web account and one context.run gate. Internal methods deliberately do not acquire it. */
export function createNativeApiReader(context: NativeApiContext, imageService?: PostImageService, delay?: (ms: number) => Promise<void>): NativeApiReader {
  const { account, now } = context;
  const request = createNativeReadRequest(context, delay);
  let stopped: {
    readonly failure: ReturnType<typeof webBlocked>; readonly mode: NativeReadInput["mode"]; readonly path: string;
    readonly viewerDiagnostic: Readonly<Record<string, string | number | boolean>> | undefined;
  } | null = null;
  const nativeFailures = new WeakMap<BrowserBlocked, "target" | "instance">();
  const authorPosts = new Map<string, QualityPost[]>();
  const authorProfiles = new Map<string, WebPerson>();
  const observed = new Map<string, string>(), { posts, discover, search, verify } = createNativeApiReadFeeds(account, read, post, rows => {
    for (const p of rows) {
      if (p.user.bio !== undefined || p.user.followers !== undefined || p.user.following !== undefined)
        authorProfiles.set(p.user.id, p.user);
      const prior = authorPosts.get(p.user.id) ?? [];
      authorPosts.set(p.user.id, [...prior.filter(row => row.id !== p.candidate.id), {
        id: p.candidate.id, text: p.candidate.text, publishedAt: p.candidate.evidence.publishedAt,
        original: !p.isReply && !p.candidate.evidence.quoted,
      }].slice(-QUALITY_THRESHOLDS.sample));
    }
    if (authorPosts.size > QUALITY_THRESHOLDS.cacheLimit) authorPosts.delete(authorPosts.keys().next().value!);
    if (authorProfiles.size > QUALITY_THRESHOLDS.cacheLimit) authorProfiles.delete(authorProfiles.keys().next().value!);
  });
  async function freshIdentity(report?: (result: FreshIdentity) => void) {
    let result: FreshIdentity = "error";
    try {
      const identity = await read(`/@${account.username}`, "identity");
      result = identity.status === "ok" ? "ok"
        : identity.detail === "native_read_navigation" ? "navigation"
        : identity.detail === "native_read_viewer_unavailable" ? "viewer_unavailable"
        : identity.reason === "identity_mismatch" || identity.reason === "rate_limit" ? identity.reason
        : identity.detail === "native_read_provider_rejected" ? "provider_rejected" : "other_blocked";
      return identity;
    } finally { report?.(result); }
  }
  async function read(path: string, mode: NativeReadInput["mode"], { policy, ...extra }:
    Partial<Pick<NativeReadInput, "target" | "after" | "query" | "completeChildren" | "positiveReply" | "exactPostId" | "exactPrior" |
      "replyPrior" | "cheapReplyContinuation" | "followerContinuation" | "expectedEpoch" | "recentOwnContext">> & { readonly policy?: "advisory" | "exact_receipt" } = {}): Promise<BrowserResult<NativeReadValue>> {
    if (stopped) return stopped.failure;
    const { found, navigationRetried } = await request({ path, mode, ...extra });
    if (found.status === "ok") return found;
    const { scope: foundScope, replyShapeDiagnostic, replyInventoryDiagnostic, replyInventoryDetail, postAssociationDiagnostic, viewerDiagnostic, queryExecutionDiagnostic, moduleDiagnostic,
      providerDiagnostic, navigationDiagnostic, providerStop, fieldRejected, mediaFieldRejected, ...failure } = found;
    let scope = foundScope;
    const navigation = failure.reason === "missing_data" && failure.detail === "native_read_navigation";
    const ownerPath = path.split("/")[1]?.toLowerCase() === `@${account.username}`;
    // Only exact target media replies (or the existing profile/feed boundary) may isolate field errors.
    // Fresh own identity is still required below; auth, restrictions and mixed/root errors stay shared.
    const globalReject = providerStop || (fieldRejected && mode !== "profile" && mode !== "posts" &&
      !(mode === "replies" && !ownerPath && mediaFieldRejected));
    // `post()` parses the canonical permalink before any call to `read()` in post mode.
    const ownerThread = mode === "post" && ownerPath;
    const receiptRejection = policy === "exact_receipt" && ownerThread && failure.reason === "browser_error" &&
      failure.detail === "native_read_provider_rejected";
    const reportNavigation = navigation && navigationDiagnostic ? (freshIdentity: FreshIdentity) => {
      const readKind = mode === "identity" ? "own_identity" : mode === "followers" || mode === "profile" || mode === "activity" ? mode
        : mode === "posts" || mode === "search" ? "feed"
        : ownerPath ? "owner_thread" : "target_post";
      const { stage, expectedRoute, observedRoute, documentChanged } = navigationDiagnostic;
      logNavigation({ mode, readKind, stage, expectedRoute, observedRoute, documentChanged, navigationRetried, freshIdentity });
    } : undefined;
    if (navigation || failure.detail === "native_read_provider_rejected" || failure.detail === "native_read_search_unavailable" ||
      failure.detail === "native_read_partial_item") {
      // An owner post that lands on another post page in the same document is a target-specific redirect and can be
      // isolated after a fresh own-page identity check. Login, challenge, profile and other redirects stay global.
      const ownerNavigation = navigation && ownerThread && (policy === "exact_receipt" ||
        navigationDiagnostic?.observedRoute === "post" && !navigationDiagnostic.documentChanged);
      const logRejection = () => {
        // Numeric fields and a fixed category only; provider text, URLs, headers and payloads never reach the log.
        const numeric = (value: unknown) => typeof value === "number" && Number.isSafeInteger(value) ? value : undefined;
        const raw = providerDiagnostic;
        console.error(JSON.stringify({
          event: failure.detail === "native_read_partial_item" ? "native_read_partial_item_skipped" : "native_read_provider_rejected_diagnostic",
          mode, scope,
          category: raw?.category === "graphql_errors" || raw?.category === "transport_error" ? raw.category : "unknown",
          ...Object.fromEntries(((["code", "errorSubcode", "status", "statusCode", "httpStatus", "errors"] as const)
            .map(key => [key, numeric(raw?.[key])] as const)).filter(([, value]) => value !== undefined)),
          ...(typeof raw?.dataPresent === "boolean" ? { dataPresent: raw.dataPresent } : {}),
          ...(raw?.severity === "error" || raw?.severity === "warning" || raw?.severity === "critical" ? { severity: raw.severity } : {}),
          ...(typeof raw?.pathHead === "string" && /^[a-z][A-Za-z_]{0,39}$/.test(raw.pathHead) ? { pathHead: raw.pathHead } : {}),
          ...(Array.isArray(raw?.pathFields) && raw.pathFields.length <= 12 &&
            raw.pathFields.every(part => typeof part === "string" && /^[a-z][A-Za-z0-9_]{0,39}$/.test(part))
            ? { pathFields: raw.pathFields } : {}),
          ...(providerStop ? { stop: "provider" } : fieldRejected ? { stop: "field" } : {}) }));
      };
      if (receiptRejection) logRejection();
      if (!globalReject && scope === "instance" &&
        (ownerNavigation || receiptRejection || !ownerPath && TARGET_READ_MODES.includes(mode))) {
        const identity = await freshIdentity(reportNavigation);
        if (identity.status === "blocked") {
          scopedReadFailure(identity, "instance");
          nativeFailures.set(identity, "instance");
          stopped ??= { failure: identity, mode: "identity", path: `/@${account.username}`, viewerDiagnostic: undefined };
          return identity;
        }
        scope = "target";
      } else reportNavigation?.("not_attempted");
      if (!navigation && !receiptRejection) logRejection();
    }
    scopedReadFailure(failure, scope);
    nativeFailures.set(failure, scope);
    if (replyShapeDiagnostic) console.error(JSON.stringify({
      event: "native_read_reply_shape_diagnostic", ...replyShapeDiagnostic,
    }));
    if (replyInventoryDiagnostic) console.error(JSON.stringify({
      event: "native_read_reply_inventory_diagnostic", branch: replyInventoryDiagnostic, ...replyInventoryDetail,
    }));
    if (postAssociationDiagnostic) console.error(JSON.stringify({
      event: "native_read_post_association_diagnostic", ...postAssociationDiagnostic,
    }));
    if (queryExecutionDiagnostic &&
      ["request", "descriptor", "execute", "subscribe"].includes(queryExecutionDiagnostic.stage) &&
      ["type_error", "error", "non_error"].includes(queryExecutionDiagnostic.errorKind) &&
      typeof queryExecutionDiagnostic.contractMethodMissing === "boolean") console.error(JSON.stringify({
        event: "native_read_query_execution_diagnostic", mode, stage: queryExecutionDiagnostic.stage,
        errorKind: queryExecutionDiagnostic.errorKind, contractMethodMissing: queryExecutionDiagnostic.contractMethodMissing,
      }));
    if (moduleDiagnostic &&
      ["artifact", "resource", "execution"].includes(moduleDiagnostic.stage) &&
      ["unavailable", "rejected", "timeout", "contract"].includes(moduleDiagnostic.outcome) &&
      ["loading", "interactive", "complete"].includes(moduleDiagnostic.readyState)) console.error(JSON.stringify({
        event: "native_read_module_diagnostic", mode, stage: moduleDiagnostic.stage,
        outcome: moduleDiagnostic.outcome, readyState: moduleDiagnostic.readyState,
        ...(moduleDiagnostic.stage === "execution" &&
          ["getRequest", "createOperationDescriptor", "execute"].includes(moduleDiagnostic.missingMethod ?? "")
          ? { missingMethod: moduleDiagnostic.missingMethod } : {}),
        ...(moduleDiagnostic.stage === "execution" && moduleDiagnostic.missingDependency === "provided_variables"
          ? { missingDependency: moduleDiagnostic.missingDependency } : {}),
      }));
    // The recent-own context is optional reply input: a field-level error on usable data (2026-11-21: own posts'
    // `text_post_app_info.reshare_count`) leaves it unavailable instead of stopping the run. Provider stops stay global.
    const optionalField = extra.recentOwnContext === true && fieldRejected === true && !providerStop &&
      failure.reason === "browser_error" && failure.detail === "native_read_provider_rejected";
    // Target metadata failures can be skipped; provider, runtime and identity failures stop this instance.
    if (scope === "instance" && ((policy !== "advisory" && !optionalField) || globalReject || failure.reason === "identity_mismatch" || failure.reason === "rate_limit")) {
      if (!globalReject && failure.reason === "missing_data" && failure.detail === "native_read_module_unavailable" &&
        moduleDiagnostic?.stage === "resource" && moduleDiagnostic.outcome === "timeout") resourceTimeoutStops.add(failure);
      const clean: Record<string, string | number | boolean> = {};
      if (viewerDiagnostic && typeof viewerDiagnostic === "object") {
        if (["loading", "interactive", "complete"].includes(viewerDiagnostic.readyState)) clean.readyState = viewerDiagnostic.readyState;
        if (Number.isFinite(viewerDiagnostic.waitElapsedMs) && viewerDiagnostic.waitElapsedMs >= 0 &&
          viewerDiagnostic.waitElapsedMs <= 38_000) clean.waitElapsedMs = viewerDiagnostic.waitElapsedMs;
        for (const key of ["waitEntered", "loaderPresent", "modulePresent", "viewerRecord", "idWellformed",
          "usernameWellformed", "idMatches", "usernameMatches", "routeMatches", "sameDocument"] as const) {
          if (typeof viewerDiagnostic[key] === "boolean") clean[key] = viewerDiagnostic[key];
        }
      }
      stopped = { failure, mode, path, viewerDiagnostic: viewerDiagnostic ? clean : undefined };
    }
    if (failure.reason === "rate_limit") await context.onRateLimit(failure.retryAt);
    return failure;
  }
  async function post(permalink: string, options?: { readonly policy: "exact_receipt" }): Promise<BrowserResult<NativeApiPost>> {
    const ref = postReference(permalink);
    if (!ref) return webBlocked("invalid_input", "native_read_permalink");
    const found = await read(new URL(permalink).pathname, "post", options);
    if (found.status === "blocked") return found;
    const p = found.value.post;
    if (!p || p.mediaId !== ref.mediaId || p.code !== ref.code || p.candidate.permalink !== permalink) return missing("post_association", "target");
    const { imageSources, ...clean } = p;
    if (!p.candidate.imageContext || !imageSources?.length) return ok(clean);
    const image = p.candidate.imageContext;
    const imageContext = await exchangeRead(() => hydratePostImages(image, imageSources, imageService));
    return ok({ ...clean, candidate: { ...clean.candidate, imageContext } });
  }
  async function profile(target: FollowBackTarget) {
    if (!WEB_ID.test(target.id) || !WEB_USERNAME.test(target.username)) return webBlocked("invalid_input", "native_read_profile");
    const found = await read(`/@${target.username}`, "profile", { target });
    if (found.status === "blocked") return found;
    if (found.value.person === null) return missing("profile", "target");
    authorProfiles.set(found.value.person.id, found.value.person);
    return ok(found.value.person);
  }
  async function parent(child: NativeApiPost): Promise<BrowserResult<NativeApiParent>> {
    if (!child.isReply || child.replyToUsername === null || !postReference(child.candidate.permalink)) return missing("not_reply", "target");
    const found = await read(new URL(child.candidate.permalink).pathname, "upward");
    if (found.status === "blocked") return found;
    const current = found.value.post, ancestor = found.value.parent;
    if (!current || !ancestor || !sameWebPost(current, child) || current.replyLevel === null ||
      child.replyLevel !== null && child.replyLevel !== current.replyLevel) return missing("parent_child_changed", "target");
    const fresh = await post(ancestor.candidate.permalink);
    if (fresh.status === "blocked") return fresh;
    if (!sameWebPost(fresh.value, ancestor) || fresh.value.replyLevel !== null && fresh.value.replyLevel !== ancestor.replyLevel ||
      fresh.value.replyToUsername !== ancestor.replyToUsername ||
      fresh.value.candidate.evidence.publishedAt !== ancestor.candidate.evidence.publishedAt ||
      current.replyLevel === 1 && (fresh.value.isReply || ancestor.replyLevel !== 0)) return missing("parent_changed", "target");
    return ok({ parent: { ...fresh.value, replyLevel: ancestor.replyLevel }, childReplyLevel: current.replyLevel });
  }
  async function incoming(card: ReplyCard, includeOwnReplies: boolean): Promise<BrowserResult<NativeApiIncoming>> {
    if (!WEB_USERNAME.test(card.commenter) || card.commenter === account.username ||
      postReference(WEB_ORIGIN + card.replyPath)?.username !== card.commenter ||
      !Number.isSafeInteger(card.cardAt) || card.cardAt < 0 || card.cardAt > now()) return webBlocked("invalid_input", "native_read_reply_card");
    const child = await post(WEB_ORIGIN + card.replyPath);
    if (child.status === "blocked") return child;
    if (!child.value.isReply || child.value.replyToUsername !== account.username) return missing("not_reply_to_owner", "target");
    const chain = await parent(child.value);
    if (chain.status === "blocked") return chain;
    const owner = chain.value.parent, level = chain.value.childReplyLevel;
    if (owner.user.id !== account.webId || owner.user.username !== account.username ||
      (!includeOwnReplies && owner.isReply) || level === 1 && (owner.isReply || owner.replyLevel !== 0)) return missing("comment_parent", "target");
    return ok({ child: { ...child.value, replyLevel: level }, parent: owner, replyLevel: level,
      replyable: child.value.candidate.evidence.canReply && !child.value.candidate.evidence.replied,
      comment: { body: child.value.candidate.text, parentText: owner.candidate.text, replyLevel: level,
        ...(owner.candidate.imageContext === undefined ? {} : { parentImageContext: owner.candidate.imageContext }),
        evidence: {
        commenter: card.commenter, commenterWebId: child.value.user.id,
        parentId: owner.candidate.id, parentPermalink: owner.candidate.permalink,
        replyId: child.value.candidate.id, replyPermalink: child.value.candidate.permalink,
        repliedAt: child.value.candidate.evidence.publishedAt } } });
  }
  async function repostState(target: NativeApiPost): Promise<BrowserResult<"ready" | "already">> {
    const fresh = await post(target.candidate.permalink);
    if (fresh.status === "blocked") return fresh;
    if (!sameWebPost(fresh.value, target) || fresh.value.isReply || fresh.value.candidate.evidence.quoted) return missing("repost_target", "target");
    const found = await read(new URL(target.candidate.permalink).pathname, "menu");
    return found.status === "blocked" ? found : found.value.repost === null || found.value.post === null ||
      !sameWebPost(found.value.post, target) ? missing("repost_permission", "target") : ok(found.value.repost);
  }
  async function replyReceipt(permalink: string, target: NativeApiPost, text: string, since: number): Promise<BrowserResult<NativeApiPost>> {
    if (!text.trim() || text.length > 500 || !Number.isSafeInteger(since) || since < 0 || since > now()) return webBlocked("invalid_input", "native_read_receipt");
    const child = await post(permalink);
    if (child.status === "blocked") return child;
    const p = child.value;
    if (!p.isReply || p.candidate.evidence.quoted || p.user.id !== account.webId || p.user.username !== account.username ||
      p.candidate.text !== text || p.candidate.id === target.candidate.id ||
      p.candidate.evidence.publishedAt < since || p.candidate.evidence.publishedAt > now()) return missing("own_reply_association", "target");
    const chain = await parent(p);
    return chain.status === "blocked" ? chain : sameWebPost(chain.value.parent, target) &&
      chain.value.parent.candidate.evidence.publishedAt === target.candidate.evidence.publishedAt
      ? ok({ ...p, replyLevel: chain.value.childReplyLevel }) : missing("own_reply_parent", "target");
  }
  async function repliesPage(permalink: string, after: string | null) {
    if (!cursor(after)) return webBlocked("invalid_input", "native_read_cursor");
    const root = await post(permalink);
    if (root.status === "blocked") return root;
    const owned = root.value.user.id === account.webId && root.value.user.username === account.username;
    if (!owned && !root.value.isReply) return missing("replies_owner_root", "target");
    const found = await read(new URL(permalink).pathname, "replies", { after });
    if (found.status === "blocked") return found;
    if (!found.value.post || !sameWebPost(found.value.post, root.value)) return missing("replies_root_changed", "target");
    return ok({ rows: found.value.rows, owned, after: found.value.more ? found.value.after : null });
  }
  async function ownRepliesTo(target: NativeApiPost): Promise<BrowserResult<readonly NativeApiPost[]>> {
    const path = new URL(target.candidate.permalink).pathname, cursors = new Set<string>();
    const replyPrior: NonNullable<NativeReadInput["replyPrior"]>[number][] = [];
    const replies = new Map<string, NativeApiPost>();
    const startedAt = now();
    const incomplete = (branch: "outer_cursor" | "outer_budget") => {
      console.error(JSON.stringify({ event: "native_read_reply_inventory_diagnostic", branch, pages: cursors.size }));
      return missing("reply_inventory_incomplete", "target");
    };
    let cheap = true;
    let after: string | null = null;
    const continueBefore = context.replyContinuationBefore;
    for (let page = 0; ; page++) {
      const extra = page >= 3;
      if (extra) {
        const at = now();
        if (!cheap || at < startedAt || (continueBefore === undefined
          ? at - startedAt >= 5_000 || page >= 5 : at >= continueBefore)) return incomplete("outer_budget");
      }
      const found = await read(path, "replies", { after, completeChildren: true, replyPrior,
        ...(extra ? { cheapReplyContinuation: true as const } : {}) });
      if (found.status === "blocked") return found;
      const value = found.value;
      if (!value.post || !sameWebPost(value.post, target) || value.post.replyLevel !== target.replyLevel ||
        value.post.candidate.evidence.publishedAt !== target.candidate.evidence.publishedAt)
        return missing("reply_inventory_target_changed", "target");
      if (!value.childrenComplete) return missing("reply_inventory_incomplete", "target");
      for (const reply of value.ownReplies) replies.set(reply.mediaId, reply);
      if (!value.more) return ok([...replies.values()]);
      if (!value.after || !cursor(value.after) || cursors.has(value.after) || value.replyIdentities === undefined)
        return incomplete("outer_cursor");
      cheap &&= value.replyExpansions === 0;
      for (const row of value.replyIdentities) replyPrior.push(row);
      cursors.add(value.after); after = value.after;
    }
  }
  const own = (p: NativeApiPost) => p.user.id === account.webId && p.user.username === account.username;
  const personaRow = (p: NativeApiPost, parentPermalink: string | null = null): NativePersonaRow => ({
    providerId: p.providerId, mediaId: p.mediaId, id: p.candidate.id, code: p.code,
    authorId: p.user.id, username: p.user.username, text: p.candidate.text,
    publishedAt: p.candidate.evidence.publishedAt, permalink: p.candidate.permalink,
    isReply: p.isReply, quoted: p.candidate.evidence.quoted, replyLevel: p.replyLevel, parentPermalink,
    ...(p.candidate.imageContext === undefined ? {} : { imageContext: p.candidate.imageContext }),
  });
  async function readPersona<T>(work: () => Promise<BrowserResult<T>>): Promise<NativePersonaResult<T>> {
    const found = await context.run(work);
    if (found.status !== "blocked") return found;
    const nativeScope = nativeFailures.get(found);
    return nativeScope === undefined ? found : { ...found, nativeScope };
  }
  const persona: NativePersonaReadPort = {
    ownerPostsPage: after => readPersona(async () => {
      if (!cursor(after)) return webBlocked("invalid_input", "native_read_cursor");
      const found = await read(`/@${account.username}`, "posts", {
        after, target: { id: account.webId, username: account.username },
      });
      if (found.status === "blocked") return found;
      const rows: NativePersonaRow[] = [];
      let imageCount = 0, bytes = 0;
      for (const p of found.value.rows.filter(own)) {
        if (!p.candidate.imageContext || !p.imageSources?.length) { rows.push(personaRow(p)); continue; }
        if (imageCount + p.imageSources.length > 4 || bytes >= 8 * 1024 * 1024) {
          rows.push(personaRow({ ...p, candidate: { ...p.candidate,
            imageContext: unavailablePostImages(p.candidate.imageContext, "limit_exceeded") } }));
          continue;
        }
        imageCount += p.imageSources.length;
        const fresh = await post(p.candidate.permalink);
        if (fresh.status === "blocked") return fresh;
        if (!sameWebPost(p, fresh.value) || p.candidate.evidence.publishedAt !== fresh.value.candidate.evidence.publishedAt ||
          p.candidate.evidence.mediaType !== fresh.value.candidate.evidence.mediaType) return missing("persona_post_changed", "target");
        const image = fresh.value.candidate.imageContext;
        if (image?.status === "ready") {
          bytes += image.images.reduce((sum, item) => sum + Buffer.byteLength(item.dataUrl), 0);
          if (bytes > 8 * 1024 * 1024) {
            rows.push(personaRow({ ...fresh.value, candidate: { ...fresh.value.candidate,
              imageContext: unavailablePostImages(image, "limit_exceeded") } }));
            continue;
          }
        }
        rows.push(personaRow(fresh.value));
      }
      return ok({
        source: "threads-native-api", ownerId: account.webId, ownerUsername: account.username,
        observedAt: now(), scope: `owner-profile:${account.webId}`, requestedAfter: after,
        nextAfter: found.value.more ? found.value.after : null, more: found.value.more,
        childrenComplete: true, rows,
      });
    }),
    authoredRepliesPage: (permalink, after) => readPersona(async () => {
      if (!cursor(after) || !postReference(permalink)) return webBlocked("invalid_input", "native_read_cursor_or_root");
      const root = await post(permalink);
      if (root.status === "blocked") return root;
      const found = await read(new URL(permalink).pathname, "replies", { after });
      if (found.status === "blocked") return found;
      if (!found.value.post || !sameWebPost(found.value.post, root.value)) return missing("persona_root_changed", "target");
      const rows: NativePersonaRow[] = [];
      for (const child of found.value.rows.filter(own)) {
        const chain = await parent(child);
        if (chain.status === "blocked") return chain;
        if (!sameWebPost(chain.value.parent, root.value)) return missing("persona_reply_parent", "target");
        rows.push(personaRow({ ...child, replyLevel: chain.value.childReplyLevel }, permalink));
      }
      return ok({
        source: "threads-native-api", ownerId: account.webId, ownerUsername: account.username,
        observedAt: now(), scope: `known-root-direct:${root.value.mediaId}`, requestedAfter: after,
        nextAfter: found.value.more ? found.value.after : null, more: found.value.more,
        childrenComplete: found.value.childrenComplete, rows,
      });
    }),
    ownedPost: permalink => readPersona(async () => {
      const found = await post(permalink);
      if (found.status === "blocked") return found;
      if (!own(found.value)) return missing("persona_author", "target");
      if (!found.value.isReply) return ok(personaRow(found.value));
      const chain = await parent(found.value);
      return chain.status === "blocked" ? chain : ok(personaRow({
        ...found.value, replyLevel: chain.value.childReplyLevel,
      }, chain.value.parent.candidate.permalink));
    }),
  };
  async function activity(limit: number): Promise<BrowserResult<ActivityScan>> {
    if (!Number.isInteger(limit) || limit < 1 || limit > 50) return webBlocked("invalid_input", "native_read_activity_limit");
    const items: ActivityScan["items"][number][] = [], ignored: ActivityScan["ignored"][number][] = [];
    const seen = new Set<string>(), cursors = new Set<string>();
    let cards = 0, after: string | null = null;
    for (let page = 0; page < 3; page++) {
      const found = await read("/activity", "activity", { after });
      if (found.status === "blocked") return found;
      const scan = parseWebNotifications({ notifications: found.value.notifications }, account, now());
      if (!scan) return missing("activity_shape", "instance");
      cards += scan.cards; ignored.push(...scan.ignored);
      for (const item of scan.items) {
        const key = reactionCardKey(item);
        if (seen.has(key)) ignored.push({ actor: item.actor, reason: "duplicate" });
        else { seen.add(key); items.push(item); observed.set(`${key}:${item.cardAt}`, JSON.stringify(item)); }
      }
      if (!found.value.more || items.length >= limit) return ok({ cards, items: items.slice(0, limit), ignored });
      if (!found.value.after || cursors.has(found.value.after)) return missing("activity_pagination", "instance");
      cursors.add(found.value.after); after = found.value.after;
    }
    return ok({ cards, items: items.slice(0, limit), ignored });
  }
  const port: NativeApiReadPort = {
    accountQualityEvidence: target => context.run(async () => {
      if (!WEB_USERNAME.test(target.username) || target.webActorId !== undefined && !WEB_ID.test(target.webActorId))
        return webBlocked("invalid_input", "native_quality_target");
      let p = [...authorProfiles.values()].find(p => p.username === target.username &&
        (target.webActorId === undefined || p.id === target.webActorId));
      if (!p) {
        let found: BrowserResult<NativeReadValue>;
        try {
          found = await read(`/@${target.username}`, "profile", { policy: "advisory",
            ...(target.webActorId === undefined ? {} : { target: { id: target.webActorId, username: target.username } }) });
        } catch (error) {
          if (error instanceof ExchangeDeadline) throw error;
          return missing("quality_profile_unavailable", "target");
        }
        if (found.status === "blocked") return found;
        p = found.value.person ?? undefined;
        if (p) {
          authorProfiles.set(p.id, p);
          if (authorProfiles.size > QUALITY_THRESHOLDS.cacheLimit) authorProfiles.delete(authorProfiles.keys().next().value!);
        }
      }
      if (!p || p.username !== target.username || target.webActorId !== undefined && p.id !== target.webActorId)
        return missing("quality_profile_association", "target");
      return ok({ ...(p.bio === undefined ? {} : { bio: p.bio }),
        ...(p.followers === undefined ? {} : { followers: p.followers }),
        ...(p.following === undefined ? {} : { following: p.following }),
        posts: authorPosts.get(p.id) ?? [] });
    }),
    relationship: target => context.run(async () => {
      const found = await profile(target);
      return found.status === "blocked" ? found : ok({
        ownerId: account.webId, ownerUsername: account.username, observedAt: now(),
        targetId: found.value.id, targetUsername: found.value.username, relation: found.value.relation,
      });
    }),
    recentOwnPosts: () => context.run(async () => {
      const before = stopped;
      const found = await read(`/@${account.username}`, "posts", { after: null, recentOwnContext: true });
      if (found.status === "blocked" && stopped && stopped !== before && stopped.failure === found) console.error(JSON.stringify({
        event: "native_read_boundary_blocked", boundary: "recent_own_posts", mode: stopped.mode,
        reason: found.reason, detail: found.detail,
      }));
      if (found.status === "blocked" && stopped === before && found.detail === "native_read_provider_rejected")
        return missing("recent_own_field", "target");
      return found.status === "blocked" ? found : ok(recentOwnPosts(account.username, "threads-native-api", now(),
        found.value.rows.filter(post => post.user.id === account.webId).map(post => ({
          id: post.candidate.id, username: post.user.username, permalink: post.candidate.permalink,
          text: post.candidate.text, publishedAt: post.candidate.evidence.publishedAt,
          original: !post.isReply && !post.candidate.evidence.quoted,
        }))));
    }),
    identity: () => context.run(async () => {
      const found = await read(`/@${account.username}`, "identity");
      return found.status === "blocked" ? found : ok(found.value.username);
    }),
    discover: (query, limit, include) => context.run(async () => {
      const before = stopped, found = await discover(query, limit, include);
      if (found.status === "blocked" && stopped && stopped !== before && stopped.failure === found) console.error(JSON.stringify({
        event: "native_read_boundary_blocked", boundary: "discovery", mode: stopped.mode,
        reason: found.reason, detail: found.detail,
        ...(stopped.mode === "post" && found.detail === "native_read_viewer_unavailable" &&
          /^\/@[a-z0-9._]{1,30}\/post\/[A-Za-z0-9_-]{1,11}$/.test(stopped.path) ? {
            path: stopped.path, ...(stopped.viewerDiagnostic === undefined ? {} : { viewerDiagnostic: stopped.viewerDiagnostic }),
          } : {}),
      }));
      return found;
    }),
    discoverHints: (query, limit, include, recent, canProbe) => context.run(async () => {
      const found = await search(query, limit, include, recent, canProbe);
      if (found.status === "blocked") return found;
      return ok(found.value.map(p => ({ id: p.candidate.id, username: p.user.username, webActorId: p.user.id,
        searchText: p.candidate.text, verify: () => context.run(() => verify(p)) }))
        .sort((a, b) => Number(recent(a.id)) - Number(recent(b.id))));
    }),
    followers: (maxPages, caughtUp) => context.run(async () => {
      if (!Number.isInteger(maxPages) || maxPages < 1 || maxPages > MAX_FOLLOWER_PAGES) return webBlocked("invalid_input", "native_read_followers_pages");
      const rows = new Map<string, NativeReadValue["members"][number]>(), conflicts = new Set<string>(), cursors = new Set<string>();
      let after: string | null = null, pages = 0, complete = false, malformed = 0;
      let documentEpoch: number | undefined;
      while (pages < maxPages) {
        if (context.followerScanBefore !== undefined && now() >= context.followerScanBefore) break;
        const found = await read(`/@${account.username}`, "followers", {
          after,
          ...(after !== null ? {
            followerContinuation: true as const,
            ...(documentEpoch === undefined ? {} : { expectedEpoch: documentEpoch }),
          } : {}),
        });
        if (found.status === "blocked") return found;
        if (found.value.documentEpoch !== undefined) documentEpoch = found.value.documentEpoch;
        pages++; malformed += found.value.malformed;
        for (const row of found.value.members) {
          if (row.id === account.webId || row.username === account.username) continue;
          const prior = rows.get(row.id);
          if (prior && JSON.stringify(prior) !== JSON.stringify(row)) conflicts.add(row.id);
          rows.set(row.id, row);
        }
        if (!found.value.more) { complete = true; break; }
        if (caughtUp?.(found.value.members.filter(row => row.id !== account.webId && row.username !== account.username))) break;
        if (context.followerScanBefore !== undefined && now() >= context.followerScanBefore) break;
        if (!found.value.after || cursors.has(found.value.after)) return missing("followers_pagination", "instance");
        cursors.add(found.value.after); after = found.value.after;
      }
      const names = new Map<string, number>();
      for (const row of rows.values()) names.set(row.username, (names.get(row.username) ?? 0) + 1);
      const members = [...rows.values()].filter(row => !conflicts.has(row.id) && names.get(row.username) === 1);
      malformed += rows.size - members.length;
      return ok({ ownerId: account.webId, ownerUsername: account.username, members, pages, complete, malformed });
    }),
    activityCards: limit => context.run(() => activity(limit)),
    inboundAuthors: limit => context.run(async () => {
      const found = await activity(limit);
      return found.status === "blocked" ? found : ok([...new Set(found.value.items.map(card => card.actor))].slice(0, limit));
    }),
    replyCards: limit => context.run(async () => {
      const found = await activity(limit);
      return found.status === "blocked" ? found : ok(found.value.items.flatMap(card => card.kind === "reply"
        ? [{ commenter: card.actor, replyPath: card.replyPath, cardAt: card.cardAt }] : []));
    }),
    commenterProof: (card, options) => context.run(async () => {
      const found = await incoming(card, options?.includeOwnReplies === true);
      return found.status === "blocked" ? found : ok(found.value.comment.evidence);
    }),
    incomingComment: card => context.run(async () => {
      const found = await incoming(card, true);
      return found.status === "blocked" ? found : ok(found.value.comment);
    }),
    observeCommentLike: card => context.run(async () => {
      const found = await incoming(card, true);
      return found.status === "blocked" ? found : ok({
        evidence: found.value.comment.evidence, liked: found.value.child.candidate.evidence.liked,
        owner: { webId: found.value.parent.user.id, username: found.value.parent.user.username },
      });
    }),
    incomingCommentState: card => context.run(async () => {
      const found = await incoming(card, true);
      return found.status === "blocked" ? found : ok({ comment: found.value.comment,
        replyLevel: found.value.replyLevel, replyable: found.value.replyable });
    }),
    incomingRepliesPage: (permalink, after) => context.run(async () => {
      const found = await repliesPage(permalink, after);
      return found.status === "blocked" ? found : ok({ after: found.value.after,
        branches: found.value.rows.map(p => p.candidate.permalink),
        rows: found.value.rows.filter(p => found.value.owned && p.user.username !== account.username).map(p => ({
          id: p.candidate.id, path: new URL(p.candidate.permalink).pathname, commenter: p.user.username })) });
    }),
    reactionEvidence: card => context.run(async () => {
      if (observed.get(`${reactionCardKey(card)}:${card.cardAt}`) !== JSON.stringify(card)) return missing("notification_not_observed", "target");
      if (card.kind === "reply") return webBlocked("invalid_input", "native_read_reply_uses_commenter");
      if (card.kind === "follow") {
        const found = await read(`/@${card.actor}`, "profile");
        if (found.status === "blocked") return found;
        const fresh = found.value.person;
        return fresh?.relation.followedBy === true && fresh.username === card.actor
          ? ok({ source: WEB_REACTION_SOURCE, kind: "follow", actor: card.actor, cardAt: card.cardAt, followedBy: true })
          : missing("not_follower", "target");
      }
      const p = await post(WEB_ORIGIN + card.parentPath);
      if (p.status === "blocked") return p;
      return p.value.user.id === account.webId && p.value.user.username === account.username &&
        p.value.candidate.evidence.publishedAt <= card.cardAt
        ? ok({ source: WEB_REACTION_SOURCE, kind: card.kind, actor: card.actor, cardAt: card.cardAt,
          parentId: p.value.candidate.id, parentPermalink: p.value.candidate.permalink }) : missing("reaction_parent", "target");
    }),
    latestPost: username => context.run(async () => {
      const original = (p: NativeApiPost) => !p.isReply && !p.candidate.evidence.quoted;
      const found = await posts(username, rows => rows.some(original));
      if (found.status === "blocked") return found;
      const latest = found.value.filter(original)
        .sort((a, b) => b.candidate.evidence.publishedAt - a.candidate.evidence.publishedAt)[0];
      if (!latest) return missing("original_unavailable", "target");
      const fresh = await post(latest.candidate.permalink);
      return fresh.status === "blocked" ? fresh : sameWebPost(latest, fresh.value) ? ok(fresh.value.candidate) : missing("latest_changed", "target");
    }),
    originalPost: async input => {
      let stage: "admission" | "input" | "feed" | "selection" | "canonical" | "profile" = "admission";
      const result = await context.run(async () => {
        stage = "input";
        if (!WEB_USERNAME.test(input.username) || !WEB_ID.test(input.postId)) return webBlocked("invalid_input", "native_read_original");
        const exact = (p: NativeApiPost) => p.candidate.id === input.postId;
        stage = "feed";
        const found = await posts(input.username, rows => rows.some(exact), input.postId);
        if (found.status === "blocked") return found;
        stage = "selection";
        const matches = found.value.filter(exact), selected = matches[0];
        if (matches.length !== 1 || !selected || selected.isReply || selected.candidate.evidence.quoted ||
          selected.user.username !== input.username || selected.candidate.username !== input.username ||
          found.value.some((p, index) => found.value.slice(0, index).some(prior =>
            (prior.candidate.id === p.candidate.id || prior.mediaId === p.mediaId || prior.providerId === p.providerId || prior.code === p.code) &&
            (prior.candidate.id !== p.candidate.id || prior.mediaId !== p.mediaId || prior.providerId !== p.providerId || prior.code !== p.code ||
              prior.user.id !== p.user.id || prior.user.username !== p.user.username) ||
            (prior.user.id === p.user.id) !== (prior.user.username === p.user.username)))) return missing("original_unavailable", "target");
        stage = "canonical";
        const fresh = await post(selected.candidate.permalink);
        if (fresh.status === "blocked") return fresh;
        const p = fresh.value;
        if (!sameWebPost(selected, p) || p.isReply || p.candidate.evidence.quoted ||
          p.candidate.evidence.publishedAt !== selected.candidate.evidence.publishedAt ||
          p.candidate.evidence.mediaType !== selected.candidate.evidence.mediaType ||
          p.candidate.evidence.textOnly !== selected.candidate.evidence.textOnly) return missing("original_changed", "target");
        stage = "profile";
        const author = await profile({ id: p.user.id, username: p.user.username });
        if (author.status === "blocked") return author;
        if (author.value.id !== p.user.id || author.value.username !== p.user.username ||
          author.value.relation.following && author.value.relation.outgoingRequest) return missing("original_relation", "target");
        return ok({ ...p.candidate, evidence: { ...p.candidate.evidence, following: author.value.relation.following } });
      });
      if (result.status === "blocked") {
        const reasons: readonly string[] = ["identity_mismatch", "missing_data", "invalid_input", "browser_error", "closed", "rate_limit"];
        const details: readonly string[] = [
          "native_read_original", "native_read_feed_post", "native_read_feed_thread", "native_read_feed_association",
          "native_read_posts_pagination", "native_read_posts_incomplete", "native_read_posts_wait", "native_read_original_unavailable",
          "native_read_original_changed", "native_read_original_relation", "native_read_profile_association",
          "native_read_profile_identity", "native_read_profile_owner", "native_read_profile", "native_read_post_association",
          "native_read_post_conflict", "native_read_post_depth", "native_read_post_depth_conflict",
          "native_read_navigation", "native_read_viewer_unavailable", "native_read_viewer", "native_read_ssr_viewer",
          "native_read_ssr_incomplete", "native_read_provider_wait", "native_read_provider_rejected", "native_read_private_profile",
          "native_read_module_unavailable", "native_read_query_contract", "native_read_query_variables", "native_read_query_cleanup",
          "native_read_query_empty", "native_read_query_timeout", "native_read_query_payload", "native_read_query_execution", "native_read_query_data",
          "native_api_closed", "concurrent_operation", "native_api_provider_wait", "native_api_unresolved_effect",
          "native_api_operation_failed", "native_api_non_error",
        ];
        console.error(JSON.stringify({ event: "native_original_read_blocked", stage,
          reason: reasons.includes(result.reason) ? result.reason : "unknown",
          detail: details.includes(result.detail) ? result.detail : "unknown" }));
      }
      return result;
    },
    persistedReply: input => context.run(async () => {
      if (!WEB_USERNAME.test(input.parentUsername) || input.parentUsername === account.username || !WEB_ID.test(input.parentId) ||
        !input.text.trim() || input.text.length > 500 || !Number.isSafeInteger(input.since) || input.since < 0 || input.since > now()) return webBlocked("invalid_input", "native_read_persisted_reply");
      const exactParent = (p: NativeApiPost) => p.candidate.id === input.parentId && !p.isReply && !p.candidate.evidence.quoted;
      if (input.permalink !== undefined) {
        const child = await post(input.permalink, { policy: "exact_receipt" });
        if (child.status === "blocked") return child;
        const p = child.value;
        if (!p.isReply || p.candidate.evidence.quoted || p.user.id !== account.webId || p.user.username !== account.username ||
          p.candidate.text !== input.text || p.candidate.evidence.publishedAt < input.since ||
          p.candidate.evidence.publishedAt > now()) return missing("own_reply_association", "target");
        const chain = await parent(p);
        if (chain.status === "blocked") return chain;
        const original = chain.value.parent;
        return exactParent(original) && original.user.username === input.parentUsername
          ? ok({ permalink: p.candidate.permalink, parent: original.candidate }) : missing("persisted_parent", "target");
      }
      // Feed paging may stop at the positive parent; the canonical reread and full reply scan below are unchanged.
      const list = await posts(input.parentUsername, rows => rows.some(exactParent));
      if (list.status === "blocked") return list;
      const parents = list.value.filter(exactParent);
      if (parents.length !== 1 || !parents[0]) return missing("persisted_parent", "target");
      const target = await post(parents[0].candidate.permalink);
      if (target.status === "blocked") return target;
      if (!sameWebPost(target.value, parents[0])) return missing("persisted_parent_changed", "target");
      const matches = new Map<string, NativeApiPost>(), cursors = new Set<string>();
      let after: string | null = null;
      for (let page = 0; page < 20; page++) {
        // Reconciliation reads an arbitrary exact original, unlike the owner-only incoming discovery port.
        const found = await read(new URL(target.value.candidate.permalink).pathname, "replies", {
          after, completeChildren: true, positiveReply: true,
        });
        if (found.status === "blocked") return found;
        if (!found.value.post || !sameWebPost(found.value.post, target.value)) return missing("persisted_parent_changed", "target");
        for (const p of found.value.rows) if (p.user.id === account.webId && p.user.username === account.username &&
          p.candidate.text === input.text && p.candidate.evidence.publishedAt >= input.since) {
          const prior = matches.get(p.candidate.id);
          if (prior && !sameWebPost(prior, p)) return missing("persisted_reply_conflict", "target");
          matches.set(p.candidate.id, p);
        }
        if (!found.value.more) {
          const child = [...matches.values()][0];
          if (matches.size !== 1 || !child) return missing("persisted_reply_ambiguous_or_absent", "target");
          const receipt = await replyReceipt(child.candidate.permalink, target.value, input.text, input.since);
          return receipt.status === "blocked" ? receipt : ok({ permalink: receipt.value.candidate.permalink, parent: target.value.candidate });
        }
        if (!found.value.after || cursors.has(found.value.after)) return missing("persisted_reply_pagination", "instance");
        cursors.add(found.value.after); after = found.value.after;
      }
      return missing("persisted_reply_incomplete", "target");
    }).then(result => {
      if (result.status === "blocked" && nativeFailures.get(result) === "instance") console.error(JSON.stringify({
        event: "native_persisted_reply_blocked", stage: input.permalink === undefined ? "inventory" : "receipt",
        reason: result.reason, detail: result.detail,
      }));
      return result;
    }),
  };
  return { port, persona, post, profile, parent, incoming, ownRepliesTo, repostState, replyReceipt };
}
