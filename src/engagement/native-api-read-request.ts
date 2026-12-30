import type { NativeApiContext } from "./native-api-types";
import { readNativeApiPage, type NativeReadInput } from "./native-api-read-page";
import { exchangeRead } from "./exchange-budget";
import { nativePostsWait } from "./native-posts-wait";

/** Query timeouts on read pages are retried this many extra times after these short backoffs; effects never use this path. */
export const NATIVE_READ_TIMEOUT_BACKOFF_MS: readonly number[] = [500, 1_500];
/** A lost page navigation is re-navigated once after this short wait. */
export const NATIVE_READ_NAVIGATION_RETRY_MS = 500;
/** A missing page viewer is one transient hydration miss: these read-only modes re-navigate to the same path once before the stop latches. */
const VIEWER_RETRY_MODES: readonly NativeReadInput["mode"][] = ["identity", "post", "profile", "search"];
const sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));
type PageRead = Awaited<ReturnType<typeof readNativeApiPage>>;

export function createNativeReadRequest(context: NativeApiContext, delay: (ms: number) => Promise<void> = sleep) {
  const { account, now } = context;
  const postsWait = nativePostsWait(context);
  const deferred: PageRead = { status: "blocked", reason: "missing_data", detail: "native_read_posts_wait", scope: "target" };
  return async ({ path, mode, ...extra }: Omit<NativeReadInput, "account" | "now">):
    Promise<{ readonly found: PageRead; readonly navigationRetried: boolean }> => {
    let found, timeouts = 0, viewerRetried = false, navigationRetried = false;
    for (;;) {
      if (mode === "posts" && await postsWait.active()) {
        console.error(JSON.stringify({ event: "native_read_posts_wait_skipped" }));
        return { found: deferred, navigationRetried };
      }
      // Continuations run on the already verified document, and the page reader rechecks viewer/route/epoch.
      const sameDocument = extra.cheapReplyContinuation === true || extra.followerContinuation === true;
      const renavigated = timeouts > 0 || navigationRetried || viewerRetried;
      if (!sameDocument || renavigated) await context.navigate(path);
      const pageInput = renavigated && extra.followerContinuation
        ? { ...extra, followerContinuation: undefined, expectedEpoch: undefined }
        : extra;
      found = await context.page.evaluate(readNativeApiPage, { account, path, now: now(), mode, ...pageInput });
      if (found.status === "ok") break;
      if (!viewerRetried && found.detail === "native_read_viewer_unavailable" &&
        (VIEWER_RETRY_MODES.includes(mode) || extra.followerContinuation === true)) {
        viewerRetried = true;
        continue;
      }
      // Every read mode is effect-free, so one lost page navigation is re-navigated once before it can stop anything.
      if (!navigationRetried && found.detail === "native_read_navigation") {
        navigationRetried = true;
        await exchangeRead(() => delay(NATIVE_READ_NAVIGATION_RETRY_MS));
        continue;
      }
      const backoff = NATIVE_READ_TIMEOUT_BACKOFF_MS[timeouts];
      if (found.detail !== "native_read_query_timeout" || backoff === undefined) break;
      timeouts++;
      await exchangeRead(() => delay(backoff));
    }
    if (found.status === "blocked" && found.reason === "rate_limit") {
      const ownerPath = path.split("/")[1]?.toLowerCase() === `@${account.username}`;
      console.error(JSON.stringify({ event: "native_read_provider_wait_diagnostic", mode, ownerPath, deadline: found.retryAt !== undefined }));
      if (mode === "posts" && !found.providerStop) {
        await postsWait.record(found.retryAt);
        return { found: deferred, navigationRetried };
      }
    }
    return { found, navigationRetried };
  };
}
