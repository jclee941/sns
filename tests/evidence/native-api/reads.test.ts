import { describe, expect, test } from "bun:test";
import { createNativeApiReader } from "../../../src/engagement/native-api-read";
import { readNativeApiPage } from "../../../src/engagement/native-api-read-page";
import { MAX_FOLLOWER_PAGES } from "../../../src/engagement/browser-followers";
import { readFailureScope } from "../../../src/engagement/browser";
import { runFollowerOnly, runReactorReturns } from "../../../src/engagement/reciprocity-browser-run";
import { fixture } from "../target-continuity/fixture";
import { account, connection, harness, keyed, media, now, user } from "./read-fixture";

const link = (p: ReturnType<typeof media>) => `https://www.threads.com/@${p.user.username}/post/${p.code}`;

describe("native fixed read boundaries", () => {
  test("runaway follower inventory stops at one hundred pages without proving completeness", async () => {
    const h = harness({ payloads: { BarcelonaFriendshipsFollowersTabQuery: Array.from({ length: 100 }, (_, i) => ({
      data: { user: { id: account.webId, followers: connection([user(String(200 + i), `actor${i}`)], true, `cursor-${i}`) } },
    })) } });
    expect(await createNativeApiReader(h.context).port.followers(100))
      .toMatchObject({ status: "ok", value: { complete: false, pages: 100, malformed: 0 } });
    expect(h.executions).toHaveLength(100);
  });
  test.each([0, MAX_FOLLOWER_PAGES + 1, Infinity, 1.5])("invalid follower page budget %s stops before provider reads", async pages => {
    const h = harness();
    expect(await createNativeApiReader(h.context).port.followers(pages))
      .toMatchObject({ status: "blocked", reason: "invalid_input" });
    expect(h.executions).toEqual([]);
    expect(h.navigations).toEqual([]);
  });
  test("a dedicated follower scan reads the bounded three pages even if the first page is already followed", async () => {
    const f = await fixture([]);
    const h = harness({ payloads: { BarcelonaFriendshipsFollowersTabQuery: Array.from({ length: 3 }, (_, i) => ({
      data: { user: { id: account.webId, followers: connection([{
        ...user(String(300 + i), `known${i}`),
        friendship_status: { followed_by: true, following: true, outgoing_request: false },
      }], true, `cursor-${i}`) } },
    })) } });
    try {
      const result = await runFollowerOnly({ owner: account.username, limit: 1, execute: true }, {
        browser: { ...f.browser, ...createNativeApiReader(h.context).port }, store: f.store(), now: () => now,
      });
      expect(result).toMatchObject({ code: 0, value: { status: "no_action",
        followers: { pages: 3, members: 3, complete: false, skipped: { already_following: 3 } } } });
      expect(h.executions).toHaveLength(3);
      expect(h.executions.at(-1)?.variables.after).toBe("cursor-1");
      expect(f.calls).toEqual([]);
    } finally { await f.close(); }
  });
  test("the executing follower scan reaches its final page beyond the old twenty-page budget", async () => {
    const f = await fixture([]);
    const h = harness({ payloads: { BarcelonaFriendshipsFollowersTabQuery: Array.from({ length: 21 }, (_, i) => ({
      data: { user: { id: account.webId, followers: connection([{
        ...user(String(200 + i), `actor${i}`),
        friendship_status: { followed_by: true, following: true, outgoing_request: false },
      }], i < 20, i < 20 ? `cursor-${i}` : null) } },
    })) } });
    let snapshots = 0;
    try {
      const result = await runFollowerOnly({ owner: account.username, limit: 1, execute: true }, {
        browser: { ...f.browser, ...createNativeApiReader(h.context).port }, store: f.store(), now: () => now, followerDrain: true,
        afterFollowerScan: async scan => { expect(scan.complete).toBe(true); snapshots++; return undefined; },
      });
      expect(result).toMatchObject({ code: 0, value: { followers: { pages: 21, members: 21, complete: true, malformed: 0 } } });
      expect(h.executions).toHaveLength(21);
      expect(h.executions.at(-1)?.variables.after).toBe("cursor-19");
      expect(snapshots).toBe(1);
      expect(f.calls).toEqual([]);
    } finally { await f.close(); }
  });
  test.each([
    ["adjacent", ["cursor-a", "cursor-a"]],
    ["multi-page", ["cursor-a", "cursor-b", "cursor-a"]],
  ] as const)("a %s follower cursor cycle stops the account before activity or effects", async (_label, cursors) => {
    const f = await fixture([]);
    const h = harness({ payloads: { BarcelonaFriendshipsFollowersTabQuery: cursors.map(cursor => ({
      data: { user: { id: account.webId, followers: connection([user()], true, cursor) } },
    })) } });
    const reader = createNativeApiReader(h.context);
    let activityReads = 0;
    const unexpected = async (): Promise<never> => { throw new Error("Unexpected effect after invalid inventory"); };
    const browser = { ...f.browser, ...reader.port,
      followers: async (pages: number) => {
        const result = await reader.port.followers(pages);
        if (result.status !== "blocked") throw new Error("Expected invalid follower inventory");
        expect(readFailureScope(result)).toBe("instance");
        return result;
      },
      planFollowBack: unexpected, followBack: unexpected, follow: unexpected, like: unexpected,
      repost: unexpected, reply: unexpected, replyToComment: unexpected,
      activityCards: async () => {
        activityReads++;
        return { status: "ok" as const, value: { cards: 0, items: [], ignored: [] } };
      },
    };
    try {
      expect(await runReactorReturns({ owner: account.username, limit: 1, execute: false },
        { browser, store: f.store(), now: () => now }))
        .toMatchObject({ code: 1, value: { status: "blocked", reason: "missing_data" } });
      expect(activityReads).toBe(0);
      expect(f.calls).toEqual([]);
      expect(h.executions).toHaveLength(cursors.length);
    } finally { await f.close(); }
  });
  test("canonical namespaces, exact viewer and body survive SSR without action controls", async () => {
    const p = media(), h = harness({ scripts: [p] });
    const result = await createNativeApiReader(h.context).post(link(p));
    expect(result.status).toBe("ok");
    if (result.status !== "ok") throw new Error("canonical");
    expect([result.value.candidate.id, result.value.mediaId, result.value.providerId, result.value.code, result.value.user.id])
      .toEqual(["964", "64", "64_200", "BA", "200"]);
    expect(result.value.replyLevel).toBe(0);
    expect(h.executions).toEqual([]);
  });
  test("wrong viewer blocks before query and no further read executes", async () => {
    const h = harness({ viewer: { id: "999", username: "owner" } }), reader = createNativeApiReader(h.context);
    expect(await reader.port.followers(2)).toMatchObject({ status: "blocked", reason: "identity_mismatch" });
    expect(await reader.port.identity()).toMatchObject({ status: "blocked" });
    expect(h.executions).toEqual([]);
    expect(h.navigations).toHaveLength(1);
  });
  test("an exact own-post redirect to the freshly verified own profile is target unavailable", async () => {
    const own = media("64", user(account.webId, account.username)), path = new URL(link(own)).pathname;
    const h = harness({ redirects: { [path]: "/@owner" } }), reader = createNativeApiReader(h.context);
    expect(await reader.persona.authoredRepliesPage(link(own), null)).toEqual({
      status: "blocked", reason: "missing_data", detail: "native_read_own_post_profile_redirect", nativeScope: "target",
    });
    expect(await reader.port.identity()).toEqual({ status: "ok", value: account.username });
    expect(h.navigations).toEqual([path, "/@owner"]);
    expect(h.executions).toEqual([]);
  });
  test.each([
    { label: "wrong viewer", requested: "/@owner/post/BA", landed: "/@owner", viewer: { id: "999", username: "owner" }, reason: "identity_mismatch" },
    { label: "missing viewer", requested: "/@owner/post/BA", landed: "/@owner", viewer: false, reason: "missing_data" },
    { label: "login", requested: "/@owner/post/BA", landed: "/login", reason: "missing_data" },
    { label: "challenge", requested: "/@owner/post/BA", landed: "/challenge", reason: "missing_data" },
    { label: "foreign profile", requested: "/@owner/post/BA", landed: "/@actor", reason: "missing_data" },
    { label: "foreign post", requested: "/@actor/post/BA", landed: "/@owner", reason: "missing_data" },
    { label: "other post", requested: "/@owner/post/BA", landed: "/@owner/post/BB", reason: "missing_data" },
    { label: "foreign post from own", requested: "/@owner/post/BA", landed: "/@actor/post/BA", reason: "missing_data" },
    { label: "cross origin", requested: "/@owner/post/BA", landed: "/@owner", origin: "https://example.com", reason: "missing_data" },
  ])("$label redirect stays blocked with its owner-or-target scope", async ({ requested, landed, viewer, origin, reason }) => {
    const h = harness({ redirects: { [requested]: landed }, ...(viewer === undefined ? {} : { viewer }),
      ...(origin === undefined ? {} : { origin }) }), reader = createNativeApiReader(h.context);
    const found = await reader.post(`https://www.threads.com${requested}`);
    expect(found).toMatchObject({ status: "blocked", reason });
    if (found.status !== "blocked") throw new Error("redirect_not_blocked");
    expect(found.detail).not.toBe("native_read_own_post_profile_redirect");
    // Each navigation failure is re-navigated once. Another user's page, or an own post that lands on another post,
    // is target-scoped after a healthy own-identity read.
    const foreign = !requested.startsWith("/@owner") || landed.includes("/post/") && origin === undefined;
    if (foreign && found.detail === "native_read_navigation") {
      expect(readFailureScope(found)).toBe("target");
      expect(await reader.port.identity()).toEqual({ status: "ok", value: account.username });
      expect(h.navigations).toEqual([requested, requested, "/@owner", "/@owner"]);
    } else {
      expect(await reader.port.identity()).toEqual(found);
      expect(h.navigations).toEqual(found.detail === "native_read_viewer" ? [requested] : [requested, requested]);
    }
    expect(h.executions).toEqual([]);
  });
  test("captionless image remains canonical, quote remains explicitly quoted", async () => {
    const p = media(); p.caption = null; p.media_type = 1; p.text_post_app_info.share_info.quoted_post = { id: "quote" };
    const h = harness({ scripts: [p] }), result = await createNativeApiReader(h.context).post(link(p));
    expect(result.status === "ok" && result.value.candidate.text).toBe("");
    expect(result.status === "ok" && result.value.candidate.evidence.quoted).toBe(true);
  });
  test("conflicting metadata and wrong shortcode association fail", async () => {
    const p = media(), changed = structuredClone(p); changed.caption = { text: "changed" };
    expect(await createNativeApiReader(harness({ scripts: [p, changed] }).context).post(link(p))).toMatchObject({ status: "blocked" });
    const wrong = structuredClone(p); wrong.pk = "65";
    expect(await createNativeApiReader(harness({ scripts: [wrong] }).context).post(link(p))).toMatchObject({ status: "blocked" });
  });
  test("data readiness observes native viewer without a button or repeat navigation", async () => {
    const h = harness({ late: true });
    expect(await createNativeApiReader(h.context).port.identity()).toEqual({ status: "ok", value: account.username });
    expect(h.navigations).toEqual(["/@owner"]);
    expect(h.counters.observers).toBe(1);
  });
  describe("native document readiness", () => {
    test.each([
      { label: "early data while still loading", initial: "loading", parseAt: null, arriveAt: 1_000, end: 1_000, status: "ok" },
      { label: "hydration after slow parsing", initial: "loading", parseAt: 12_000, arriveAt: 19_000, end: 19_000, status: "ok" },
      { label: "hydration near the document bound", initial: "loading", parseAt: 29_000, arriveAt: 36_000, end: 36_000, status: "ok" },
      { label: "permanent unfinished document", initial: "loading", parseAt: null, arriveAt: null, end: 30_000, status: "blocked" },
      { label: "already parsed missing data", initial: "complete", parseAt: null, arriveAt: null, end: 8_000, status: "blocked" },
      { label: "missing data after parsing", initial: "loading", parseAt: 12_000, arriveAt: null, end: 20_000, status: "blocked" },
    ] as const)("document clock bounds $label", async ({ initial, parseAt, arriveAt, end, status }) => {
      const h = harness({ late: true, readiness: {
        event: "timeline", initialReadyState: initial, scripts: [], steps: [
          ...(parseAt === null ? [] : [{ at: parseAt, event: "readystatechange" as const }]),
          ...(arriveAt === null ? [] : [{ at: arriveAt, event: "mutation" as const, arrive: true }]),
          { at: end, event: "checkpoint" },
        ],
      } });
      const found = await createNativeApiReader(h.context).port.identity();
      expect(found).toEqual(status === "ok" ? { status: "ok", value: account.username } :
        { status: "blocked", reason: "missing_data", detail: "native_read_viewer_unavailable" });
      // A missing viewer re-navigates once, so a blocked read replays the same bounded document clock twice.
      const reads = status === "ok" ? 1 : 2;
      expect(h.lifecycle.filter(event => event.event === "settled")).toEqual(Array.from({ length: reads }, () => ({
        event: "settled", at: end, readyState: parseAt === null ? initial : "interactive",
      })));
      expect(h.navigations).toEqual(Array.from({ length: reads }, () => "/@owner"));
      expect(h.executions).toEqual([]);
      expect(h.pending).toEqual({ observers: 0, listeners: 0, timers: 0 });
    });
    test.each((["post", "profile", "artifact"] as const).flatMap(substrate =>
      (["viewer", "route", "origin", "document", "epoch"] as const).map(change => ({ substrate, change }))))(
      "document clock promptly rejects $change changes during $substrate readiness", async ({ substrate, change }) => {
          const p = media();
          const h = harness({ missing: ["BarcelonaSearchResultsQuery"], readiness: {
            event: "timeline", scripts: [], steps: [{ at: 1_000, event: "mutation", arrive: true,
              ...(change === "document" ? { replaceDocument: true } : {}),
              ...(change === "epoch" ? { epoch: now + 1 } : {}) }, { at: 30_000, event: "checkpoint" }],
            ...(change === "viewer" ? { viewer: { id: "999", username: account.username } } : {}),
            ...(change === "route" ? { path: "/login" } : {}),
            ...(change === "origin" ? { origin: "https://example.com" } : {}),
          } });
          const reader = createNativeApiReader(h.context);
          const found = await (substrate === "post" ? reader.post(link(p)) :
            substrate === "profile" ? reader.persona.ownerPostsPage(null) : reader.port.discover("fixture", 1));
          expect(found).toEqual({ status: "blocked",
            reason: change === "viewer" ? "identity_mismatch" : "missing_data",
            detail: change === "viewer" ? "native_read_viewer" : "native_read_navigation",
            ...(substrate === "profile" ? { nativeScope: "instance" } : {}),
          });
          // A navigation change re-navigates once; another user's post then also proves identity before it settles as target-scoped.
          const reads = change === "viewer" ? 1 : 2;
          expect(h.lifecycle.filter(event => event.event === "settled").slice(0, reads))
            .toEqual(Array.from({ length: reads }, () => ({ event: "settled", at: 1_000, readyState: "loading" })));
          expect(await reader.port.identity()).toMatchObject({ status: substrate === "post" && change !== "viewer" ? "ok" : "blocked" });
          expect(h.navigations.slice(0, reads)).toEqual(Array.from({ length: reads }, () => h.navigations[0]));
          expect(h.navigations.length >= reads).toBe(true);
          expect(h.executions).toEqual([]);
          expect(h.pending).toEqual({ observers: 0, listeners: 0, timers: 0 });
      });
    test("document transfer budget is shared by successive viewer and artifact waits", async () => {
      const h = harness({ late: true, missing: ["BarcelonaSearchResultsQuery"], readiness: {
        event: "timeline", scripts: [], steps: [
          { at: 12_000, event: "mutation", arrive: true }, { at: 30_000, event: "checkpoint" },
        ],
      } });
      expect(await createNativeApiReader(h.context).port.discover("fixture", 1)).toEqual({
        status: "blocked", reason: "missing_data", detail: "native_read_module_unavailable",
      });
      expect(h.lifecycle.filter(event => event.event === "settled")).toEqual([{ event: "settled", at: 30_000, readyState: "loading" }]);
      expect(h.navigations).toEqual(["/search"]);
      expect(h.executions).toEqual([]);
      expect(h.pending).toEqual({ observers: 0, listeners: 0, timers: 0 });
    });
    test.each(["viewer", "artifact", "execution", "post", "profile"] as const)(
      "unfinished document accepts %s data after the old hydration deadline", async substrate => {
        const p = media(), owner = user(account.webId, account.username);
        const operation = "BarcelonaSearchResultsQuery";
        let arrived = false;
        const artifact = { kind: "Request", params: { id: "123456789", name: operation, operationKind: "query" },
          operation: { argumentDefinitions: ["query", "recent", "search_surface"].map(name => ({ name })) } };
        const h = harness({
          ...(substrate === "viewer" ? { late: true } : {}),
          ...(substrate === "execution" ? { delayedModules: ["RelayRuntime"] } : {}),
          ...(substrate === "artifact" ? { nativeModules: {
            get [`${operation}.graphql`]() { return arrived ? artifact : undefined; },
            get [`${operation}.threads.graphql`]() { return arrived ? artifact : undefined; },
          } } : {}),
          readiness: { event: "timeline", steps: [
            { at: 8_000, event: "checkpoint" },
            { at: 12_000, event: "mutation", arrive: true },
          ], get scripts() { arrived = true; return substrate === "post" ? [p] : [owner]; } },
          payloads: {
            BarcelonaSearchResultsQuery: [{ data: { searchResults: connection([]) } }],
            BarcelonaProfileThreadsTabDirectQuery: [{ data: {
              xdt_text_app_user: { id: account.webId }, mediaData: connection([]),
            } }],
          },
        });
        const reader = createNativeApiReader(h.context);
        const found = await (substrate === "post" ? reader.post(link(p)) :
          substrate === "profile" ? reader.persona.ownerPostsPage(null) : reader.port.discover("fixture", 1));
        expect({ status: found.status, settled: h.lifecycle.filter(event => event.event === "settled") }).toEqual({
          status: "ok", settled: [{ event: "settled", at: 12_000, readyState: "loading" }],
        });
        if (found.status !== "ok") throw new Error("Expected delayed native data");
        expect(found).toMatchObject(substrate === "post" ? { status: "ok", value: { mediaId: p.pk, candidate: { id: p.fbid } } } :
          substrate === "profile" ? { status: "ok", value: { ownerId: account.webId, rows: [] } } : { status: "ok", value: [] });
        expect(h.navigations).toEqual([substrate === "post" ? "/@actor/post/BA" : substrate === "profile" ? "/@owner" : "/search"]);
        expect(h.executions).toHaveLength(substrate === "post" ? 0 : 1);
        expect(h.pending).toEqual({ observers: 0, listeners: 0, timers: 0 });
      });
    test.each([
      ["search artifact", "loading", "DOMContentLoaded"],
      ["profile artifact", "loading", "DOMContentLoaded"],
      ["search resource", "loading", "DOMContentLoaded"],
      ["search artifact", "interactive", "mutation"],
      ["profile artifact", "interactive", "mutation"],
      ["search resource", "interactive", "mutation"],
      ["search artifact", "complete", "mutation"],
      ["profile artifact", "complete", "mutation"],
      ["search resource", "complete", "mutation"],
    ] as const)(
      "native readiness waits for query capability: %s from %s at %s", async (capability, initialReadyState, event) => {
        let arrived = false, loaded = false;
        let pendingAtArrival: { observers: number; listeners: number; timers: number } | undefined;
        const profile = capability === "profile artifact", resource = capability === "search resource";
        const operationName = profile ? "BarcelonaProfilePageDirectQuery" : "BarcelonaSearchResultsQuery";
        const artifact = { kind: "Request", params: { id: "123456789", name: operationName, operationKind: "query" },
          operation: { argumentDefinitions: (profile ? ["userID", "showLinkedIGStats"] :
            ["query", "recent", "search_surface"]).map(name => ({ name })) } };
        const nativeModules = {
          get [`${operationName}.graphql`]() { return arrived && (!resource || loaded) ? artifact : undefined; },
          get [`${operationName}.threads.graphql`]() { return arrived && (!resource || loaded) ? artifact : undefined; },
          get JSResourceForInteraction() {
            return resource && arrived ? () => ({ load() { loaded = true; return Promise.resolve(); } }) : undefined;
          },
        };
        const h = harness({ nativeModules, readiness: { event, initialReadyState, get scripts() {
          expect(h.executions).toEqual([]);
          expect(loaded).toBe(false);
          pendingAtArrival = { ...h.pending };
          arrived = true;
          return [];
        } }, payloads: { [operationName]: [{ data: profile ? { user: user() } : { searchResults: connection([]) } }] } });
        const reader = createNativeApiReader(h.context);
        const found = await (profile ? reader.profile({ id: "200", username: "actor" }) : reader.port.discover("fixture", 1));
        expect(found).toEqual(profile ? { status: "ok", value: { id: "200", username: "actor",
          relation: { followedBy: true, following: false, outgoingRequest: false } } } : { status: "ok", value: [] });
        expect(arrived).toBe(true);
        expect(loaded).toBe(resource);
        expect(h.executions).toEqual([{ name: operationName, variables: profile
          ? { userID: "200", showLinkedIGStats: false, nativeProvided: true }
          : { query: "fixture", recent: 1, search_surface: "default", nativeProvided: true } }]);
        expect(h.navigations).toEqual([profile ? "/@actor" : "/search"]);
        expect(h.counters).toEqual({ runs: profile ? 0 : 1, unsubscribe: 1, observers: 1 });
        expect(pendingAtArrival).toEqual({ observers: 1, listeners: 2, timers: 1 });
        const initialDeadline = initialReadyState === "loading" ? 30_000 : 8_000;
        expect(h.deadlines).toEqual([initialDeadline, 15_000]);
        expect(h.pending).toEqual({ observers: 0, listeners: 0, timers: 0 });
      });
    test.each([
      ["RelayRuntime", "loading", "DOMContentLoaded"],
      ["BarcelonaRelayEnvironment", "loading", "DOMContentLoaded"],
      ["RelayRuntime", "interactive", "mutation"],
      ["BarcelonaRelayEnvironment", "interactive", "mutation"],
      ["RelayRuntime", "complete", "mutation"],
      ["BarcelonaRelayEnvironment", "complete", "mutation"],
    ] as const)("native readiness waits for execution module %s from %s", async (module, initialReadyState, event) => {
      let arrived = false;
      let pendingAtArrival: { observers: number; listeners: number; timers: number } | undefined;
      const h = harness({ delayedModules: [module], readiness: { event, initialReadyState, get scripts() {
        expect(h.executions).toEqual([]);
        pendingAtArrival = { ...h.pending };
        arrived = true;
        return [];
      } }, payloads: { BarcelonaSearchResultsQuery: [{ data: { searchResults: connection([]) } }] } });
      expect(await createNativeApiReader(h.context).port.discover("fixture", 1)).toEqual({ status: "ok", value: [] });
      expect(arrived).toBe(true);
      expect(h.executions).toEqual([{ name: "BarcelonaSearchResultsQuery",
        variables: { query: "fixture", recent: 1, search_surface: "default", nativeProvided: true } }]);
      expect(h.counters).toEqual({ runs: 1, unsubscribe: 1, observers: 1 });
      expect(pendingAtArrival).toEqual({ observers: 1, listeners: 2, timers: 1 });
      expect(h.deadlines).toEqual([initialReadyState === "loading" ? 30_000 : 8_000, 15_000]);
      expect(h.pending).toEqual({ observers: 0, listeners: 0, timers: 0 });
    });
    test.each(["RelayRuntime", "BarcelonaRelayEnvironment"] as const)(
      "native execution readiness stops when %s remains unavailable", async module => {
        const h = harness({ missing: [module], readiness: {
          event: "timeout", initialReadyState: "complete", scripts: [],
        } });
        expect(await createNativeApiReader(h.context).port.discover("fixture", 1)).toMatchObject({
          status: "blocked", reason: "missing_data", detail: "native_read_module_unavailable",
        });
        expect(h.executions).toEqual([]);
        expect(h.deadlines).toEqual([8_000]);
        expect(h.pending).toEqual({ observers: 0, listeners: 0, timers: 0 });
      });
    test.each([
      ["RelayRuntime", "viewer"], ["BarcelonaRelayEnvironment", "viewer"],
      ["RelayRuntime", "route"], ["BarcelonaRelayEnvironment", "route"],
    ] as const)("native execution readiness rejects a changed %s %s", async (module, change) => {
      const h = harness({ delayedModules: [module], readiness: {
        event: "mutation", initialReadyState: "complete", scripts: [],
        ...(change === "viewer" ? { viewer: { id: "300", username: "other" } } : { path: "/@actor" }),
      } });
      expect(await createNativeApiReader(h.context).port.discover("fixture", 1)).toMatchObject({
        status: "blocked", reason: change === "viewer" ? "identity_mismatch" : "missing_data",
        detail: change === "viewer" ? "native_read_viewer" : "native_read_navigation",
      });
      expect(h.executions).toEqual([]);
      expect(h.deadlines).toEqual(change === "viewer" ? [8_000] : [8_000, 8_000]);
      expect(h.pending).toEqual({ observers: 0, listeners: 0, timers: 0 });
    });
    test("native readiness waits for a complete truthy viewer at DOMContentLoaded", async () => {
      const placeholder = {};
      const h = harness({ viewer: placeholder, readiness: { event: "DOMContentLoaded", get scripts() {
        expect(h.executions).toEqual([]);
        Object.assign(placeholder, { id: account.webId, username: account.username });
        return [];
      } } });
      expect(await createNativeApiReader(h.context).port.identity()).toEqual({ status: "ok", value: account.username });
      expect(h.navigations).toEqual(["/@owner"]);
      expect(h.executions).toEqual([]);
      expect(h.deadlines).toEqual([30_000]);
      expect(h.pending).toEqual({ observers: 0, listeners: 0, timers: 0 });
    });
    test("DOMContentLoaded before the viewer mutation keeps the native read pending", async () => {
      const h = harness({ late: true, readiness: {
        event: "DOMContentLoadedThenMutation", initialReadyState: "loading",
        get scripts() {
          expect(h.executions).toEqual([]);
          return [];
        },
        viewer: { id: account.webId, username: account.username },
      }, payloads: { BarcelonaSearchResultsQuery: [{ data: { searchResults: connection([]) } }] } });
      expect(await createNativeApiReader(h.context).port.discover("fixture", 1)).toEqual({ status: "ok", value: [] });
      expect(h.navigations).toEqual(["/search"]);
      expect(h.executions).toHaveLength(1);
      expect(h.deadlines).toEqual([30_000, 8_000, 15_000]);
      expect(h.pending).toEqual({ observers: 0, listeners: 0, timers: 0 });
    });
    test.each(["interactive", "complete"] as const)(
      "native readiness waits for viewer mutation from an initially %s document", async initialReadyState => {
        const h = harness({ viewer: {}, readiness: { event: "mutation", initialReadyState, scripts: [],
          viewer: { id: account.webId, username: account.username } } });
        expect(await createNativeApiReader(h.context).port.identity()).toEqual({ status: "ok", value: account.username });
        expect(h.navigations).toEqual(["/@owner"]);
        expect(h.executions).toEqual([]);
        expect(h.deadlines).toEqual([8_000]);
        expect(h.pending).toEqual({ observers: 0, listeners: 0, timers: 0 });
      });
    test("an initially complete document with a permanently incomplete viewer blocks at the finite deadline", async () => {
      const h = harness({ viewer: {}, readiness: { event: "timeout", initialReadyState: "complete", scripts: [] } });
      const found = await h.context.page.evaluate(readNativeApiPage, { account, now, path: "/@owner", mode: "identity" });
      expect(found).toEqual({
        status: "blocked", reason: "missing_data", detail: "native_read_viewer_unavailable", scope: "instance",
        viewerDiagnostic: {
          readyState: "complete", waitEntered: true, waitElapsedMs: 8_000,
          loaderPresent: true, modulePresent: true, viewerRecord: true,
          idWellformed: false, usernameWellformed: false, idMatches: false, usernameMatches: false,
          routeMatches: true, sameDocument: true,
        },
      });
      expect(h.navigations).toEqual([]);
      expect(h.executions).toEqual([]);
      expect(h.deadlines).toEqual([8_000]);
      expect(h.pending).toEqual({ observers: 0, listeners: 0, timers: 0 });
    });
    test.each(["mutation", "registration", "timeout"] as const)(
      "native readiness resolves a placeholder viewer at %s and releases resources", async event => {
        const h = harness({ viewer: {}, readiness: { event, scripts: [],
          viewer: { id: account.webId, username: account.username } } });
        expect(await createNativeApiReader(h.context).port.identity()).toEqual({ status: "ok", value: account.username });
        expect(h.executions).toEqual([]);
        expect(h.navigations).toEqual(["/@owner"]);
        expect(h.deadlines).toEqual([30_000]);
        expect(h.pending).toEqual({ observers: 0, listeners: 0, timers: 0 });
      });
    test.each([
      { label: "permanent absence after DOMContentLoaded", event: "DOMContentLoadedThenTimeout", detail: "module_unavailable" },
      { label: "permanent absence at timeout", event: "timeout", detail: "module_unavailable" },
      { label: "changed numeric viewer", event: "mutation", viewer: { id: "999", username: account.username }, detail: "viewer" },
      { label: "changed viewer username", event: "DOMContentLoaded", viewer: { id: account.webId, username: "other" }, detail: "viewer" },
      { label: "incomplete viewer", event: "DOMContentLoadedThenTimeout", viewer: {}, detail: "viewer_unavailable" },
      { label: "changed route", event: "mutation", path: "/@other", detail: "navigation" },
      { label: "changed origin", event: "DOMContentLoaded", origin: "https://example.com", detail: "navigation" },
    ] as const)("native readiness retains $label as an instance stop without replay", async ({ label: _label, detail, ...readiness }) => {
      const h = harness({ missing: ["BarcelonaSearchResultsQuery"], readiness: { ...readiness, scripts: [] } });
      const reader = createNativeApiReader(h.context), found = await reader.port.discover("fixture", 1);
      if (found.status !== "blocked") throw new Error("expected blocked native readiness result");
      expect(found).toEqual({ status: "blocked", reason: detail === "viewer" ? "identity_mismatch" : "missing_data",
        detail: `native_read_${detail}` });
      expect(await reader.port.identity()).toEqual(found);
      expect(h.executions).toEqual([]);
      const retried = detail === "viewer_unavailable" || detail === "navigation";
      expect(h.navigations).toEqual(retried ? ["/search", "/search"] : ["/search"]);
      const waits = readiness.event === "DOMContentLoadedThenTimeout" ? [30_000, 8_000] : [30_000];
      expect(h.deadlines).toEqual(retried ? [...waits, ...waits] : waits);
      expect(h.pending).toEqual({ observers: 0, listeners: 0, timers: 0 });
    });
    test.each([{ id: "999", username: account.username }, { id: account.webId, username: "other" }])(
      "native readiness rejects a valid wrong viewer immediately: %j", async viewer => {
        const h = harness({ viewer, readiness: { event: "DOMContentLoaded", scripts: [],
          viewer: { id: account.webId, username: account.username } } });
        const reader = createNativeApiReader(h.context), found = await reader.port.discover("fixture", 1);
        if (found.status !== "blocked") throw new Error("expected blocked native readiness result");
        expect(found).toEqual({ status: "blocked", reason: "identity_mismatch", detail: "native_read_viewer" });
        expect(await reader.port.identity()).toEqual(found);
        expect(h.executions).toEqual([]);
        expect(h.navigations).toEqual(["/search"]);
        expect(h.deadlines).toEqual([]);
        expect(h.pending).toEqual({ observers: 0, listeners: 0, timers: 0 });
      });
  });
  describe("posts profile data readiness", () => {
    const owner = user(account.webId, account.username), p = media("64", owner);
    const feed = { data: { xdt_text_app_user: { id: account.webId },
      mediaData: connection([{ thread_items: [{ post: p }] }]) } };
    test.each(["DOMContentLoaded", "mutation", "timeout", "registration"] as const)(
      "late inert profile at %s resolves in one selected document and releases readiness resources", async event => {
        const h = harness({ readiness: { event, scripts: [owner, owner, { pk: account.webId }] },
          payloads: { BarcelonaProfileThreadsTabDirectQuery: [feed] } });
        expect(await createNativeApiReader(h.context).persona.ownerPostsPage(null)).toMatchObject({
          status: "ok", value: { ownerId: account.webId, ownerUsername: account.username, rows: [{ id: p.fbid }] },
        });
        expect(h.navigations).toEqual(["/@owner"]);
        expect(h.executions).toEqual([{ name: "BarcelonaProfileThreadsTabDirectQuery", variables: {
          userID: account.webId, first: 12, after: null, allow_page_info_for_lox_user: false, nativeProvided: true,
        } }]);
        expect(h.counters.runs).toBe(1);
        expect(h.counters.unsubscribe).toBe(1);
        expect(h.deadlines).toEqual([30_000, 15_000]);
        expect(h.pending).toEqual({ observers: 0, listeners: 0, timers: 0 });
      });
    let deep: unknown = owner;
    for (let depth = 0; depth < 92; depth++) deep = { nested: deep };
    test.each([
      { label: "permanently missing after DOMContentLoaded", readiness: { event: "DOMContentLoadedThenTimeout", scripts: [] },
        detail: "profile_identity", reason: "missing_data", scope: "target" },
      { label: "permanently missing at timeout", readiness: { event: "timeout", scripts: [] },
        detail: "profile_identity", reason: "missing_data", scope: "target" },
      { label: "ambiguous IDs", readiness: { event: "DOMContentLoaded", scripts: [owner, user("999", account.username)] },
        detail: "profile_identity", reason: "missing_data", scope: "target" },
      { label: "target mismatch", readiness: { event: "DOMContentLoaded", scripts: [user("999", account.username)] },
        detail: "profile_owner", reason: "identity_mismatch", scope: "instance" },
      { label: "SSR viewer conflict", readiness: { event: "DOMContentLoaded", scripts: [
        owner, ["BarcelonaSharedData", [], { viewer: { id: "999", username: account.username } }]] },
        detail: "ssr_viewer", reason: "identity_mismatch", scope: "instance" },
      { label: "bounded scan", readiness: { event: "DOMContentLoaded", scripts: [owner, deep] },
        detail: "ssr_incomplete", reason: "missing_data", scope: "target" },
      { label: "changed viewer", readiness: { event: "mutation", scripts: [owner], viewer: { id: "999", username: account.username } },
        detail: "viewer", reason: "identity_mismatch", scope: "instance" },
      { label: "missing viewer", readiness: { event: "DOMContentLoaded", scripts: [owner], viewer: {} },
        detail: "viewer_unavailable", reason: "missing_data", scope: "instance" },
      { label: "changed route", readiness: { event: "mutation", scripts: [owner], path: "/@other" },
        detail: "navigation", reason: "missing_data", scope: "instance" },
      { label: "changed origin", readiness: { event: "DOMContentLoaded", scripts: [owner], origin: "https://example.com" },
        detail: "navigation", reason: "missing_data", scope: "instance" },
    ] as const)("$label during readiness retains its real failure and cleans up", async ({ readiness, detail, reason, scope }) => {
      const h = harness({ readiness }), reader = createNativeApiReader(h.context);
      expect(await reader.persona.ownerPostsPage(null)).toEqual({
        status: "blocked", reason, detail: `native_read_${detail}`, nativeScope: scope,
      });
      if (scope === "instance") expect(await reader.port.identity()).toMatchObject({ status: "blocked", reason, detail: `native_read_${detail}` });
      expect(h.navigations).toEqual(detail === "navigation" ? ["/@owner", "/@owner"] : ["/@owner"]);
      expect(h.executions).toEqual([]);
      const waits = readiness.event === "DOMContentLoadedThenTimeout" ? [30_000, 8_000] : [30_000];
      expect(h.deadlines).toEqual(detail === "navigation" ? [...waits, ...waits] : waits);
      expect(h.pending).toEqual({ observers: 0, listeners: 0, timers: 0 });
    });
    test.each([
      { label: "already parsed ambiguity", scripts: [owner, user("999", account.username)], detail: "profile_identity", reason: "missing_data" },
      { label: "already parsed target mismatch", scripts: [user("999", account.username)], detail: "profile_owner", reason: "identity_mismatch" },
    ])("$label fails immediately even while loading", async ({ scripts, detail, reason }) => {
      const h = harness({ scripts, readiness: { event: "DOMContentLoaded", scripts: [owner] } });
      expect(await createNativeApiReader(h.context).persona.ownerPostsPage(null))
        .toMatchObject({ status: "blocked", reason, detail: `native_read_${detail}` });
      expect(h.executions).toEqual([]);
      expect(h.deadlines).toEqual([]);
      expect(h.pending).toEqual({ observers: 0, listeners: 0, timers: 0 });
    });
    test("a ready document with no profile keeps the existing target failure without waiting", async () => {
      const h = harness();
      expect(await createNativeApiReader(h.context).persona.ownerPostsPage(null)).toEqual({
        status: "blocked", reason: "missing_data", detail: "native_read_profile_identity", nativeScope: "target",
      });
      expect(h.executions).toEqual([]);
      expect(h.counters.observers).toBe(0);
      expect(h.deadlines).toEqual([]);
    });
    test.each([1, 429, 1675004])("after readiness provider error %s isolates only a posts rate limit", async code => {
      const h = harness({ readiness: { event: "DOMContentLoaded", scripts: [owner] },
        payloads: { BarcelonaProfileThreadsTabDirectQuery: [{ errors: [{ code, retry_after: 30 }] }] } });
      const logged: unknown[] = [], write = console.error;
      console.error = (line: string) => { logged.push(JSON.parse(line)); };
      const reader = createNativeApiReader(h.context);
      let first;
      try { first = await reader.persona.ownerPostsPage(null); } finally { console.error = write; }
      const reason = code === 1 ? "browser_error" : "missing_data";
      expect(first).toMatchObject({ status: "blocked", reason, nativeScope: code === 1 ? "instance" : "target" });
      expect(logged.filter(entry => (entry as { event?: string }).event === "native_read_provider_wait_diagnostic")).toEqual(
        code === 1 ? [] : [{ event: "native_read_provider_wait_diagnostic", mode: "posts", ownerPath: true, deadline: true }]);
      expect(await reader.port.identity()).toMatchObject(code === 1 ? { status: "blocked", reason } : { status: "ok" });
      expect(h.executions).toHaveLength(1);
      expect(h.navigations).toEqual(code === 1 ? ["/@owner"] : ["/@owner", "/@owner"]);
      expect(h.waits).toEqual([]);
      expect(h.pending).toEqual({ observers: 0, listeners: 0, timers: 0 });
    });
  });
  test("profile exact relation, native artifact aliases and provided variables", async () => {
    const h = harness({ payloads: { BarcelonaProfilePageDirectQuery: [{ data: { user: user() } }] } });
    expect(await createNativeApiReader(h.context).profile({ id: "200", username: "actor" })).toMatchObject({
      status: "ok", value: { id: "200", relation: { followedBy: true, following: false, outgoingRequest: false } } });
    expect(h.executions[0]).toEqual({ name: "BarcelonaProfilePageDirectQuery",
      variables: { userID: "200", showLinkedIGStats: false, nativeProvided: true } });
    expect(h.counters.unsubscribe).toBe(1);
  });
  test("profile wrong user or missing relationship cannot become false", async () => {
    const bad = { ...user(), friendship_status: { followed_by: true } };
    for (const value of [user("300"), bad]) {
      const h = harness({ payloads: { BarcelonaProfilePageDirectQuery: [{ data: { user: value } }] } });
      expect(await createNativeApiReader(h.context).profile({ id: "200", username: "actor" })).toMatchObject({ status: "blocked" });
    }
  });
  describe("private profile feed refusal", () => {
    const description = "viewer does not follow private user";
    const refusal = () => ({ code: 4630005, description,
      source: { code: 4630005, message: "execution error", description, severity: "CRITICAL" } });
    test("the exact refusal blocks only its target and the same reader verifies a public post", async () => {
      const publicPost = media("65", user("300", "publicactor"));
      const h = harness({ byPath: { "/@actor": [user()], "/@publicactor": [publicPost.user],
        [new URL(link(publicPost)).pathname]: [publicPost] }, payloads: {
        BarcelonaProfileThreadsTabDirectQuery: [{ throw: refusal() },
          { data: { xdt_text_app_user: { id: "300" }, mediaData: connection([{ thread_items: [{ post: publicPost }] }]) } }],
      } }), reader = createNativeApiReader(h.context);
      const unavailable = await reader.port.latestPost("actor");
      expect(unavailable).toEqual({ status: "blocked", reason: "missing_data", detail: "native_read_private_profile" });
      expect(JSON.stringify(unavailable)).not.toContain(description);
      expect(await reader.port.latestPost("publicactor")).toEqual({ status: "ok", value: {
        id: publicPost.fbid, username: "publicactor", webActorId: "300", text: "hello", permalink: link(publicPost),
        evidence: { publishedAt: publicPost.taken_at * 1000, mediaType: 19, textOnly: true, quoted: false,
          canReply: true, replied: false, liked: false, reposted: false, following: false },
      } });
      expect(h.executions.map(e => e.name)).toEqual([
        "BarcelonaProfileThreadsTabDirectQuery", "BarcelonaProfileThreadsTabDirectQuery",
      ]);
      expect(h.navigations).toEqual(["/@actor", "/@publicactor", new URL(link(publicPost)).pathname]);
      expect(h.counters.unsubscribe).toBe(2);
      expect(h.waits).toEqual([]);
      expect(h.context.uncertain.size).toBe(0);
    });
    test.each([
      ["unknown code", { ...refusal(), code: 1 }],
      ["string code", { ...refusal(), code: "4630005" }],
      ["missing outer code", { description, source: refusal().source }],
      ["unknown description", { ...refusal(), description: "profile unavailable" }],
      ["nonexact description", { ...refusal(), description: description + " " }],
      ["missing outer description", { code: 4630005, source: refusal().source }],
      ["missing source", { code: 4630005, description }],
      ["array source", { ...refusal(), source: [refusal().source] }],
      ["unknown source code", { ...refusal(), source: { ...refusal().source, code: 1 } }],
      ["string source code", { ...refusal(), source: { ...refusal().source, code: "4630005" } }],
      ["unknown source description", { ...refusal(), source: { ...refusal().source, description: "permission denied" } }],
      ["unknown source message", { ...refusal(), source: { ...refusal().source, message: "authentication required" } }],
      ["unknown source severity", { ...refusal(), source: { ...refusal().source, severity: "ERROR" } }],
      ["nested refusal only", { source: refusal() }],
      ["malformed error envelope", { errors: [refusal()], data: {} }],
    ])("%s is isolated to the target once the identity read is healthy", async (_label, error) => {
      const h = harness({ byPath: { "/@actor": [user()] }, payloads: {
        BarcelonaProfileThreadsTabDirectQuery: [{ throw: error }],
      } }), reader = createNativeApiReader(h.context);
      const first = await reader.port.latestPost("actor");
      if (first.status !== "blocked") throw new Error("expected private feed rejection");
      expect(first).toEqual({ status: "blocked", reason: "browser_error", detail: "native_read_provider_rejected" });
      expect(readFailureScope(first)).toBe("target");
      expect(await reader.port.identity()).toMatchObject({ status: "ok" });
      expect(h.navigations).toEqual(["/@actor", "/@owner", "/@owner"]);
      expect(h.executions).toHaveLength(1);
      expect(h.counters.unsubscribe).toBe(1);
      expect(h.waits).toEqual([]);
    });
    test.each(["profile", "activity", "followers", "search", "replies"] as const)(
      "%s does not classify a posts-only refusal as target unavailable", async mode => {
        const owner = media("64", user("100", "owner"));
        const operations = { profile: "BarcelonaProfilePageDirectQuery", activity: "BarcelonaActivityFeedV2ListPaginationQuery",
          followers: "BarcelonaFriendshipsFollowersTabQuery", search: "BarcelonaSearchResultsQuery",
          replies: "BarcelonaPostPageDirectRepliesRefetchQuery" };
        const h = harness({ scripts: [owner], payloads: { [operations[mode]]: [{ throw: refusal() }] } });
        const reader = createNativeApiReader(h.context);
        const first = mode === "profile" ? await reader.profile({ id: "200", username: "actor" })
          : mode === "activity" ? await reader.port.activityCards(1)
          : mode === "followers" ? await reader.port.followers(1)
          : mode === "search" ? await reader.port.discover("hello", 1)
          : await reader.port.incomingRepliesPage(link(owner), null);
        if (first.status !== "blocked") throw new Error("expected operation rejection");
        expect(first).toEqual({ status: "blocked", reason: "browser_error", detail: "native_read_provider_rejected" });
        const navigations = h.navigations.length;
        if (mode === "profile") {
          expect(readFailureScope(first)).toBe("target");
          expect(await reader.port.identity()).toMatchObject({ status: "ok" });
        } else {
          expect(readFailureScope(first)).toBe("instance");
          expect(await reader.port.identity()).toEqual(first);
          expect(h.navigations).toHaveLength(navigations);
        }
        expect(h.executions).toHaveLength(1);
      });
    test("an error-bearing data envelope defers only its target and never returns its private content", async () => {
      const p = media(), h = harness({ byPath: { "/@actor": [user()] }, payloads: {
        BarcelonaProfileThreadsTabDirectQuery: [{ data: { xdt_text_app_user: { id: "200" },
          mediaData: connection([{ thread_items: [{ post: p }] }]) }, errors: [refusal()] }],
      } }), reader = createNativeApiReader(h.context);
      const first = await reader.port.latestPost("actor");
      if (first.status !== "blocked") throw new Error("expected private data rejection");
      expect(first).toEqual({ status: "blocked", reason: "browser_error", detail: "native_read_provider_rejected" });
      expect(readFailureScope(first)).toBe("target");
      expect(await reader.port.identity()).toMatchObject({ status: "ok" });
      expect(h.navigations).toEqual(["/@actor", "/@owner", "/@owner"]);
    });
    test.each([429, 1675004])("posts wait %s wins over the exact private refusal without a shared hold", async code => {
      const h = harness({ byPath: { "/@actor": [user()] }, payloads: {
        BarcelonaProfileThreadsTabDirectQuery: [{ throw: { ...refusal(), extensions: { code, retry_after: 45 } } }],
      } }), reader = createNativeApiReader(h.context);
      const first = await reader.port.latestPost("actor");
      if (first.status !== "blocked") throw new Error("expected provider wait");
      expect(first).toEqual({ status: "blocked", reason: "missing_data", detail: "native_read_posts_wait" });
      expect(await reader.port.identity()).toMatchObject({ status: "ok" });
      expect(h.waits).toEqual([]);
      expect(h.navigations).toEqual(["/@actor", "/@owner"]);
      expect(h.executions).toHaveLength(1);
    });
  });
  test("followers use named static loading and real cursor traversal with truthful completeness", async () => {
    const payloads = [
      { data: { user: { id: "100", followers: connection([user()], true, "cursor-1") } } },
      { data: { user: { id: "100", followers: connection([user("300", "other")]) } } },
    ];
    const h = harness({ loader: true, payloads: { BarcelonaFriendshipsFollowersTabQuery: payloads } });
    const result = await createNativeApiReader(h.context).port.followers(2);
    expect(result).toMatchObject({ status: "ok", value: { complete: true, pages: 2, malformed: 0 } });
    expect(result.status === "ok" && result.value.members).toHaveLength(2);
    expect(h.executions.map(e => e.variables.after)).toEqual([null, "cursor-1"]);
    expect(h.loaded[0]).toEqual(["BarcelonaFriendshipsDialog.react"]);
    const partial = harness({ payloads: { BarcelonaFriendshipsFollowersTabQuery: payloads } });
    expect(await createNativeApiReader(partial.context).port.followers(1)).toMatchObject({ status: "ok", value: { complete: false, pages: 1 } });
  });
  test("followers preserve malformed/conflict accounting and reject repeated cursors or foreign owner", async () => {
    const h = harness({ payloads: { BarcelonaFriendshipsFollowersTabQuery: [{ data: { user: { id: "100",
      followers: connection([user(), { ...user(), username: "changed" }, user("300", "shared"), user("400", "shared"), {}]) } } }] } });
    expect(await createNativeApiReader(h.context).port.followers(1)).toMatchObject({ status: "ok",
      value: { members: [], malformed: 4, complete: true } });
    const repeat = { data: { user: { id: "100", followers: connection([], true, "same") } } };
    const r = harness({ payloads: { BarcelonaFriendshipsFollowersTabQuery: [repeat, repeat] } });
    expect(await createNativeApiReader(r.context).port.followers(2)).toMatchObject({ status: "blocked" });
    const foreign = harness({ payloads: { BarcelonaFriendshipsFollowersTabQuery: [{ data: { user: { id: "999", followers: connection([]) } } }] } });
    expect(await createNativeApiReader(foreign.context).port.followers(1)).toMatchObject({ status: "blocked", reason: "identity_mismatch" });
  });
  test("absent module is unavailable; provider wait stops selected run without another read", async () => {
    const missing = harness({ missing: ["BarcelonaFriendshipsFollowersTabQuery"] });
    expect(await createNativeApiReader(missing.context).port.followers(1)).toMatchObject({ status: "blocked", detail: "native_read_module_unavailable" });
    for (const retry of [undefined, 30]) {
      const h = harness({ payloads: { BarcelonaFriendshipsFollowersTabQuery: [{
        data: null, errors: [{ code: 1675004, ...(retry === undefined ? {} : { retry_after: retry }), message: "private raw error" }],
      }] } });
      const reader = createNativeApiReader(h.context);
      expect(await reader.port.followers(2)).toMatchObject({ status: "blocked", reason: "rate_limit" });
      expect(await reader.port.identity()).toMatchObject({ status: "blocked", reason: "rate_limit" });
      expect(h.waits).toEqual([retry === undefined ? undefined : now + 30_000]);
      expect(h.executions).toHaveLength(1);
      expect(h.navigations).toHaveLength(1);
    }
  });
  test("keyed ancestry is level based and parent is independently reread", async () => {
    const child = media("65", user(), null), owner = media("64", user("100", "owner"));
    const h = harness({ byPath: {
      [`/@actor/post/${child.code}`]: [child, keyed(child, [owner], [owner.pk])],
      [`/@owner/post/${owner.code}`]: [owner],
    } });
    const result = await createNativeApiReader(h.context).port.incomingCommentState({
      commenter: "actor", replyPath: `/@actor/post/${child.code}`, cardAt: now - 1000 });
    expect(result).toMatchObject({ status: "ok", value: { replyLevel: 1, comment: { replyLevel: 1, body: "hello", parentText: "hello",
      evidence: { parentId: owner.fbid, replyId: child.fbid } } } });
    expect(h.executions).toEqual([]);
    expect(h.navigations.at(-1)).toBe(`/@owner/post/${owner.code}`);
    expect(h.counters.runs).toBe(1);
  });
  test("unknown, inconsistent and incomplete ancestry fail instead of assigning depth one", async () => {
    const child = media("65", user(), null), owner = media("64", user("100", "owner"));
    const invalid = [
      { ...keyed(child, [owner], ["999"]) },
      keyed(child, [owner, owner], [owner.pk, owner.pk]),
      keyed(child, [owner], [owner.pk], 2),
    ];
    for (const ancestry of invalid) {
      const h = harness({ scripts: [child, ancestry] });
      const result = await createNativeApiReader(h.context).incoming({
        commenter: "actor", replyPath: `/@actor/post/${child.code}`, cardAt: now - 1000 }, true);
      expect(result.status).toBe("blocked");
    }
    const unknown = harness({ scripts: [child], payloads: { BarcelonaPostPageUpwardQuery: [{ data: { media: child } }] } });
    expect(await createNativeApiReader(unknown.context).incoming({
      commenter: "actor", replyPath: `/@actor/post/${child.code}`, cardAt: now - 1000 }, true)).toMatchObject({ status: "blocked" });
  });
  test("menu requires exact provider and explicit permission/friction values", async () => {
    const p = media();
    for (const allowed of [true, false]) {
      const raw = structuredClone(p); raw.text_post_app_info.share_info.can_repost = allowed;
      const h = harness({ scripts: [p], payloads: { BarcelonaRepostMenuPopoverQuery: [{ data: { media: raw } }] } });
      const reader = createNativeApiReader(h.context), target = await reader.post(link(p));
      if (target.status !== "ok") throw new Error("post");
      expect(await reader.repostState(target.value)).toMatchObject(allowed ? { status: "ok", value: "ready" } : { status: "blocked" });
    }
  });
  test("direct replies choose keyed depth instead of first row; real cursor is retained", async () => {
    const owner = media("64", user("100", "owner")), child = media("65", user(), 1), nested = media("66", user("300", "other"), 2);
    const h = harness({ scripts: [owner], payloads: { BarcelonaPostPageDirectRepliesRefetchQuery: [{ data: {
      media: { id: owner.id, text_post_app_info: { direct_replies: connection([
        { posts: connection([nested, child]) }], true, "next") } } } }] } });
    const result = await createNativeApiReader(h.context).port.incomingRepliesPage(link(owner), null);
    expect(result).toMatchObject({ status: "ok", value: { after: "next", rows: [{ id: child.fbid, commenter: "actor" }] } });
    expect(h.executions[0]?.variables).toMatchObject({ first: 4, filterType: null, after: null });
  });
  test("search uses exact pathname and native query then canonical reread", async () => {
    const p = media(), h = harness({ byPath: { [`/@actor/post/${p.code}`]: [p] },
      payloads: { BarcelonaSearchResultsQuery: [{ data: { searchResults: connection([{ thread: { thread_items: [{ post: p }] } }]) } }] } });
    expect(await createNativeApiReader(h.context).port.discover("hello", 1)).toMatchObject({ status: "ok", value: [{ id: p.fbid }] });
    expect(h.executions).toHaveLength(1);
    expect(h.executions[0]?.name).toBe("BarcelonaSearchResultsQuery");
    expect(h.executions[0]?.variables).toEqual({ query: "hello", recent: 1, search_surface: "default", nativeProvided: true });
    expect("first" in (h.executions[0]?.variables ?? {})).toBe(false);
  });
  test.each([
    { label: "target unavailable", fresh: (p: ReturnType<typeof media>) =>
      ({ ...p, text_post_app_info: { ...p.text_post_app_info, is_post_unavailable: true } }) },
    { label: "caption edited", fresh: (p: ReturnType<typeof media>) =>
      ({ ...p, caption: { text: "edited caption on the same canonical post" } }) },
    { label: "changed to a reply", fresh: (p: ReturnType<typeof media>) => media(p.pk, p.user, 1) },
    { label: "changed to a quote", fresh: (p: ReturnType<typeof media>) =>
      ({ ...p, text_post_app_info: { ...p.text_post_app_info,
        share_info: { ...p.text_post_app_info.share_info, quoted_post: { id: "quote" } } } }) },
  ])("canonical discovery rejects $label and verifies the independent candidate", async ({ fresh }) => {
    const p = media(), q = media("65", user("300", "other"));
    const h = harness({ byPath: {
      [new URL(link(p)).pathname]: [fresh(p)],
      [new URL(link(q)).pathname]: [q],
    }, payloads: { BarcelonaSearchResultsQuery: [{ data: {
      searchResults: connection([p, q].map(post => ({ thread: { thread_items: [{ post }] } }))),
    } }] } });
    const result = await createNativeApiReader(h.context).port.discover("hello", 2);
    if (result.status !== "ok") throw new Error("Independent canonical candidate was suppressed");
    expect(result.value.map(candidate => [candidate.id, candidate.username, candidate.permalink]))
      .toEqual([[q.fbid, q.user.username, link(q)]]);
    expect(h.navigations).toEqual(["/search", new URL(link(p)).pathname, new URL(link(q)).pathname]);
  });
  test("canonical discovery preserves an instance identity failure before any independent reread", async () => {
    const p = media(), q = media("65", user("300", "other"));
    const h = harness({ byPath: {
      [new URL(link(p)).pathname]: [p, ["BarcelonaSharedData", [], { viewer: { id: "999", username: "owner" } }]],
      [new URL(link(q)).pathname]: [q],
    }, payloads: { BarcelonaSearchResultsQuery: [{ data: {
      searchResults: connection([p, q].map(post => ({ thread: { thread_items: [{ post }] } }))),
    } }] } });
    const reader = createNativeApiReader(h.context), result = await reader.port.discover("hello", 2);
    if (result.status !== "blocked") throw new Error("Instance identity failure was ignored");
    expect(result).toMatchObject({ status: "blocked", reason: "identity_mismatch" });
    expect(readFailureScope(result)).toBe("instance");
    expect(await reader.port.identity()).toEqual(result);
    expect(h.navigations).toEqual(["/search", new URL(link(p)).pathname]);
  });
  test("search cursor continuation uses the refetch query with first/after and the same query context", async () => {
    const p = media("64"), q = media("65");
    const h = harness({ byPath: { [`/@actor/post/${p.code}`]: [p], [`/@actor/post/${q.code}`]: [q] }, payloads: {
      BarcelonaSearchResultsQuery: [{ data: { searchResults: connection([{ thread: { thread_items: [{ post: p }] } }], true, "CUR1") } }],
      BarcelonaSearchResultsRefetchableQuery: [{ data: { searchResults: connection([{ thread: { thread_items: [{ post: q }] } }]) } }] } });
    expect(await createNativeApiReader(h.context).port.discover("hello", 2)).toMatchObject({ status: "ok", value: [{ id: p.fbid }, { id: q.fbid }] });
    expect(h.executions.map(e => e.name)).toEqual(["BarcelonaSearchResultsQuery", "BarcelonaSearchResultsRefetchableQuery"]);
    expect(h.executions[1]?.variables).toEqual({ query: "hello", first: 10, recent: 1, search_surface: "default", after: "CUR1", nativeProvided: true });
  });
  test("search provider error on the initial query prevents any later query", async () => {
    const p = media(), h = harness({ byPath: { [`/@actor/post/${p.code}`]: [p] }, payloads: {
      BarcelonaSearchResultsQuery: [{ throw: { code: 1 } }],
      BarcelonaSearchResultsRefetchableQuery: [{ data: { searchResults: connection([{ thread: { thread_items: [{ post: p }] } }]) } }] } });
    expect(await createNativeApiReader(h.context).port.discover("hello", 1)).toMatchObject({ status: "blocked" });
    expect(h.executions.map(e => e.name)).toEqual(["BarcelonaSearchResultsQuery"]);
  });
  describe("search unused display card resolver boundary", () => {
    const cardError = () => ({ message: "Display card unavailable", severity: "ERROR",
      path: ["opaque_alias", 0, "node", "text_post_app_info", "public_view_count_card_attachment_info"] as unknown[] });
    const searchData = (p: unknown, more = false) => ({ searchResults: connection([
      { thread: { thread_items: [{ post: p }] } },
    ], more, more ? "CUR1" : null) });
    const transportMetadata = () => ({
      is_final: true,
      server_metadata: { request_start_time_ms: now, request_end_time_ms: now + 10 },
      request_id: "opaque-request",
      tracing: { duration_ms: 10, spans: [{ name: "query", duration_ms: 8 }] },
      cache_metadata: { hit: false },
      prefetch_uris_v2: [{ uri: "https://example.invalid/auth/challenge?retry_after=429&token=private-opaque-token" }],
      privacy_mutation_token: "private-opaque-token-permission-policy-1675004",
      qex_request_id: "opaque-experiment",
      sr_payload: { samples: [1, null, true] },
    });
    test("only the unused card error permits full parsing, pagination and fresh canonical rereads", async () => {
      const p = media(), q = media("65", user("300", "other"));
      const h = harness({ byPath: { [`/@actor/post/${p.code}`]: [p], [`/@other/post/${q.code}`]: [q] }, payloads: {
        BarcelonaSearchResultsQuery: [{ data: searchData(p, true), errors: [cardError()], extensions: transportMetadata(), status: "ok" }],
        BarcelonaSearchResultsRefetchableQuery: [{ data: searchData(q), errors: [cardError()], extensions: transportMetadata(), status: "ok" }],
      } });
      h.context.uncertain.add("existing-like");
      expect(await createNativeApiReader(h.context).port.discover("hello", 2))
        .toMatchObject({ status: "ok", value: [{ id: p.fbid }, { id: q.fbid }] });
      expect(h.executions.map(e => e.name)).toEqual(["BarcelonaSearchResultsQuery", "BarcelonaSearchResultsRefetchableQuery"]);
      expect(h.navigations).toEqual(["/search", "/search", `/@actor/post/${p.code}`, `/@other/post/${q.code}`]);
      expect([...h.context.uncertain]).toEqual(["existing-like"]);
      const changed = structuredClone(p); changed.caption = { text: "changed" };
      const mismatch = harness({ byPath: { [`/@actor/post/${p.code}`]: [changed] }, payloads: {
        BarcelonaSearchResultsQuery: [{ data: searchData(p), errors: [cardError()], extensions: { is_final: true }, status: "ok" }],
      } });
      const changedResult = await createNativeApiReader(mismatch.context).port.discover("hello", 1);
      expect(changedResult).toMatchObject({ status: "blocked", detail: "native_read_search_changed" });
      expect(readFailureScope(changedResult)).toBe("target");
      expect(mismatch.navigations).toEqual(["/search", `/@actor/post/${p.code}`]);
    });
    test("final opaque transport metadata permits the unused card error without exporting metadata", async () => {
      for (const metadata of [{}, { status: "ok" }, { extensions: { is_final: true } },
        { extensions: transportMetadata(), status: "ok" }, { extensions: { is_final: true, extra: true } }]) {
        const p = media(), h = harness({ byPath: { [`/@actor/post/${p.code}`]: [p] }, payloads: {
          BarcelonaSearchResultsQuery: [{ data: searchData(p), errors: [cardError()], ...metadata }],
        } });
        const result = await createNativeApiReader(h.context).port.discover("hello", 1);
        expect(result).toMatchObject({ status: "ok", value: [{ id: p.fbid }] });
        expect(JSON.stringify(result)).not.toContain("private-opaque-token");
        expect(JSON.stringify(result)).not.toContain("example.invalid");
      }
    });
    test("nine metadata keys leave all five selected search edges subject to canonical rereads", async () => {
      const posts = ["64", "65", "66", "67", "68"].map(pk => media(pk));
      expect(Object.keys(transportMetadata())).toHaveLength(9);
      const h = harness({ byPath: Object.fromEntries(posts.map(p => [`/@actor/post/${p.code}`, [p]])), payloads: {
        BarcelonaSearchResultsQuery: [{ data: { searchResults: connection(posts.map(p =>
          ({ thread: { thread_items: [{ post: p }] } }))) },
        errors: [cardError()], extensions: transportMetadata(), status: "ok" }],
      } });
      expect(await createNativeApiReader(h.context).port.discover("hello", 5))
        .toMatchObject({ status: "ok", value: posts.map(p => ({ id: p.fbid })) });
      expect(h.navigations).toEqual(["/search", ...posts.map(p => `/@actor/post/${p.code}`)]);
    });
    test("invalid transport metadata stops the instance and preserves provider rate deadlines", async () => {
      for (const metadata of [
        { status: "fail" }, { status: "unknown" }, { status: null },
        { extensions: { is_final: false } }, { extensions: {} }, { extensions: null },
        { extensions: { is_final: "true" } }, { unknown: true },
        { code: 429, retry_after: 30 },
        { extensions: { is_final: true, code: 1675004, retry_after: 45 } },
      ]) {
        const h = harness({ payloads: { BarcelonaSearchResultsQuery: [{
          data: searchData(media(), true), errors: [cardError()], status: "ok",
          extensions: transportMetadata(), ...metadata,
        }] } }), reader = createNativeApiReader(h.context);
        const first = await reader.port.discover("hello", 2);
        const seconds = "code" in metadata ? 30
          : metadata.extensions && "code" in metadata.extensions ? 45 : null;
        expect(first).toMatchObject({ status: "blocked", reason: seconds === null ? "browser_error" : "rate_limit" });
        expect(Bun.deepEquals(await reader.port.identity(), first, true)).toBe(true);
        expect(h.executions.map(e => e.name)).toEqual(["BarcelonaSearchResultsQuery"]);
        expect(h.navigations).toEqual(["/search"]);
        expect(h.waits).toEqual(seconds === null ? [] : [now + seconds * 1000]);
      }
    });
    test("nested restriction fields block opaque metadata and retain provider wait precedence", async () => {
      const restrictions: { marker: unknown; seconds?: number }[] = [
        ...["codes", "error", "error_code", "error_subcode", "retry_after", "retry_at", "cooldown",
          "authentication_required", "challenge", "checkpoint_url", "policy", "permission", "rate-limit"]
          .map(key => ({ marker: { [key]: null } })),
        { marker: { code: 429, retry_after: 30 }, seconds: 30 },
        { marker: { error_subcode: 1675004, retry_after: 45 }, seconds: 45 },
      ];
      for (const { marker, seconds } of restrictions) {
        const h = harness({ payloads: { BarcelonaSearchResultsQuery: [{
          data: searchData(media(), true), errors: [cardError()], status: "ok",
          extensions: { ...transportMetadata(), tracing: { spans: [{ metadata: marker }] } },
        }] } }), reader = createNativeApiReader(h.context);
        const first = await reader.port.discover("hello", 2);
        expect(first).toMatchObject({ status: "blocked", reason: seconds === undefined ? "browser_error" : "rate_limit" });
        expect(Bun.deepEquals(await reader.port.identity(), first, true)).toBe(true);
        expect(h.waits).toEqual(seconds === undefined ? [] : [now + seconds * 1000]);
        expect(h.navigations).toEqual(["/search"]);
        expect(h.executions).toHaveLength(1);
        expect(JSON.stringify(first)).not.toContain("private-opaque-token");
      }
    });
    test("malformed or excessive opaque metadata fails closed", async () => {
      let deep: unknown = true;
      for (let depth = 0; depth < 9; depth++) deep = { nested: deep };
      const cyclic: Record<string, unknown> = {};
      cyclic.nested = cyclic;
      for (const extra of [undefined, () => true, NaN, new Date(), deep, cyclic, Array(513).fill(null)]) {
        const h = harness({ payloads: { BarcelonaSearchResultsQuery: [{
          data: searchData(media()), errors: [cardError()], status: "ok",
          extensions: { is_final: true, extra },
        }] } });
        expect(await createNativeApiReader(h.context).port.discover("hello", 1))
          .toMatchObject({ status: "blocked", reason: "browser_error" });
        expect(h.navigations).toEqual(["/search"]);
      }
    });
    test("malformed, foreign, multiple, coded and limiting errors stop the instance before any later read", async () => {
      const errors: unknown[] = [
        null, {}, { ...cardError(), message: "" }, { ...cardError(), severity: null },
        { ...cardError(), code: null }, { ...cardError(), extensions: {} }, { ...cardError(), retry_after: 30 },
        { ...cardError(), message: "Authorization required; wait before trying again" },
        { ...cardError(), message: "Rate limit exceeded" }, { ...cardError(), message: "Policy restriction" },
        { ...cardError(), code: 429, retry_after: 30 }, { ...cardError(), code: 1675004, retry_after: 45 },
        { ...cardError(), extensions: { code: 429, retry_after: 60 } },
      ];
      for (const error of errors) {
        const p = media(), h = harness({ payloads: { BarcelonaSearchResultsQuery: [{
          data: searchData(p, true), errors: [error], extensions: transportMetadata(), status: "ok",
        }] } }), reader = createNativeApiReader(h.context);
        const first = await reader.port.discover("hello", 2);
        expect(first.status).toBe("blocked");
        expect(JSON.stringify(first)).not.toContain("Display card");
        expect(JSON.stringify(first)).not.toContain("Authorization");
        expect(Bun.deepEquals(await reader.port.identity(), first, true)).toBe(true);
        expect(h.executions.map(e => e.name)).toEqual(["BarcelonaSearchResultsQuery"]);
        expect(h.navigations).toEqual(["/search"]);
        const seconds = error && typeof error === "object" && "code" in error
          ? error.code === 429 ? 30 : error.code === 1675004 ? 45 : null
          : error && typeof error === "object" && "extensions" in error && "code" in (error.extensions as object) ? 60 : null;
        expect(h.waits).toEqual(seconds === null ? [] : [now + seconds * 1000]);
      }
      for (const errorList of [[cardError(), { code: 1 }], { invalid: true }]) {
        const h = harness({ payloads: { BarcelonaSearchResultsQuery: [{
          data: searchData(media()), errors: errorList, extensions: transportMetadata(), status: "ok",
        }] } });
        const reader = createNativeApiReader(h.context), result = await reader.port.discover("hello", 1);
        expect(result.status).toBe("blocked");
        expect(Bun.deepEquals(await reader.port.identity(), result, true)).toBe(true);
        expect(h.navigations).toEqual(["/search"]);
      }
    });
    test("optional error never supplies missing connection or required post fields", async () => {
      const p = media();
      for (const data of [null, {}, { searchResults: { edges: [] } },
        searchData({ ...p, fbid: undefined }), searchData({ ...p, code: undefined }),
        searchData({ ...p, user: {} }), searchData({ ...p, text_post_app_info: {
          ...p.text_post_app_info, can_reply: undefined,
        } })]) {
        const h = harness({ payloads: { BarcelonaSearchResultsQuery: [{
          data, errors: [cardError()], extensions: transportMetadata(), status: "ok",
        }] } });
        expect(await createNativeApiReader(h.context).port.discover("hello", 1)).toMatchObject({ status: "blocked" });
        expect(h.executions).toHaveLength(1);
        expect(h.navigations).toEqual(["/search"]);
      }
    });
    test("a later batch rejection still wins over earlier valid card data", async () => {
      for (const late of [{ errors: [{ code: 429, retry_after: 30 }] }, { errors: [{ code: 1 }] }]) {
        const h = harness({ payloads: { BarcelonaSearchResultsQuery: [[
          { data: searchData(media()), errors: [cardError()], extensions: { is_final: true }, status: "ok" }, late,
        ]] } }), reader = createNativeApiReader(h.context);
        const first = await reader.port.discover("hello", 1);
        expect(first).toMatchObject({ status: "blocked", reason: late.errors[0]?.code === 429 ? "rate_limit" : "browser_error" });
        expect(Bun.deepEquals(await reader.port.identity(), first, true)).toBe(true);
        expect(h.navigations).toEqual(["/search"]);
        expect(h.waits).toEqual(late.errors[0]?.code === 429 ? [now + 30_000] : []);
      }
    });
    test("profile, activity and replies retain rejection for the identical card error", async () => {
      const p = media("64", user("100", "owner"));
      const h = harness({ scripts: [p], payloads: {
        BarcelonaProfilePageDirectQuery: [{ data: { user: user() }, errors: [cardError()], extensions: { is_final: true }, status: "ok" }],
        BarcelonaActivityFeedV2ListPaginationQuery: [{ data: { notifications: connection([]) }, errors: [cardError()], extensions: { is_final: true }, status: "ok" }],
        BarcelonaPostPageDirectRepliesRefetchQuery: [{ data: { media: { ...p, text_post_app_info: {
          ...p.text_post_app_info, direct_replies: connection([]),
        } } }, errors: [cardError()], extensions: { is_final: true }, status: "ok" }],
      } });
      const scopes: (string | undefined)[] = [];
      for (const operation of [
        (reader: ReturnType<typeof createNativeApiReader>) => reader.profile({ id: "200", username: "actor" }),
        (reader: ReturnType<typeof createNativeApiReader>) => reader.port.activityCards(10),
        (reader: ReturnType<typeof createNativeApiReader>) => reader.port.incomingRepliesPage(link(p), null),
      ]) {
        const reader = createNativeApiReader(h.context), first = await operation(reader);
        expect(first).toMatchObject({ status: "blocked", reason: "browser_error" });
        const count = h.navigations.length;
        scopes.push(readFailureScope(first));
        if (readFailureScope(first) === "instance") {
          expect(Bun.deepEquals(await reader.port.identity(), first, true)).toBe(true);
          expect(h.navigations).toHaveLength(count);
        } else expect(await reader.port.identity()).toMatchObject({ status: "ok" });
      }
      expect(scopes).toEqual(["target", "instance", "instance"]);
      expect(h.executions).toHaveLength(3);
    });
  });
  test("search loads its query artifact through the exact resource root, never without a loader", async () => {
    const p = media(), payloads = { BarcelonaSearchResultsQuery: [{ data: { searchResults: connection([{ thread: { thread_items: [{ post: p }] } }]) } }] };
    const h = harness({ loader: true, byPath: { [`/@actor/post/${p.code}`]: [p] }, payloads });
    expect(await createNativeApiReader(h.context).port.discover("hello", 1)).toMatchObject({ status: "ok", value: [{ id: p.fbid }] });
    expect(h.loaded).toEqual([["BarcelonaSearchResultsColumn.react"]]);
    expect(h.executions.map(e => e.name)).toEqual(["BarcelonaSearchResultsQuery"]);
    const unavailable = harness({ missing: ["BarcelonaSearchResultsQuery"], payloads });
    expect(await createNativeApiReader(unavailable.context).port.discover("hello", 1)).toMatchObject({ status: "blocked", detail: "native_read_module_unavailable" });
    expect(unavailable.executions).toHaveLength(0);
  });
  test("canonical metadata merges a separately keyed depth but rejects conflicting permission values", async () => {
    const child = media("65", user(), null), owner = media("64", user("100", "owner"));
    const full = structuredClone(child); full.text_post_app_info.reply_level = 1;
    const h = harness({ scripts: [child, { ...full, text_post_app_info: {
      ...full.text_post_app_info, ...keyed(child, [owner], [owner.pk]).text_post_app_info,
    } }] });
    const result = await createNativeApiReader(h.context).post(link(child));
    expect(result).toMatchObject({ status: "ok", value: { replyLevel: 1 } });
    const conflict = structuredClone(child);
    conflict.text_post_app_info.can_reply = false;
    expect(await createNativeApiReader(harness({ scripts: [child, conflict] }).context).post(link(child))).toMatchObject({ status: "blocked" });
  });
  test("empty profile feed can still prove a follower reaction through the exact native profile", async () => {
    const destination = "barcelona://follower_list";
    const activity = { data: { notifications: connection([{ __typename: "XTHNotificationFeedRow", timestamp: now / 1000 - 5,
      notif_name: "text_post_app_user_followed", story_type: 946, native_feed_type: 3, destination,
      sender_users: { edges: [{ node: { id: "900", username: "actor" } }] } }]) } };
    const h = harness({ byPath: { "/@actor": [user()] }, payloads: {
      BarcelonaActivityFeedV2ListPaginationQuery: [activity],
      BarcelonaProfilePageDirectQuery: [{ data: { user: user() } }],
    } });
    const reader = createNativeApiReader(h.context), cards = await reader.port.activityCards(10);
    if (cards.status !== "ok" || !cards.value.items[0]) throw new Error("cards");
    expect(await reader.port.reactionEvidence(cards.value.items[0])).toMatchObject({
      status: "ok", value: { kind: "follow", followedBy: true } });
    expect(h.executions.map(e => e.name)).toEqual(["BarcelonaActivityFeedV2ListPaginationQuery", "BarcelonaProfilePageDirectQuery"]);
  });
  test("nested incoming preserves level two and fresh owner reply; direct eligibility remains separate", async () => {
    const original = media("63", user("300", "other")), owner = media("64", user("100", "owner"), 1);
    owner.text_post_app_info.reply_to_author = { username: "other" };
    const child = media("65", user(), 2);
    const h = harness({ byPath: {
      [`/@actor/post/${child.code}`]: [child, keyed(child, [owner, original], [owner.pk, original.pk], 2)],
      [`/@owner/post/${owner.code}`]: [owner],
    } });
    const reader = createNativeApiReader(h.context), card = { commenter: "actor", replyPath: `/@actor/post/${child.code}`, cardAt: now - 1000 };
    expect(await reader.port.incomingCommentState(card)).toMatchObject({ status: "ok", value: { replyLevel: 2, comment: { replyLevel: 2 } } });
    expect(await reader.port.commenterProof(card)).toMatchObject({ status: "blocked" });
  });
  test("native profile feed selects newest original and persisted reply reconciliation never dispatches", async () => {
    const p = media(), child = media("65", user("100", "owner"), 1);
    child.text_post_app_info.reply_to_author = { username: "actor" };
    const feed = { data: { xdt_text_app_user: { id: "200" }, mediaData: connection([{ thread_items: [{ post: p }] }]) } };
    const h = harness({ byPath: {
      "/@actor": [user()],
      [`/@actor/post/${p.code}`]: [p],
      [`/@owner/post/${child.code}`]: [child, keyed(child, [p], [p.pk])],
    }, payloads: {
      BarcelonaProfileThreadsTabDirectQuery: [feed, feed],
      BarcelonaPostPageDirectRepliesRefetchQuery: [{ data: { media: { id: p.id, pk: p.pk,
        text_post_app_info: { direct_replies: connection([{ posts: connection([child]) }]) } } } }],
    } });
    const reader = createNativeApiReader(h.context);
    expect(await reader.port.latestPost("actor")).toMatchObject({ status: "ok", value: { id: p.fbid } });
    expect(await reader.port.persistedReply({ parentUsername: "actor", parentId: p.fbid, text: "hello", since: now - 200_000 }))
      .toMatchObject({ status: "ok", value: { permalink: link(child), parent: { id: p.fbid } } });
    expect(h.executions.every(e => !e.name.includes("Mutation") && !e.name.includes("Target"))).toBe(true);
    expect(h.context.uncertain.size).toBe(0);
  });
  test("direct replies require the native query parent ID even for an empty connection", async () => {
    const p = media("64", user("100", "owner"));
    for (const parent of [{ pk: p.pk }, { id: "999", pk: p.pk }]) {
      const h = harness({ scripts: [p], payloads: {
        BarcelonaPostPageDirectRepliesRefetchQuery: [{ data: { media: {
          ...parent, text_post_app_info: { direct_replies: connection([]) },
        } } }],
      } });
      expect(await createNativeApiReader(h.context).port.incomingRepliesPage(link(p), null))
        .toMatchObject({ status: "blocked", detail: "native_read_replies_parent" });
      expect(h.executions).toHaveLength(1);
    }
  });
  describe("latestPost feed completeness", () => {
    const feedOf = (rows: unknown[], more = false, after: string | null = null) => ({ data: { xdt_text_app_user: { id: "200" },
      mediaData: connection(rows.map(post => ({ thread_items: [{ post }] })), more, after) } });
    const FEED = "BarcelonaProfileThreadsTabDirectQuery";
    const setup = (feeds: unknown[], posts: ReturnType<typeof media>[]) => harness({ byPath: {
      "/@actor": [user()], ...Object.fromEntries(posts.map(p => [`/@actor/post/${p.code}`, [p]])) }, payloads: { [FEED]: feeds } });
    const reply = (pk: string) => { const r = media(pk, user(), 1); r.taken_at += 50; return r; };
    const quote = (pk: string) => { const q = media(pk); q.taken_at += 60; q.text_post_app_info.share_info.quoted_post = { pk: "1" }; return q; };
    test("first-page original with has_next_page returns without querying more history", async () => {
      const p = media("64"), h = setup([feedOf([p], true, "c1")], [p]);
      expect(await createNativeApiReader(h.context).port.latestPost("actor")).toMatchObject({ status: "ok", value: { id: p.fbid } });
      expect(h.executions.filter(e => e.name === FEED)).toHaveLength(1);
    });
    test("pinned, reply and quote rows never beat the newest original", async () => {
      const pinned = media("60"), fresh = media("70"); pinned.taken_at -= 5000; fresh.taken_at += 10;
      const h = setup([feedOf([pinned, reply("71"), quote("72"), fresh], true, "c1")], [pinned, fresh]);
      expect(await createNativeApiReader(h.context).port.latestPost("actor")).toMatchObject({ status: "ok", value: { id: fresh.fbid } });
    });
    test("unsafe-only pages continue until an original; no original or cursor loop stays blocked", async () => {
      const p = media("64"), h = setup([feedOf([reply("71"), quote("72")], true, "c1"), feedOf([p])], [p]);
      expect(await createNativeApiReader(h.context).port.latestPost("actor")).toMatchObject({ status: "ok", value: { id: p.fbid } });
      expect(h.executions.filter(e => e.name === FEED)).toHaveLength(2);
      const none = setup([feedOf([reply("71"), quote("72")])], []);
      expect(await createNativeApiReader(none.context).port.latestPost("actor")).toMatchObject({ status: "blocked", detail: "native_read_original_unavailable" });
      const loop = setup([feedOf([reply("71")], true, "c1"), feedOf([reply("73")], true, "c2"), feedOf([reply("74")], true, "c1")], []);
      expect(await createNativeApiReader(loop.context).port.latestPost("actor")).toMatchObject({ status: "blocked", detail: "native_read_posts_pagination" });
    });
    test("provider rejection stops after the first query; canonical mismatch is rejected", async () => {
      const h = setup([{ ...feedOf([media("64")], true, "c1"), errors: [{ code: 1, message: "private" }] }, feedOf([media("65")])], []);
      expect(await createNativeApiReader(h.context).port.latestPost("actor")).toMatchObject({ status: "blocked", reason: "browser_error" });
      expect(h.executions.filter(e => e.name === FEED)).toHaveLength(1);
      const p = media("64"), changed = media("64"); changed.caption = { text: "different" };
      const m = harness({ byPath: { "/@actor": [user()], [`/@actor/post/${p.code}`]: [changed] }, payloads: { [FEED]: [feedOf([p], true, "c1")] } });
      expect(await createNativeApiReader(m.context).port.latestPost("actor")).toMatchObject({ status: "blocked", detail: "native_read_latest_changed" });
    });
    test("a pinned receipt verifies its canonical child and parent without the failing profile feed", async () => {
      const p = media("64"), staleParent = media("64"), child = media("65", user("100", "owner"), 1);
      p.has_liked = true;
      p.user.friendship_status.following = true;
      child.text_post_app_info.reply_to_author = { username: "actor" };
      const h = harness({ byPath: {
        "/@actor": [user()], [new URL(link(p)).pathname]: [p],
        [new URL(link(child)).pathname]: [child, keyed(child, [staleParent], [p.pk])],
      }, payloads: { [FEED]: [{ throw: new Error("profile feed unavailable") }] } });
      expect(await createNativeApiReader(h.context).port.persistedReply({
        parentUsername: "actor", parentId: p.fbid, text: "hello", since: now - 200_000, permalink: link(child),
      })).toMatchObject({ status: "ok", value: { permalink: link(child), parent: {
        id: p.fbid, username: "actor", webActorId: "200", evidence: { liked: true, following: true },
      } } });
      expect(h.executions).toEqual([]);
      expect(h.context.uncertain.size).toBe(0);
    });
    test.each(["body", "owner", "stale", "future", "child_id", "parent", "author", "original", "quote"] as const)(
      "a pinned receipt with a mismatching %s remains target-blocked without feed fallback", async mismatch => {
        const p = media("64"), child = media("65", user("100", "owner"), 1);
        child.text_post_app_info.reply_to_author = { username: "actor" };
        switch (mismatch) {
          case "body": child.caption = { text: "changed" }; break;
          case "owner": child.user = user("300", "other"); break;
          case "stale": child.taken_at = Math.floor((now - 300_000) / 1000); break;
          case "future": child.taken_at = Math.floor((now + 1000) / 1000); break;
          case "child_id": child.fbid = p.fbid; break;
          case "original": child.text_post_app_info.is_reply = false; child.text_post_app_info.reply_level = 0; break;
          case "quote": child.text_post_app_info.share_info.quoted_post = { pk: "1" }; break;
          case "parent": case "author": break;
          default: { const exhaustive: never = mismatch; throw new Error(`Unexpected mismatch: ${exhaustive}`); }
        }
        const h = harness({ byPath: {
          "/@actor": [user()], "/@other": [user("300", "other")], [new URL(link(p)).pathname]: [p],
          [new URL(link(child)).pathname]: [child, keyed(child, [p], [p.pk])],
        }, payloads: { [FEED]: [{ throw: new Error("profile feed unavailable") }] } });
        const result = await createNativeApiReader(h.context).port.persistedReply({
          parentUsername: mismatch === "author" ? "other" : "actor",
          parentId: mismatch === "parent" ? "999" : p.fbid, text: "hello", since: now - 200_000, permalink: link(child),
        });
        expect(result).toMatchObject({ status: "blocked", reason: "missing_data" });
        expect(readFailureScope(result)).toBe("target");
        expect(h.executions).toEqual([]);
        expect(h.context.uncertain.size).toBe(0);
      });
    test("persistedReply stops feed paging at the positive parent and still scans every reply page", async () => {
      const p = media("64"), child = media("65", user("100", "owner"), 1);
      child.text_post_app_info.reply_to_author = { username: "actor" };
      const pages = [1, 2, 3, 4, 5, 6].map(i => feedOf(i === 1 ? [p] : [media(`7${i}`)], true, `c${i}`));
      const replies = (rows: unknown[], more: boolean, after: string | null) => ({ data: { media: { id: p.id, pk: p.pk,
        text_post_app_info: { direct_replies: connection(rows.length ? [{ posts: connection(rows) }] : [], more, after) } } } });
      const REPLIES = "BarcelonaPostPageDirectRepliesRefetchQuery";
      const h = harness({ byPath: { "/@actor": [user()], [`/@actor/post/${p.code}`]: [p, p],
        [`/@owner/post/${child.code}`]: [child, keyed(child, [p], [p.pk])] },
      payloads: { [FEED]: pages, [REPLIES]: [replies([], true, "r1"), replies([child], false, null)] } });
      expect(await createNativeApiReader(h.context).port.persistedReply({ parentUsername: "actor", parentId: p.fbid, text: "hello", since: now - 200_000 }))
        .toMatchObject({ status: "ok", value: { permalink: link(child), parent: { id: p.fbid } } });
      expect(h.executions.filter(e => e.name === FEED)).toHaveLength(1);
      expect(h.executions.filter(e => e.name === REPLIES)).toHaveLength(2);
      expect(h.executions.every(e => !e.name.includes("Mutation"))).toBe(true);
    });
    test("persistedReply parent absent across the page budget stays incomplete without effects", async () => {
      const p = media("64"), pages = [1, 2, 3, 4, 5].map(i => feedOf([media(`7${i}`)], true, `c${i}`));
      const h = setup(pages, [p]);
      expect(await createNativeApiReader(h.context).port.persistedReply({ parentUsername: "actor", parentId: p.fbid, text: "hello", since: now - 200_000 }))
        .toMatchObject({ status: "blocked", detail: "native_read_posts_incomplete" });
      expect(h.executions.filter(e => e.name === FEED)).toHaveLength(5);
    });
  });
  test("SSR viewer conflict and provider rejection sanitize and defer only the target", async () => {
    const p = media(), viewer = ["BarcelonaSharedData", [], { viewer: { id: "999", username: "owner" } }];
    const wrong = harness({ scripts: [p, viewer] });
    expect(await createNativeApiReader(wrong.context).post(link(p))).toMatchObject({ status: "blocked", reason: "identity_mismatch" });
    const h = harness({ payloads: { BarcelonaProfilePageDirectQuery: [{ data: { user: user() },
      errors: [{ code: 1, message: "private error payload" }] }] } });
    const reader = createNativeApiReader(h.context);
    const result = await reader.profile({ id: "200", username: "actor" });
    expect(result).toMatchObject({ status: "blocked", reason: "browser_error" });
    expect(JSON.stringify(result)).not.toContain("private");
    expect(readFailureScope(result)).toBe("target");
    expect(await reader.port.followers(1)).toMatchObject({ status: "blocked" });
    expect(h.executions).toHaveLength(2);
  });
  test("follower missing relation stays unknown and malformed cursor is unavailable", async () => {
    const unknown = { pk: "200", username: "actor" };
    const h = harness({ payloads: { BarcelonaFriendshipsFollowersTabQuery: [{ data: { user: { id: "100",
      followers: connection([unknown]) } } }] } });
    expect(await createNativeApiReader(h.context).port.followers(1)).toMatchObject({ status: "ok",
      value: { members: [{ id: "200", relation: null }], complete: true } });
    const malformed = harness({ payloads: { BarcelonaFriendshipsFollowersTabQuery: [{ data: { user: { id: "100",
      followers: connection([], true, "") } } }] } });
    expect(await createNativeApiReader(malformed.context).port.followers(1)).toMatchObject({ status: "blocked" });
  });
  test("fixed upward query supplies exact keyed ancestry when SSR has no containing thread", async () => {
    const child = media("65", user(), null), owner = media("64", user("100", "owner"));
    const h = harness({ byPath: {
      [`/@actor/post/${child.code}`]: [child], [`/@owner/post/${owner.code}`]: [owner],
    }, payloads: { BarcelonaPostPageUpwardQuery: [{ data: { media: keyed(child, [owner], [owner.pk]) } }] } });
    expect(await createNativeApiReader(h.context).port.incomingCommentState({
      commenter: "actor", replyPath: `/@actor/post/${child.code}`, cardAt: now - 1000,
    })).toMatchObject({ status: "ok", value: { replyLevel: 1, comment: { replyLevel: 1 } } });
    expect(h.executions).toHaveLength(1);
    expect(h.executions[0]?.name).toBe("BarcelonaPostPageUpwardQuery");
  });
  test("provider wait cannot be erased by subscription cleanup failure", async () => {
    const h = harness({ cleanupFailure: true, payloads: { BarcelonaFriendshipsFollowersTabQuery: [{
      errors: [{ code: 429, retry_after: 30 }],
    }] } });
    const reader = createNativeApiReader(h.context);
    expect(await reader.port.followers(1)).toMatchObject({ status: "blocked", reason: "rate_limit", retryAt: now + 30_000 });
    expect(h.waits).toEqual([now + 30_000]);
    expect(await reader.port.identity()).toMatchObject({ status: "blocked", reason: "rate_limit" });
    expect(h.navigations).toHaveLength(1);
  });
  test("proven menu resource loads code only before its fixed native read", async () => {
    const p = media(), h = harness({ loader: true, scripts: [p],
      payloads: { BarcelonaRepostMenuPopoverQuery: [{ data: { media: p } }] } });
    const reader = createNativeApiReader(h.context), target = await reader.post(link(p));
    if (target.status !== "ok") throw new Error("post");
    expect(await reader.repostState(target.value)).toEqual({ status: "ok", value: "ready" });
    expect(h.loaded).toEqual([["BarcelonaRepostMenuPopover.react"]]);
    expect(h.executions).toHaveLength(1);
  });
  test("runtime thin keyed child joins by exact id pk and user pk with fresh parent depth from ancestor", async () => {
    const child = media("65", user(), null), ancestor = media("64", user("100", "owner"));
    const freshParent = structuredClone(ancestor); freshParent.text_post_app_info.reply_level = null;
    const thin = { id: child.id, pk: child.pk, user: { pk: child.user.pk },
      text_post_app_info: keyed(child, [ancestor], [ancestor.pk]).text_post_app_info };
    const h = harness({ byPath: {
      [`/@actor/post/${child.code}`]: [child, thin],
      [`/@owner/post/${ancestor.code}`]: [freshParent],
    } });
    const reader = createNativeApiReader(h.context);
    const canonicalParent = await reader.post(link(freshParent));
    expect(canonicalParent).toMatchObject({ status: "ok", value: { isReply: false, replyLevel: null } });
    const result = await reader.incoming({ commenter: "actor", replyPath: `/@actor/post/${child.code}`, cardAt: now - 1000 }, true);
    expect(result).toMatchObject({ status: "ok", value: { replyLevel: 1, parent: { replyLevel: 0, isReply: false },
      child: { replyLevel: 1 }, comment: { replyLevel: 1 } } });
    expect(h.executions).toEqual([]);
  });
  test("thin keyed association rejects wrong author pk without using another read", async () => {
    const child = media("65", user(), null), ancestor = media("64", user("100", "owner"));
    const thin = { id: child.id, pk: child.pk, user: { pk: "999" },
      text_post_app_info: keyed(child, [ancestor], [ancestor.pk]).text_post_app_info };
    const h = harness({ scripts: [child, thin] });
    expect(await createNativeApiReader(h.context).post(link(child))).toMatchObject({ status: "blocked" });
    expect(h.executions).toEqual([]);
  });
  test("missing canonical target is skipped without poisoning a distinct valid incoming actor", async () => {
    const missing = media("66", user("300", "missing"), 1), child = media("65", user(), 1);
    const owner = media("64", user("100", "owner"));
    const h = harness({ byPath: {
      [`/@missing/post/${missing.code}`]: [],
      [`/@actor/post/${child.code}`]: [child, keyed(child, [owner], [owner.pk])],
      [`/@owner/post/${owner.code}`]: [owner],
    } });
    const reader = createNativeApiReader(h.context);
    expect(await reader.port.incomingComment({ commenter: "missing", replyPath: `/@missing/post/${missing.code}`, cardAt: now - 1000 }))
      .toMatchObject({ status: "blocked", reason: "missing_data", detail: "native_read_post_association" });
    expect(await reader.port.incomingComment({ commenter: "actor", replyPath: `/@actor/post/${child.code}`, cardAt: now - 1000 }))
      .toMatchObject({ status: "ok", value: { body: "hello", replyLevel: 1, evidence: { commenter: "actor", replyId: child.fbid } } });
    expect(h.navigations.filter(path => path === `/@missing/post/${missing.code}`)).toHaveLength(1);
    expect(h.executions).toEqual([]);
    expect(h.counters.runs).toBe(2);
  });
  test("provider wait stops distinct targets without another query or navigation; rejection defers only its target", async () => {
    for (const code of [1, 429, 1675004]) {
      const h = harness({ payloads: { BarcelonaProfilePageDirectQuery: [
        { errors: [{ code }] }, { data: { user: user("300", "other") } },
      ] } });
      const reader = createNativeApiReader(h.context), first = await reader.profile({ id: "200", username: "actor" });
      expect(first).toMatchObject({ status: "blocked", reason: code === 1 ? "browser_error" : "rate_limit" });
      if (code === 1) {
        expect(readFailureScope(first)).toBe("target");
        expect(await reader.profile({ id: "300", username: "other" })).toMatchObject({ status: "ok", value: { username: "other" } });
        expect(h.navigations).toEqual(["/@actor", "/@owner", "/@other"]);
        continue;
      }
      expect(await reader.profile({ id: "300", username: "other" })).toEqual(first);
      expect(h.executions).toHaveLength(1);
      expect(h.navigations).toEqual(["/@actor"]);
    }
  });
  test("identity mismatch or missing viewer stops distinct targets before any query", async () => {
    for (const viewer of [{ id: "999", username: "owner" }, {}]) {
      const h = harness({ viewer }), reader = createNativeApiReader(h.context);
      const first = await reader.profile({ id: "200", username: "actor" });
      expect(first.status).toBe("blocked");
      expect(await reader.profile({ id: "300", username: "other" })).toEqual(first);
      expect(h.executions).toEqual([]);
      expect(h.navigations).toEqual(first.status === "blocked" && first.detail === "native_read_viewer_unavailable" ? ["/@actor", "/@actor"] : ["/@actor"]);
    }
  });
  describe("transport rate-limit evidence", () => {
    const nested = { source: { errors: [{ code: 1, message: "private" }] } };
    const date = (ms: number) => new Date(now + ms).toUTCString();
    const cases: [string, unknown, number | undefined | "other", number?][] = [
      ["outer 429 with nested source errors", { statusCode: 429, headers: { "retry-after": "30" }, ...nested }, now + 30_000],
      ["upper-case record header", { status: 429, headers: { "Retry-After": 45 }, ...nested }, now + 45_000],
      ["Headers.get", { statusCode: 429, headers: new Headers({ "retry-after": "60" }), ...nested }, now + 60_000],
      ["getter on a plain object", { statusCode: 429, headers: { get: (k: string) => k === "retry-after" ? "15" : null } }, now + 15_000],
      ["HTTP date", { statusCode: 429, headers: { "retry-after": date(90_000) } }, now + 90_000],
      ["rate code with header only deadline", { headers: { "retry-after": "20" }, source: { errors: [{ code: 1675004 }] } }, now + 20_000],
      ["maximum across header, JSON and nested errors", { statusCode: 429, headers: { "retry-after": "30" },
        source: { retry_after: 10, errors: [{ code: 1, retry_after: 25 }, { code: 429, retry_after: 80 }] } }, now + 80_000],
      ["missing deadline", { statusCode: 429, ...nested }, undefined],
      ["invalid text", { statusCode: 429, headers: { "retry-after": "soon" } }, undefined],
      ["zero", { statusCode: 429, headers: { "retry-after": "0" } }, undefined],
      ["negative", { statusCode: 429, headers: { "retry-after": -5 } }, undefined],
      ["past date", { statusCode: 429, headers: { "retry-after": date(-60_000) } }, undefined],
      ["unsafe overflow", { statusCode: 429, headers: { "retry-after": "9007199254740991" }, source: { retry_after: Number.MAX_VALUE } }, undefined],
      ["string status is not numeric", { statusCode: "429", headers: { "retry-after": "30" }, ...nested }, "other"],
      ["non-rate status ignores header", { statusCode: 500, headers: { "retry-after": "30" } }, "other"],
      ["message text is never parsed", { message: "429 rate limit retry-after 30", source: { errors: [{ message: "1675004" }] } }, "other"],
      ["Graph wait after slow bootstrap", { code: 1675004, retry_after: 60 }, now + 72_000, 12_000],
      ["header wait after slow bootstrap", { statusCode: 429, headers: { "retry-after": "60" } }, now + 72_000, 12_000],
      ["absolute wait expired during bootstrap", { statusCode: 429, headers: { "retry-after": date(5_000) } }, undefined, 12_000],
    ];
    test.each(cases)("%s", async (_name, error, expected, bootstrapDelay = undefined) => {
      for (const payload of [{ throw: error }, { errors: [{ code: 1 }], ...(error as object) }]) {
        const h = harness({ payloads: { BarcelonaProfilePageDirectQuery: [payload] },
          ...(bootstrapDelay === undefined ? {} : { late: true, readiness: {
            event: "timeline", scripts: [], steps: [{ at: bootstrapDelay, event: "mutation", arrive: true }],
          } }),
        });
        const reader = createNativeApiReader(h.context), first = await reader.profile({ id: "200", username: "actor" });
        if (expected === "other") {
          expect(first).toMatchObject({ status: "blocked", reason: "browser_error" });
          expect(readFailureScope(first)).toBe("target");
          expect(await reader.port.identity()).toMatchObject({ status: "ok" });
          expect(h.waits).toEqual([]);
          expect(h.executions).toHaveLength(1);
          continue;
        } else {
          expect(first).toMatchObject({ status: "blocked", reason: "rate_limit" });
          if (expected === undefined) expect(first).not.toHaveProperty("retryAt");
          else expect(first).toHaveProperty("retryAt", expected);
          expect(h.waits).toEqual([expected]);
        }
        expect(await reader.profile({ id: "300", username: "other" })).toEqual(first);
        expect(h.executions).toHaveLength(1);
      }
    });
  });
});
