import type { BrowserBlocked, Sdk } from "./browser";
import { loadOmowrightSdk } from "./browser-session";
import { DEFAULT_DATA_DIR } from "../config/env";
import { EXCHANGE, ExchangeDeadline, exchangeActive, exchangeCleanup, exchangeRead, exchangeStage } from "./exchange-budget";
import { createNativeApiReader } from "./native-api-read";
import { operationErrorDiagnostic } from "./operation-diagnostic";
import { createNativeApiEffects } from "./native-api-mutations";
import { filterNativeBackgroundQueries, type NativeRoutingSdk } from "./native-api-request-filter";
import type { NativeApiContext, NativeApiOptions, NativeApiPort, NativePersonaReadPort } from "./native-api-types";

/** An SDK acquisition can complete after its transport timeout. A late resource must
 * never reach the controller or stay attached just because cleanup ran before it existed. */
async function acquire<T>(open: () => Promise<T>, release: (value: T) => Promise<unknown>): Promise<T> {
  if (!exchangeActive()) return open();
  let expired = false;
  try {
    return await exchangeRead(async () => {
      const resource = await open();
      if (expired) {
        await exchangeCleanup(() => release(resource));
        throw new ExchangeDeadline();
      }
      return resource;
    });
  } catch (error) { expired = true; throw error; }
}

/** One owned page, native authentication, and the existing account/controller contract. */
async function openNativeApi(options: NativeApiOptions) {
  options.signal?.throwIfAborted();
  const username = options.expectedUsername.toLowerCase();
  if (!/^[a-z0-9._]{1,30}$/.test(username) || !/^[1-9]\d{0,63}$/.test(options.expectedBrowserId) ||
    !options.loaderPath.trim() || !/^https?:\/\/[^?#]+$/.test(options.cdpUrl) ||
    options.now !== undefined && typeof options.now !== "function" ||
    options.onRateLimit !== undefined && typeof options.onRateLimit !== "function" ||
    options.followRetryAt !== undefined && (!Number.isSafeInteger(options.followRetryAt) || options.followRetryAt < 0) ||
    options.replyContinuationBefore !== undefined && !Number.isSafeInteger(options.replyContinuationBefore) ||
    options.followerScanBefore !== undefined && !Number.isSafeInteger(options.followerScanBefore) ||
    options.onFollowRateLimit !== undefined && typeof options.onFollowRateLimit !== "function") {
    throw new TypeError("Invalid native API options");
  }
  const now = options.now ?? Date.now;
  const budgeted = exchangeActive();
  const omowright = await loadOmowrightSdk<Sdk & NativeRoutingSdk>(options.loaderPath, exchangeRead);
  options.signal?.throwIfAborted();
  // 30s document + four 8s data waits + 8s resource + 15s query + 5s transport margin.
  const connection = await acquire(() => omowright.connect(options.cdpUrl, { client: {
    commandTimeoutMs: budgeted ? EXCHANGE.command : 90_000 } }), late => late.cdp.close());
  const tabs = omowright.createAgentTabs(connection);
  let owned: Awaited<ReturnType<typeof tabs.create>>;
  const dispose = async () => {
    try { await exchangeCleanup(() => tabs.dispose({ closeOwned: false })); }
    finally { await exchangeCleanup(() => connection.cdp.close()); }
  };
  try { options.signal?.throwIfAborted(); owned = await acquire(() => tabs.create("about:blank"), late => tabs.close(late.targetId)); }
  catch (error) {
    await dispose();
    throw error;
  }
  let requestFilter: Awaited<ReturnType<typeof filterNativeBackgroundQueries>>;
  try { requestFilter = await acquire(() => filterNativeBackgroundQueries(omowright, owned.page), late => late.dispose()); }
  catch (error) {
    try { await exchangeCleanup(() => tabs.close(owned.targetId)); }
    finally { await dispose(); }
    throw error;
  }
  let closed = false, busy = false, held = false, retryAt: number | undefined;
  let targetClose: Promise<void> | undefined, abortClose: Promise<void> | undefined;
  let drained = Promise.withResolvers<void>();
  drained.resolve();
  const closeTarget = () => targetClose ??= Promise.resolve().then(async () => {
    try { await exchangeCleanup(() => requestFilter.dispose()); } finally { await exchangeCleanup(() => tabs.close(owned.targetId)); }
    if (requestFilter.blockedRequests > 0) console.error(JSON.stringify({
      event: "native_background_queries_blocked", blockedRequests: requestFilter.blockedRequests,
    }));
  });
  const cancel = () => {
    // This instance already bounds each leaf. Stop further commands via signal and drain
    // the current command before cleanup; never close its page on a settlement timer.
    if (budgeted) return;
    // Do not race the controller against its own work: closing the owned target
    // interrupts page evaluation, then run's finally drains that closure.
    abortClose ??= closeTarget().catch(error => {
      console.error(JSON.stringify({ event: "native_abort_close_failed",
        errorKind: error instanceof Error ? "error" : "non_error", blockedRequests: requestFilter.blockedRequests }));
      // No proof that the target stopped. Keep ownership until the scheduler's
      // bounded group escalation, rather than releasing a still-active effect.
      return new Promise<void>(() => {});
    });
  };
  options.signal?.addEventListener("abort", cancel, { once: true });
  if (options.signal?.aborted) cancel();
  let stopped: BrowserBlocked | null = null;
  const uncertain = new Set<string>();
  const blocked = (reason: BrowserBlocked["reason"], detail: string): BrowserBlocked => ({ status: "blocked", reason, detail });
  const context: NativeApiContext = {
    page: { goto: async (url, settings) => {
      options.signal?.throwIfAborted();
      return exchangeRead(() => owned.page.goto(url, settings), EXCHANGE.navigation);
    }, evaluate: async (fn, arg) => {
      options.signal?.throwIfAborted();
      return exchangeRead(() => owned.page.evaluate(fn, arg));
    } },
    account: { username, webId: options.expectedBrowserId }, now, uncertain,
    dataDir: options.dataDir ?? process.env["SNS_DATA_DIR"] ?? DEFAULT_DATA_DIR,
    followRetryAt: options.followRetryAt, onFollowRateLimit: options.onFollowRateLimit,
    ...(options.replyContinuationBefore === undefined ? {} : { replyContinuationBefore: options.replyContinuationBefore }),
    ...(options.followerScanBefore === undefined ? {} : { followerScanBefore: options.followerScanBefore }),
    run: async <T>(work: () => Promise<T>, effect?: boolean) => {
      if (closed) return blocked("closed", "native_api_closed");
      if (options.signal?.aborted) {
        await abortClose;
        return blocked("closed", "native_api_cancelled");
      }
      if (busy) return blocked("browser_error", "concurrent_operation");
      if (held) return { ...blocked("rate_limit", "native_api_provider_wait"), ...(retryAt === undefined ? {} : { retryAt }) };
      if (stopped) return stopped;
      busy = true;
      drained = Promise.withResolvers<void>();
      let outcome: T | BrowserBlocked;
      try { outcome = await exchangeStage(effect ? EXCHANGE.effect : EXCHANGE.read, work); }
      catch (error) {
        if (error instanceof ExchangeDeadline) {
          stopped = blocked("browser_error", "native_operation_deadline");
          throw error;
        }
        // Kind and first own source frame only; the exception text never leaves this boundary.
        console.error(JSON.stringify({ event: "native_operation_exception", ...operationErrorDiagnostic(error) }));
        stopped = blocked("browser_error", error instanceof Error ? "native_api_operation_failed" : "native_api_non_error");
        outcome = stopped;
      } finally { await abortClose; busy = false; drained.resolve(); }
      return options.signal?.aborted ? blocked("closed", "native_api_cancelled") : outcome;
    },
    navigate: async path => {
      if (!/^\/(?:@[a-z0-9._]{1,30}(?:\/(?:post\/[\w-]+|replies))?|activity|search)?$/i.test(path)) {
        throw new TypeError("Invalid native API pathname");
      }
      options.signal?.throwIfAborted();
      // Native reads establish same-document viewer readiness without waiting for every page resource.
      await exchangeRead(() => owned.page.goto(`https://www.threads.com${path}`, { waitUntil: "commit" }), EXCHANGE.navigation);
    },
    onRateLimit: async deadline => {
      held = true;
      if (deadline !== undefined && Number.isSafeInteger(deadline) && deadline > now() &&
        (retryAt === undefined || deadline > retryAt)) {
        retryAt = deadline;
        await options.onRateLimit?.(deadline);
      }
    },
  };
  const reader = createNativeApiReader(context);
  return { context, reader, close: async () => {
      if (closed) return;
      if (options.signal?.aborted) { await abortClose; await drained.promise; }
      if (busy) throw new TypeError("Cannot close during a native API operation");
      closed = true;
      options.signal?.removeEventListener("abort", cancel);
      try { await closeTarget(); }
      finally { await dispose(); }
    } };
}

export async function createThreadsNativeApi(options: NativeApiOptions): Promise<NativeApiPort & NativePersonaReadPort> {
  const { context, reader, close } = await openNativeApi(options);
  return { ...reader.port, ...reader.persona, ...createNativeApiEffects(context, reader), close };
}

/** Private collection shares owned-tab lifecycle and gates, without constructing an effect producer. */
export async function createThreadsNativeReadApi(options: NativeApiOptions): Promise<NativePersonaReadPort & { close(): Promise<void> }> {
  const { reader, close } = await openNativeApi(options);
  return { ...reader.persona, close };
}
