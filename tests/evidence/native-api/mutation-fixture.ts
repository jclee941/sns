import { onTestFinished } from "bun:test";
import type { Page } from "../../../src/engagement/browser";
import type { NativeApiContext, NativeApiIncoming, NativeApiPost, NativeApiReader, NativeApiProfile } from "../../../src/engagement/native-api-types";
import type { NativeMutationInput } from "../../../src/engagement/native-api-mutation-page";
import type { NativeReplyInput } from "../../../src/engagement/native-api-reply-page";
import { account as readerAccount, connection, harness, media, user } from "./read-fixture";

export const account = { username: "owner", webId: "10" };
export const now = 1_793_779_200_000;
export function codeOf(pk: string): string {
  let n = BigInt(pk), code = "";
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
  while (n) { code = alphabet[Number(n % 64n)] + code; n /= 64n; }
  return code;
}
export function post(pk = "4000", username = "author", userId = "20"): NativeApiPost {
  const code = codeOf(pk);
  return { mediaId: pk, providerId: `${pk}_${userId}`, code,
    user: { id: userId, username, relation: { followedBy: true, following: false, outgoingRequest: false } },
    isReply: false, replyToUsername: null, replyLevel: 0,
    candidate: { id: `${pk}99`, username, text: "hello", permalink: `https://www.threads.com/@${username}/post/${code}`,
      evidence: { publishedAt: now - 1000, liked: false, mediaType: 19, textOnly: true, quoted: false,
        canReply: true, replied: false, reposted: false } } };
}
export function incomingPost(depth = 1): NativeApiIncoming {
  const parent = post("3999", "owner", "10"), child = post();
  const actualChild = { ...child, isReply: true, replyLevel: depth, replyToUsername: "owner" };
  const comment = { body: child.candidate.text, replyLevel: depth, evidence: {
    commenter: child.candidate.username, parentId: parent.candidate.id, parentPermalink: parent.candidate.permalink,
    replyId: child.candidate.id, replyPermalink: child.candidate.permalink, repliedAt: child.candidate.evidence.publishedAt,
  } };
  return { child: actualChild, parent, comment, replyLevel: depth, replyable: true };
}
const followName = "useTHFollowMutationFollowMutation";
/** Retained static source: data(alias of xdt_text_app_follow_user) -> user -> friendship_status; only the operation selects user.id. */
function followSelections(withId: boolean) {
  const scalar = (name: string) => ({ alias: null, kind: "ScalarField", name });
  return [{ alias: "data", kind: "LinkedField", name: "xdt_text_app_follow_user", selections: [
    { alias: null, kind: "LinkedField", name: "user", selections: [scalar("follower_count"),
      { alias: null, kind: "LinkedField", name: "friendship_status",
        selections: [scalar("following"), scalar("outgoing_request"), scalar("text_post_app_pre_following")] },
      ...(withId ? [scalar("id")] : [])] }] }];
}

/** Live 2026-11-21 shape: record -> media{id, has_liked}; the root field name is opaque and only its alias is read. */
export function likeSelections() {
  const scalar = (name: string) => ({ alias: null, kind: "ScalarField", name });
  return [{ alias: "record", kind: "LinkedField", name: "xdt_like_media", selections: [
    { alias: null, kind: "LinkedField", name: "media", selections: [scalar("id"), scalar("has_liked")] }] }];
}
/** Live 2026-11-21 shape: record -> repost{id, text_post_app_info.share_info.reposted_post{id, ...is_reposted_by_viewer}}. */
export function repostSelections() {
  const scalar = (name: string) => ({ alias: null, kind: "ScalarField", name });
  const linked = (name: string, selections: unknown[]) => ({ alias: null, kind: "LinkedField", name, selections });
  const share = (inner: unknown[]) => linked("text_post_app_info", [linked("share_info", inner)]);
  return [{ alias: "record", kind: "LinkedField", name: "xdt_create_repost", selections: [
    linked("repost", [scalar("id"), share([linked("reposted_post", [scalar("id"),
      { kind: "InlineFragment", selections: [share([scalar("is_reposted_by_viewer")])] }])])])] }];
}

export type Observer = {
  start?(subscription: unknown): void;
  next(value: unknown): void;
  error(value: unknown): void;
  complete(): void;
};
export function pageFixture() {
  let executeCount = 0, subscribeCount = 0, unsubscribeCount = 0, postCount = 0;
  let variables: Record<string, unknown> | undefined, descriptorOptions: unknown, executionOptions: unknown;
  let form: Record<string, unknown> | undefined;
  let disposed = false;
  const root = post(), own = post("4001", "owner", "10");
  let payload: unknown = { data: { record: { media: { id: root.providerId, has_liked: true, like_count: 3 } } } };
  let sequence = (observer: Observer) => { observer.next(payload); observer.complete(); };
  let configure: () => unknown = () => ({ status: 200, json: { status: "ok", media: {
    pk: own.mediaId, code: own.code, permalink: own.candidate.permalink,
  } } });
  const modules: Record<string, unknown> = {
    BarcelonaSharedData: { viewer: { id: account.webId, username: account.username } },
    barcelonaEntityToContainerModuleMap: { default: (entity: string) =>
      entity === "postPage" ? "ig_text_post_permalink" : "ig_text_feed_profile" },
    BarcelonaTopicTagSuppNavChain: { default: { getSuppNavChainWithTopicTagMediaID: () => null } },
    IGNavChain: { default: { getInstance: () => ({ getNavChainForSend: () => "actual-nav",
      last: () => ({ pageID: "actual-page" }) }) } },
    WebSession: { getId: () => "page-private-session" },
    BarcelonaComposerUploadID: { createUploadID: () => "987654321" },
    MetaConfig: { _: (key: string) => { if (key !== "92") throw new Error("unexpected config"); return true; } },
    gkx: { default: (gate: string) => gate === "28143" },
    RelayRuntime: {
      getRequest: (artifact: unknown) => artifact,
      createOperationDescriptor: (request: unknown, args: Record<string, unknown>, options: unknown) => {
        variables = args; descriptorOptions = options; return { request, variables: args };
      },
    },
    BarcelonaRelayEnvironment: {
      executeMutation: (options: unknown) => {
        executeCount++; executionOptions = options;
        return { subscribe: (observer: Observer) => {
          subscribeCount++;
          const subscription = { unsubscribe: () => { unsubscribeCount++; disposed = true; } };
          observer.start?.(subscription);
          sequence(observer);
          return subscription;
        } };
      },
    },
    BarcelonaNetworkUtils: { post: (path: string, body: Record<string, unknown>, ...extra: unknown[]) => {
      if (path !== "/api/v1/media/configure_text_only_post/" || extra.length) throw new Error("unexpected request");
      postCount++; form = body; return configure();
    } },
  };
  const specs = [
    ["useTHFollowMutationFollowMutation", "29524342280587077", ["target_user_id", "media_id_attribution", "container_module",
      "ranking_info_token", "barcelona_source_quote_post_id", "barcelona_source_reply_id", "canonical_supp_nav_chain_with_topic_tag_media_id"]],
    ["useTHLikeMutationLikeMutation", "29134644422857818", ["mediaID", "requestData"]],
    ["useTHCreateRepostMutation", "28937686075934491", ["mediaID", "containerModule"]],
  ] as const;
  for (const [name, id, args] of specs) modules[`${name}.threads.graphql`] = {
    kind: "Request", params: { id, name, operationKind: "mutation", metadata: {} },
    operation: { argumentDefinitions: args.map(name => ({ kind: "LocalArgument", name, defaultValue: null })) },
    // Real mutation fragments omit the operation-only identity fields. They must never be looked up.
    fragment: { selections: name === followName ? followSelections(false) : [] },
  };
  (modules[`${followName}.threads.graphql`] as { operation: Record<string, unknown> }).operation.selections = followSelections(true);
  (modules["useTHLikeMutationLikeMutation.threads.graphql"] as { operation: Record<string, unknown> }).operation.selections = likeSelections();
  (modules["useTHCreateRepostMutation.threads.graphql"] as { operation: Record<string, unknown> }).operation.selections = repostSelections();
  const saved = ["window", "location", "document"].map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const);
  const location = { origin: "https://www.threads.com", pathname: new URL(root.candidate.permalink).pathname };
  Object.defineProperty(globalThis, "location", { configurable: true, value: location });
  Object.defineProperty(globalThis, "document", { configurable: true, get: () => { throw new Error("UI forbidden"); } });
  Object.defineProperty(globalThis, "window", { configurable: true, value: { require: (name: string) => {
    if (!(name in modules)) throw new Error("module unavailable");
    return modules[name];
  } } });
  onTestFinished(() => { for (const [key, value] of saved) {
    if (value) Object.defineProperty(globalThis, key, value); else Reflect.deleteProperty(globalThis, key);
  } });
  const input: NativeMutationInput = { account, path: location.pathname, now, action: "like",
    mediaId: root.mediaId, providerId: root.providerId, timeoutMs: 10 };
  const reply: NativeReplyInput = { account, path: location.pathname, now, mediaId: root.mediaId, text: "thanks", timeoutMs: 10 };
  return {
    root, own, modules, location, input, reply,
    get counts() { return { executeCount, subscribeCount, unsubscribeCount, postCount }; },
    get variables() { return variables; }, get descriptorOptions() { return descriptorOptions; },
    get executionOptions() { return executionOptions; }, get form() { return form; }, get disposed() { return disposed; },
    payload(value: unknown) { payload = value; },
    sequence(value: (observer: Observer) => void) { sequence = value; },
    configure(value: () => unknown) { configure = value; },
  };
}

/** Accepted native dispatch, then a one-shot readback fault; recovery never replays that effect. */
export function sharedStopFixture(action: "follow" | "like" | "repost" | "reply",
  failure: "evaluate" | "navigate" | "identity" | "instance" | "target" | "provider") {
  const mutation = pageFixture(), root = media(), child = media("65", user("100", "owner"), 1);
  const viewer = { id: readerAccount.webId, username: readerAccount.username }, first = user(), second = user("300", "second");
  const followed = { ...second, friendship_status: { ...second.friendship_status, following: true } };
  const profiles: unknown[] = (action === "follow" ? [first, first, ...(failure === "target" ? [first, first, first] : [])] : [])
    .concat([second, followed]).map(user => ({ data: { user } }));
  const settings = { viewer, origin: "https://www.threads.com", byPath: {
    [`/@actor/post/${root.code}`]: [root], [`/@owner/post/${child.code}`]: [],
  }, payloads: {
    BarcelonaProfilePageDirectQuery: profiles,
    BarcelonaRepostMenuPopoverQuery: [{ data: { media: root } }],
    BarcelonaPostPageDirectRepliesRefetchQuery: [{ data: { media: {
      id: root.id, text_post_app_info: { direct_replies: connection([]) },
    } } }],
  } };
  const h = harness(settings);
  mutation.modules.BarcelonaSharedData = { viewer };
  let readback = false;
  const accepted = () => {
    readback = true;
    if (failure === "identity") viewer.id = "999";
    if (failure === "instance") settings.origin = "https://untrusted.invalid";
    if (failure === "provider") settings.payloads.BarcelonaProfilePageDirectQuery.splice(2, 0, {
      data: { user: first }, errors: [{ code: 1675004, retry_after: 60 }],
    });
  };
  mutation.sequence(observer => {
    const following = { data: { data: { user: { id: String(mutation.variables?.target_user_id),
      friendship_status: { following: true, outgoing_request: false } } } } };
    observer.next(mutation.variables?.target_user_id !== undefined ? following :
      action === "like" ? { data: { record: { media: { id: root.id, has_liked: true } } } } :
        { data: { record: { repost: { id: "900_100", text_post_app_info: { share_info: {
          reposted_post: { id: root.id, text_post_app_info: { share_info: { is_reposted_by_viewer: true } } },
        } } } } } });
    if (mutation.counts.subscribeCount === 1 && action !== "reply") accepted();
    observer.complete();
  });
  mutation.configure(() => { accepted(); return { status: 200, json: { status: "ok", media: {
    pk: child.pk, code: child.code, permalink: `https://www.threads.com/@owner/post/${child.code}`,
  } } }; });
  const fault = (stage: string) => {
    if (readback && failure === stage) { readback = false; throw new TypeError("fixture readback failure"); }
  };
  const nativeEvaluate: Page["evaluate"] = async (fn, arg) => {
    if (typeof arg === "object" && arg !== null && "path" in arg && typeof arg.path === "string")
      mutation.location.pathname = arg.path;
    return await fn(arg);
  };
  return { h, mutation, root, hooks: { nativeEvaluate,
    beforeEvaluate: async (name: string) => { if (name === "readNativeApiPage") fault("evaluate"); },
    beforeGoto: async () => { fault("navigate"); } },
    recover: () => { viewer.id = readerAccount.webId; settings.origin = "https://www.threads.com"; },
  };
}

export function effectFixture() {
  const page = pageFixture(), calls: string[] = [], uncertain = new Set<string>();
  const fail = async () => ({ status: "blocked", reason: "missing_data", detail: "fixture_unavailable" } as const);
  let reads = 0, profiles = 0, runActive = false, markersObserved = false, rateLimits = 0;
  let observedPost = page.root;
  let profile: NativeApiProfile = { ...page.root.user, relation: { followedBy: true, following: false, outgoingRequest: false } };
  let incoming = incomingPost();
  let receipt = { ...page.own, isReply: true, replyLevel: 1, replyToUsername: "author",
    candidate: { ...page.own.candidate, text: "thanks", evidence: { ...page.own.candidate.evidence, publishedAt: now } } };
  let readFailure = false;
  const reader: NativeApiReader = {
    persona: { ownerPostsPage: fail, authoredRepliesPage: fail, ownedPost: fail },
    port: { identity: fail, discover: fail, inboundAuthors: fail, replyCards: fail, commenterProof: fail, recentOwnPosts: fail,
      incomingComment: fail, observeCommentLike: fail, incomingCommentState: fail, incomingRepliesPage: fail, activityCards: fail,
      reactionEvidence: fail, latestPost: fail, persistedReply: fail, followers: fail,
      accountQualityEvidence: fail, relationship: fail },
    async post(permalink) {
      page.location.pathname = new URL(permalink).pathname;
      reads++; calls.push("read-post"); return readFailure ? fail() : { status: "ok", value: observedPost };
    },
    async profile(target) {
      page.location.pathname = `/@${target.username}`;
      profiles++; calls.push("read-profile"); return { status: "ok", value: profile };
    },
    async parent() { return { status: "ok", value: { parent: incoming.parent, childReplyLevel: incoming.replyLevel } }; },
    async incoming() {
      observedPost = incoming.child;
      page.location.pathname = new URL(incoming.parent.candidate.permalink).pathname;
      calls.push("read-incoming"); return readFailure ? fail() : { status: "ok", value: incoming };
    },
    async ownRepliesTo(target) {
      page.location.pathname = new URL(target.candidate.permalink).pathname;
      calls.push("read-own-replies"); return readFailure ? fail() : { status: "ok", value: [] };
    },
    async repostState(target) {
      page.location.pathname = new URL(target.candidate.permalink).pathname;
      return { status: "ok", value: "ready" };
    },
    async replyReceipt() { calls.push("read-reply"); return readFailure ? fail() : { status: "ok", value: receipt }; },
  };
  const context: NativeApiContext = {
    account, now: () => now, uncertain,
    page: {
      goto: async () => { throw new Error("use owned navigation"); },
      evaluate: async (fn, input) => {
        markersObserved = uncertain.size > 0; calls.push("evaluate");
        return await fn(input);
      },
    },
    navigate: async path => { calls.push("navigate"); page.location.pathname = path; },
    run: async <T>(work: () => Promise<T>): Promise<T> => {
      if (runActive) throw new Error("nested gate");
      runActive = true;
      try { return await work(); } finally { runActive = false; }
    },
    onRateLimit: async () => { rateLimits++; },
  };
  return {
    page, context, reader, calls, get reads() { return reads; }, get profiles() { return profiles; },
    get markersObserved() { return markersObserved; }, get rateLimits() { return rateLimits; },
    post(value: NativeApiPost) { observedPost = value; },
    profile(value: NativeApiProfile) { profile = value; },
    incoming(value: NativeApiIncoming) { incoming = value; },
    receipt(value: typeof receipt) { receipt = value; },
    readFailure(value: boolean) { readFailure = value; },
    afterDispatch(work: () => void) {
      page.sequence(observer => { observer.next({ data: { record: { media: { id: page.root.providerId, has_liked: true } } } });
        work(); observer.complete(); });
    },
  };
}
