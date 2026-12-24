import { afterEach, describe, expect, test } from "bun:test";
import { createNativeApiEffects } from "../../../src/engagement/native-api-mutations";
import { createNativeApiReader } from "../../../src/engagement/native-api-read";
import type { NativeApiContext } from "../../../src/engagement/native-api-types";
import { admissionGate } from "../../../src/engagement/reciprocity-browser";
import { effectFixture, incomingPost, now, pageFixture } from "./mutation-fixture";
import { account, connection, harness, keyed, media, now as readNow, user } from "./read-fixture";

const stderrWrites: string[] = [];
const originalConsoleError = console.error;
console.error = (...values: unknown[]) => { stderrWrites.push(values.join(" ")); };
afterEach(() => { stderrWrites.length = 0; });

describe("prepared native reader document survives through exact effect dispatch", () => {
  test.each(["like", "likeComment", "follow", "followBack", "repost", "reply", "replyToComment"] as const)(
    "%s retains prepared viewer and exact action path across the real reader boundary", async action => {
      const page = pageFixture(), incoming = action === "likeComment" || action === "replyToComment";
      const parent = media("63", user(account.webId, account.username));
      const root = media("64", user(), incoming ? 1 : 0);
      const receipt = media("65", user(account.webId, account.username), incoming ? 2 : 1);
      receipt.caption = { text: "thanks" }; receipt.taken_at = readNow / 1000;
      receipt.text_post_app_info.reply_to_author = { username: root.user.username };
      const path = (post: typeof root) => `/@${post.user.username}/post/${post.code}`;
      const link = (post: typeof root) => `https://www.threads.com${path(post)}`;
      const following = { ...root.user, friendship_status: { ...root.user.friendship_status, following: true } };
      const h = harness({ lateOnNavigation: true, nativeModules: page.modules, byPath: {
        [path(root)]: incoming ? [root, keyed(root, [parent], [parent.pk])] : [root],
        [path(parent)]: [parent],
        [path(receipt)]: [receipt, keyed(receipt, incoming ? [root, parent] : [root],
          incoming ? [root.pk, parent.pk] : [root.pk], incoming ? 2 : 1)],
      }, payloads: {
        BarcelonaProfilePageDirectQuery: [root.user, following].map(user => ({ data: { user } })),
        BarcelonaRepostMenuPopoverQuery: [{ data: { media: root } }],
        BarcelonaPostPageDirectRepliesRefetchQuery: [{ data: { media: {
          id: root.id, text_post_app_info: { direct_replies: connection([]) },
        } } }],
      } });
      const reader = createNativeApiReader(h.context), api = createNativeApiEffects(h.context, reader);
      let dispatchPath: string | undefined;
      const dispatched = () => {
        dispatchPath = h.navigations.at(-1);
        expect([...h.context.uncertain]).toContainEqual(expect.stringMatching(/^pending-actor:200:/));
      };
      page.sequence(observer => {
        dispatched();
        if (action === "follow" || action === "followBack") observer.next({ data: { data: { user: {
          id: root.user.pk, friendship_status: following.friendship_status,
        } } } });
        else if (action === "repost") {
          root.text_post_app_info.share_info.is_reposted_by_viewer = true;
          observer.next({ data: { record: { repost: { id: "900_100", text_post_app_info: { share_info: {
            reposted_post: root,
          } } } } } });
        } else {
          root.has_liked = true;
          observer.next({ data: { record: { media: { id: root.id, has_liked: true } } } });
        }
        observer.complete();
      });
      page.configure(() => {
        dispatched();
        return { status: 200, json: { status: "ok", media: {
          pk: receipt.pk, code: receipt.code, permalink: link(receipt),
        } } };
      });
      const candidate = { id: root.fbid, username: root.user.username, text: "hello", permalink: link(root) };
      const comment = { body: "hello", parentText: "hello", replyLevel: 1, evidence: {
        commenter: root.user.username, commenterWebId: root.user.pk,
        parentId: parent.fbid, parentPermalink: link(parent),
        replyId: root.fbid, replyPermalink: link(root), repliedAt: root.taken_at * 1000,
      } };
      const result = action === "likeComment" ? await api.likeComment(comment) :
        action === "replyToComment" ? await api.replyToComment(comment, "thanks") :
        action === "reply" ? await api.reply(candidate, "thanks") :
        action === "followBack" ? await api.followBack({ id: root.user.pk, username: root.user.username }) :
        await api[action](candidate);
      expect({ result, diagnostics: stderrWrites.map(line => JSON.parse(line)), counts: page.counts,
        preparedDocuments: h.counters.observers, navigations: h.navigations.length })
        .toMatchObject({ result: { status: "done" }, diagnostics: [] });
      expect(dispatchPath).toBe(action === "followBack" ? `/@${root.user.username}` : path(root));
      if (action === "follow" || action === "followBack") {
        const execution = page.executionOptions as { operation: { variables: Record<string, unknown> } };
        expect(execution.operation.variables).toMatchObject({ target_user_id: root.user.pk,
          container_module: action === "follow" ? "ig_text_post_permalink" : "ig_text_feed_profile" });
        expect(execution.operation.variables.media_id_attribution).toBe(action === "follow" ? root.pk : undefined);
      }
      if (action.startsWith("reply")) expect(JSON.parse(String(page.form?.text_post_app_info)).reply_id).toBe(root.pk);
      expect(page.counts).toMatchObject({ executeCount: action.startsWith("reply") ? 0 : 1,
        subscribeCount: action.startsWith("reply") ? 0 : 1, unsubscribeCount: action.startsWith("reply") ? 0 : 1,
        postCount: action.startsWith("reply") ? 1 : 0 });
      expect(h.context.uncertain.size).toBe(0);
      expect(h.counters.observers).toBe(h.navigations.length);
      expect(h.waits).toEqual([]);
      expect(stderrWrites).toEqual([]);
    },
  );
  test.each(["follow", "likeComment"] as const)("%s refuses a changed target while preparing the final document", async action => {
    const page = pageFixture(), incoming = action === "likeComment";
    const parent = media("63", user(account.webId, account.username)), root = media("64", user(), incoming ? 1 : 0);
    const path = `/@actor/post/${root.code}`, parentPath = `/@owner/post/${parent.code}`;
    const h = harness({ lateOnNavigation: true, nativeModules: page.modules, byPath: {
      [path]: incoming ? [root, keyed(root, [parent], [parent.pk])] : [root], [parentPath]: [parent],
    }, payloads: { BarcelonaProfilePageDirectQuery: [{ data: { user: root.user } }] } });
    const context: NativeApiContext = { ...h.context, page: { ...h.context.page, evaluate: async (fn, arg) => {
      const result = await h.context.page.evaluate(fn, arg), input = arg as { mode?: string; path?: string };
      if (fn.name === "readNativeApiPage" &&
        (incoming ? input.mode === "post" && input.path === parentPath : input.mode === "profile")) {
        root.caption = { text: "edited after the first canonical proof" };
      }
      return result;
    } } };
    const api = createNativeApiEffects(context, createNativeApiReader(context));
    const result = incoming ? await api.likeComment({ body: "hello", parentText: "hello", replyLevel: 1, evidence: {
      commenter: "actor", parentId: parent.fbid, parentPermalink: `https://www.threads.com${parentPath}`,
      replyId: root.fbid, replyPermalink: `https://www.threads.com${path}`, repliedAt: root.taken_at * 1000,
    } }) : await api.follow({ id: root.fbid, username: "actor", text: "hello", permalink: `https://www.threads.com${path}` });
    expect(result).toMatchObject({ status: "blocked", detail: incoming ? "native_comment_changed" : "native_candidate_changed" });
    expect(page.counts).toEqual({ executeCount: 0, subscribeCount: 0, unsubscribeCount: 0, postCount: 0 });
    expect(context.uncertain.size).toBe(0);
  });
  test.each(["missing ID", "different ID", "numeric ID", "different username"] as const)(
    "%s after canonical preparation still stops dispatch without cached identity", async change => {
      const page = pageFixture(), root = media(), viewer: Record<string, unknown> = { id: account.webId, username: account.username };
      const h = harness({ lateOnNavigation: true, viewer, nativeModules: page.modules, scripts: [root] });
      const context: NativeApiContext = { ...h.context, page: { ...h.context.page, evaluate: async (fn, arg) => {
        if (fn.name === "executeNativeMutation") {
          if (change === "missing ID") delete viewer.id;
          if (change === "different ID") viewer.id = "999";
          if (change === "numeric ID") viewer.id = Number(account.webId);
          if (change === "different username") viewer.username = "other";
        }
        return h.context.page.evaluate(fn, arg);
      } } };
      const api = createNativeApiEffects(context, createNativeApiReader(context));
      expect(await api.like({ id: root.fbid, username: "actor", text: "hello",
        permalink: `https://www.threads.com/@actor/post/${root.code}` }))
        .toMatchObject({ status: "blocked", reason: "identity_mismatch", detail: "native_identity" });
      expect(page.counts).toEqual({ executeCount: 0, subscribeCount: 0, unsubscribeCount: 0, postCount: 0 });
      expect(context.uncertain.size).toBe(0);
    },
  );
});

describe("effect producer preflight, markers and independent readback", () => {
  test("a canonically pending follow is a target refusal rather than an unknown instance failure", async () => {
    const f = effectFixture();
    f.profile({ ...f.page.root.user, relation: { followedBy: true, following: false, outgoingRequest: true } });
    const result = await createNativeApiEffects(f.context, f.reader).plan(f.page.root.candidate);
    if (result.status !== "blocked") throw new Error("Expected pending follow refusal");
    expect(admissionGate({ status: "blocked", stage: "preflight", outcome: result }))
      .toEqual({ kind: "skip", reason: "native_follow_pending" });
    expect(f.page.counts.subscribeCount).toBe(0);
    expect(f.context.uncertain.size).toBe(0);
  });
  test("a selected web actor ID must still match the canonical author before a mutation", async () => {
    const f = effectFixture(), api = createNativeApiEffects(f.context, f.reader);
    const selected = { ...f.page.root.candidate, webActorId: f.page.root.user.id };
    f.post({ ...f.page.root, providerId: `${f.page.root.mediaId}_30`,
      user: { ...f.page.root.user, id: "30" }, candidate: { ...f.page.root.candidate, webActorId: "30" } });
    expect(await api.like(selected)).toMatchObject({ status: "blocked", detail: "native_candidate_changed" });
    expect(f.page.counts.subscribeCount).toBe(0);
    expect(f.context.uncertain.size).toBe(0);
  });
  test("an unknown like excludes its exact resource and broad actor follow while another resource remains readable", async () => {
    const f = effectFixture(), api = createNativeApiEffects(f.context, f.reader);
    expect(await api.like(f.page.root.candidate)).toEqual({ status: "uncertain" });
    const markers = [...f.context.uncertain];
    const renamed = { ...f.page.root, user: { ...f.page.root.user, username: "renamed" },
      candidate: { ...f.page.root.candidate, username: "renamed",
        permalink: `https://www.threads.com/@renamed/post/${f.page.root.code}` } };
    f.post(renamed);
    expect(await api.like(renamed.candidate)).toEqual({ status: "uncertain" });
    expect(await api.plan(renamed.candidate)).toMatchObject({ status: "blocked", detail: "native_pending_actor" });
    expect(await api.followBack({ id: f.page.root.user.id, username: "renamed" }))
      .toMatchObject({ status: "blocked", detail: "native_pending_actor" });
    const other = { ...f.page.root, mediaId: "65", providerId: "65_30", code: "BB",
      user: { ...f.page.root.user, id: "30", username: "independent" }, candidate: {
        ...f.page.root.candidate, id: "965", username: "independent", webActorId: "30",
        permalink: "https://www.threads.com/@independent/post/BB",
        evidence: { ...f.page.root.candidate.evidence, liked: true },
      } };
    f.post(other);
    expect(await api.like(other.candidate)).toEqual({ status: "already" });
    expect([...f.context.uncertain]).toEqual(markers);
    expect(f.page.counts.subscribeCount).toBe(1);
  });
  test("like marks before page invocation and independently reads persisted state", async () => {
    const f = effectFixture(), api = createNativeApiEffects(f.context, f.reader);
    f.afterDispatch(() => f.post({ ...f.page.root, candidate: { ...f.page.root.candidate,
      evidence: { ...f.page.root.candidate.evidence, liked: true } } }));
    expect(await api.like(f.page.root.candidate)).toEqual({ status: "done" });
    expect(f.markersObserved).toBe(true);
    expect(f.reads).toBe(2);
    expect(f.context.uncertain.size).toBe(0);
    expect(f.page.counts.subscribeCount).toBe(1);
  });
  test.each(["read failure", "state absent", "wrong canonical identity"])("%s after a good response stays uncertain and cannot replay", async kind => {
    const f = effectFixture(), api = createNativeApiEffects(f.context, f.reader);
    f.afterDispatch(() => {
      if (kind === "read failure") f.readFailure(true);
      if (kind === "wrong canonical identity") f.post({ ...f.page.root, providerId: "other",
        candidate: { ...f.page.root.candidate, evidence: { ...f.page.root.candidate.evidence, liked: true } } });
    });
    expect(await api.like(f.page.root.candidate)).toEqual({ status: "uncertain" });
    expect(await api.like(f.page.root.candidate)).toEqual({ status: "uncertain" });
    expect(f.context.uncertain.has(`like:${f.page.root.candidate.id}`)).toBe(true);
    expect(f.page.counts.subscribeCount).toBe(1);
  });
  test.each([
    ["missing", undefined, undefined],
    ["120 seconds", 120, now + 120_000],
    ["invalid text", "unknown", undefined],
    ["negative", -1, undefined],
    ["overflow", Number.MAX_VALUE, undefined],
  ])("provider wait preserves %s deadline while the effect stays uncertain", async (_name, retryAfter, deadline) => {
    const f = effectFixture(), deadlines: (number | undefined)[] = [];
    const api = createNativeApiEffects({ ...f.context, onRateLimit: async at => { deadlines.push(at); } }, f.reader);
    f.page.payload({ errors: [{ code: 1675004, extensions: { retry_after: retryAfter } }] });
    expect(await api.like(f.page.root.candidate)).toEqual({ status: "uncertain" });
    expect(deadlines).toEqual([deadline]);
    expect(f.page.counts.subscribeCount).toBe(1);
  });
  test.each([
    ["provider", { errors: [{ message: "private provider text" }] }, {
      event: "native_effect_failure", action: "like", stage: "mutation", status: "failed", reason: "provider",
      detail: "payload_errors", dispatched: true, providerDiagnostic: { origin: "payload_errors" },
      errors: 1, dataPresent: false, category: "graphql_errors",
    }],
    ["rate limit", { errors: [{ code: 1675004, extensions: { retry_after: 120 }, message: "private token text" }] }, {
      event: "native_effect_failure", action: "like", stage: "mutation", status: "failed", reason: "provider",
      detail: "payload_errors", dispatched: true, rateLimited: true, providerDiagnostic: { origin: "payload_errors", code: 1675004 },
      code: 1675004, errors: 1, dataPresent: false, category: "graphql_errors",
    }],
  ])("failed mutation logs only safe %s fields", async (_kind, payload, expected) => {
    const f = effectFixture(), api = createNativeApiEffects(f.context, f.reader);
    f.page.payload(payload);
    expect(await api.like(f.page.root.candidate)).toEqual({ status: "uncertain" });
    expect(stderrWrites).toEqual([JSON.stringify(expected)]);
    expect(stderrWrites.join(" ")).not.toContain("private");
    expect(await api.like(f.page.root.candidate)).toEqual({ status: "uncertain" });
    expect(stderrWrites).toEqual([JSON.stringify(expected)]);
    expect(f.page.counts.subscribeCount).toBe(1);
  });
  test("mutation identity failure logs bounded provenance before dispatch", async () => {
    const f = effectFixture(), api = createNativeApiEffects(f.context, f.reader);
    f.page.modules.BarcelonaSharedData = { viewer: { id: "wrong", username: "private-name" } };
    expect(await api.like(f.page.root.candidate))
      .toMatchObject({ status: "blocked", reason: "identity_mismatch", detail: "native_identity" });
    expect(stderrWrites).toEqual([JSON.stringify({
      event: "native_effect_failure", action: "like", stage: "mutation", status: "failed", reason: "identity",
      detail: "identity_id", dispatched: false, identity: { field: "id", actualType: "string" },
    })]);
    expect(stderrWrites.join(" ")).not.toContain("private-name");
    expect(f.page.counts).toEqual({ executeCount: 0, subscribeCount: 0, unsubscribeCount: 0, postCount: 0 });
    expect(f.context.uncertain.size).toBe(0);
  });
  test.each(["payload_errors", "subscription_error"] as const)("follow logs bounded %s facts and remains guarded", async origin => {
    const f = effectFixture(), deadlines: (number | undefined)[] = [];
    const api = createNativeApiEffects({ ...f.context, onRateLimit: async at => { deadlines.push(at); } }, f.reader);
    const error = { statusCode: 403, source: { code: 190, extensions: { error_subcode: 459,
      checkpoint_url: "https://secret.invalid", challenge: "secret-token" } },
      message: "secret-provider-text", headers: { authorization: "secret-header" },
      response: { status: 429 }, error_subcode: "secret-subcode" };
    f.page.sequence(observer => {
      if (origin === "subscription_error") observer.error(error);
      else { observer.next({ errors: [error] }); observer.complete(); }
    });
    expect(await api.follow(f.page.root.candidate)).toEqual({ status: "uncertain" });
    expect(stderrWrites).toEqual([JSON.stringify({
      event: "native_effect_failure", action: "follow", stage: "mutation", status: "failed", reason: "provider",
      detail: origin, dispatched: true,
      providerDiagnostic: { origin, httpStatus: 403, code: 190, errorSubcode: 459,
        checkpointPresent: true, challengePresent: true },
      code: 190, errorSubcode: 459, httpStatus: 403, errors: 1, dataPresent: false,
      category: origin === "subscription_error" ? "transport_error" : "graphql_errors",
    })]);
    expect(stderrWrites.join(" ")).not.toContain("secret");
    expect(deadlines).toEqual([]);
    expect(f.context.uncertain.has(`follow:${f.page.root.user.id}`)).toBe(true);
    expect(await api.follow(f.page.root.candidate)).toEqual({ status: "uncertain" });
    expect(f.page.counts).toEqual({ executeCount: 1, subscribeCount: 1, unsubscribeCount: 1, postCount: 0 });
    expect(stderrWrites).toHaveLength(1);
  });
  test.each([
    ["header seconds", { "Retry-After": "120" }, {}, now + 120_000],
    ["header date", { "retry-after": new Date(now + 180_000).toUTCString() }, {}, now + 180_000],
    ["native header getter", new Headers({ "retry-after": "120" }), {}, now + 120_000],
    ["response retry seconds", undefined, { retry_after: 120 }, now + 120_000],
    ["missing", undefined, {}, undefined],
    ["invalid header", { "retry-after": "unknown" }, {}, undefined],
  ])("native HTTP429 %s preserves only its supplied deadline", async (_name, headers, responseObject, deadline) => {
    const f = effectFixture(), deadlines: (number | undefined)[] = [];
    const api = createNativeApiEffects({ ...f.context, onRateLimit: async at => { deadlines.push(at); } }, f.reader);
    f.page.configure(() => Promise.reject({ name: "InstagramAPIFetchError", statusCode: 429,
      headers, responseObject, responseText: "private" }));
    expect(await api.reply(f.page.root.candidate, "thanks")).toEqual({ status: "uncertain" });
    expect(deadlines).toEqual([deadline]);
    expect(f.page.counts.postCount).toBe(1);
  });
  test("multipart provider waits retain the longest supplied deadline", async () => {
    const f = effectFixture(), deadlines: (number | undefined)[] = [];
    const api = createNativeApiEffects({ ...f.context, onRateLimit: async at => { deadlines.push(at); } }, f.reader);
    f.page.sequence(observer => {
      observer.next({ errors: [{ code: 1675004, extensions: { retry_after: 120 } }] });
      observer.next({ errors: [{ code: 1675004, extensions: { retry_after: 60 } }] });
      observer.complete();
    });
    expect(await api.like(f.page.root.candidate)).toEqual({ status: "uncertain" });
    expect(deadlines).toEqual([now + 120_000]);
    expect(f.page.counts.subscribeCount).toBe(1);
  });
  test("already liked does not dispatch", async () => {
    const f = effectFixture(), api = createNativeApiEffects(f.context, f.reader);
    f.post({ ...f.page.root, candidate: { ...f.page.root.candidate, evidence: { ...f.page.root.candidate.evidence, liked: true } } });
    expect(await api.like(f.page.root.candidate)).toEqual({ status: "already" });
    expect(f.page.counts.subscribeCount).toBe(0);
  });
  test("ordinary follow uses one gate, web author ID and fresh profile receipt", async () => {
    const f = effectFixture(), api = createNativeApiEffects(f.context, f.reader);
    f.page.sequence(observer => {
      observer.next({ data: { data: { user: { id: "20", friendship_status: { following: true, outgoing_request: false } } } } });
      f.profile({ ...f.page.root.user, relation: { followedBy: false, following: true, outgoingRequest: false } });
      observer.complete();
    });
    expect(await api.follow(f.page.root.candidate)).toEqual({ status: "done" });
    expect(f.page.variables?.target_user_id).toBe("20");
    expect(f.page.variables?.media_id_attribution).toBe(f.page.root.mediaId);
    expect(f.profiles).toBe(2);
    expect(f.page.counts.subscribeCount).toBe(1);
  });
  test.each([true, false])("private follow request follower=%s preserves its terminal policy", async follower => {
    const f = effectFixture(), api = createNativeApiEffects(f.context, f.reader);
    f.page.sequence(observer => {
      observer.next({ data: { data: { user: { id: "20", friendship_status: { following: false, outgoing_request: true } } } } });
      f.profile({ ...f.page.root.user, relation: { followedBy: true, following: false, outgoingRequest: true } });
      observer.complete();
    });
    const result = follower ? await api.followBack({ id: "20", username: "author" }) : await api.follow(f.page.root.candidate);
    expect(result.status).toBe("requested");
    expect(f.context.uncertain.size).toBe(0);
    expect(f.page.counts.subscribeCount).toBe(1);
  });
  test("follow-back requires fresh followed-by relation", async () => {
    const f = effectFixture(), api = createNativeApiEffects(f.context, f.reader);
    f.profile({ ...f.page.root.user, relation: { followedBy: false, following: false, outgoingRequest: false } });
    expect((await api.followBack({ id: "20", username: "author" })).status).toBe("blocked");
    expect(f.page.counts.subscribeCount).toBe(0);
  });
  test("repost needs independent canonical original readback", async () => {
    const f = effectFixture(), api = createNativeApiEffects(f.context, f.reader);
    f.page.sequence(observer => {
      observer.next({ data: { record: { repost: { id: "5000_10", text_post_app_info: { share_info: {
        reposted_post: { id: f.page.root.providerId, text_post_app_info: { share_info: { is_reposted_by_viewer: true } } },
      } } } } } });
      f.post({ ...f.page.root, candidate: { ...f.page.root.candidate, evidence: { ...f.page.root.candidate.evidence, reposted: true } } });
      observer.complete();
    });
    expect(await api.repost(f.page.root.candidate)).toEqual({ status: "done" });
    expect(f.reads).toBe(2);
    expect(f.page.counts.subscribeCount).toBe(1);
  });
  test("a bundle's second repost plan reuses the menu answer and dispatch always reads it again", async () => {
    const f = effectFixture(), root = f.page.root;
    let clock = now, menu = 0, answer: Awaited<ReturnType<typeof f.reader.repostState>> = { status: "ok", value: "ready" };
    const api = createNativeApiEffects({ ...f.context, now: () => clock },
      { ...f.reader, repostState: async () => { menu++; return answer; } });
    const ready = { status: "ok", value: "ready" } as const;
    expect(await api.planRepost(root.candidate)).toEqual(ready);
    clock += 119_999;
    expect(await api.planRepost(root.candidate)).toEqual(ready);
    expect([menu, f.reads]).toEqual([1, 2]);
    clock += 1;
    expect(await api.planRepost(root.candidate)).toEqual(ready);
    expect(menu).toBe(2);
    f.post({ ...root, candidate: { ...root.candidate, evidence: { ...root.candidate.evidence, reposted: true } } });
    answer = { status: "ok", value: "already" };
    expect(await api.planRepost(root.candidate)).toEqual(answer);
    expect(menu).toBe(3);
    expect(await api.repost(root.candidate)).toEqual({ status: "already" });
    expect(menu).toBe(4);
    answer = { status: "blocked", reason: "rate_limit", detail: "native_read_provider_wait" };
    expect(await api.planRepost(root.candidate)).toEqual(answer);
    expect(await api.planRepost(root.candidate)).toEqual(answer);
    expect(menu).toBe(6);
    expect(f.page.counts.subscribeCount).toBe(0);
  });
  test("blocked repost readback logs safe reason and cannot replay", async () => {
    const f = effectFixture(), api = createNativeApiEffects(f.context, f.reader);
    f.page.sequence(observer => {
      observer.next({ data: { record: { repost: { id: "5000_10", text_post_app_info: { share_info: {
        reposted_post: { id: f.page.root.providerId, text_post_app_info: { share_info: { is_reposted_by_viewer: true } } },
      } } } } } });
      observer.complete();
    });
    f.page.sequence(observer => {
      observer.next({ data: { record: { repost: { id: "5000_10", text_post_app_info: { share_info: {
        reposted_post: { id: f.page.root.providerId, text_post_app_info: { share_info: { is_reposted_by_viewer: true } } },
      } } } } } });
      f.readFailure(true);
      observer.complete();
    });
    expect(await api.repost(f.page.root.candidate)).toEqual({ status: "uncertain" });
    expect(stderrWrites).toEqual([JSON.stringify({
      event: "native_effect_failure", action: "repost", stage: "readback", status: "blocked", reason: "missing_data",
      detail: "fixture_unavailable",
    })]);
    expect(stderrWrites.join(" ")).not.toContain("private");
    expect(await api.repost(f.page.root.candidate)).toEqual({ status: "uncertain" });
    expect(f.page.counts.subscribeCount).toBe(1);
  });
  test("reply needs exact own canonical child after its configure receipt", async () => {
    const f = effectFixture(), api = createNativeApiEffects(f.context, f.reader);
    expect(await api.reply(f.page.root.candidate, "thanks")).toEqual({ status: "done", permalink: f.page.own.candidate.permalink });
    expect(f.calls).toContain("read-reply");
    expect(f.markersObserved).toBe(true);
    expect(f.page.counts.postCount).toBe(1);
    expect(f.context.uncertain.size).toBe(0);
  });
  test("reply identity refusal logs bounded provenance and releases its no-dispatch reservation", async () => {
    const f = effectFixture(), api = createNativeApiEffects(f.context, f.reader);
    f.page.modules.BarcelonaSharedData = { viewer: { id: "wrong", username: "private-name" } };
    expect(await api.reply(f.page.root.candidate, "thanks"))
      .toMatchObject({ status: "blocked", reason: "identity_mismatch", detail: "native_identity" });
    expect(stderrWrites).toEqual([JSON.stringify({
      event: "native_effect_failure", action: "reply", stage: "mutation", status: "failed", reason: "identity",
      detail: "identity_id", dispatched: false, identity: { field: "id", actualType: "string" },
    })]);
    expect(stderrWrites.join(" ")).not.toContain("private-name");
    expect(f.page.counts).toEqual({ executeCount: 0, subscribeCount: 0, unsubscribeCount: 0, postCount: 0 });
    expect(f.context.uncertain.size).toBe(0);
    expect(await api.reply(f.page.root.candidate, "thanks"))
      .toMatchObject({ status: "blocked", reason: "identity_mismatch", detail: "native_identity" });
    expect(stderrWrites).toHaveLength(2);
    expect(f.context.uncertain.size).toBe(0);
  });
  test("reply canonical readback failure never resubmits configure", async () => {
    const f = effectFixture(), api = createNativeApiEffects(f.context, f.reader);
    f.page.configure(() => {
      f.readFailure(true);
      return { status: 200, json: { status: "ok", media: {
        pk: f.page.own.mediaId, code: f.page.own.code, permalink: f.page.own.candidate.permalink,
      } } };
    });
    expect(await api.reply(f.page.root.candidate, "thanks")).toEqual({ status: "uncertain" });
    expect(await api.reply(f.page.root.candidate, "thanks")).toEqual({ status: "uncertain" });
    expect(f.page.counts.postCount).toBe(1);
    expect(stderrWrites).toEqual([JSON.stringify({
      event: "native_effect_failure", action: "reply", stage: "readback",
      status: "blocked", reason: "missing_data", detail: "unretained",
    })]);
  });
  test.each(["mutation", "readback"] as const)("reply %s transport exception remains uncertain and is diagnosed safely", async stage => {
    const f = effectFixture(), failure = Object.assign(new Error("private-message"), { privateToken: "private-token" });
    const context: NativeApiContext = { ...f.context, page: { ...f.context.page, evaluate: async (fn, input) => {
      if (stage === "mutation" && fn.name === "executeNativeReply") throw failure;
      return f.context.page.evaluate(fn, input);
    } } };
    const reader = stage === "readback" ? { ...f.reader, replyReceipt: async () => { throw failure; } } : f.reader;
    const api = createNativeApiEffects(context, reader);
    expect(await api.reply(f.page.root.candidate, "thanks")).toEqual({ status: "uncertain" });
    expect(await api.reply(f.page.root.candidate, "thanks")).toEqual({ status: "uncertain" });
    expect(f.page.counts.postCount).toBe(stage === "mutation" ? 0 : 1);
    expect(stderrWrites).toEqual([JSON.stringify({
      event: "native_effect_failure", action: "reply", stage, status: "exception", errorKind: "error",
    })]);
    expect(stderrWrites.join(" ")).not.toContain("private");
    expect(context.uncertain.size).not.toBe(0);
  });
  test.each(["text", "created_before", "created_future"] as const)(
    "reply readback mismatch %s retains uncertainty without leaking receipt values", async field => {
      const f = effectFixture(), api = createNativeApiEffects(f.context, f.reader);
      f.receipt({ ...f.page.own, isReply: true, replyLevel: 1, replyToUsername: "author",
        candidate: { ...f.page.own.candidate, text: field === "text" ? "private-text" : "thanks",
          evidence: { ...f.page.own.candidate.evidence,
            publishedAt: field === "created_before" ? Math.floor(now / 1000) * 1000 - 1 :
              field === "created_future" ? now + 1 : now } } });
      expect(await api.reply(f.page.root.candidate, "thanks")).toEqual({ status: "uncertain" });
      expect(await api.reply(f.page.root.candidate, "thanks")).toEqual({ status: "uncertain" });
      expect(f.page.counts.postCount).toBe(1);
      expect(stderrWrites).toEqual([JSON.stringify({
        event: "native_effect_failure", action: "reply", stage: "readback",
        status: "mismatch", reason: "association", field,
      })]);
      expect(stderrWrites.join(" ")).not.toContain("private");
    });
  test("nested incoming likes remain independent of reply depth", async () => {
    const f = effectFixture(), value = incomingPost(2), api = createNativeApiEffects(f.context, f.reader);
    f.incoming(value);
    f.afterDispatch(() => f.incoming({ ...value, child: { ...value.child, candidate: { ...value.child.candidate,
      evidence: { ...value.child.candidate.evidence, liked: true } } } }));
    expect(await api.likeComment(value.comment)).toEqual({ status: "done" });
    expect(f.page.counts.subscribeCount).toBe(1);
  });
  test.each(["nested", "unknown", "owner reply", "inconsistent"])("incoming %s cannot send an automatic reply", async kind => {
    const f = effectFixture(), value = incomingPost(kind === "nested" ? 2 : 1), api = createNativeApiEffects(f.context, f.reader);
    f.incoming(kind === "owner reply" ? { ...value, parent: { ...value.parent, isReply: true } } :
      kind === "inconsistent" ? { ...value, replyLevel: 2 } : value);
    expect((await api.replyToComment(kind === "unknown" ? { ...value.comment, replyLevel: undefined } : value.comment, "thanks")).status).toBe("blocked");
    expect(f.page.counts.postCount).toBe(0);
  });
  test("depth-1 incoming reply sends to the child PK, with separate owner original proof", async () => {
    const f = effectFixture(), value = incomingPost(), api = createNativeApiEffects(f.context, f.reader);
    f.incoming(value);
    expect((await api.replyToComment(value.comment, "thanks")).status).toBe("done");
    expect(JSON.parse(String(f.page.form?.text_post_app_info)).reply_id).toBe(value.child.mediaId);
    expect(f.page.counts.postCount).toBe(1);
  });
  test.each([[2, "done"], [3, "done"], [4, "blocked"]] as const)(
    "a level %i reply under the owner's own comment or reply gets one more answer only up to level 3: %s", async (depth, status) => {
      const f = effectFixture(), value = incomingPost(depth), api = createNativeApiEffects(f.context, f.reader);
      f.incoming({ ...value, parent: { ...value.parent, isReply: true, replyLevel: depth - 1 } });
      expect((await api.replyToComment(value.comment, "thanks")).status).toBe(status);
      expect(f.page.counts.postCount).toBe(status === "done" ? 1 : 0);
    });
  test.each(["edited", "missing"] as const)("incoming %s parent text used for generation stops configure", async kind => {
    const f = effectFixture(), value = incomingPost(), api = createNativeApiEffects(f.context, f.reader);
    const expected = { ...value.comment, parentText: "서울숲에서 산책 중" };
    f.incoming({ ...value, comment: { ...value.comment,
      ...(kind === "edited" ? { parentText: "부산에서 산책 중" } : {}) } });
    expect((await api.replyToComment(expected, "서울숲이야")).status).toBe("blocked");
    expect(f.page.counts.postCount).toBe(0);
    expect(f.context.uncertain.size).toBe(0);
  });
  test("sanitized gate failures after dispatch stay uncertain", async () => {
    const f = effectFixture();
    f.afterDispatch(() => f.post({ ...f.page.root, candidate: { ...f.page.root.candidate,
      evidence: { ...f.page.root.candidate.evidence, liked: true } } }));
    const context = { ...f.context, run: async <T>(work: () => Promise<T>) => {
      await work();
      return { status: "blocked", reason: "browser_error", detail: "sanitized" } as const;
    } };
    expect(await createNativeApiEffects(context, f.reader).like(f.page.root.candidate)).toEqual({ status: "uncertain" });
    expect(f.context.uncertain.has(`like:${f.page.root.candidate.id}`)).toBe(true);
    expect(f.page.counts.subscribeCount).toBe(1);
  });
  test.each(["like", "follow", "followBack", "repost", "reply", "likeComment", "replyToComment"] as const)(
    "%s preserves explicit no-dispatch proof and releases only its attempt markers", async action => {
      const f = effectFixture(), value = incomingPost(), api = createNativeApiEffects(f.context, f.reader);
      f.incoming(value);
      for (const name of ["useTHLikeMutationLikeMutation", "useTHFollowMutationFollowMutation", "useTHCreateRepostMutation"])
        f.page.modules[`${name}.threads.graphql`] = {};
      delete f.page.modules.BarcelonaComposerUploadID;
      const result = action === "like" ? await api.like(f.page.root.candidate) :
        action === "follow" ? await api.follow(f.page.root.candidate) :
        action === "followBack" ? await api.followBack(f.page.root.user) :
        action === "repost" ? await api.repost(f.page.root.candidate) :
        action === "reply" ? await api.reply(f.page.root.candidate, "thanks") :
        action === "likeComment" ? await api.likeComment(value.comment) : await api.replyToComment(value.comment, "thanks");
      expect(result).toMatchObject({ status: "blocked", reason: "missing_data" });
      expect(f.context.uncertain.size).toBe(0);
      expect(f.page.counts).toEqual({ executeCount: 0, subscribeCount: 0, unsubscribeCount: 0, postCount: 0 });
      expect(f.markersObserved).toBe(true);
    },
  );
  test("a sanitized gate result cannot impersonate explicit no-dispatch proof", async () => {
    const f = effectFixture();
    f.page.modules["useTHLikeMutationLikeMutation.threads.graphql"] = {};
    const context = { ...f.context, run: async <T>(work: () => Promise<T>) => {
      await work();
      return { status: "blocked", reason: "browser_error", detail: "sanitized" } as const;
    } };
    expect(await createNativeApiEffects(context, f.reader).like(f.page.root.candidate)).toEqual({ status: "uncertain" });
    expect(f.context.uncertain.has(`like:${f.page.root.candidate.id}`)).toBe(true);
    expect(f.page.counts.executeCount).toBe(0);
  });
  test("a failure without explicit dispatched false remains uncertain", async () => {
    const f = effectFixture();
    const context = { ...f.context, page: { ...f.context.page,
      evaluate: async <T, A>(_fn: (arg: A) => T, _arg: A): Promise<T> =>
        ({ status: "failed", reason: "context" }) as T,
    } };
    expect(await createNativeApiEffects(context, f.reader).like(f.page.root.candidate)).toEqual({ status: "uncertain" });
    expect([...f.context.uncertain]).toEqual([
      `like:${f.page.root.candidate.id}`, `pending-actor:${f.page.root.user.id}:like:${f.page.root.candidate.id}`,
      `pending-name:${f.page.root.user.username}:like:${f.page.root.candidate.id}`,
    ]);
    expect(f.page.counts.executeCount).toBe(0);
  });
  test("explicit no-dispatch provider stop preserves the hold and deadline without an unknown effect", async () => {
    const f = effectFixture(), deadlines: (number | undefined)[] = [];
    const context = { ...f.context, page: { ...f.context.page,
      evaluate: async <T, A>(_fn: (arg: A) => T, _arg: A): Promise<T> =>
        ({ status: "failed", reason: "provider", dispatched: false, rateLimited: true, retryAt: now + 60_000 }) as T,
    }, onRateLimit: async (at: number | undefined) => { deadlines.push(at); } };
    expect(await createNativeApiEffects(context, f.reader).like(f.page.root.candidate)).toEqual({
      status: "blocked", reason: "rate_limit", detail: "native_provider", retryAt: now + 60_000,
    });
    expect(deadlines).toEqual([now + 60_000]);
    expect(f.context.uncertain.size).toBe(0);
    expect(f.page.counts.executeCount).toBe(0);
  });
});
