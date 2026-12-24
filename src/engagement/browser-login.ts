/// <reference lib="dom" />
// allow: SIZE_OK - Keep the owned-tab authentication state machine and its serialized page inspection together for this scoped evidence-driven fix.
import { browserLoginConfig, BrowserLoginConfigError, readLoginCredentials } from "./browser-login-config";
import type { BrowserLoginConfig } from "./browser-login-config";
import { BrowserLoginStateError, loginAttemptStore } from "./browser-login-state";
import { createReciprocityStore } from "./reciprocity-journal";
import { EXCHANGE, ExchangeDeadline, exchangeActive, exchangeCleanup, exchangeRead, requireExchange } from "./exchange-budget";
import { loadOmowrightSdk } from "./browser-session";

export type BrowserLoginResult =
  | { readonly status: "ready" | "login_required" | "identity_mismatch" | "busy" | "rejected" | "unexpected_redirect" | "uncertain" }
  | { readonly status: "needs_input"; readonly reason: "credentials" | "secret_file" | "config_changed" | "input_revision" | "challenge" | "unsupported_form" }
  | { readonly status: "unavailable"; readonly reason: "browser" | "modules" | "controls" | "configuration" | "attempt_state" };
export type BrowserLoginOptions = {
  readonly config: BrowserLoginConfig;
  readonly dataDir: string;
  readonly execute: boolean;
  readonly cdpUrl: string;
  readonly loaderPath: string;
  readonly timeoutMs?: number;
};
export interface LoginLocator {
  count(): Promise<number>;
  isVisible(): Promise<boolean>;
  fill(value: string): Promise<void>;
  click(): Promise<void>;
}
export interface LoginPage {
  goto(url: string, options: { readonly waitUntil: "load" | "commit" }): Promise<unknown>;
  evaluate<T, A>(fn: (input: A) => T, input: A): Promise<Awaited<T>>;
  getByRole(role: string, options: { readonly name: string; readonly exact: true }): LoginLocator;
  locator(selector: string): LoginLocator;
  resolveSessionId(): Promise<string>;
  readonly cdp: {
    send(method: string, params: Readonly<Record<string, unknown>>, sessionId: string): Promise<unknown>;
    on(event: string, callback: (params: unknown, metadata: { readonly sessionId?: string }) => void): () => void;
  };
}
export interface LoginSdk {
  connect(url: string, options?: { readonly client: { readonly commandTimeoutMs: number } }): Promise<{ readonly cdp: { close(): Promise<void> } }>;
  createAgentTabs(connection: Awaited<ReturnType<LoginSdk["connect"]>>): {
    create(url: string): Promise<{ readonly targetId: string; readonly page: LoginPage }>;
    close(targetId: string): Promise<void>;
    dispose(options: { readonly closeOwned: false }): Promise<void>;
  };
}
type PageFact = { readonly status: "identity"; readonly username: string; readonly webId: string } |
  { readonly status: "login" | "profile_gate" | "modules" | "challenge" | "redirect" | "rejected" | "mismatch" };
type Inspect = { readonly username: string; readonly webId: string; readonly waitMs: number; readonly submitted: boolean };
/** Serialized into the page. Only bounded viewer identity and boolean route/alert facts leave it. */
export async function inspectLoginPage(input: Inspect): Promise<PageFact> {
  const read = (): PageFact => {
    if (location.origin !== "https://www.threads.com") return { status: "redirect" };
    if (/^\/(?:challenge|checkpoint|two_factor)(?:\/|$)/.test(location.pathname)) return { status: "challenge" };
    const login = location.pathname.replace(/\/$/, "") === "/login";
    if (!login && location.pathname !== "/" && location.pathname.replace(/\/$/, "") !== `/@${input.username}`) return { status: "redirect" };
    const loader: unknown = Reflect.get(window, "require");
    let shared: unknown;
    if (typeof loader === "function") {
      try { shared = Reflect.apply(loader, window, ["BarcelonaSharedData"]); }
      catch { shared = undefined; } // Module absence is not proof of logout.
    }
    const viewer: unknown = typeof shared === "object" && shared !== null ? Reflect.get(shared, "viewer") : undefined;
    const id: unknown = typeof viewer === "object" && viewer !== null ? Reflect.get(viewer, "id") : undefined;
    const username: unknown = typeof viewer === "object" && viewer !== null ? Reflect.get(viewer, "username") : undefined;
    if (typeof id === "string" && /^[1-9]\d{0,63}$/.test(id) && id !== input.webId ||
      typeof username === "string" && /^[a-z0-9._]{1,30}$/i.test(username) && username.toLowerCase() !== input.username) return { status: "mismatch" };
    if (typeof id === "string" && /^[1-9]\d{0,63}$/.test(id) && typeof username === "string" && /^[a-z0-9._]{1,30}$/i.test(username)) {
      return { status: "identity", username: username.toLowerCase(), webId: id };
    }
    if (!input.submitted && location.pathname.replace(/\/$/, "") === `/@${input.username}` &&
      (viewer === undefined || viewer === null) && ["Follow", "Mention"].every(label =>
        [...document.querySelectorAll("a[href]")].filter(node => node instanceof HTMLAnchorElement &&
          node.textContent?.trim() === label && node.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true }) &&
          node.origin === location.origin && node.pathname === "/login").length === 1)) return { status: "profile_gate" };
    if (!login || viewer !== undefined && viewer !== null || !document.querySelector("input,button,a[href]")) return { status: "modules" };
    if (input.submitted && [...document.querySelectorAll('[role="alert"]')].some(node => node.getClientRects().length > 0)) {
      return { status: "rejected" };
    }
    return { status: "login" };
  };
  const initial = read();
  switch (initial.status) {
    case "modules":
      if (input.waitMs > 0) return new Promise(resolve => {
        const finish = (fact: PageFact) => { observer.disconnect(); clearTimeout(timer); resolve(fact); };
        const observer = new MutationObserver(() => { const fact = read(); if (fact.status !== "modules") finish(fact); });
        const timer = setTimeout(() => finish(read()), input.waitMs);
        observer.observe(document, { childList: true, subtree: true, attributes: true });
        const fresh = read();
        if (fresh.status !== "modules") finish(fresh);
      });
      return initial;
    case "identity": case "login": case "profile_gate": case "challenge": case "redirect": case "rejected": case "mismatch": return initial;
    default: { const impossible: never = initial; return impossible; }
  }
}
function exhaustive(value: never): never { throw new TypeError(`Unknown auth variant: ${typeof value}`); }
function outcome(fact: PageFact, config: BrowserLoginConfig): BrowserLoginResult {
  switch (fact.status) {
    case "identity": return { status: fact.username === config.username && fact.webId === config.webId ? "ready" : "identity_mismatch" };
    case "mismatch": return { status: "identity_mismatch" };
    case "login": case "profile_gate": return { status: "login_required" };
    case "modules": return { status: "unavailable", reason: "modules" };
    case "challenge": return { status: "needs_input", reason: "challenge" };
    case "redirect": return { status: "unexpected_redirect" };
    case "rejected": return { status: "rejected" };
    default: return exhaustive(fact);
  }
}
async function directForm(page: LoginPage): Promise<readonly [LoginLocator, LoginLocator, LoginLocator] | null> {
  const controls = [page.getByRole("textbox", { name: "Username, phone or email", exact: true }),
    page.locator('input[type="password"]'), page.getByRole("button", { name: "Log in", exact: true })] as const;
  for (const control of controls) if (await exchangeRead(() => control.count()) !== 1 || !await exchangeRead(() => control.isVisible())) return null;
  return controls;
}
/** Register CDP and DOM subscriptions before submit. No input inspection, network bodies, snapshots or polling. */
async function observeLogin(page: LoginPage, options: BrowserLoginOptions) {
  const session = await exchangeRead(() => page.resolveSessionId()), name = `snsLogin${crypto.randomUUID().replaceAll("-", "")}`;
  let settled = false, reading = false, dirty = false;
  let finish: (result: BrowserLoginResult) => void = () => undefined;
  const result = new Promise<BrowserLoginResult>(resolve => { finish = value => { if (!settled) { settled = true; resolve(value); } }; });
  const watch = (key: string) => {
    if (Reflect.get(window, `${key}Observer`) instanceof MutationObserver) return;
    const notify = () => { const fn: unknown = Reflect.get(window, key); if (typeof fn === "function") Reflect.apply(fn, window, ["changed"]); };
    const observer = new MutationObserver(notify);
    observer.observe(document, { childList: true, subtree: true, attributes: true });
    Reflect.set(window, `${key}Observer`, observer);
  };
  const check = async () => {
    if (settled) return;
    if (reading) { dirty = true; return; }
    reading = true;
    try {
      await exchangeRead(() => page.evaluate(watch, name));
      const fact = await exchangeRead(() => page.evaluate(inspectLoginPage, { username: options.config.username, webId: options.config.webId, waitMs: 0, submitted: true }));
      switch (fact.status) {
        case "login": case "profile_gate": case "modules": break;
        case "identity": case "challenge": case "redirect": case "rejected": case "mismatch": finish(outcome(fact, options.config)); break;
        default: exhaustive(fact);
      }
    } catch { return; } // A navigation can destroy this context; subscribed events/deadline still own the unresolved result.
    finally { reading = false; if (dirty) { dirty = false; void check(); } }
  };
  const changed = (_params: unknown, metadata: { readonly sessionId?: string }) => { if (metadata.sessionId === session) void check(); };
  const subscriptions = [page.cdp.on("Page.loadEventFired", changed), page.cdp.on("Page.domContentEventFired", changed),
    page.cdp.on("Page.frameNavigated", changed), page.cdp.on("Runtime.bindingCalled", (params, metadata) => {
      if (typeof params === "object" && params !== null && "name" in params && params.name === name) changed(params, metadata);
    })];
  let timer: ReturnType<typeof setTimeout> | undefined;
  const close = async () => {
    finish({ status: "uncertain" }); clearTimeout(timer);
    for (const unsubscribe of subscriptions) unsubscribe();
    try {
      await exchangeCleanup(() => page.evaluate(key => {
        const observer: unknown = Reflect.get(window, `${key}Observer`);
        if (observer instanceof MutationObserver) observer.disconnect();
        Reflect.deleteProperty(window, `${key}Observer`); Reflect.deleteProperty(window, key);
      }, name));
    } finally { await exchangeCleanup(() => page.cdp.send("Runtime.removeBinding", { name }, session)); }
  };
  try {
    await exchangeRead(() => page.cdp.send("Runtime.addBinding", { name }, session));
    await exchangeRead(() => page.evaluate(watch, name));
  } catch (error) { await close(); throw error; }
  return { result, check, close, start: () => { timer = setTimeout(() => finish({ status: "uncertain" }), options.timeoutMs ?? 15_000); } };
}
const LOAD_TIMEOUT_MS = 30_000;
/** Navigate with waitUntil:"commit" and a cancellable load waiter so aborted redirects never leak an SDK timer. */
async function navigateAndLoad(page: LoginPage, session: string, url: string): Promise<void> {
  let done = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let unsubscribe = () => {};
  const loaded = new Promise<void>((resolve, reject) => {
    const finish = (cb: () => void) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      unsubscribe();
      cb();
    };
    unsubscribe = page.cdp.on("Page.loadEventFired", (_params, meta) => {
      if (meta.sessionId === session) finish(resolve);
    });
    timer = setTimeout(() => finish(() => reject(new Error('Timed out waiting for "load" after goto'))), LOAD_TIMEOUT_MS);
  });
  loaded.catch(() => undefined);
  try {
    await exchangeRead(() => page.goto(url, { waitUntil: "commit" }));
    await exchangeRead(() => loaded);
  } finally {
    if (!done) {
      done = true;
      clearTimeout(timer);
      unsubscribe();
    }
  }
}
/** An owned-tab auth transaction. It never owns shared Chrome or a public-effect grant. */
export async function runBrowserLogin(options: BrowserLoginOptions, runtime?: LoginSdk): Promise<BrowserLoginResult> {
  let reserved = false, unexpected = false;
  try {
    const { config } = options;
    // Validate externally supplied SDK options before opening any transport.
    browserLoginConfig({ SNS_PERSONA: "eunji", THREADS_USERNAME: config.username, THREADS_USER_ID: config.accountId,
      SNS_BROWSER_ACCOUNT_ID: config.webId, SNS_EUNJI_LOGIN_INPUT_REVISION: String(config.revision) }, config.envPath);
    const timeout = options.timeoutMs ?? 15_000;
    if (!Number.isSafeInteger(timeout) || timeout < 1 || timeout > 60_000) return { status: "unavailable", reason: "configuration" };
    const store = createReciprocityStore(options.dataDir, config.accountId);
    if (!await store.lock()) return { status: "busy" };
    try {
      const adapter = runtime ?? await loadOmowrightSdk<LoginSdk>(options.loaderPath, exchangeRead);
      const connection = await exchangeRead(() => adapter.connect(options.cdpUrl,
        exchangeActive() ? { client: { commandTimeoutMs: EXCHANGE.command } } : undefined));
      try {
        const tabs = adapter.createAgentTabs(connection);
        try {
          const owned = await exchangeRead(() => tabs.create("about:blank")), page = owned.page;
          try {
          const session = await exchangeRead(() => page.resolveSessionId());
          let redirect: (value: BrowserLoginResult) => void = () => undefined;
          const redirected = new Promise<BrowserLoginResult>(resolve => { redirect = resolve; });
          const releaseRoute = page.cdp.on("Fetch.requestPaused", (params, meta) => {
            if (meta.sessionId !== session || typeof params !== "object" || params === null ||
              !("requestId" in params) || typeof params.requestId !== "string") return;
            const request: unknown = "request" in params ? params.request : undefined;
            const url: unknown = typeof request === "object" && request !== null && "url" in request ? request.url : undefined;
            const safe = typeof url === "string" && /^https:\/\/www\.threads\.com\//.test(url);
            if (!safe) { unexpected = true; redirect({ status: "unexpected_redirect" }); }
            void page.cdp.send(safe ? "Fetch.continueRequest" : "Fetch.failRequest",
              safe ? { requestId: params.requestId } : { requestId: params.requestId, errorReason: "Aborted" }, session)
              .catch(() => { redirect({ status: "uncertain" }); });
          });
          try {
            await exchangeRead(() => page.cdp.send("Fetch.enable", { patterns: [{ resourceType: "Document", requestStage: "Request" }] }, session));
            await navigateAndLoad(page, session, `https://www.threads.com/@${config.username}`);
            const inspect = (submitted = false) => exchangeRead(() => page.evaluate(inspectLoginPage, { username: config.username, webId: config.webId, waitMs: submitted ? 0 : timeout, submitted }));
            let observed = await inspect();
            // A visible public-profile auth gate authorizes only ordinary navigation, never a Follow click.
            switch (observed.status) {
              case "profile_gate":
                await navigateAndLoad(page, session, "https://www.threads.com/login");
                observed = await inspect(); break;
              case "identity": case "login": case "modules": case "challenge": case "redirect": case "rejected": case "mismatch": break;
              default: exhaustive(observed);
            }
            const initial = outcome(observed, config), attempts = loginAttemptStore(options.dataDir, config);
            switch (initial.status) {
              case "login_required": break;
              case "ready": if (options.execute) await attempts.confirm(); return initial;
              case "identity_mismatch": case "busy": case "rejected": case "unexpected_redirect":
              case "uncertain": case "needs_input": case "unavailable": return initial;
              default: return exhaustive(initial);
            }
            if (!await directForm(page)) return { status: "needs_input", reason: "unsupported_form" };
            if (!options.execute) return initial;
            if (!await attempts.permitted()) return { status: "needs_input", reason: "input_revision" };
            const credentials = await readLoginCredentials(config);
            const before = outcome(await inspect(), config), controls = await directForm(page);
            if (before.status !== "login_required") return before;
            if (!controls) return { status: "unavailable", reason: "controls" };
            requireExchange(timeout + 1);
            await attempts.reserve(); reserved = true;
            await exchangeRead(() => controls[0].fill(credentials.username));
            const passwordFact = outcome(await inspect(), config), passwordControls = await directForm(page);
            if (passwordFact.status !== "login_required") return passwordFact;
            if (!passwordControls) return { status: "unavailable", reason: "controls" };
            await exchangeRead(() => passwordControls[1].fill(credentials.password));
            const observation = await observeLogin(page, options);
            try {
              // Revalidate after observer setup too: hydration may replace the route or controls.
              const last = outcome(await inspect(), config), submit = await directForm(page);
              if (last.status !== "login_required") return last;
              if (!submit) return { status: "unavailable", reason: "controls" };
              requireExchange(timeout + 1);
              observation.start();
              await exchangeRead(() => submit[2].click());
              await observation.check();
              const result = await Promise.race([observation.result, redirected]);
              if (result.status === "ready") await attempts.confirm();
              return result;
            } finally { await observation.close(); }
          } finally { releaseRoute(); }
          } finally { await exchangeCleanup(() => tabs.close(owned.targetId)); }
        } finally { await exchangeCleanup(() => tabs.dispose({ closeOwned: false })); }
      } finally { await exchangeCleanup(() => connection.cdp.close()); }
    } finally { await store.unlock(); }
  } catch (error) {
    if (!reserved && error instanceof ExchangeDeadline) throw error;
    if (unexpected) return { status: "unexpected_redirect" };
    if (error instanceof BrowserLoginStateError) return { status: "unavailable", reason: "attempt_state" };
    if (error instanceof BrowserLoginConfigError) {
      switch (error.reason) {
        case "credentials": case "secret_file": case "config_changed": return { status: "needs_input", reason: error.reason };
        case "eunji_only": case "binding": case "revision": return { status: "unavailable", reason: "configuration" };
        default: return exhaustive(error.reason);
      }
    }
    // All SDK/provider/cleanup exceptions are redacted here, including non-Error rejections.
    return reserved ? { status: "uncertain" } : { status: "unavailable", reason: "browser" };
  }
}
