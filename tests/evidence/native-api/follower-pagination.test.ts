import { describe, expect, test } from "bun:test";
import { runInNewContext } from "node:vm";
import { createNativeApiReader } from "../../../src/engagement/native-api-read";
import { MAX_FOLLOWER_PAGES } from "../../../src/engagement/browser-followers";
import type { NativeApiContext } from "../../../src/engagement/native-api-types";
import type { NativeReadInput } from "../../../src/engagement/native-api-read-page";
import { account, connection, harness, now, user } from "./read-fixture";

/** Stateful single-document page harness that models real document epochs, route drift, and SSR DOM scans across pages. */
function paginationHarness(options: {
  readonly pages: readonly unknown[];
  readonly onPage?: (index: number, state: {
    path: string; epoch: number; viewer: unknown; nextQueryFailure?: "timeout" | "rate_limit";
  }) => void;
  readonly now?: () => number;
  readonly followerScanBefore?: number;
}) {
  const navigations: string[] = [];
  const executions: { readonly after: unknown }[] = [];
  const ssrScans: number[] = [];
  const resourceLoads: string[] = [];
  const waits: (number | undefined)[] = [];
  const delays: number[] = [];
  let pageIndex = 0;
  let evaluateIndex = 0;
  const state: { path: string; epoch: number; viewer: unknown; nextQueryFailure?: "timeout" | "rate_limit" } = {
    path: "about:blank",
    epoch: now,
    viewer: { id: account.webId, username: account.username },
  };
  let artifactLoaded = false;

  const context: NativeApiContext = {
    account,
    now: options.now ?? (() => now),
    uncertain: new Set(),
    ...(options.followerScanBefore === undefined ? {} : { followerScanBefore: options.followerScanBefore }),
    run: async work => work(),
    navigate: async next => {
      navigations.push(next);
      state.path = next;
      state.epoch += 1_000;
      artifactLoaded = false;
      state.viewer = { id: account.webId, username: account.username };
    },
    onRateLimit: async retryAt => { waits.push(retryAt); },
    page: {
      goto: async () => { throw new Error("unowned_navigation"); },
      evaluate: async (fn, arg) => {
        const input = arg as NativeReadInput;
        const callOrdinal = evaluateIndex++;
        options.onPage?.(callOrdinal, state);
        const queryFailure = state.nextQueryFailure;
        state.nextQueryFailure = undefined;
        let queryTimer: (() => void) | undefined;

        const modules: Record<string, unknown> = {
          BarcelonaSharedData: state.viewer === undefined ? undefined : { viewer: state.viewer },
          JSResourceForInteraction: (root: string) => ({
            load: () => {
              resourceLoads.push(root);
              if (root === "BarcelonaFriendshipsDialog.react") artifactLoaded = true;
              return Promise.resolve();
            },
          }),
          RelayRuntime: {
            getRequest: (artifact: unknown) => artifact,
            createOperationDescriptor: (artifact: { params: { name: string } }, variables: Record<string, unknown>) =>
              ({ name: artifact.params.name, variables }),
          },
          BarcelonaRelayEnvironment: {
            execute: ({ operation }: { operation: { name: string; variables: Record<string, unknown> } }) => ({
              subscribe(observer: { next(v: unknown): void; error(v: unknown): void; complete(): void }) {
                executions.push({ after: operation.variables.after });
                if (queryFailure === "timeout") {
                  // Fire the page's query timeout synchronously on the microtask queue without real wall sleeps.
                  queueMicrotask(() => { queryTimer?.(); });
                  return { unsubscribe() {} };
                }
                if (queryFailure === "rate_limit") {
                  observer.next({ data: null, errors: [{ code: 1675004, retry_after: 45 }] });
                  observer.complete();
                  return { unsubscribe() {} };
                }
                const payload = options.pages[pageIndex++];
                if (payload !== undefined) observer.next(payload);
                observer.complete();
                return { unsubscribe() {} };
              },
            }),
          },
        };

        const window = {
          require(name: string): unknown {
            if (name in modules) return modules[name];
            if (name === "BarcelonaFriendshipsFollowersTabQuery.graphql" || name === "BarcelonaFriendshipsFollowersTabQuery.threads.graphql") {
              if (!artifactLoaded) throw new Error("module_unavailable");
              return {
                kind: "Request",
                params: { id: "123456789", name: "BarcelonaFriendshipsFollowersTabQuery", operationKind: "query" },
                operation: { argumentDefinitions: ["userID", "first", "after"].map(argName => ({ name: argName })) },
              };
            }
            throw new Error(`unexpected_module:${name}`);
          },
        };
        const document = {
          readyState: "complete",
          addEventListener() {},
          removeEventListener() {},
          querySelectorAll(selector: string) {
            if (selector !== 'script[type="application/json"]') throw new Error(`forbidden:${selector}`);
            ssrScans.push(callOrdinal);
            return [];
          },
        };
        const realm = {
          window,
          URL,
          location: { origin: "https://www.threads.com", pathname: state.path },
          document,
          performance: { timeOrigin: state.epoch, now: () => 0 },
          MutationObserver: class {
            observe() {}
            disconnect() {}
          },
          setTimeout: (callback: () => void, ms: number) => {
            if (ms === 15_000) { queryTimer = callback; return 1; }
            queueMicrotask(callback);
            return 2;
          },
          clearTimeout: () => { queryTimer = undefined; },
        };
        return await runInNewContext(`(${fn.toString()})`, realm)(input);
      },
    },
  };

  const reader = createNativeApiReader(context, undefined, async ms => { delays.push(ms); });
  return { reader, navigations, executions, ssrScans, resourceLoads, waits, delays };
}

describe("same-document follower pagination and deadline bounds", () => {
  test("multi-page follower scan navigates once, loads dialog artifact once, skips redundant SSR scans, and exceeds 250 pages", async () => {
    expect(MAX_FOLLOWER_PAGES).toBeGreaterThanOrEqual(500);
    const totalPages = 300;
    const pages = Array.from({ length: totalPages }, (_, i) => ({
      data: {
        user: {
          id: account.webId,
          followers: connection([user(String(10_000 + i), `member_${i}`)], i < totalPages - 1, i < totalPages - 1 ? `c-${i}` : null),
        },
      },
    }));
    const h = paginationHarness({ pages });
    const result = await h.reader.port.followers(MAX_FOLLOWER_PAGES);
    expect(result.status).toBe("ok");
    if (result.status !== "ok") throw new Error("expected complete scan");
    expect(result.value.complete).toBe(true);
    expect(result.value.pages).toBe(totalPages);
    expect(result.value.members).toHaveLength(totalPages);
    expect(result.value.malformed).toBe(0);
    // Single navigation, single resource load, single SSR scan across all 300 pages.
    expect(h.navigations).toEqual([`/@${account.username}`]);
    expect(h.resourceLoads).toEqual(["BarcelonaFriendshipsDialog.react"]);
    expect(h.ssrScans).toEqual([0]);
    expect(h.executions).toHaveLength(totalPages);
    expect(h.executions[0]?.after).toBeNull();
    expect(h.executions[totalPages - 1]?.after).toBe(`c-${totalPages - 2}`);
  });

  test("document epoch change mid-scan triggers one full re-navigation recovery and resumes same-document paging", async () => {
    const pages = [
      { data: { user: { id: account.webId, followers: connection([user("201", "a1")], true, "c-1") } } },
      { data: { user: { id: account.webId, followers: connection([user("202", "a2")], true, "c-2") } } },
      { data: { user: { id: account.webId, followers: connection([user("203", "a3")], false, null) } } },
    ];
    const h = paginationHarness({
      pages,
      onPage: (ordinal, state) => {
        // Simulate a silent document reload before page 2 (call ordinal 1).
        if (ordinal === 1) state.epoch += 99_999;
      },
    });
    const result = await h.reader.port.followers(10);
    expect(result).toMatchObject({ status: "ok", value: { complete: true, pages: 3, malformed: 0 } });
    if (result.status !== "ok") throw new Error("expected ok");
    expect(result.value.members.map(m => m.id)).toEqual(["201", "202", "203"]);
    // Page 0 navigated once; epoch mismatch on page 1 triggered one re-navigation (ordinal 2), then page 2 reused the new epoch!
    expect(h.navigations).toEqual([`/@${account.username}`, `/@${account.username}`]);
    expect(h.ssrScans).toEqual([0, 2]);
    expect(h.resourceLoads).toEqual(["BarcelonaFriendshipsDialog.react", "BarcelonaFriendshipsDialog.react"]);
  });

  test("route drift, query timeout, and transient viewer loss on continuation each recover via re-navigation", async () => {
    for (const fault of ["route", "timeout", "viewer"] as const) {
      const pages = [
        { data: { user: { id: account.webId, followers: connection([user("301", "u1")], true, "c-1") } } },
        { data: { user: { id: account.webId, followers: connection([user("302", "u2")], false, null) } } },
      ];
      const h = paginationHarness({
        pages,
        onPage: (ordinal, state) => {
          if (ordinal !== 1) return;
          if (fault === "route") state.path = "/@other";
          if (fault === "timeout") state.nextQueryFailure = "timeout";
          if (fault === "viewer") state.viewer = undefined;
        },
      });
      const result = await h.reader.port.followers(5);
      expect(result).toMatchObject({ status: "ok", value: { complete: true, pages: 2 } });
      expect(h.navigations).toEqual([`/@${account.username}`, `/@${account.username}`]);
      expect(h.ssrScans).toEqual([0, 2]);
    }
  });

  test("identity mismatch and rate limit on continuation pages never retry and latch the reader", async () => {
    const mismatch = paginationHarness({
      pages: [{ data: { user: { id: account.webId, followers: connection([user("401", "u1")], true, "c-1") } } }],
      onPage: (ordinal, state) => {
        if (ordinal === 1) state.viewer = { id: "999", username: "intruder" };
      },
    });
    expect(await mismatch.reader.port.followers(5)).toMatchObject({ status: "blocked", reason: "identity_mismatch" });
    expect(mismatch.navigations).toEqual([`/@${account.username}`]);
    expect(await mismatch.reader.port.identity()).toMatchObject({ status: "blocked", reason: "identity_mismatch" });

    const rateLimited = paginationHarness({
      pages: [{ data: { user: { id: account.webId, followers: connection([user("401", "u1")], true, "c-1") } } }],
      onPage: (ordinal, state) => {
        if (ordinal === 1) state.nextQueryFailure = "rate_limit";
      },
    });
    expect(await rateLimited.reader.port.followers(5)).toMatchObject({ status: "blocked", reason: "rate_limit", retryAt: now + 45_000 });
    expect(rateLimited.navigations).toEqual([`/@${account.username}`]);
    expect(rateLimited.waits).toEqual([now + 45_000]);
  });

  test("followerScanBefore stops pagination cleanly before SIGTERM without marking complete", async () => {
    let clock = now;
    const pages = Array.from({ length: 10 }, (_, i) => ({
      data: { user: { id: account.webId, followers: connection([user(String(500 + i), `u_${i}`)], true, `c-${i}`) } },
    }));
    const h = paginationHarness({
      pages,
      now: () => clock,
      followerScanBefore: now + 3_000,
      onPage: () => { clock += 1_000; },
    });
    const partial = await h.reader.port.followers(10);
    expect(partial).toMatchObject({ status: "ok", value: { pages: 3, complete: false, malformed: 0 } });
    expect(h.executions).toHaveLength(3);
    expect(h.navigations).toEqual([`/@${account.username}`]);

    // Already expired before page 0 performs zero navigations and zero executions.
    const expired = harness({ payloads: { BarcelonaFriendshipsFollowersTabQuery: pages } });
    const result = await createNativeApiReader({ ...expired.context, now: () => now + 5_000, followerScanBefore: now + 5_000 })
      .port.followers(10);
    expect(result).toMatchObject({ status: "ok", value: { pages: 0, complete: false, members: [], malformed: 0 } });
    expect(expired.navigations).toEqual([]);
    expect(expired.executions).toEqual([]);
  });
});
