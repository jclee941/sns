import type { Page } from "./browser";

export const NATIVE_BACKGROUND_QUERIES = new Set([
  "BarcelonaAppOpenSplashScreenHostQuery",
  "BarcelonaMessagesSetup_MailboxQuery",
  "BarcelonaPresenceSetupQuery",
  "BarcelonaLikeAnimationsGraphQLLoaderQuery",
  "useBarcelonaMessagesGetBadgeCountQuery",
  "BarcelonaSideNavigationCommunitiesSectionQuery",
  "BarcelonaRightPanelSelfProfileInsightsQuery",
]);

export type NativeRequestRoute = {
  readonly request: { readonly headers: Readonly<Record<string, string>>; readonly postData?: string };
  abort(): Promise<unknown>;
  continue(): Promise<unknown>;
};
export type NativeRoutingSdk = {
  createRoutes(page: Page): {
    route(match: RegExp, handler: (route: NativeRequestRoute) => Promise<void>): Promise<void>;
    dispose(): Promise<void>;
  };
};

const graphQlPaths = ["/api/graphql", "/graphql/query"] as const;
const graphQlRoute = /\/(?:api\/graphql|graphql\/query)(?:[/?#]|$)/;
const interceptionGone = Symbol("interceptionGone");

function routingPage(page: Page): Page {
  const cdp = page.cdp;
  const send: typeof cdp.send = async (method, params, session) => {
    // The pinned SDK enables Fetch for "*", even with an endpoint-specific route.
    const scoped = method === "Fetch.enable" ? { ...params, patterns: graphQlPaths.map(path => ({
      urlPattern: `*${path}*`, requestStage: "Request",
    })) } : params;
    try { return await cdp.send(method, scoped, session); }
    catch (error) {
      // Handle at the command boundary: the SDK also continues unmatched requests itself.
      if ((method === "Fetch.continueRequest" || method === "Fetch.failRequest") &&
          error instanceof Error && "code" in error && error.code === -32602 &&
          error.message === "Invalid InterceptionId.") return interceptionGone;
      throw error;
    }
  };
  const routedCdp = new Proxy(cdp, { get(target, key) {
    if (key === "send") return send;
    const member: unknown = Reflect.get(target, key, target);
    return typeof member === "function" ? member.bind(target) : member;
  } });
  return { ...page, cdp: routedCdp, resolveSessionId: () => page.resolveSessionId() };
}

/** Only this factory's page is routed; unknown operations always pass unchanged. */
export async function filterNativeBackgroundQueries(sdk: NativeRoutingSdk, page: Page) {
  const routes = sdk.createRoutes(routingPage(page));
  let blockedRequests = 0;
  try {
    await routes.route(graphQlRoute, async route => {
      let background: boolean;
      try {
        const header = Object.entries(route.request.headers).find(([name]) => name.toLowerCase() === "x-fb-friendly-name")?.[1];
        const form = new URLSearchParams(route.request.postData).get("fb_api_req_friendly_name");
        background = NATIVE_BACKGROUND_QUERIES.has(header ?? "") || NATIVE_BACKGROUND_QUERIES.has(form ?? "");
      } catch { background = false; /* If classification fails, let the request pass unchanged. */ }
      if (!background) await route.continue();
      else if (await route.abort() !== interceptionGone) blockedRequests++;
    });
  } catch (error) {
    await routes.dispose();
    throw error;
  }
  return { dispose: () => routes.dispose(), get blockedRequests() { return blockedRequests; } };
}
