import { expect, onTestFinished, spyOn, test } from "bun:test";
import type { Page, Sdk } from "../../../src/engagement/browser";
import { createThreadsNativeApi } from "../../../src/engagement/native-api";
import { filterNativeBackgroundQueries, NATIVE_BACKGROUND_QUERIES } from "../../../src/engagement/native-api-request-filter";
import type { NativeRequestRoute, NativeRoutingSdk } from "../../../src/engagement/native-api-request-filter";
import { setRuntime } from "../shared/fixture-loader";
import { account, harness, requestRoutes } from "./read-fixture";

const background = [
  "BarcelonaAppOpenSplashScreenHostQuery", "BarcelonaMessagesSetup_MailboxQuery",
  "BarcelonaPresenceSetupQuery", "BarcelonaLikeAnimationsGraphQLLoaderQuery",
  "useBarcelonaMessagesGetBadgeCountQuery", "BarcelonaSideNavigationCommunitiesSectionQuery",
  "BarcelonaRightPanelSelfProfileInsightsQuery",
];
const needed = [
  "BarcelonaProfilePageDirectQuery", "BarcelonaProfileThreadsTabDirectQuery",
  "BarcelonaProfileThreadsTabRefetchableDirectQuery", "BarcelonaFeedDirectQuery",
  "BarcelonaPostPageUpwardQuery", "BarcelonaRepostMenuPopoverQuery",
  "BarcelonaPostPageDirectRepliesRefetchQuery", "BarcelonaFriendshipsFollowersTabQuery",
  "BarcelonaSearchResultsQuery", "BarcelonaSearchResultsRefetchableQuery",
  "BarcelonaActivityFeedV2ListPaginationQuery", "BarcelonaPostPageThreadViewSectionInlineExpansionQuery",
  "useTHFollowMutationFollowMutation", "useTHLikeMutationLikeMutation", "useTHCreateRepostMutation",
];
const options = { expectedUsername: account.username, expectedBrowserId: account.webId,
  cdpUrl: "http://fixture.invalid", loaderPath: new URL("../shared/fixture-loader.ts", import.meta.url).pathname };

function fixture() {
  const h = harness(), routes = requestRoutes(), resources: string[] = [];
  const forbidden = (): never => { throw new TypeError("Forbidden shared browser capability"); };
  const page: Page = { goto: async url => h.context.navigate(new URL(url).pathname),
    evaluate: h.context.page.evaluate, locator: forbidden, resolveSessionId: forbidden, cdp: { send: forbidden } };
  const sharedPage: Page = { ...page, evaluate: forbidden };
  const sdk: Sdk & NativeRoutingSdk = {
    createRoutes: routes.createRoutes,
    connect: async () => ({ cdp: { close: async () => { resources.push("connection"); } } }),
    createAgentTabs: () => ({ create: async url => {
      expect(url).toBe("about:blank");
      return { targetId: "owned", page };
    }, close: async id => { resources.push(id); }, dispose: async () => { resources.push("dispose"); } }),
    createNetworkSnoop: forbidden,
  };
  return { page, sharedPage, routes, resources, sdk };
}

test("the route transport scopes Fetch and treats missing interceptions as terminal without counting an abort", async () => {
  const f = fixture(), commands: Array<{ method: string; params: Readonly<Record<string, unknown>> }> = [];
  const gone = Object.assign(new Error("Invalid InterceptionId."), { code: -32602 });
  const unrelated = Object.assign(new Error("Invalid parameters"), { code: -32602 });
  const page: Page = { ...f.page, resolveSessionId: async () => "owned", cdp: {
    send: async (method, params, session) => {
      expect(session).toBe("owned");
      commands.push({ method, params });
      if (params["requestId"] === "gone") throw gone;
      if (params["requestId"] === "unrelated") throw unrelated;
    },
  } };
  let runRoute: ((requestId: string, name: string) => Promise<void>) | undefined;
  const filter = await filterNativeBackgroundQueries({
    createRoutes: routed => ({
      route: async (_match, handler) => {
        const session = await routed.resolveSessionId();
        await routed.cdp.send("Fetch.enable", { patterns: [{ urlPattern: "*" }] }, session);
        runRoute = (requestId, name) => handler({
          request: { headers: { "x-fb-friendly-name": name } },
          abort: () => routed.cdp.send("Fetch.failRequest", { requestId }, session),
          continue: () => routed.cdp.send("Fetch.continueRequest", { requestId }, session),
        });
        // Same CDP path as the SDK's unhandled-request default continuation.
        await routed.cdp.send("Fetch.continueRequest", { requestId: "gone" }, session);
      },
      dispose: async () => {},
    }),
  }, page);
  if (!runRoute) throw new TypeError("Route was not installed");
  await runRoute("gone", needed[0]!);
  await runRoute("gone", background[0]!);
  await expect(runRoute("unrelated", needed[0]!)).rejects.toBe(unrelated);
  await runRoute("live", background[0]!);

  expect(commands).toEqual([
    { method: "Fetch.enable", params: { patterns: [
      { urlPattern: "*/api/graphql*", requestStage: "Request" },
      { urlPattern: "*/graphql/query*", requestStage: "Request" },
    ] } },
    { method: "Fetch.continueRequest", params: { requestId: "gone" } },
    { method: "Fetch.continueRequest", params: { requestId: "gone" } },
    { method: "Fetch.failRequest", params: { requestId: "gone" } },
    { method: "Fetch.continueRequest", params: { requestId: "unrelated" } },
    { method: "Fetch.failRequest", params: { requestId: "live" } },
  ]);
  expect(filter.blockedRequests).toBe(1);
  await filter.dispose();
});

test("the exact seven background names abort by header or form on either GraphQL endpoint", async () => {
  expect([...NATIVE_BACKGROUND_QUERIES]).toEqual(background);
  const f = fixture(), filter = await filterNativeBackgroundQueries(f.sdk, f.page);
  for (const name of background) {
    expect(await f.routes.dispatch({ headers: { "X-FB-Friendly-Name": name } })).toEqual(["abort"]);
    expect(await f.routes.dispatch({ headers: {}, postData: new URLSearchParams({
      fb_api_req_friendly_name: name,
    }).toString() }, "https://www.threads.com/graphql/query?transport=relay")).toEqual(["abort"]);
  }
  expect(filter.blockedRequests).toBe(14);
  await filter.dispose();
  expect(f.routes.entries).toEqual([]);
});

test("needed queries, mutations, unnamed requests, reply posts and other endpoints continue unchanged", async () => {
  const f = fixture(), filter = await filterNativeBackgroundQueries(f.sdk, f.page);
  for (const name of needed) {
    expect(await f.routes.dispatch({ headers: { "x-fb-friendly-name": name },
      postData: `fb_api_req_friendly_name=${name}` })).toEqual(["continue"]);
  }
  expect(await f.routes.dispatch({ headers: {}, postData: "variables=%7B%7D" })).toEqual(["continue"]);
  expect(await f.routes.dispatch({ headers: {}, postData: "caption=reply" },
    "https://www.threads.com/api/v1/media/configure_text_only_post/")).toEqual(["continue"]);
  expect(await f.routes.dispatch({ headers: { "x-fb-friendly-name": background[0]! } },
    "https://www.threads.com/api/graphql-other")).toEqual(["continue"]);
  expect(filter.blockedRequests).toBe(0);
  await filter.dispose();
});

test("handler parsing failures pass through but failed abort commands are not retried", async () => {
  const f = fixture(), filter = await filterNativeBackgroundQueries(f.sdk, f.page);
  const entry = f.routes.entries[0]!;
  let continued = 0;
  const broken: NativeRequestRoute = {
    get request(): NativeRequestRoute["request"] { throw new Error("PRIVATE_REQUEST"); },
    abort: async () => { throw new Error("PRIVATE_REQUEST"); },
    continue: async () => { continued++; },
  };
  await entry.handler(broken);
  await expect(entry.handler({ request: { headers: { "x-fb-friendly-name": background[0]! } },
    abort: broken.abort, continue: broken.continue })).rejects.toThrow("PRIVATE_REQUEST");
  expect(continued).toBe(1);
  expect(filter.blockedRequests).toBe(0);
  await filter.dispose();
});

test("factory attaches before navigation to only its owned page and logs a bounded count on close", async () => {
  const f = fixture(), lines: unknown[] = [];
  const log = spyOn(console, "error").mockImplementation(line => { lines.push(JSON.parse(String(line))); });
  onTestFinished(() => log.mockRestore());
  setRuntime(f.sdk); onTestFinished(() => setRuntime(null));
  const api = await createThreadsNativeApi(options);
  onTestFinished(() => api.close());
  expect(f.routes.pages).toHaveLength(1);
  expect(f.routes.pages[0]?.evaluate).toBe(f.page.evaluate);
  expect(f.routes.pages[0]?.evaluate).not.toBe(f.sharedPage.evaluate);
  expect(f.routes.entries).toHaveLength(1);
  expect(await f.routes.dispatch({ headers: { "x-fb-friendly-name": background[6]! } })).toEqual(["abort"]);
  expect(await api.identity()).toEqual({ status: "ok", value: account.username });
  await api.close();
  expect(f.resources).toEqual(["owned", "dispose", "connection"]);
  expect(f.routes.entries).toEqual([]);
  expect(lines).toEqual([{ event: "native_background_queries_blocked", blockedRequests: 1 }]);
});

test.each(["missing", "registration"] as const)("factory cannot operate with %s mandatory routing", async failure => {
  const f = fixture();
  if (failure === "missing") Reflect.deleteProperty(f.sdk, "createRoutes");
  else f.sdk.createRoutes = () => ({
    route: async () => { throw new TypeError("route registration failed"); }, dispose: async () => {},
  });
  setRuntime(f.sdk); onTestFinished(() => setRuntime(null));
  await expect(createThreadsNativeApi(options)).rejects.toThrow();
  expect(f.resources).toEqual(["owned", "dispose", "connection"]);
});
