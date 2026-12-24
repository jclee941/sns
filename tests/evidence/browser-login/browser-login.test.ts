import { afterAll, afterEach, beforeAll, beforeEach, expect, test } from "bun:test";
import { chmod, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { browserLoginConfig } from "../../../src/engagement/browser-login-config";
import { inspectLoginPage, runBrowserLogin } from "../../../src/engagement/browser-login";
import type { BrowserLoginOptions, LoginLocator, LoginPage, LoginSdk } from "../../../src/engagement/browser-login";
import { createReciprocityStore } from "../../../src/engagement/reciprocity-journal";
import { resolveBrowserTestLoader } from "../shared/browser-loader";
import { createTempDir, removeTempDir } from "../shared/temp-dir";

// allow: SIZE_OK - One actual-SDK fixture owns this scoped auth lifecycle suite; scope permits no separate fixture module.
const OWNER = "demo_acct", WEB = "9001", ACCOUNT = "7001";
let root: string, dir: string, executable: ReturnType<typeof Bun.spawn>, endpoint: string, installed: LoginSdk;
let calls: string[], scenario: string, sdk: LoginSdk, options: BrowserLoginOptions;
const configText = (revision = 1) => [
  `SNS_PERSONA=eunji`, `THREADS_USERNAME=${OWNER}`, `THREADS_USER_ID=${ACCOUNT}`, `SNS_BROWSER_ACCOUNT_ID=${WEB}`,
  `SNS_EUNJI_LOGIN_INPUT_REVISION=${revision}`, "SNS_EUNJI_LOGIN_USERNAME=synthetic-user", "SNS_EUNJI_LOGIN_PASSWORD=synthetic-password",
].join("\n");
const identity = (username = OWNER, id = WEB) => `window.require=()=>({viewer:{id:${JSON.stringify(id)},username:${JSON.stringify(username)}}});`;
function html(mode: string): string {
  if (mode.startsWith("cold")) {
    const href = mode === "cold_external" ? "https://example.invalid/login" : "/login?interaction_source=profile&show_choice_screen=false";
    const mention = mode === "cold_single" ? "" : `<a ${mode === "cold_hidden" ? "hidden" : ""} href="${href}">Mention</a>`;
    const viewer = mode === "cold_wrong_user" ? identity("someone_else") : mode === "cold_wrong_id" ? identity(OWNER, "9002") : "";
    return `<script>${viewer}</script><h2>${OWNER}</h2><a href="${href}">Follow</a>${mention}`;
  }
  if (mode === "wrong_user_only") return '<script>window.require=()=>({viewer:{username:"someone_else"}})</script>';
  if (mode === "wrong_id_only") return '<script>window.require=()=>({viewer:{id:"9002"}})</script>';
  if (mode === "healthy" || mode === "wrong_user" || mode === "wrong_id") {
    return `<script>${identity(mode === "wrong_user" ? "someone_else" : OWNER, mode === "wrong_id" ? "9002" : WEB)}</script><p>Profile</p>`;
  }
  if (mode === "modules" || mode === "missing_viewer") return `<p>Loading</p>${mode === "missing_viewer" ? "<script>window.require=()=>({viewer:null})</script>" : ""}`;
  let action = `${identity()}history.replaceState(null,"","/@${OWNER}");document.body.replaceChildren(document.createElement("p"));`;
  if (mode === "reject") action = 'const alert=document.createElement("p");alert.setAttribute("role","alert");alert.textContent="Rejected";document.body.append(alert);';
  if (mode === "challenge") action = 'history.replaceState(null,"","/challenge/");document.body.append(document.createElement("p"));';
  if (mode === "redirect_after") action = 'location.href="https://example.invalid/";';
  if (mode === "navigate") action = 'location.href="/";';
  if (mode === "uncertain" || mode === "delayed") action = "void 0;";
  if (mode === "wrong_after") action = `${identity("someone_else")}history.replaceState(null,"","/@${OWNER}");document.body.append(document.createElement("p"));`;
  const password = mode === "missing_password" ? "" : '<input type="password" aria-label="Password">';
  const duplicate = mode === "duplicate_password" ? password : "";
  const button = mode === "sso_only" ? "" : '<button type="submit">Log in</button>';
  return `<form onsubmit='event.preventDefault();${action}'><input aria-label="Username, phone or email">${password}${duplicate}${button}</form>
    <button onclick='throw Error("SSO must not run")'>Instagram Continue with Instagram Log in</button>`;
}
beforeAll(async () => {
  root = await createTempDir("login-sdk-");
  const loader: { readonly loadOmowright: () => Promise<{ readonly omowright: LoginSdk }> } =
    await import(resolveBrowserTestLoader());
  installed = (await loader.loadOmowright()).omowright;
  executable = Bun.spawn(["/usr/bin/google-chrome", "--headless=new", "--no-sandbox", "--disable-gpu", "--no-first-run",
    "--disable-background-networking", "--disable-component-update", "--disable-default-apps", "--disable-sync",
    "--host-resolver-rules=MAP * ~NOTFOUND", "--remote-debugging-port=0", `--user-data-dir=${join(root, "profile")}`, "about:blank"],
  { stdout: "ignore", stderr: "pipe" });
  const stream = executable.stderr;
  if (typeof stream === "number" || !stream) throw new TypeError("Expected Chrome startup stream");
  const reader = stream.getReader(), decoder = new TextDecoder();
  endpoint = await new Promise<string>((resolve, reject) => {
    const timer = setTimeout(() => reject(new TypeError("Chrome startup deadline")), 15_000);
    const read = async (): Promise<void> => {
      let text = "";
      try {
        for (;;) {
          const chunk = await reader.read();
          if (chunk.done) throw new TypeError("Chrome exited before ready");
          text += decoder.decode(chunk.value, { stream: true });
          const found = /DevTools listening on (ws:\/\/[^\s]+)/.exec(text);
          if (found?.[1]) { clearTimeout(timer); resolve(`http://${new URL(found[1]).host}`); break; }
        }
      } catch (error) { clearTimeout(timer); reject(error); }
      finally { reader.releaseLock(); }
    };
    void read();
  });
});
afterAll(async () => { executable?.kill(); if (executable) await executable.exited; if (root) await removeTempDir(root); });
beforeEach(async () => {
  dir = await mkdtemp(join(root, "case-")); calls = []; scenario = "login";
  const path = join(dir, "operational.env");
  await writeFile(path, configText(), { mode: 0o600 });
  options = { config: browserLoginConfig(Object.fromEntries(configText().split("\n").map(line => line.split("="))), path),
    dataDir: dir, execute: true, cdpUrl: endpoint, loaderPath: "unused", timeoutMs: 5000 };
  const connections = new WeakMap<Awaited<ReturnType<LoginSdk["connect"]>>, Awaited<ReturnType<LoginSdk["connect"]>>>();
  sdk = {
    connect: async url => {
      calls.push("connect");
      const connection = await installed.connect(url);
      const wrapped = { cdp: { close: async () => { calls.push("disconnect"); await connection.cdp.close(); } } };
      connections.set(wrapped, connection);
      return wrapped;
    },
    createAgentTabs: connection => {
      // Keep the original connection identity: installed tab creation uses private fields.
      const original = connections.get(connection);
      if (!original) throw new TypeError("fixture connection");
      const tabs = installed.createAgentTabs(original);
      return {
        create: async url => {
          const owned = await tabs.create(url), page = owned.page, session = await page.resolveSessionId();
          const requests = new Map<string, string>();
          page.cdp.on("Fetch.requestPaused", (params, meta) => {
            if (meta.sessionId !== session || typeof params !== "object" || params === null || !("requestId" in params) ||
              typeof params.requestId !== "string" || !("request" in params) || typeof params.request !== "object" || params.request === null ||
              !("url" in params.request) || typeof params.request.url !== "string") return;
            requests.set(params.requestId, params.request.url);
          });
          const send: LoginPage["cdp"]["send"] = async (method, params, currentSession) => {
            if (method !== "Fetch.continueRequest" || typeof params["requestId"] !== "string") {
              return page.cdp.send(method, params, currentSession);
            }
            const requestId = params["requestId"], requested = requests.get(requestId);
            if (!requested) throw new TypeError("fixture request missing");
            const url = new URL(requested);
            const redirect = scenario === "origin" ? "https://example.invalid/" :
              scenario === "cold_form_redirect" && url.pathname === "/login" ? "https://example.invalid/" :
              !scenario.startsWith("cold") && !["healthy", "wrong_user", "wrong_id", "modules", "missing_viewer"].includes(scenario) &&
                url.pathname.startsWith("/@") ? "https://www.threads.com/login" : null;
            const mode = scenario.startsWith("cold") && url.pathname === "/login"
              ? scenario.startsWith("cold_form_") ? scenario.slice(10) : "login" : scenario;
            const response = url.origin === "https://www.threads.com" ? html(mode === "navigate" && url.pathname === "/" ? "healthy" : mode) : "<p>Unexpected destination</p>";
            return page.cdp.send("Fetch.fulfillRequest", redirect && (url.pathname !== "/login" || scenario === "cold_form_redirect") && url.origin === "https://www.threads.com"
              ? { requestId, responseCode: 302, responseHeaders: [{ name: "Location", value: redirect }] }
              : { requestId, responseCode: 200, responseHeaders: [{ name: "Content-Type", value: "text/html" }],
                body: Buffer.from(response).toString("base64") }, session);
          };
          const wrap = (locator: LoginLocator, name: string): LoginLocator => ({
            count: () => locator.count(), isVisible: () => locator.isVisible(),
            fill: async value => {
              calls.push(`fill:${name}`);
              if (scenario === "fill_error") throw new TypeError(value);
              await locator.fill(value);
              if (scenario === "replace_origin") await page.evaluate(() => { history.replaceState(null, "", "/reset_password"); }, null);
            },
            click: async () => { calls.push("submit"); await locator.click(); },
          });
          let released = false;
          const wrapped: LoginPage = {
            goto: async (url, opts) => {
              await page.goto(url, opts);
              calls.push(`landed:${await page.evaluate(() => location.pathname, null)}`);
            },
            evaluate: async <T, A>(fn: (input: A) => T, arg: A): Promise<Awaited<T>> => {
              const fact = await page.evaluate(fn, arg);
              if (scenario === "delayed" && Object.is(fn, inspectLoginPage) && calls.includes("submit") && !released &&
                typeof fact === "object" && fact !== null && "status" in fact && fact.status === "login") {
                released = true; calls.push("post_submit_login");
                // Release only after the real initial post-submit inspection returned login.
                await page.evaluate(viewer => {
                  Reflect.set(window, "require", () => ({ viewer }));
                  document.body.append(document.createElement("p"));
                }, { username: OWNER, id: WEB });
              }
              return fact;
            },
            resolveSessionId: () => page.resolveSessionId(),
            locator: selector => wrap(page.locator(selector), "password"),
            getByRole: (role, opts) => wrap(page.getByRole(role, opts), role),
            cdp: { send,
              on: (event, fn) => {
                calls.push(`subscribe:${event}`);
                return page.cdp.on(event, (params, metadata) => {
                  if (event === "Runtime.bindingCalled") calls.push("dom_binding");
                  fn(params, metadata);
                });
              } },
          };
          return { ...owned, page: wrapped };
        },
        close: async id => { calls.push("close_tab"); await tabs.close(id); },
        dispose: async opts => { expect(opts).toEqual({ closeOwned: false }); calls.push("dispose"); await tabs.dispose(opts); },
      };
    },
  };
});
afterEach(() => {
  if (calls.includes("connect")) {
    const connected = calls.filter(call => call === "connect").length;
    expect(calls.filter(call => call === "close_tab")).toHaveLength(connected);
    expect(calls.filter(call => call === "dispose")).toHaveLength(connected);
    expect(calls.filter(call => call === "disconnect")).toHaveLength(connected);
  }
});
test("a healthy persisted identity needs no provider access even when its credential file is missing", async () => {
  // Given: the expected fresh viewer and no secret file.
  scenario = "healthy"; await rm(options.config.envPath);
  // When: execution is explicitly requested.
  const result = await runBrowserLogin(options, sdk);
  // Then: no credential action or logout is needed.
  expect(result).toEqual({ status: "ready" }); expect(calls.some(call => call.startsWith("fill:") || call === "submit")).toBe(false);
});
test.each(["login", "navigate"])("the observed unique direct form %s submits once after event registration and proves fresh username plus web ID", async mode => {
  // Given: the actual SDK, intercepted first-party form and protected synthetic inputs.
  scenario = mode;
  // When: one normal login is executed.
  const result = await runBrowserLogin(options, sdk);
  // Then: exact normal controls, not the longer SSO button, complete the exchange.
  expect(result).toEqual({ status: "ready" });
  expect(calls.filter(call => call === "submit")).toHaveLength(1);
  expect(calls.indexOf("subscribe:Runtime.bindingCalled")).toBeLessThan(calls.indexOf("submit"));
  expect(await readFile(join(dir, `browser-login-${ACCOUNT}.json`), "utf8")).not.toContain("synthetic-");
});
test("a verified successful login permits a later expired session to recover with the same protected inputs", async () => {
  // Given: unchanged protected inputs and a confirmed previous login.
  scenario = "login";
  expect(await runBrowserLogin(options, sdk)).toEqual({ status: "ready" });
  // The next owned document is a new, definitely logged-out fixture session, not a replay of an unresolved submit.
  // When: a later normal expiration requires authentication again.
  const result = await runBrowserLogin(options, sdk);
  // Then: both independent, verified sessions can authenticate with the same revision.
  expect(result).toEqual({ status: "ready" });
  expect(calls.filter(call => call === "submit")).toHaveLength(2);
});
test("a delayed same-document viewer requires the actual DOM binding after the first submitted inspection sees login", async () => {
  // Given: a real SDK form whose submit leaves the document unchanged until the inspection gate.
  scenario = "delayed";
  // When: the gate releases a matching viewer after the first submitted read has returned login.
  const result = await runBrowserLogin(options, sdk);
  // Then: only the DOM binding can request the fresh read that proves ready.
  expect(calls).toContain("post_submit_login");
  expect(result).toEqual({ status: "ready" });
  expect(calls.indexOf("dom_binding")).toBeGreaterThan(calls.indexOf("post_submit_login"));
  expect(calls.filter(call => call === "submit")).toHaveLength(1);
});
test("a cold public profile without redirect reaches the supported login form through its affirmative authentication gate", async () => {
  // Given: the expected public profile stays on its route with visible first-party login-gated links, not a password form.
  scenario = "cold";
  // When: executing ensure observes the gate and navigates normally to the known login route.
  const result = await runBrowserLogin(options, sdk);
  // Then: the actual SDK completes one normal submit, never a social Follow click.
  expect(calls.filter(call => call.startsWith("landed:"))).toEqual([`landed:/@${OWNER}`, "landed:/login"]);
  expect(result).toEqual({ status: "ready" }); expect(calls.filter(call => call === "submit")).toHaveLength(1);
  expect(calls.indexOf("landed:/login")).toBeLessThan(calls.indexOf("fill:textbox"));
});
test.each([
  ["cold_hidden", { status: "unavailable", reason: "modules" }], ["cold_external", { status: "unavailable", reason: "modules" }],
  ["cold_single", { status: "unavailable", reason: "modules" }],
  ["cold_wrong_user", { status: "identity_mismatch" }], ["cold_wrong_id", { status: "identity_mismatch" }],
] as const)("an unproven or wrong-account public profile %s never navigates to login or accesses inputs", async (mode, expected) => {
  // Given: no input file and either insufficient visible gate evidence or a conflicting viewer.
  scenario = mode; options = { ...options, timeoutMs: 1 }; await rm(options.config.envPath);
  // When: ensure inspects the public profile.
  const result = await runBrowserLogin(options, sdk);
  // Then: only affirmative gates without conflicting identity may authorize navigation.
  expect(result).toEqual(expected); expect(calls.filter(call => call.startsWith("landed:"))).toEqual([`landed:/@${OWNER}`]);
  expect(calls.some(call => call.startsWith("fill:") || call === "submit")).toBe(false);
});
test.each([
  ["cold_form_wrong_user", { status: "identity_mismatch" }], ["cold_form_wrong_id", { status: "identity_mismatch" }],
  ["cold_form_missing_password", { status: "needs_input", reason: "unsupported_form" }],
  ["cold_form_duplicate_password", { status: "needs_input", reason: "unsupported_form" }],
  ["cold_form_modules", { status: "unavailable", reason: "modules" }], ["cold_form_redirect", { status: "unexpected_redirect" }],
] as const)("a cold profile must independently recheck %s after navigating to login", async (mode, expected) => {
  // Given: a genuine visible profile gate followed by a non-ready login destination and no input file.
  scenario = mode; options = { ...options, timeoutMs: 1 }; await rm(options.config.envPath);
  // When: normal navigation reaches the next document.
  const result = await runBrowserLogin(options, sdk);
  // Then: gate evidence never substitutes for fresh identity, origin or unique-form proof.
  expect(result).toEqual(expected); expect(calls.some(call => call.startsWith("fill:") || call === "submit")).toBe(false);
});
test("cold-profile status observes the login gate and form without reading credentials", async () => {
  // Given: the affirmative public gate but no credentials.
  scenario = "cold"; await rm(options.config.envPath);
  // When: observation-only status traverses the read-only route.
  const result = await runBrowserLogin({ ...options, execute: false }, sdk);
  // Then: it reports login required without reserving or submitting.
  expect(result).toEqual({ status: "login_required" }); expect(calls).not.toContain("submit");
  expect(await Bun.file(join(dir, `browser-login-${ACCOUNT}.json`)).exists()).toBe(false);
});
test.each([
  ["wrong_user", { status: "identity_mismatch" }], ["wrong_id", { status: "identity_mismatch" }],
  ["wrong_user_only", { status: "identity_mismatch" }], ["wrong_id_only", { status: "identity_mismatch" }],
  ["modules", { status: "unavailable", reason: "modules" }], ["missing_viewer", { status: "unavailable", reason: "modules" }],
  ["duplicate_password", { status: "needs_input", reason: "unsupported_form" }],
  ["missing_password", { status: "needs_input", reason: "unsupported_form" }], ["sso_only", { status: "needs_input", reason: "unsupported_form" }],
  ["origin", { status: "unexpected_redirect" }],
] as const)("non-ready %s never accesses credentials or submits", async (mode, expected) => {
  // Given: a non-ready real DOM and an absent credential file.
  scenario = mode; await rm(options.config.envPath);
  if (mode === "modules" || mode === "missing_viewer") options = { ...options, timeoutMs: 1 };
  // When: ensure inspects it.
  const result = await runBrowserLogin(options, sdk);
  // Then: no inferred logout or credential action.
  expect(result).toEqual(expected); expect(calls.some(call => call.startsWith("fill:") || call === "submit")).toBe(false);
});
test.each([
  ["reject", { status: "rejected" }], ["challenge", { status: "needs_input", reason: "challenge" }],
  ["redirect_after", { status: "unexpected_redirect" }], ["uncertain", { status: "uncertain" }],
  ["wrong_after", { status: "identity_mismatch" }], ["fill_error", { status: "uncertain" }],
] as const)("a %s attempt is redacted and never replayed by a fresh controller", async (mode, expected) => {
  // Given: a submitted or secret-filled attempt with a non-ready outcome.
  scenario = mode;
  if (mode === "uncertain") options = { ...options, timeoutMs: 1 };
  // When: a fresh controller encounters the same input revision.
  const first = await runBrowserLogin(options, sdk), submits = calls.filter(call => call === "submit").length;
  const second = await runBrowserLogin(options, sdk);
  // Then: the persisted reservation prevents replay; result and journal contain no credential values.
  expect(first).toEqual(expected); expect(second).toEqual({ status: "needs_input", reason: "input_revision" });
  expect(calls.filter(call => call === "submit")).toHaveLength(submits);
  expect(JSON.stringify([first, second])).not.toContain("synthetic-");
});
test.each(["missing", "unsafe", "symlink", "credentials"] as const)("a %s credential file stops before filling", async mode => {
  // Given: an unsafe or incomplete operational source.
  if (mode === "missing") await rm(options.config.envPath);
  if (mode === "unsafe") await chmod(options.config.envPath, 0o644);
  if (mode === "symlink") { await rm(options.config.envPath); await writeFile(join(dir, "other"), configText()); await symlink(join(dir, "other"), options.config.envPath); }
  if (mode === "credentials") await writeFile(options.config.envPath, configText().replace(/^SNS_EUNJI_LOGIN_PASSWORD=.*$/m, ""));
  // When: the confirmed form requests inputs lazily.
  const result = await runBrowserLogin(options, sdk);
  // Then: a typed handoff contains no provider text.
  expect(result).toEqual({ status: "needs_input", reason: mode === "credentials" ? "credentials" : "secret_file" });
  expect(calls.some(call => call.startsWith("fill:") || call === "submit")).toBe(false);
});
test("status observes the confirmed login without reading credentials", async () => {
  // Given: a login form and no file.
  await rm(options.config.envPath);
  // When: execution is absent.
  const result = await runBrowserLogin({ ...options, execute: false }, sdk);
  // Then: no credential attempt is reserved.
  expect(result).toEqual({ status: "login_required" }); expect(await Bun.file(join(dir, `browser-login-${ACCOUNT}.json`)).exists()).toBe(false);
});
test("account-lock contention stops before transport without reclaiming ownership", async () => {
  // Given: another live store owns the same account lock.
  const store = createReciprocityStore(dir, ACCOUNT); expect(await store.lock()).toBe(true);
  try {
    // When: ensure tries to authenticate.
    const result = await runBrowserLogin(options, sdk);
    // Then: no browser is constructed.
    expect(result).toEqual({ status: "busy" }); expect(calls).toEqual([]);
  } finally { await store.unlock(); }
});
test("a route replaced after username fill prevents password fill and submit", async () => {
  // Given: hydration replaces the supported route after the first fill.
  scenario = "replace_origin";
  // When: the next secret operation is about to run.
  const result = await runBrowserLogin(options, sdk);
  // Then: the new route stops the transaction.
  expect(result).toEqual({ status: "unexpected_redirect" }); expect(calls).not.toContain("fill:password"); expect(calls).not.toContain("submit");
});
test("only an explicit newer operator input revision rearms a rejected attempt", async () => {
  // Given: a real rejected attempt retained by the durable guard.
  scenario = "reject"; await runBrowserLogin(options, sdk);
  await writeFile(options.config.envPath, configText(2));
  scenario = "login";
  // When: the operator advances the nonsecret revision.
  const result = await runBrowserLogin({ ...options, config: { ...options.config, revision: 2 } }, sdk);
  // Then: one new attempt is allowed, not an automatic replay of revision one.
  expect(result).toEqual({ status: "ready" }); expect(calls.filter(call => call === "submit")).toHaveLength(2);
});
test("fresh matching identity reconciles a prior uncertain attempt without reading secrets", async () => {
  // Given: an uncertain attempt and later healthy persisted session.
  scenario = "uncertain"; await runBrowserLogin({ ...options, timeoutMs: 1 }, sdk);
  scenario = "healthy"; await rm(options.config.envPath);
  // When: a new controller inspects the fresh session.
  const result = await runBrowserLogin(options, sdk);
  // Then: the matching identity is enough; no second submit occurs.
  expect(result).toEqual({ status: "ready" }); expect(calls.filter(call => call === "submit")).toHaveLength(1);
});
test.each([true, false])("healthy observation execute=%s reconciles uncertainty only with execution intent before a later expiry", async execute => {
  // Given: a consumed uncertain revision followed by a fresh matching viewer.
  scenario = "uncertain"; await runBrowserLogin({ ...options, timeoutMs: 1 }, sdk);
  const path = join(dir, `browser-login-${ACCOUNT}.json`), before = await readFile(path, "utf8");
  scenario = "healthy";
  expect(await runBrowserLogin({ ...options, execute }, sdk)).toEqual({ status: "ready" });
  if (!execute) expect(await readFile(path, "utf8")).toBe(before);
  scenario = "login";
  // When: the session later expires using the unchanged inputs.
  const result = await runBrowserLogin(options, sdk);
  // Then: executing reconciliation rearms normal recovery; observation-only status never does.
  expect(result).toEqual(execute ? { status: "ready" } : { status: "needs_input", reason: "input_revision" });
  expect(calls.filter(call => call === "submit")).toHaveLength(execute ? 2 : 1);
});
test("invalid trusted web binding stops before transport", async () => {
  // Given: a malformed numeric web binding, not an app fallback.
  // When: the boundary receives invalid configuration.
  const result = await runBrowserLogin({ ...options, config: { ...options.config, webId: "" } }, sdk);
  // Then: no SDK connection occurs.
  expect(result).toEqual({ status: "unavailable", reason: "configuration" }); expect(calls).toEqual([]);
});
test("generic transport errors are unavailable and never echo provider input", async () => {
  // Given: a transport rejecting with arbitrary text.
  const broken: LoginSdk = { ...sdk, connect: async () => { throw new TypeError("synthetic-password"); } };
  // When: the boundary handles that rejection.
  const result = await runBrowserLogin(options, broken);
  // Then: unavailable is not proof of logout.
  expect(result).toEqual({ status: "unavailable", reason: "browser" }); expect(JSON.stringify(result)).not.toContain("synthetic-password");
});
