/// <reference lib="dom" />
/// <reference lib="dom.iterable" />
import type { BrowserBlocked } from "./browser";
import type { NativeApiPageInput, NativeApiPost, NativeApiProfile } from "./native-api-types";
import type { WebPerson } from "./web-api-data";

export type NativeReadInput = NativeApiPageInput & {
  readonly mode: "identity" | "post" | "upward" | "profile" | "followers" | "menu" | "replies" | "posts" | "search" | "activity";
  readonly target?: { readonly id: string; readonly username: string };
  readonly after?: string | null;
  readonly query?: string;
  /** Private exact-original projection; all other feed consumers retain complete row parsing. */
  readonly exactPostId?: string;
  /** Read-only persona context, not discovery, publication receipts or negative proof. */
  readonly recentOwnContext?: true;
  /** Fully parsed earlier feed identities remain relevant before current-page side metadata is omitted. */
  readonly exactPrior?: readonly {
    readonly fbid: string; readonly pk: string; readonly providerId: string;
    readonly code: string; readonly authorId: string; readonly username: string;
  }[];
  /** Absence requires complete inner child connections as well as bounded outer traversal. */
  readonly completeChildren?: boolean;
  /** Extra outer pages are only useful if they do not require more inner expansion requests. */
  readonly cheapReplyContinuation?: true;
  /** Cursor pages after page 0 reuse the verified owner document without full re-navigation. */
  readonly followerContinuation?: true;
  /** Document `performance.timeOrigin` from the verified initial followers page; mismatch triggers re-navigation. */
  readonly expectedEpoch?: number;
  readonly replyPrior?: readonly ReplyIdentity[];
  /** Positive reconciliation only; omitted foreign unavailable replies never prove dispatch absence. */
  readonly positiveReply?: true;
};
export type NativeReadValue = {
  readonly username: string;
  readonly post: NativeApiPost | null;
  readonly parent: NativeApiPost | null;
  readonly person: NativeApiProfile | null;
  readonly rows: readonly NativeApiPost[];
  /** Owner replies anywhere in a validated thread; never projected as direct-child rows. */
  readonly ownReplies: readonly NativeApiPost[];
  readonly members: readonly WebPerson[];
  readonly malformed: number;
  readonly more: boolean;
  readonly after: string | null;
  readonly repost: "ready" | "already" | null;
  /** Allowlisted notification fields only, for the shared pure notification parser. */
  readonly notifications: unknown;
  readonly childrenComplete: boolean;
  readonly replyIdentities?: readonly ReplyIdentity[];
  readonly replyExpansions?: number;
  /** Verified owner-profile document `performance.timeOrigin` for same-document follower pagination. */
  readonly documentEpoch?: number;
};
type ReplyIdentity = { readonly id: string; readonly mediaId: string; readonly providerId: string;
  readonly code: string; readonly authorId: string; readonly username: string };
type ReplyShapeDiagnostic = {
  readonly predicate: "record" | "identifier" | "provider_id" | "shortcode" | "info" | "author" |
    "share" | "repost" | "required_key" | "unavailable" | "boolean" | "time" | "media" | "reply_author" | "body" | "depth";
  readonly field: "node" | "fbid" | "pk" | "id" | "code" | "text_post_app_info" | "user" |
    "text_post_app_info.share_info" | "share_info.reposted_post" | "share_info.quoted_post" |
    "share_info.quoted_attachment_post" | "text_post_app_info.is_post_unavailable" | "text_post_app_info.is_reply" |
    "text_post_app_info.can_reply" | "text_post_app_info.has_viewer_replied" | "share_info.is_reposted_by_viewer" |
    "has_liked" | "taken_at" | "media_type" | "text_post_app_info.reply_to_author" | "caption" | "text_post_app_info.reply_level";
  readonly presence: "present" | "absent";
  readonly category: "undefined" | "null" | "array" | "object" | "string" | "boolean" | "number" | "bigint" | "symbol" | "function";
  /** Zero-based ordinals saturate at 255; they never disclose an unbounded count. */
  readonly outer: number;
  readonly inner: number;
  readonly unavailable: boolean;
  readonly repost: boolean;
  readonly scope: "target";
};
type PostParseDiagnostic = Omit<ReplyShapeDiagnostic, "outer" | "inner" | "scope"> & {
  /** Zero-based ordinal in the final SSR records scan, saturated at 255. */
  readonly root: number;
};
type PostAssociationDiagnostic = {
  readonly mode: NativeReadInput["mode"];
  readonly branch: "missing_root" | "conflicting_roots";
  readonly rawCandidates: "none" | "one" | "many";
  readonly parsedCandidates: "none" | "one" | "many";
  readonly matchingRoots: "none" | "one" | "many";
  readonly firstParseFailure?: PostParseDiagnostic;
  readonly scope: "target";
};
type NativeRouteKind = "home" | "profile" | "post" | "profile_replies" | "activity" | "search" | "login" | "challenge" | "other";
export type NativeNavigationObservation = {
  readonly stage: "readiness" | "read";
  readonly expectedRoute: NativeRouteKind;
  readonly observedRoute: NativeRouteKind;
  readonly documentChanged: boolean;
};
export type ReplyInventoryDetail = {
  readonly cause: "expansion_empty" | "association_mismatch" | "unsupported_shape" | "anchor_unusable" | "budget" | "has_next_after_expansion";
  readonly outerPage: number;
  readonly nestedRows: number;
  readonly endCursorPresent: boolean;
  readonly expansionAttempts: number;
};
type NativeReadFailure = BrowserBlocked & {
  readonly scope: "target" | "instance";
  readonly providerStop?: true;
  readonly fieldRejected?: true;
  readonly mediaFieldRejected?: true;
  readonly navigationDiagnostic?: NativeNavigationObservation;
  readonly replyShapeDiagnostic?: ReplyShapeDiagnostic;
  readonly replyInventoryDiagnostic?: "outer_empty" | "outer_slow" | "inner_shape" | "inner_unproven" | "inner_needs_expansion";
  /** Counts and booleans only: why an unproven nested connection stayed unproven. Never cursor values or post data. */
  readonly replyInventoryDetail?: ReplyInventoryDetail;
  readonly postAssociationDiagnostic?: PostAssociationDiagnostic;
  /** Numeric provider error fields and a fixed category only; never message text, URLs, headers or payloads. */
  readonly providerDiagnostic?: {
    readonly category: "graphql_errors" | "transport_error";
    readonly code?: number; readonly errorSubcode?: number; readonly status?: number;
    readonly statusCode?: number; readonly httpStatus?: number;
    /** GraphQL error structure only: count, whether usable data came along, one severity token and the first path segment. */
    readonly errors?: number; readonly dataPresent?: boolean;
    readonly severity?: "error" | "warning" | "critical"; readonly pathHead?: string;
    /** Schema field names of the first error path (indices dropped), so a field-level rejection names its field. */
    readonly pathFields?: readonly string[];
  };
  readonly moduleDiagnostic?: {
    readonly stage: "artifact" | "resource" | "execution";
    readonly outcome: "unavailable" | "rejected" | "timeout" | "contract";
    readonly readyState: DocumentReadyState;
    readonly missingMethod?: "getRequest" | "createOperationDescriptor" | "execute";
    readonly missingDependency?: "provided_variables";
  };
  readonly queryExecutionDiagnostic?: {
    readonly stage: "request" | "descriptor" | "execute" | "subscribe";
    readonly errorKind: "type_error" | "error" | "non_error";
    readonly contractMethodMissing: boolean;
  };
  readonly viewerDiagnostic?: {
    readonly readyState: DocumentReadyState;
    readonly waitEntered: boolean;
    readonly waitElapsedMs: number;
    readonly loaderPresent: boolean;
    readonly modulePresent: boolean;
    readonly viewerRecord: boolean;
    readonly idWellformed: boolean;
    readonly usernameWellformed: boolean;
    readonly idMatches: boolean;
    readonly usernameMatches: boolean;
    readonly routeMatches: boolean;
    readonly sameDocument: boolean;
  };
};
type NativeReadResult<T> = { readonly status: "ok"; readonly value: T } | NativeReadFailure;

/** Serialized into the single owned page. No imported executable code or action surfaces.
 * Native descriptors supply persisted IDs and provided variables; only this finite read table executes.
 * SIZE_OK: one serialized function preserves a single document epoch across viewer, SSR, keyed ancestry
 * and native-query checks. Imported executable helpers are unavailable inside page.evaluate; splitting
 * this into RPCs would add cross-call epoch proof seams or duplicate canonical validators.
 * Provider objects are parsed here and never returned wholesale to the host. */
export async function readNativeApiPage(input: NativeReadInput): Promise<NativeReadResult<NativeReadValue>> {
  const fail = (detail: string, reason: BrowserBlocked["reason"] = "missing_data",
    scope: NativeReadFailure["scope"] = "instance"): NativeReadFailure => ({ status: "blocked", reason, detail: `native_read_${detail}`, scope });
  const targetFailure = (detail: string) => fail(detail, "missing_data", "target");
  const ok = (value: NativeReadValue): NativeReadResult<NativeReadValue> => ({ status: "ok", value });
  const record = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
  const id = (v: unknown): v is string => typeof v === "string" && /^[1-9]\d{0,63}$/.test(v);
  const name = (v: unknown): v is string => typeof v === "string" && /^[a-z0-9._]{1,30}$/.test(v);
  const field = (v: unknown, key: string): unknown => record(v) || typeof v === "function" ? Reflect.get(v, key) : undefined;
  const call = (v: unknown, key: string, args: unknown[]): unknown => {
    const fn = field(v, key);
    if (typeof fn !== "function") throw new TypeError("native_read_contract");
    return Reflect.apply(fn, v, args);
  };
  const load = (module: string): unknown => {
    try { return call(window, "require", [module]); } catch { return undefined; }
  };
  const route = () => location.origin === "https://www.threads.com" && location.pathname.replace(/\/$/, "") === input.path;
  const entryDocument = document, entryEpoch = performance.timeOrigin, enteredAt = performance.now();
  // Return only fixed labels, never any part of a username, shortcode, id, origin or query.
  const routeKind = (path: string): NativeRouteKind => {
    if (path === "/") return "home";
    if (/^\/@[a-z0-9._]{1,30}\/post\/[\w-]+\/?$/i.test(path)) return "post";
    if (/^\/@[a-z0-9._]{1,30}\/replies\/?$/i.test(path)) return "profile_replies";
    if (/^\/@[a-z0-9._]{1,30}\/?$/i.test(path)) return "profile";
    if (/^\/activity(?:\/|$)/i.test(path)) return "activity";
    if (/^\/search(?:\/|$)/i.test(path)) return "search";
    if (/^\/login(?:\/|$)/i.test(path)) return "login";
    if (/^\/challenge(?:\/|$)/i.test(path)) return "challenge";
    return "other";
  };
  let stage: NativeNavigationObservation["stage"] = "readiness";
  const navigationFailure = (documentChanged: boolean): NativeReadFailure => ({
    ...fail("navigation"), navigationDiagnostic: {
      stage, expectedRoute: routeKind(input.path), observedRoute: routeKind(location.pathname), documentChanged,
    },
  });
  let waitEntered = false, waitElapsedMs = 0;
  const identity = (final = false): NativeReadFailure | null => {
    if (document !== entryDocument || performance.timeOrigin !== entryEpoch ||
      (input.expectedEpoch !== undefined && entryEpoch !== input.expectedEpoch)) return navigationFailure(true);
    const ownProfileRedirect = location.origin === "https://www.threads.com" &&
      location.pathname.replace(/\/$/, "") === `/@${input.account.username}` &&
      /^\/@([a-z0-9._]{1,30})\/post\/[A-Za-z0-9_-]{1,11}$/.exec(input.path)?.[1] === input.account.username;
    if (!route() && !ownProfileRedirect) return navigationFailure(false);
    const shared = load("BarcelonaSharedData"), owner = field(shared, "viewer");
    const ownerId = field(owner, "id"), ownerUsername = field(owner, "username");
    if (!record(owner) || !id(ownerId) || !name(ownerUsername)) {
      const failure = fail("viewer_unavailable");
      return final ? { ...failure, viewerDiagnostic: {
        readyState: document.readyState, waitEntered, waitElapsedMs,
        loaderPresent: typeof field(window, "require") === "function", modulePresent: shared !== undefined && shared !== null,
        viewerRecord: record(owner), idWellformed: id(ownerId), usernameWellformed: name(ownerUsername),
        idMatches: ownerId === input.account.webId, usernameMatches: ownerUsername === input.account.username,
        routeMatches: route(), sameDocument: document === entryDocument && performance.timeOrigin === entryEpoch,
      } } : failure;
    }
    if (ownerId !== input.account.webId || ownerUsername !== input.account.username) return fail("viewer", "identity_mismatch");
    // This proves only this own target is unavailable, never deletion or an absent reply parent.
    return ownProfileRedirect ? targetFailure("own_post_profile_redirect") : null;
  };
  // Commit navigation leaves document transfer in flight: retain the SDK's 30-second document bound.
  // Each data wait gets its existing 8 seconds only after parsing; valid data always wins immediately.
  const waitForReadiness = (ready: () => boolean, settled?: Promise<unknown>, budgetMs?: number) => new Promise<void>(resolve => {
    let done = false, transferring = entryDocument.readyState === "loading";
    const finish = () => {
      if (done) return;
      done = true; observer.disconnect(); clearTimeout(timer);
      entryDocument.removeEventListener("DOMContentLoaded", check);
      entryDocument.removeEventListener("readystatechange", check); resolve();
    };
    const check = () => {
      if (done) return;
      if (!route() || document !== entryDocument || performance.timeOrigin !== entryEpoch ||
        identity()?.reason === "identity_mismatch" || ready()) { finish(); return; }
      if (budgetMs === undefined && transferring && entryDocument.readyState !== "loading") {
        transferring = false; clearTimeout(timer); timer = setTimeout(finish, 8_000);
      }
    };
    const observer = new MutationObserver(check);
    let timer = setTimeout(finish, budgetMs ??
      (transferring ? Math.max(0, 30_000 - (performance.now() - enteredAt)) : 8_000));
    entryDocument.addEventListener("DOMContentLoaded", check);
    entryDocument.addEventListener("readystatechange", check);
    observer.observe(entryDocument, { childList: true, subtree: true, characterData: true });
    void settled?.then(check, check);
    check();
  });
  if (identity()?.detail === "native_read_viewer_unavailable" && route()) {
    waitEntered = true;
    const started = performance.now();
    await waitForReadiness(() => identity()?.detail !== "native_read_viewer_unavailable");
    const elapsed = performance.now() - started;
    waitElapsedMs = Number.isFinite(elapsed) ? Math.min(38_000, Math.max(0, elapsed)) : 0;
  }
  const denied = identity(true);
  if (denied) return denied;
  stage = "read";
  const value: NativeReadValue = { username: input.account.username, post: null, parent: null, person: null,
    rows: [], ownReplies: [], members: [], malformed: 0, more: false, after: null, repost: null, notifications: null, childrenComplete: true };
  if (input.mode === "identity") return ok(value);
  const person = (raw: unknown): WebPerson | null => {
    if (!record(raw) || !id(raw.pk) || !name(raw.username)) return null;
    const status = raw.friendship_status;
    const count = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v >= 0;
    return { id: raw.pk, username: raw.username,
      ...(typeof raw.biography === "string" && raw.biography.length <= 4096 ? { bio: raw.biography } : {}),
      ...(count(raw.follower_count) ? { followers: raw.follower_count } : {}),
      ...(count(raw.following_count) ? { following: raw.following_count } : {}),
      relation: record(status) &&
      typeof status.followed_by === "boolean" && typeof status.following === "boolean" &&
      typeof status.outgoing_request === "boolean" ? { followedBy: status.followed_by,
        following: status.following, outgoingRequest: status.outgoing_request } : null };
  };
  const codeId = (code: string): string | null => {
    if (!/^[A-Za-z0-9_-]{1,11}$/.test(code) || code.startsWith("A")) return null;
    const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
    let number = 0n;
    for (const character of code) number = number * 64n + BigInt(alphabet.indexOf(character));
    return /^[1-9]\d{0,18}$/.test(number.toString()) ? number.toString() : null;
  };
  let replyShapeDiagnostic: ReplyShapeDiagnostic | undefined;
  let postParseDiagnostic: PostParseDiagnostic | undefined;
  const parse = (raw: unknown, position?: readonly [outer: number, inner: number, nodePresent: boolean],
    rootOrdinal?: number): NativeApiPost | null => {
    // Reply positions and matching raw-code SSR ordinals describe separate parse contexts.
    const reject = (predicate: ReplyShapeDiagnostic["predicate"], key: ReplyShapeDiagnostic["field"], container: unknown): null => {
      if (position && replyShapeDiagnostic === undefined) {
        const name = key.slice(key.lastIndexOf(".") + 1);
        const v = field(container, name), info = field(raw, "text_post_app_info");
        replyShapeDiagnostic = {
          predicate, field: key,
          presence: (key === "node" ? position[2] : record(container) && name in container) ? "present" : "absent",
          category: v === null ? "null" : Array.isArray(v) ? "array" : typeof v,
          outer: Math.min(position[0], 255), inner: Math.min(position[1], 255),
          unavailable: field(info, "is_post_unavailable") === true,
          repost: record(field(field(info, "share_info"), "reposted_post")), scope: "target",
        };
      }
      if (rootOrdinal !== undefined && postParseDiagnostic === undefined) {
        const name = key.slice(key.lastIndexOf(".") + 1);
        const v = field(container, name), info = field(raw, "text_post_app_info");
        postParseDiagnostic = {
          predicate, field: key, presence: record(container) && name in container ? "present" : "absent",
          category: v === null ? "null" : Array.isArray(v) ? "array" : typeof v,
          root: Math.min(rootOrdinal, 255),
          unavailable: field(info, "is_post_unavailable") === true,
          repost: record(field(field(info, "share_info"), "reposted_post")),
        };
      }
      return null;
    };
    if (!record(raw)) return reject("record", "node", { node: raw });
    if (!id(raw.fbid)) return reject("identifier", "fbid", raw);
    if (!id(raw.pk)) return reject("identifier", "pk", raw);
    if (typeof raw.id !== "string" || !raw.id || raw.id.length > 256) return reject("provider_id", "id", raw);
    if (typeof raw.code !== "string" || codeId(raw.code) !== raw.pk) return reject("shortcode", "code", raw);
    if (!record(raw.text_post_app_info)) return reject("info", "text_post_app_info", raw);
    const user = person(raw.user), info = raw.text_post_app_info, share = info.share_info;
    if (!user) return reject("author", "user", raw);
    if (position && (input.positiveReply || input.completeChildren) &&
      (user.id === input.account.webId) !== (user.username === input.account.username)) return reject("author", "user", raw);
    if (!record(share)) return reject("share", "text_post_app_info.share_info", info);
    if (share.reposted_post !== null) return reject("repost", "share_info.reposted_post", share);
    if (!("quoted_post" in share)) return reject("required_key", "share_info.quoted_post", share);
    if (!("quoted_attachment_post" in share)) return reject("required_key", "share_info.quoted_attachment_post", share);
    if (info.is_post_unavailable === true && !(position && input.positiveReply &&
      user.id !== input.account.webId && user.username !== input.account.username))
      return reject("unavailable", "text_post_app_info.is_post_unavailable", info);
    if (typeof info.is_reply !== "boolean") return reject("boolean", "text_post_app_info.is_reply", info);
    if (typeof info.can_reply !== "boolean") return reject("boolean", "text_post_app_info.can_reply", info);
    if (typeof info.has_viewer_replied !== "boolean") return reject("boolean", "text_post_app_info.has_viewer_replied", info);
    if (typeof share.is_reposted_by_viewer !== "boolean") return reject("boolean", "share_info.is_reposted_by_viewer", share);
    if (typeof raw.has_liked !== "boolean") return reject("boolean", "has_liked", raw);
    if (typeof raw.taken_at !== "number" || !Number.isSafeInteger(raw.taken_at) || raw.taken_at <= 0 ||
      !Number.isSafeInteger(raw.taken_at * 1000) || raw.taken_at * 1000 > input.now) return reject("time", "taken_at", raw);
    const media = raw.media_type, replyAuthor = info.reply_to_author;
    if (media !== 1 && media !== 2 && media !== 8 && media !== 19) return reject("media", "media_type", raw);
    if (info.is_reply ? !record(replyAuthor) || !name(replyAuthor.username) : replyAuthor !== null)
      return reject("reply_author", "text_post_app_info.reply_to_author", info);
    const text = record(raw.caption) && typeof raw.caption.text === "string" ? raw.caption.text :
      raw.caption === null && media !== 19 && record(info.text_fragments) &&
        Array.isArray(info.text_fragments.fragments) && info.text_fragments.fragments.length === 0 ? "" : null;
    if (text === null) return reject("body", "caption", raw);
    const level = info.reply_level;
    if (level != null && (typeof level !== "number" || !Number.isSafeInteger(level) ||
      level < 0 || (info.is_reply ? level === 0 : level !== 0))) return reject("depth", "text_post_app_info.reply_level", info);
    const permalink = `https://www.threads.com/@${user.username}/post/${raw.code}`;
    const hasMedia = media !== 19 || raw.carousel_media !== null;
    const imageSources: string[] = [];
    let imageReason: "missing_media" | "unsupported_media" | "incomplete_media" | "unsafe_source" | "limit_exceeded" = "missing_media";
    if (hasMedia) {
      const slides = media === 1 ? [raw] : media === 8 && Array.isArray(raw.carousel_media) ? raw.carousel_media : [];
      if (media !== 1 && media !== 8) imageReason = "unsupported_media";
      else if (slides.length > 4) imageReason = "limit_exceeded";
      else if (slides.length > 0) {
        for (const slide of slides) {
          if (!record(slide) || slide.media_type !== 1 || !record(slide.image_versions2) ||
            !Array.isArray(slide.image_versions2.candidates) || slide.image_versions2.candidates.length > 32) {
            imageReason = "incomplete_media"; break;
          }
          const candidate = slide.image_versions2.candidates.find(item => record(item) && typeof item.url === "string" &&
            item.url.length <= 4096 && typeof item.width === "number" && typeof item.height === "number" &&
            Number.isSafeInteger(item.width) && Number.isSafeInteger(item.height) &&
            item.width > 0 && item.height > 0 && item.width <= 8192 && item.height <= 8192 &&
            item.width * item.height <= 16_000_000);
          if (!record(candidate) || typeof candidate.url !== "string") { imageReason = "missing_media"; break; }
          try {
            const url = new URL(candidate.url);
            if (url.protocol !== "https:" || url.username || url.password || url.port || url.hash ||
              !/^(?:[a-z0-9-]+\.)+(?:cdninstagram\.com|fbcdn\.net)$/.test(url.hostname)) {
              imageReason = "unsafe_source"; break;
            }
            imageSources.push(candidate.url);
          } catch { imageReason = "unsafe_source"; break; }
        }
        if (imageSources.length !== slides.length) imageSources.length = 0;
      }
    }
    return { mediaId: raw.pk, providerId: raw.id, code: raw.code, user, isReply: info.is_reply,
      ...(imageSources.length ? { imageSources } : {}),
      replyToUsername: record(replyAuthor) && name(replyAuthor.username) ? replyAuthor.username : null,
      replyLevel: typeof level === "number" ? level : null,
      candidate: { id: raw.fbid, username: user.username, webActorId: user.id, text,
        permalink,
        ...(hasMedia ? { imageContext: { status: "unavailable" as const, reason: imageReason,
          source: "threads-native-api" as const, observerWebId: input.account.webId, observerUsername: input.account.username,
          authorWebId: user.id, authorUsername: user.username, permalink, observedAt: input.now } } : {}),
        evidence: { publishedAt: raw.taken_at * 1000, mediaType: media,
          textOnly: media === 19 && raw.carousel_media === null,
          quoted: share.quoted_post !== null || share.quoted_attachment_post !== null,
          canReply: info.can_reply, replied: info.has_viewer_replied, liked: raw.has_liked,
          reposted: share.is_reposted_by_viewer,
          ...(user.relation === null ? {} : { following: user.relation.following }) } } };
  };
  const connection = (raw: unknown, cursorRequired = true) => {
    if (!record(raw) || !Array.isArray(raw.edges) || !record(raw.page_info) ||
      typeof raw.page_info.has_next_page !== "boolean") return null;
    const more = raw.page_info.has_next_page, after = raw.page_info.end_cursor;
    if (after !== null && (typeof after !== "string" || !/^[\x21-\x7e]{1,4096}$/.test(after)) ||
      cursorRequired && more && (after === null || after === input.after)) return null;
    return { edges: raw.edges, more, after: typeof after === "string" ? after : null };
  };
  const records: Record<string, unknown>[] = [];
  const ssrViewers = new Set<string>();
  let bounded = false, visited = 0;
  const visit = (raw: unknown, depth = 0): void => {
    if (++visited > 150_000 || depth > 90) { bounded = true; return; }
    if (Array.isArray(raw)) {
      if (raw[0] === "BarcelonaSharedData" && record(raw[2]) && record(raw[2].viewer)) {
        const owner = raw[2].viewer;
        ssrViewers.add(`${String(owner.id)}:${String(owner.username)}`);
      }
      for (const item of raw) visit(item, depth + 1);
      return;
    }
    if (!record(raw)) return;
    if (record(raw.user) || record(raw.text_post_app_info) || id(raw.pk)) records.push(raw);
    for (const [key, item] of Object.entries(raw)) {
      if (!/token|cookie|password|csrf|lsd|dtsg|secret/i.test(key)) visit(item, depth + 1);
    }
  };
  const scan = () => {
    records.length = 0; ssrViewers.clear(); visited = 0; bounded = false;
    for (const script of document.querySelectorAll('script[type="application/json"]')) {
      try { visit(JSON.parse(script.textContent ?? "")); } catch (error) { if (!(error instanceof SyntaxError)) throw error; }
    }
  };
  const skipSsrScan = input.mode === "followers" && input.followerContinuation === true &&
    input.expectedEpoch !== undefined && entryEpoch === input.expectedEpoch;
  if (!skipSsrScan) scan();
  const postMode = ["post", "upward", "menu", "replies"].includes(input.mode);
  const requestedCode = input.path.slice(input.path.lastIndexOf("/") + 1);
  let rawCandidates = 0, parsedCandidates = 0;
  const roots = () => {
    // Hydration probes must not contribute predicates or counts to the final association guard.
    rawCandidates = 0; parsedCandidates = 0; postParseDiagnostic = undefined;
    return records.flatMap((raw, ordinal) => {
      const matchingCode = postMode && raw.code === requestedCode;
      if (matchingCode) rawCandidates++;
      const post = parse(raw, undefined, matchingCode ? ordinal : undefined);
      if (matchingCode && post) parsedCandidates++;
      return post?.candidate.permalink === `https://www.threads.com${input.path}` ? [{ raw, post }] : [];
    });
  };
  if (postMode && roots().length === 0) {
    await waitForReadiness(() => { scan(); return roots().length > 0 || bounded ||
      [...ssrViewers].some(owner => owner !== `${input.account.webId}:${input.account.username}`); });
  }
  const scannedIdentity = identity(true);
  if (scannedIdentity) return scannedIdentity;
  if (bounded) return targetFailure("ssr_incomplete");
  if ([...ssrViewers].some(owner => owner !== `${input.account.webId}:${input.account.username}`)) return fail("ssr_viewer", "identity_mismatch");
  const found = roots();
  let root = found[0];
  if (postMode && (!root || found.some(other => JSON.stringify({ ...other.post, replyLevel: null }) !==
    JSON.stringify({ ...root?.post, replyLevel: null })))) {
    const bucket = (count: number) => count === 0 ? "none" : count === 1 ? "one" : "many";
    return { ...targetFailure("post_association"), postAssociationDiagnostic: {
      mode: input.mode, branch: root ? "conflicting_roots" : "missing_root",
      rawCandidates: bucket(rawCandidates), parsedCandidates: bucket(parsedCandidates), matchingRoots: bucket(found.length),
      ...(!root && postParseDiagnostic ? { firstParseFailure: postParseDiagnostic } : {}), scope: "target",
    } };
  }
  if (root) {
    // A partial keyed record may carry ancestry, but conflicting identity/content must never be ignored.
    const selected = root.post;
    const sameCode = records.filter(raw => record(raw.text_post_app_info) && (raw.code === selected.code || raw.pk === selected.mediaId ||
      raw.id === selected.providerId || raw.fbid === selected.candidate.id));
    const levels = new Set<number>(found.flatMap(item => item.post.replyLevel === null ? [] : [item.post.replyLevel]));
    for (const raw of sameCode) {
      if (raw.pk !== undefined && raw.pk !== selected.mediaId || raw.id !== undefined && raw.id !== selected.providerId ||
        raw.code !== undefined && raw.code !== selected.code || raw.fbid !== undefined && raw.fbid !== selected.candidate.id ||
        record(raw.user) && (raw.user.pk !== undefined && raw.user.pk !== selected.user.id ||
          raw.user.username !== undefined && raw.user.username !== selected.user.username)) return targetFailure("post_conflict");
      const info = raw.text_post_app_info;
      if (!record(info)) return targetFailure("post_conflict");
      if (info.is_reply !== undefined && info.is_reply !== selected.isReply ||
        info.can_reply !== undefined && info.can_reply !== selected.candidate.evidence.canReply ||
        info.has_viewer_replied !== undefined && info.has_viewer_replied !== selected.candidate.evidence.replied ||
        raw.has_liked !== undefined && raw.has_liked !== selected.candidate.evidence.liked ||
        record(raw.caption) && raw.caption.text !== undefined && raw.caption.text !== selected.candidate.text ||
        raw.taken_at !== undefined && raw.taken_at !== selected.candidate.evidence.publishedAt / 1000) return targetFailure("post_conflict");
      const share = info.share_info;
      if (record(share) && (share.reposted_post !== undefined && share.reposted_post !== null ||
        share.is_reposted_by_viewer !== undefined && share.is_reposted_by_viewer !== selected.candidate.evidence.reposted ||
        "quoted_post" in share && "quoted_attachment_post" in share &&
          (share.quoted_post !== null || share.quoted_attachment_post !== null) !== selected.candidate.evidence.quoted)) return targetFailure("post_conflict");
      if (info.reply_level != null) {
        if (typeof info.reply_level !== "number" || !Number.isSafeInteger(info.reply_level) ||
          info.reply_level < 0 || (selected.isReply ? info.reply_level === 0 : info.reply_level !== 0)) return targetFailure("post_depth");
        levels.add(info.reply_level);
      }
    }
    if (levels.size > 1) return targetFailure("post_depth_conflict");
    root = { ...root, post: { ...selected, replyLevel: [...levels][0] ?? selected.replyLevel } };
    if (input.mode === "post") return ok({ ...value, post: root.post });
  }
  const table = {
    upward: ["BarcelonaPostPageUpwardQuery", { postID: root?.post.mediaId }],
    menu: ["BarcelonaRepostMenuPopoverQuery", { mediaID: root?.post.mediaId }],
    replies: ["BarcelonaPostPageDirectRepliesRefetchQuery", {
      postID: root?.post.mediaId, first: 4, after: input.after ?? null, filterType: null, sortOrder: "recent" }],
    profile: ["BarcelonaProfilePageDirectQuery", { userID: input.target?.id, showLinkedIGStats: false }],
    followers: ["BarcelonaFriendshipsFollowersTabQuery", { userID: input.account.webId, first: 20, after: input.after ?? null }],
    posts: ["BarcelonaProfileThreadsTabDirectQuery", {}],
    // Initial load is the entrypoint query (no `first`); only a real cursor uses the refetchable pagination query.
    search: input.after == null
      ? ["BarcelonaSearchResultsQuery", { query: input.query, recent: 1, search_surface: "default" }] as const
      : ["BarcelonaSearchResultsRefetchableQuery", { query: input.query, first: 10, recent: 1, search_surface: "default", after: input.after }] as const,
    activity: ["BarcelonaActivityFeedV2ListPaginationQuery", { first: 20, after: input.after ?? null, selected_filters: null }],
  } as const;
  if (input.mode === "post") return fail("mode", "invalid_input");
  const [operationName, initialVariables] = table[input.mode];
  let variables: Record<string, unknown> = { ...initialVariables };
  let target = input.target;
  if (input.mode === "posts" || input.mode === "profile" && !target) {
    const handle = /^\/@([a-z0-9._]{1,30})$/.exec(input.path)?.[1];
    let people = records.flatMap(raw => { const p = person(raw); return p !== null && p.username === handle ? [p] : []; });
    if (input.mode === "posts" && people.length === 0 && document.readyState === "loading") {
      await waitForReadiness(() => { scan(); return records.some(raw => person(raw)?.username === handle) || bounded ||
        [...ssrViewers].some(owner => owner !== `${input.account.webId}:${input.account.username}`); });
      scan();
      const fresh = identity(true);
      if (fresh) return fresh;
      if (bounded) return targetFailure("ssr_incomplete");
      if ([...ssrViewers].some(owner => owner !== `${input.account.webId}:${input.account.username}`)) return fail("ssr_viewer", "identity_mismatch");
      people = records.flatMap(raw => { const p = person(raw); return p !== null && p.username === handle ? [p] : []; });
    }
    const ids = new Set(people.map(p => p.id));
    if (ids.size !== 1) return targetFailure("profile_identity");
    if (!people[0] || !handle) return targetFailure("profile_identity");
    if (input.target && (people[0].id !== input.target.id || handle !== input.target.username)) {
      return fail("profile_owner", "identity_mismatch");
    }
    target = { id: people[0].id, username: handle };
    variables = input.mode === "posts"
      ? { userID: target.id, first: 12, after: input.after ?? null, allow_page_info_for_lox_user: false }
      : { userID: target.id, showLinkedIGStats: false };
  }
  if (input.mode === "upward" && root) {
    const linked = records.filter(raw => raw.id === root.post.providerId && raw.pk === root.post.mediaId &&
      (raw.code === undefined || raw.code === root.post.code) && record(raw.user) && raw.user.pk === root.post.user.id &&
      (raw.user.username === undefined || raw.user.username === root.post.user.username) && record(raw.text_post_app_info) &&
      record(raw.text_post_app_info.containing_thread));
    if (linked.length) {
      // SSR is the explicitly selected ancestry substrate when the keyed record is present.
      const first = linked[0];
      if (linked.some(raw => JSON.stringify(raw) !== JSON.stringify(first))) return targetFailure("parent_conflict");
      return ancestry(first);
    }
  }
  function ancestry(raw: unknown): NativeReadResult<NativeReadValue> {
    if (!root || !record(raw) || raw.id !== root.post.providerId || raw.pk !== root.post.mediaId ||
      raw.code !== undefined && raw.code !== root.post.code || !record(raw.user) || raw.user.pk !== root.post.user.id ||
      raw.user.username !== undefined && raw.user.username !== root.post.user.username ||
      !record(raw.text_post_app_info)) return targetFailure("parent_child_association");
    const info = raw.text_post_app_info, level = info.reply_level, chain = info.containing_thread;
    if (info.is_reply !== true || !root.post.isReply || typeof level !== "number" ||
      !Number.isSafeInteger(level) || level < 1 || root.post.replyLevel !== null && root.post.replyLevel !== level ||
      !record(chain)) return targetFailure("parent_depth");
    const posts = connection(chain.posts), ids = field(chain.post_ids, "edges");
    if (!posts || posts.more || !Array.isArray(ids)) return targetFailure("parent_incomplete");
    const keys = ids.map(edge => field(field(edge, "node"), "pk"));
    const ancestors = posts.edges.map(edge => parse(field(edge, "node")));
    if (keys.some(key => !id(key)) || new Set(keys).size !== keys.length || ancestors.length !== keys.length ||
      ancestors.some(post => post === null || !keys.includes(post.mediaId)) ||
      new Set(ancestors.map(post => post?.mediaId)).size !== ancestors.length) return targetFailure("parent_membership");
    const parents = ancestors.filter(post => post?.replyLevel === level - 1);
    const parent = parents.length === 1 ? parents[0] : null;
    if (!parent || parent.candidate.username !== root.post.replyToUsername ||
      parent.mediaId === root.post.mediaId || parent.candidate.evidence.publishedAt > root.post.candidate.evidence.publishedAt ||
      level === 1 && (parent.isReply || parent.replyLevel !== 0)) return targetFailure("parent_level");
    return ok({ ...value, post: { ...root.post, replyLevel: level }, parent });
  }
  async function query(operationName: string, variables: Record<string, unknown>): Promise<NativeReadResult<unknown>> {
    const aliases = [`${operationName}.graphql`, `${operationName}.threads.graphql`];
    const resourceRoot = input.mode === "followers" ? "BarcelonaFriendshipsDialog.react" :
      input.mode === "menu" ? "BarcelonaRepostMenuPopover.react" :
      input.mode === "profile" ? "BarcelonaProfilePage.react" :
      input.mode === "search" ? "BarcelonaSearchResultsColumn.react" : null;
    const moduleFailure = (stage: NonNullable<NativeReadFailure["moduleDiagnostic"]>["stage"],
      outcome: NonNullable<NativeReadFailure["moduleDiagnostic"]>["outcome"]): NativeReadFailure => ({
        // A validated profile's absent resource is local to that document. Shared loader,
        // descriptor and execution contract failures still stop the reader instance.
        ...fail("module_unavailable", "missing_data", input.mode === "profile" && target !== undefined &&
          (stage === "resource" && (outcome === "timeout" || outcome === "rejected") ||
            stage === "artifact" && outcome === "unavailable") ? "target" : "instance"),
        moduleDiagnostic: { stage, outcome, readyState: document.readyState },
      });
    let artifact: unknown, resource: unknown;
    const capability = () => {
      artifact = load(aliases[0] ?? "") ?? load(aliases[1] ?? "");
      const resourceModule = load("JSResourceForInteraction");
      resource = field(resourceModule, "default") ?? resourceModule;
      return Boolean(artifact || resourceRoot && typeof resource === "function");
    };
    if (!capability()) {
      await waitForReadiness(capability);
      const fresh = identity(true);
      if (fresh) return fresh;
      capability();
    }
    if (!artifact) {
      // These exact resource roots loaded their query artifacts in the retained runtime read.
      // Loading code never renders the component or invokes its entrypoint/preload helpers.
      const loadResource = resource;
      if (!resourceRoot || typeof loadResource !== "function") return moduleFailure("artifact", "timeout");
      const state: { outcome: "ready" | "rejected" | "timeout" } = { outcome: "timeout" };
      let settled: Promise<void>;
      try {
        const reference: unknown = Reflect.apply(loadResource, undefined, [resourceRoot]);
        if (typeof field(reference, "load") !== "function") return moduleFailure("resource", "contract");
        settled = Promise.resolve(call(reference, "load", [])).then(
          () => { state.outcome = "ready"; }, () => { state.outcome = "rejected"; });
      } catch { return moduleFailure("resource", "rejected"); }
      const resourceReady = () => {
        artifact = load(aliases[0] ?? "") ?? load(aliases[1] ?? "");
        return Boolean(artifact) || state.outcome !== "timeout";
      };
      // Profile code loading gets one fixed bound; parsing must not shorten or restart it.
      if (!resourceReady()) await waitForReadiness(resourceReady, settled, input.mode === "profile" ? 30_000 : undefined);
      const fresh = identity(true);
      if (fresh) return fresh;
      artifact = load(aliases[0] ?? "") ?? load(aliases[1] ?? "");
      if (!artifact && state.outcome !== "ready") return moduleFailure("resource", state.outcome);
      if (!artifact) return { ...moduleFailure("artifact", "unavailable"), detail: "native_read_query_contract" };
    }
    const params = field(artifact, "params"), operation = field(artifact, "operation");
    if (field(artifact, "kind") !== "Request" || field(params, "name") !== operationName ||
      field(params, "operationKind") !== "query" || !id(field(params, "id")) ||
      !Array.isArray(field(operation, "argumentDefinitions"))) {
      return { ...moduleFailure("artifact", "contract"), detail: "native_read_query_contract" };
    }
    const args = field(operation, "argumentDefinitions") as unknown[];
    if (Object.keys(variables).some(key => !args.some(arg => field(arg, "name") === key)) ||
      Object.values(variables).some(v => v === undefined)) return fail("query_variables");
    let runtime: unknown, environment: unknown;
    let preparation:
      | { readonly status: "ready"; readonly descriptor: unknown }
      | { readonly status: "failed"; readonly stage: "request" | "descriptor"; readonly error: unknown }
      | undefined;
    const executionReady = () => {
      if (preparation !== undefined) return true;
      runtime = load("RelayRuntime"); environment = load("BarcelonaRelayEnvironment");
      if (typeof field(runtime, "getRequest") !== "function" ||
        typeof field(runtime, "createOperationDescriptor") !== "function" ||
        typeof field(environment, "execute") !== "function") return false;
      let stage: "request" | "descriptor" = "request";
      try {
        const request = call(runtime, "getRequest", [artifact]);
        stage = "descriptor";
        const descriptor = call(runtime, "createOperationDescriptor", [request, variables, { force: true }]);
        preparation = { status: "ready", descriptor };
      } catch (error) {
        const message = record(error) ? Object.getOwnPropertyDescriptor(error, "message")?.value : undefined;
        // Native provided variables can precede their streamed gatekeeper configuration.
        if (stage === "descriptor" && typeof message === "string" &&
          /^Minified invariant #11797(?:;|$)/.test(message)) return false;
        preparation = { status: "failed", stage, error };
      }
      return true;
    };
    if (!executionReady()) {
      await waitForReadiness(executionReady);
      const fresh = identity(true);
      if (fresh) return fresh;
      executionReady();
    }
    const prepared = preparation;
    if (prepared === undefined) {
      const missingMethod = typeof field(runtime, "getRequest") !== "function" ? "getRequest" :
        typeof field(runtime, "createOperationDescriptor") !== "function" ? "createOperationDescriptor" :
        typeof field(environment, "execute") !== "function" ? "execute" : undefined;
      return { ...moduleFailure("execution", "timeout"), moduleDiagnostic: {
        stage: "execution", outcome: "timeout", readyState: document.readyState,
        ...(missingMethod === undefined ? { missingDependency: "provided_variables" } : { missingMethod }),
      } };
    }
    const prior = identity(true);
    if (prior) return prior;
    type ErrorFacts = Pick<NonNullable<NativeReadFailure["providerDiagnostic"]>, "errors" | "dataPresent" | "severity" | "pathHead" | "pathFields">;
    const providerFailure = (raw: unknown, category: "graphql_errors" | "transport_error", facts: ErrorFacts = {}): NativeReadFailure => {
      const numbers: { code?: number; errorSubcode?: number; status?: number; statusCode?: number; httpStatus?: number } = {};
      const keep = (key: keyof typeof numbers, value: unknown): void => {
        if (numbers[key] === undefined && typeof value === "number" && Number.isSafeInteger(value)) numbers[key] = value;
      };
      const observedAt = input.now + Math.max(0, Math.ceil(performance.now() - enteredAt));
      let rate = false, auth = false, retryAt: number | undefined;
      // Only a safe future instant is a supplied deadline; anything else stops this run without inventing a wait.
      const supply = (value: unknown): void => {
        const seconds = typeof value === "number" ? value :
          typeof value === "string" && /^\d+(?:\.\d+)?$/.test(value) ? Number(value) : NaN;
        const at = Number.isFinite(seconds) ? observedAt + Math.ceil(seconds * 1000) :
          typeof value === "string" && value.length <= 128 ? Date.parse(value) : NaN;
        if (Number.isSafeInteger(at) && at > observedAt) retryAt = Math.max(retryAt ?? at, at);
      };
      const walk = (v: unknown, depth = 0): void => {
        if (depth > 10) return;
        if (Array.isArray(v)) { for (const item of v) walk(item, depth + 1); return; }
        if (!record(v)) return;
        const codes = [v.code, v.error_code, v.error_subcode, v.status, v.statusCode, v.httpStatus, v.http_status];
        if (codes.some(value => value === 429 || value === 1675004)) rate = true;
        if (codes.some(value => value === 190 || value === 401 || value === 403)) auth = true;
        supply(v.retry_after);
        keep("code", v.code); keep("errorSubcode", v.error_subcode); keep("status", v.status);
        keep("statusCode", v.statusCode); keep("httpStatus", v.httpStatus ?? v.http_status);
        // Known transport header shapes only (Headers.get or a plain record); never serialized.
        const headers = field(v, "headers"), get = field(headers, "get");
        if (headers !== undefined && headers !== null) {
          supply(typeof get === "function" ? Reflect.apply(get, headers, ["retry-after"]) :
            field(headers, "retry-after") ?? field(headers, "Retry-After"));
        }
        for (const [key, item] of Object.entries(v)) if (key !== "message") walk(item, depth + 1);
      };
      walk(raw);
      walk(field(raw, "source")); // outer transport first; a non-enumerable nested source must not hide it
      return rate ? { ...fail("provider_wait", "rate_limit"), ...(auth ? { providerStop: true as const } : {}), ...(retryAt === undefined ? {} : { retryAt }) }
        : { ...fail("provider_rejected", "browser_error"), ...(auth ? { providerStop: true as const } : {}),
          providerDiagnostic: { category, ...numbers, ...facts } };
    };
    const usableData = (data: unknown): boolean => record(data) && Object.values(data).some(value => value !== null && value !== undefined);
    // Structural facts only: never message text, URLs or values.
    const errorFacts = (errors: unknown, dataPresent: boolean): ErrorFacts => {
      const list = Array.isArray(errors) ? errors : [];
      let severity: ErrorFacts["severity"], pathHead: string | undefined, pathFields: string[] | undefined;
      for (const error of list) {
        const level = field(error, "severity"), path = field(error, "path");
        if (level === "CRITICAL") severity = "critical";
        else if (severity === undefined && (level === "ERROR" || level === "WARNING")) severity = level === "ERROR" ? "error" : "warning";
        const head: unknown = Array.isArray(path) ? path[0] : undefined;
        if (pathHead === undefined && typeof head === "string" && /^[a-z][A-Za-z_]{0,39}$/.test(head)) pathHead = head;
        if (pathFields === undefined && Array.isArray(path))
          pathFields = path.filter((part): part is string => typeof part === "string" && /^[a-z][A-Za-z0-9_]{0,39}$/.test(part)).slice(0, 12);
      }
      return { errors: list.length, dataPresent, ...(severity === undefined ? {} : { severity }),
        ...(pathHead === undefined ? {} : { pathHead }), ...(pathFields?.length ? { pathFields } : {}) };
    };
    // Only plain resolver errors qualify. Structured restriction metadata or an unknown severity stays global.
    const restriction = /rate|limit|throttl|auth|login|log.in|sign.in|session|token|checkpoint|challenge|permission|policy|restrict|block|forbidden|access.denied|retry|try.again|wait|429|1675004/i;
    const resolverError = (raw: unknown): boolean => record(raw) &&
      Object.keys(raw).every(key => ["message", "severity", "path", "locations"].includes(key)) &&
      (!("locations" in raw) || Array.isArray(raw.locations) && raw.locations.every(location => record(location) &&
        Object.keys(location).length === 2 && Number.isSafeInteger(location.line) && Number.isSafeInteger(location.column))) &&
      (raw.severity === undefined || raw.severity === "ERROR" || raw.severity === "WARNING") &&
      typeof raw.message === "string" && raw.message.trim() !== "" &&
      !restriction.test(raw.message);
    const unusedCounterError = (error: unknown): boolean => {
      const path: unknown = field(error, "path"), message: unknown = field(error, "message");
      return Array.isArray(path) && path.length >= 2 && path[path.length - 1] === "reshare_count" &&
        path[path.length - 2] === "text_post_app_info" && path.every(part =>
          typeof part === "number" && Number.isSafeInteger(part) && part >= 0 ||
          typeof part === "string" && /^[_a-zA-Z][_a-zA-Z0-9]*$/.test(part)) &&
        (typeof message !== "string" || !restriction.test(message));
    };
    const itemErrorRoot = (error: unknown): string | undefined => {
      const path: unknown = field(error, "path");
      const index = (part: unknown): boolean => typeof part === "number" && Number.isSafeInteger(part) && part >= 0;
      if (!Array.isArray(path) || !path.every(part => index(part) ||
        typeof part === "string" && /^[_a-zA-Z][_a-zA-Z0-9]*$/.test(part))) return;
      if (path[0] === "media" && (input.mode === "upward" || input.mode === "replies" || input.mode === "menu")) return "media";
      if (!(input.mode === "posts" && path[0] === "mediaData" || input.mode === "search" && path[0] === "searchResults") ||
        path[1] !== "edges" || !index(path[2]) || path[3] !== "node") return;
      const item = input.mode === "search" && path[4] === "thread" ? 5 : input.mode === "posts" ? 4 : -1;
      if (item >= 0 && path[item] === "thread_items" && index(path[item + 1]) && path[item + 2] === "post") return path[0];
    };
    const ownMediaError = (error: unknown, data: unknown): boolean => {
      if (itemErrorRoot(error) !== "mediaData") return false;
      const path = field(error, "path") as unknown[];
      const media = path[7];
      if (media !== "carousel_media" && media !== "image_versions2" && media !== "video_versions") return false;
      const edges = field(field(data, "mediaData"), "edges");
      if (!Array.isArray(edges)) return false;
      const items = field(field(edges[path[2] as number], "node"), "thread_items");
      const post = Array.isArray(items) ? field(items[path[5] as number], "post") : undefined;
      const author = person(field(post, "user"));
      return author?.id === input.account.webId && author.username === input.account.username;
    };
    const unusedTransportMetadata = (raw: unknown): boolean => {
      if (!record(raw) || raw.is_final !== true) return false;
      let visited = 0;
      const seen = new Set<object>();
      // Metadata is never selected as data or permission. Inspect keys, not opaque URL/token values.
      const walk = (v: unknown, depth = 0): boolean => {
        if (++visited > 512 || depth > 8) return false;
        if (v === null || typeof v === "string" || typeof v === "boolean") return true;
        if (typeof v === "number") return Number.isFinite(v);
        if (typeof v !== "object" || seen.has(v)) return false;
        seen.add(v);
        if (Array.isArray(v)) {
          if (v.length > 512) return false;
          for (const item of v) if (!walk(item, depth + 1)) return false;
          return true;
        }
        if (Object.prototype.toString.call(v) !== "[object Object]") return false;
        const entries = Object.entries(v);
        return entries.length <= 512 && entries.every(([key, item]) =>
          !/code|error|retry|cooldown|auth|challenge|checkpoint|policy|permission|ratelimit/i
            .test(key.replace(/[^a-z0-9]/gi, "")) && walk(item, depth + 1));
      };
      return walk(raw);
    };
    const payload = await new Promise<NativeReadResult<unknown>>(resolve => {
      let settled = false, subscribing = true, subscription: unknown, current: unknown;
      let partialItem: NativeReadFailure | undefined;
      let stage: NonNullable<NativeReadFailure["queryExecutionDiagnostic"]>["stage"] = "request";
      const release = (result: NativeReadResult<unknown>) => {
        try { if (subscription) call(subscription, "unsubscribe", []); }
        catch { resolve(result.status === "blocked" ? result : fail("query_cleanup")); return; }
        resolve(result);
      };
      let outcome: NativeReadResult<unknown> = fail("query_empty");
      const finish = (result: NativeReadResult<unknown>) => {
        if (settled) return; settled = true; outcome = result; clearTimeout(timer);
        if (!subscribing) release(result);
      };
      const timer = setTimeout(() => finish(input.cheapReplyContinuation
        ? { ...targetFailure("reply_inventory_incomplete"), replyInventoryDiagnostic: "outer_slow" }
        : fail("query_timeout")), input.cheapReplyContinuation ? 2_000 : 15_000);
      try {
        let descriptor: unknown;
        switch (prepared.status) {
          case "ready": descriptor = prepared.descriptor; break;
          case "failed": stage = prepared.stage; throw prepared.error;
          default: { const unhandled: never = prepared; throw unhandled; }
        }
        stage = "execute";
        const observable = call(environment, "execute", [{ operation: descriptor }]);
        stage = "subscribe";
        subscription = call(observable, "subscribe", [{
          next: (raw: unknown) => {
            if (settled) return;
            const batch = Array.isArray(raw) ? raw : [raw];
            for (const item of batch) {
              const listed = field(item, "errors"), listedFailure = providerFailure(item, "graphql_errors");
              // An error at a share counter no consumer reads (2026-11-21: Threads fails `text_post_app_info.reshare_count`
              // on own and target posts alike) is dropped when data came along and nothing in the item is a provider stop.
              const errors = Array.isArray(listed) && usableData(field(item, "data")) && !listedFailure.providerStop &&
                listedFailure.reason !== "rate_limit" ? listed.filter(error => !unusedCounterError(error)) : listed;
              if (errors != null && (!Array.isArray(errors) || errors.length)) {
                const data = field(item, "data"), usable = usableData(data);
                const failure = providerFailure(item, "graphql_errors", errorFacts(errors, usable));
                if (failure.reason === "rate_limit") { finish(failure); return; }
                const itemErrors = Array.isArray(errors) ? errors.map(itemErrorRoot) : [];
                // Only an exclusively media-scoped error set can isolate an exact reply inventory.
                const hardStop = failure.providerStop || Array.isArray(errors) && errors.some(error => {
                  const message = field(error, "message");
                  return typeof message === "string" && restriction.test(message);
                });
                const fieldRejected = Array.isArray(errors) && errors.some(error => Array.isArray(field(error, "path")));
                const mediaFieldRejected = fieldRejected && Array.isArray(errors) && errors.every(error => {
                  const path = field(error, "path");
                  return Array.isArray(path) && path[0] === "media";
                });
                const rejected = hardStop ? { ...failure, providerStop: true as const }
                  : fieldRejected ? { ...failure, fieldRejected: true as const,
                    ...(mediaFieldRejected ? { mediaFieldRejected: true as const } : {}) } : failure;
                if (hardStop || !record(item) ||
                  !Object.keys(item).every(key => ["data", "errors", "status", "extensions"].includes(key)) ||
                  ("status" in item && item.status !== "ok") ||
                  ("extensions" in item && !unusedTransportMetadata(item.extensions)) ||
                  !Array.isArray(errors) || !errors.every(resolverError)) {
                  finish(rejected); return;
                }
                if (usable && input.recentOwnContext && input.mode === "posts" &&
                  variables.userID === input.account.webId && errors.every(error => ownMediaError(error, data))) {
                  // Keep the normal feed/row checks and the final viewer check. This consumer does not use pixels.
                } else if (usable && itemErrors.every(root => root !== undefined && record(field(data, root)))) {
                  // Discard the affected target read in full. Wait for completion so a later provider wait still wins.
                  partialItem ??= { ...targetFailure("partial_item"), providerDiagnostic: failure.providerDiagnostic };
                } else if (input.mode !== "search" || itemErrors.some(Boolean)) {
                  finish(rejected); return;
                }
                // Keep the existing search fallback for opaque resolver paths.
                if (!usable) {
                  finish({ ...fail("search_unavailable", "missing_data", "target"), providerDiagnostic: failure.providerDiagnostic });
                  return;
                }
              }
              const data = field(item, "data");
              if (!record(data) || current !== undefined) { finish(fail("query_payload")); return; }
              current = data;
            }
          },
          error: (raw: unknown) => {
            const failure = providerFailure(raw, "transport_error"), source = field(raw, "source");
            // This exact feed refusal keeps private content unavailable without poisoning unrelated public reads.
            if (failure.reason !== "rate_limit" && input.mode === "posts" &&
              operationName === "BarcelonaProfileThreadsTabDirectQuery" &&
              record(raw) && raw.code === 4630005 && raw.description === "viewer does not follow private user" &&
              record(source) && source.code === 4630005 && source.description === "viewer does not follow private user" &&
              source.message === "execution error" && source.severity === "CRITICAL") {
              finish(targetFailure("private_profile"));
            } else finish(failure);
          },
          complete: () => finish(partialItem ?? (current === undefined ? fail("query_empty") : { status: "ok", value: current })),
        }]);
      } catch (error) {
        const message = error instanceof TypeError ? Object.getOwnPropertyDescriptor(error, "message") : undefined;
        finish({ ...fail("query_execution"), queryExecutionDiagnostic: {
          stage, errorKind: error instanceof TypeError ? "type_error" : error instanceof Error ? "error" : "non_error",
          contractMethodMissing: message?.value === "native_read_contract",
        } });
      }
      subscribing = false; if (settled) release(outcome);
    });
    if (payload.status === "blocked" && payload.detail !== "native_read_partial_item") return payload;
    const afterRead = identity(true);
    if (afterRead) return afterRead;
    return payload;
  }
  const payload = await query(operationName, variables);
  if (payload.status === "blocked") return payload;
  const data = payload.value;
  if (!record(data)) return fail("query_data");
  if (input.mode === "upward") return ancestry(data.media);
  if (input.mode === "profile") {
    const p = person(data.user);
    return p?.relation && p.id === target?.id && p.username === target.username
      ? ok({ ...value, person: { ...p, relation: p.relation } }) : targetFailure("profile_association");
  }
  if (input.mode === "followers") {
    if (!record(data.user) || data.user.id !== input.account.webId) return fail("followers_owner", "identity_mismatch");
    const feed = connection(data.user.followers);
    if (!feed) return fail("followers_connection");
    const members = feed.edges.map(edge => person(field(edge, "node")));
    return ok({ ...value, members: members.filter((p): p is WebPerson => p !== null),
      malformed: members.filter(p => p === null).length, more: feed.more, after: feed.after, documentEpoch: entryEpoch });
  }
  if (input.mode === "menu") {
    const media = data.media, info = field(media, "text_post_app_info"), share = field(info, "share_info");
    if (!root || field(media, "pk") !== root.post.mediaId || field(media, "id") !== root.post.providerId ||
      field(field(media, "user"), "pk") !== root.post.user.id ||
      typeof field(share, "can_repost") !== "boolean" || typeof field(share, "is_reposted_by_viewer") !== "boolean" ||
      field(field(media, "sharing_friction_info"), "should_have_sharing_friction") !== false) return targetFailure("repost_permission");
    return field(share, "is_reposted_by_viewer") === true ? ok({ ...value, post: root.post, repost: "already" }) :
      field(share, "can_repost") === true ? ok({ ...value, post: root.post, repost: "ready" }) : targetFailure("repost_restricted");
  }
  if (input.mode === "activity") {
    const feed = connection(data.notifications);
    if (!feed) return fail("activity_connection");
    // Keep only the shared parser's finite semantic fields, excluding all provider session/logging data.
    const scalar = (raw: unknown, key: string): string | number | boolean | null => {
      const v = field(raw, key);
      return typeof v === "string" && v.length <= 4096 || typeof v === "boolean" ||
        typeof v === "number" && Number.isFinite(v) ? v : null;
    };
    const notifications = { edges: feed.edges.map(edge => {
      const n = field(edge, "node"), senders = field(field(n, "sender_users"), "edges"), media = field(n, "ufi_media");
      return { node: { __typename: scalar(n, "__typename"), timestamp: scalar(n, "timestamp"), notif_name: scalar(n, "notif_name"),
        story_type: scalar(n, "story_type"), native_feed_type: scalar(n, "native_feed_type"), destination: scalar(n, "destination"),
        sender_users: { edges: Array.isArray(senders) ? senders.map(e => ({ node: {
          id: scalar(field(e, "node"), "id"), username: scalar(field(e, "node"), "username") } })) : null },
        ufi_media: { pk: scalar(media, "pk"), code: scalar(media, "code"),
          user: { pk: scalar(field(media, "user"), "pk"), username: scalar(field(media, "user"), "username") },
          text_post_app_info: { is_reply: scalar(field(media, "text_post_app_info"), "is_reply") } } } };
    }), page_info: { has_next_page: feed.more, end_cursor: feed.after } };
    return ok({ ...value, notifications, more: feed.more, after: feed.after });
  }
  let feed: ReturnType<typeof connection>;
  const rows: NativeApiPost[] = [];
  const ownReplies: NativeApiPost[] = [];
  const replyIdentities: ReplyIdentity[] = [];
  let expansions = 0;
  let childrenComplete = true;
  if (input.mode === "replies") {
    const media = data.media;
    if (!root || field(media, "id") !== root.post.providerId) return targetFailure("replies_parent");
    // A bounded absence scan validates continuation state across pages in the owning reader.
    feed = connection(field(field(media, "text_post_app_info"), "direct_replies"), input.replyPrior === undefined);
    if (!feed || root.post.replyLevel === null) return targetFailure("replies_connection");
    const incomplete = (replyInventoryDiagnostic: NativeReadFailure["replyInventoryDiagnostic"], replyInventoryDetail?: ReplyInventoryDetail) =>
      ({ ...targetFailure("reply_inventory_incomplete"), replyInventoryDiagnostic,
        ...replyInventoryDetail ? { replyInventoryDetail } : {} });
    if (input.replyPrior !== undefined && feed.more && feed.edges.length === 0) return incomplete("outer_empty");
    const identity = (p: NativeApiPost): ReplyIdentity => ({ id: p.candidate.id, mediaId: p.mediaId,
      providerId: p.providerId, code: p.code, authorId: p.user.id, username: p.user.username });
    const identities = [identity(root.post), ...input.replyPrior ?? []];
    for (const [outer, edge] of feed.edges.entries()) {
      const posts = connection(field(field(edge, "node"), "posts"));
      if (!posts) return targetFailure("reply_thread");
      const parsed = posts.edges.map((e, inner) => ({
        post: parse(field(e, "node"), [outer, inner, record(e) && "node" in e]),
        unavailable: field(field(field(e, "node"), "text_post_app_info"), "is_post_unavailable") === true,
      }));
      if (posts.more && input.completeChildren && (parsed.length === 0 || parsed.some(p => p.post === null)))
        return incomplete("inner_shape");
      if (parsed.some(p => p.post === null)) return { ...targetFailure("reply_shape"), replyShapeDiagnostic };
      const children = parsed.filter(p => p.post?.replyLevel === root.post.replyLevel! + 1);
      const selected = children.length === 1 ? children[0] : null, child = selected?.post;
      if (!selected || !child || !child.isReply || child.replyToUsername !== root.post.user.username ||
        child.candidate.id === root.post.candidate.id || child.candidate.evidence.publishedAt < root.post.candidate.evidence.publishedAt) return targetFailure("reply_linkage");
      let complete = !posts.more;
      if (!complete && input.cheapReplyContinuation) return incomplete("inner_needs_expansion");
      const seenPosts = new Set(parsed.map(p => p.post?.mediaId));
      const requested = new Set<string>();
      let cause: ReplyInventoryDetail["cause"] = "budget", attempts = 0;
      // Only duplicate-prevention reads need the whole thread; other reads keep their previous zero-extra-request cost.
      for (let attempt = 0; input.completeChildren && !complete && attempt < 5 && expansions < 20; attempt++) {
        const last = parsed[parsed.length - 1], anchor = last?.post;
        if (!anchor || last.unavailable || !anchor.isReply || anchor.replyLevel === null ||
          anchor.replyLevel <= root.post.replyLevel || requested.has(anchor.mediaId)) { cause = "anchor_unusable"; break; }
        requested.add(anchor.mediaId);
        expansions++;
        attempts++;
        // The capture starts beneath the last visible post. Neither inner cursor has a verified
        // continuation contract; Relay supplies the same native feature flags as the outer read.
        const expanded = await query("BarcelonaPostPageThreadViewSectionInlineExpansionQuery", {
          after: null, permalinkPostID: root.post.mediaId, postID: anchor.mediaId,
        });
        if (expanded.status === "blocked") {
          // Missing expansion evidence stays incomplete. Shared runtime, identity and provider
          // failures still stop the instance and retain any supplied provider deadline.
          if (expanded.reason !== "missing_data" || expanded.detail === "native_read_navigation" ||
            expanded.detail === "native_read_query_cleanup" || expanded.detail === "native_read_query_execution" ||
            expanded.detail === "native_read_partial_item" || expanded.moduleDiagnostic?.stage === "execution") return expanded;
          cause = "expansion_empty";
          break;
        }
        const media = field(expanded.value, "media");
        if (field(media, "id") !== anchor.providerId) { cause = "association_mismatch"; break; }
        const expansion = connection(field(field(media, "text_post_app_info"), "inline_expansion"), false);
        // Only the captured single-thread shape is supported. A non-null outer cursor would
        // require an unobserved request, even if the provider also reports a terminal page.
        if (!expansion || expansion.after !== null || expansion.edges.length !== 1) { cause = "unsupported_shape"; break; }
        const next = connection(field(field(expansion.edges[0], "node"), "posts"), false);
        if (!next) { cause = "unsupported_shape"; break; }
        if (next.edges.length === 0) { cause = "expansion_empty"; break; }
        const added = next.edges.map((e, inner) => ({
          post: parse(field(e, "node"), [outer, parsed.length + inner, record(e) && "node" in e]),
          unavailable: field(field(field(e, "node"), "text_post_app_info"), "is_post_unavailable") === true,
        }));
        if (added.some(({ post: p }) => !p || !p.isReply || p.replyLevel === null ||
          p.replyLevel <= child.replyLevel! || p.candidate.evidence.publishedAt < root.post.candidate.evidence.publishedAt ||
          seenPosts.has(p.mediaId)) || new Set(added.map(p => p.post?.mediaId)).size !== added.length) {
          cause = "unsupported_shape";
          break;
        }
        for (const p of added) seenPosts.add(p.post!.mediaId);
        parsed.push(...added);
        complete = !expansion.more && !next.more;
        if (!complete) cause = "has_next_after_expansion";
        if (!next.more) break;
      }
      if (!complete) {
        childrenComplete = false;
        if (input.completeChildren) return incomplete("inner_unproven", { cause, outerPage: outer, nestedRows: parsed.length,
          endCursorPresent: posts.after !== null, expansionAttempts: attempts });
      }
      if (input.positiveReply || input.completeChildren) for (const { post: p } of parsed) {
        if (!p) return targetFailure("reply_shape");
        const row = identity(p);
        if (identities.some(prior =>
          (prior.id === row.id || prior.mediaId === row.mediaId || prior.providerId === row.providerId || prior.code === row.code) &&
          (prior.id !== row.id || prior.mediaId !== row.mediaId || prior.providerId !== row.providerId ||
            prior.code !== row.code || prior.authorId !== row.authorId || prior.username !== row.username) ||
          (prior.authorId === row.authorId) !== (prior.username === row.username))) return targetFailure("reply_shape");
        identities.push(row);
        if (input.replyPrior !== undefined) replyIdentities.push(row);
      }
      for (const { post: p, unavailable } of parsed) if (p && !unavailable && p.isReply &&
        p.user.id === input.account.webId && p.user.username === input.account.username &&
        p.replyToUsername === root.post.user.username &&
        !ownReplies.some(prior => prior.mediaId === p.mediaId)) ownReplies.push(p);
      if (!selected.unavailable) rows.push(child);
    }
  } else {
    feed = connection(input.mode === "search" ? data.searchResults : data.mediaData);
    // 2026-11-27 live read: the profile feed now returns only `mediaData` and `viewer`, without `xdt_text_app_user`. A
    // present owner must still match; without one, each row's own author proves the association below.
    const owner = data.xdt_text_app_user;
    if (!feed || input.mode === "posts" && owner !== undefined && field(owner, "id") !== variables.userID) return targetFailure("feed_association");
    const exact = input.mode === "posts" ? input.exactPostId : undefined;
    const rawRows: unknown[] = [];
    let unknownShape = false, foreign = false;
    for (const edge of feed.edges) {
      const node = field(edge, "node"), thread = input.mode === "search" ? field(node, "thread") : node;
      const items = field(thread, "thread_items");
      if (!Array.isArray(items)) return targetFailure("feed_thread");
      for (const item of items) {
        const raw = field(item, "post");
        if (exact !== undefined) { rawRows.push(raw); continue; }
        const p = parse(raw);
        if (!p) {
          const info = field(raw, "text_post_app_info");
          if (record(field(field(info, "share_info"), "reposted_post")) || field(info, "is_post_unavailable") === true) continue;
          // A foreign search result in an unknown shape is only not a candidate; it must not void the other results.
          if (input.mode === "search") { unknownShape = true; continue; }
          return targetFailure("feed_post");
        }
        if (input.mode === "posts" && p.user.id !== variables.userID) { foreign = true; continue; }
        rows.push(p);
      }
    }
    // Without the owner field, a page of only other authors' posts is someone else's feed, never an empty profile.
    if (owner === undefined && foreign && rows.length === 0) return targetFailure("feed_association");
    // Skipped results never turn a page with no usable result into an empty discovery.
    if (unknownShape && rows.length === 0) return targetFailure("feed_post");
    const matches = exact === undefined ? [] : rawRows.filter(raw => field(raw, "fbid") === exact);
    if (matches.length) {
      const selected = matches.length === 1 ? parse(matches[0]) : null;
      if (!selected || selected.isReply || selected.candidate.evidence.quoted ||
        selected.user.id !== variables.userID || selected.user.username !== target?.username) return targetFailure("feed_post");
      const identities = [...(input.exactPrior ?? [])];
      // Inspect the entire positive page before omitting any unrelated action/body/reply metadata.
      for (const raw of rawRows) {
        if (!record(raw) || !id(raw.fbid) || !id(raw.pk) || typeof raw.id !== "string" ||
          !raw.id || raw.id.length > 256 || typeof raw.code !== "string" || codeId(raw.code) !== raw.pk) return targetFailure("feed_post");
        const author = person(raw.user);
        if (!author || (author.id === selected.user.id) !== (author.username === selected.user.username) ||
          identities.some(prior => (prior.fbid === raw.fbid || prior.pk === raw.pk || prior.providerId === raw.id || prior.code === raw.code) &&
            (prior.fbid !== raw.fbid || prior.pk !== raw.pk || prior.providerId !== raw.id || prior.code !== raw.code ||
              prior.authorId !== author.id || prior.username !== author.username) ||
            (prior.authorId === author.id) !== (prior.username === author.username))) return targetFailure("feed_post");
        identities.push({ fbid: raw.fbid, pk: raw.pk, providerId: raw.id, code: raw.code,
          authorId: author.id, username: author.username });
      }
      rows.push(selected);
    } else for (const raw of rawRows) {
      const p = parse(raw);
      if (!p) return targetFailure("feed_post");
      // Earlier exact pages stay fully parsed, including foreign identities needed for host overlap checks.
      rows.push(p);
    }
  }
  return ok({ ...value, post: root?.post ?? null, rows, ownReplies, more: feed.more, after: feed.after, childrenComplete,
    ...(input.replyPrior === undefined ? {} : { replyIdentities, replyExpansions: expansions }) });
}
