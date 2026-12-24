import { expect, onTestFinished, test } from "bun:test";
import { copyFile, mkdir, writeFile } from "node:fs/promises";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { runInNewContext } from "node:vm";
import { createThreadsNativeApi } from "../../../src/engagement/native-api";
import { EXCHANGE, ExchangeDeadline, inExchange } from "../../../src/engagement/exchange-budget";
import type { Page, Sdk } from "../../../src/engagement/browser";
import { createReciprocityStore } from "../../../src/engagement/reciprocity-journal";
import { executeFollowReturn } from "../../../src/engagement/reciprocity-browser";
import { likeIncomingComment, replyToIncomingComment } from "../../../src/engagement/reciprocity-responses";
import { setRuntime } from "../shared/fixture-loader";
import { account, connection, harness, keyed, media, now, user, requestRoutes, type NativeRoutingSdk } from "./read-fixture";
import { pageFixture, sharedStopFixture } from "./mutation-fixture";
import { createTempDir, removeTempDir } from "../shared/temp-dir";

const options = { expectedUsername: account.username, expectedBrowserId: account.webId,
  cdpUrl: "http://127.0.0.1:9222", loaderPath: new URL("../shared/fixture-loader.ts", import.meta.url).pathname,
  now: () => now };
async function open(h: ReturnType<typeof harness>, hooks: {
  readonly beforeEvaluate?: (name: string) => Promise<void>;
  readonly beforeGoto?: Page["goto"];
  readonly afterGoto?: Page["goto"];
  readonly closeFails?: boolean;
  readonly beforeClose?: () => Promise<void>;
  readonly onRateLimit?: (at: number) => Promise<void>;
  readonly nativeMutation?: boolean;
  readonly nativeEvaluate?: Page["evaluate"];
  readonly enforceCommandBudget?: boolean;
  readonly loaderPath?: string;
} = {}) {
  const resources: string[] = [];
  let commandTimeoutMs = 30_000;
  const forbidden = () => { throw new TypeError("Forbidden UI or network control"); };
  const page: Page = {
    goto: async (url, settings) => {
      await hooks.beforeGoto?.(url, settings);
      resources.push(url);
      await h.context.navigate(new URL(url).pathname);
      await hooks.afterGoto?.(url, settings);
    },
    evaluate: async (fn, arg) => {
      await hooks.beforeEvaluate?.(fn.name);
      if (hooks.nativeEvaluate && (fn.name === "executeNativeMutation" || fn.name === "executeNativeReply"))
        return hooks.nativeEvaluate(fn, arg);
      const result = hooks.nativeMutation && fn.name === "executeNativeMutation" ? await fn(arg) : await h.context.page.evaluate(fn, arg);
      if (hooks.enforceCommandBudget && (h.lifecycle.at(-1)?.at ?? 0) > commandTimeoutMs) {
        throw new Error("CDP command timeout");
      }
      return result;
    },
    locator: forbidden, resolveSessionId: forbidden, cdp: { send: forbidden },
  };
  const sdk: Sdk & NativeRoutingSdk = {
    createRoutes: requestRoutes().createRoutes,
    connect: async (_url, settings) => {
      commandTimeoutMs = settings?.client?.commandTimeoutMs ?? 30_000;
      return { cdp: { close: async () => { resources.push("connection.close"); } } };
    },
    createAgentTabs: () => ({
      create: async () => {
        resources.push("create");
        return { targetId: "owned-only", page };
      },
      close: async id => { resources.push(`close:${id}`); await hooks.beforeClose?.(); if (hooks.closeFails) throw new TypeError("close failed"); },
      dispose: async value => { expect(value).toEqual({ closeOwned: false }); resources.push("dispose"); },
    }),
    createNetworkSnoop: forbidden,
  };
  setRuntime(sdk);
  onTestFinished(() => setRuntime(null));
  const browser = await createThreadsNativeApi({ ...options,
    ...(hooks.loaderPath === undefined ? {} : { loaderPath: hooks.loaderPath }),
    ...(hooks.onRateLimit === undefined ? {} : { onRateLimit: hooks.onRateLimit }) });
  onTestFinished(() => browser.close());
  return { browser, resources };
}

test("native transport waits for a valid document and hydration result beyond its old command budget", async () => {
  const layout = await createTempDir("native-packaged-loader-");
  onTestFinished(() => removeTempDir(layout));
  await mkdir(join(layout, "scripts"), { recursive: true });
  await mkdir(join(layout, "runtime", "omowright"), { recursive: true });
  await copyFile(new URL("../../../docker/browser-worker-loader.mjs", import.meta.url), join(layout, "scripts", "omowright.mjs"));
  await writeFile(join(layout, "scripts", "browser-engine-guard.mjs"), "export const guardOmowright = runtime => runtime;\n");
  const fixtureUrl = new URL("../shared/fixture-loader.ts", import.meta.url).href;
  await writeFile(join(layout, "runtime", "omowright", "index.js"),
    `import { loadOmowright } from ${JSON.stringify(fixtureUrl)};\n` +
    "const { omowright } = await loadOmowright();\n" +
    "export const connect = (...args) => omowright.connect(...args);\n" +
    "export const createAgentTabs = connection => omowright.createAgentTabs(connection);\n" +
    "export const createRoutes = page => omowright.createRoutes(page);\n");
  const h = harness({ late: true, readiness: {
    event: "timeline", scripts: [], steps: [
      { at: 29_000, event: "readystatechange" },
      { at: 36_000, event: "mutation", arrive: true },
    ],
  } });
  const { browser, resources } = await open(h, {
    enforceCommandBudget: true, loaderPath: join(layout, "scripts", "omowright.mjs"),
  });
  expect(await browser.identity()).toEqual({ status: "ok", value: account.username });
  expect(h.lifecycle.filter(event => event.event === "settled")).toEqual([
    { event: "settled", at: 36_000, readyState: "interactive" },
  ]);
  expect(h.navigations).toEqual(["/@owner"]);
  expect(h.executions).toEqual([]);
  await browser.close();
  expect(resources.slice(-3)).toEqual(["close:owned-only", "dispose", "connection.close"]);
});

test.each(["evaluate", "navigate", "identity", "instance", "target", "provider"] as const)(
  "%s follow readback preserves its unknown reservation and stops only shared failures", async failure => {
    const dir = await createTempDir("native-shared-stop-");
    onTestFinished(() => removeTempDir(dir));
    const store = createReciprocityStore(dir, "7001"), f = sharedStopFixture("follow", failure);
    const { browser } = await open(f.h, f.hooks);
    expect(await executeFollowReturn({ id: "200", username: "actor", observedAt: now - 1000 },
      { browser, store, now: () => now })).toMatchObject({ status: "recorded", followReturn: { status: "uncertain" } });
    const pending = await Bun.file(join(dir, "reciprocity-7001.json")).text();
    f.recover();
    const next = await browser.followBack({ id: "300", username: "second" });
    expect(await Bun.file(join(dir, "reciprocity-7001.json")).text()).toBe(pending);
    expect(await browser.followBack({ id: "200", username: "actor" })).toEqual({ status: "uncertain" });
    expect(f.mutation.counts.subscribeCount).toBe(failure === "target" ? 2 : 1);
    expect(next).toMatchObject(failure === "target" ? { status: "done" } :
      { status: "blocked", reason: failure === "identity" ? "identity_mismatch" : failure === "provider" ? "rate_limit" :
        failure === "instance" ? "missing_data" : "browser_error" });
    expect((await createReciprocityStore(dir, "7001").read()).followReturns)
      .toMatchObject([{ status: "uncertain", targetId: "200", action: "uncertain" }]);
  },
);

test("a stalled navigation times out without another CDP read; owned teardown still runs", async () => {
  const h = harness(), { browser, resources } = await open(h, { beforeGoto: () => new Promise(() => {}) });
  // The stalled navigation is bounded by a real 50 ms deadline; elapsed wall-clock time is the behaviour under test.
  await expect(inExchange(Date.now, Date.now() + 50, () => browser.identity())).rejects.toBeInstanceOf(ExchangeDeadline);
  expect(h.navigations).toEqual([]);
  await browser.close();
  expect(resources.slice(-3)).toEqual(["close:owned-only", "dispose", "connection.close"]);
});

test("a stalled owned-target close cannot consume the rest of the lock hold or skip connection disposal", async () => {
  const { browser, resources } = await open(harness(), { beforeClose: () => new Promise(() => {}) });
  // Real deadline: the stalled close must be cut off by elapsed wall-clock time.
  const failure = await inExchange(Date.now, Date.now() + EXCHANGE.read, () => browser.close()).catch(error => error);
  expect(failure).toBeInstanceOf(Error);
  expect(failure.message).toBe("native_cleanup_timeout");
  expect(resources.slice(-3)).toEqual(["close:owned-only", "dispose", "connection.close"]);
});

test("an exchange readback out of time preserves the exact follow intent and sends only one mutation", async () => {
  const dir = await createTempDir("exchange-readback-");
  onTestFinished(() => removeTempDir(dir));
  let clock = now;
  const store = createReciprocityStore(dir, "7001"), f = sharedStopFixture("follow", "evaluate");
  const { browser } = await open(f.h, { ...f.hooks, beforeEvaluate: async () => {},
    nativeEvaluate: async (fn, arg) => {
      const receipt = await f.hooks.nativeEvaluate(fn, arg);
      clock += EXCHANGE.effect + 1;
      return receipt;
    } });
  await inExchange(() => clock, now + EXCHANGE.hold - EXCHANGE.release, async () => {
    const target = { id: "200", username: "actor", observedAt: now - 1000 };
    const ports = { browser, store, now: () => clock };
    expect(await executeFollowReturn(target, ports)).toMatchObject({ status: "recorded", followReturn: { status: "uncertain" } });
    const pending = await Bun.file(join(dir, "reciprocity-7001.json")).text();
    expect(await executeFollowReturn(target, ports)).toMatchObject({ status: "unresolved" });
    expect(await Bun.file(join(dir, "reciprocity-7001.json")).text()).toBe(pending);
    expect(f.mutation.counts.subscribeCount).toBe(1);
  });
});

test.each(["like", "repost", "reply"] as const)(
  "%s accepted dispatch followed by a thrown readback stops independent follow dispatch", async action => {
    const f = sharedStopFixture(action, "evaluate"), { browser } = await open(f.h, f.hooks);
    const candidate = { id: f.root.fbid, username: "actor", text: "hello",
      permalink: `https://www.threads.com/@actor/post/${f.root.code}` };
    const invoke = () => action === "reply" ? browser.reply(candidate, "thanks") : browser[action](candidate);
    expect(await invoke()).toEqual({ status: "uncertain" });
    const next = await browser.followBack({ id: "300", username: "second" });
    expect(await invoke()).toEqual({ status: "uncertain" });
    expect(f.mutation.counts.subscribeCount).toBe(action === "reply" ? 0 : 1);
    expect(f.mutation.counts.postCount).toBe(action === "reply" ? 1 : 0);
    expect(next).toMatchObject({ status: "blocked", reason: "browser_error", detail: "native_api_operation_failed" });
  },
);

test("serialized native factory keeps unknown reply6001 while same-actor comment6002 receives its own like and reply", async () => {
  const dir = await createTempDir("native-comment-continuity-");
  onTestFinished(() => removeTempDir(dir));
  const store = createReciprocityStore(dir, "7001");
  const parent = media("64", user("100", "owner")), old = media("65", user(), 1), fresh = media("66", user(), 1);
  parent.fbid = "6000"; old.fbid = "6001"; fresh.fbid = "6002";
  const receipt = media("67", user("100", "owner"), 2);
  receipt.fbid = "7002"; receipt.caption = { text: "great point" }; receipt.taken_at = now / 1000;
  receipt.text_post_app_info.reply_to_author = { username: "actor" };
  const link = (post: ReturnType<typeof media>) => `https://www.threads.com/@${post.user.username}/post/${post.code}`;
  const h = harness({ byPath: {
    [new URL(link(parent)).pathname]: [parent],
    [new URL(link(old)).pathname]: [old, keyed(old, [parent], [parent.pk])],
    [new URL(link(fresh)).pathname]: [fresh, keyed(fresh, [parent], [parent.pk])],
    [new URL(link(receipt)).pathname]: [receipt, keyed(receipt, [fresh, parent], [fresh.pk, parent.pk], 2)],
  }, payloads: { BarcelonaPostPageDirectRepliesRefetchQuery: [old, fresh].map(post => ({
    data: { media: { id: post.id, pk: post.pk, text_post_app_info: { direct_replies: connection([]) } } },
  })) } });
  const mutation = pageFixture();
  mutation.modules.BarcelonaSharedData = { viewer: { id: "100", username: "owner" } };
  mutation.sequence(observer => {
    fresh.has_liked = true;
    observer.next({ data: { record: { media: { id: fresh.id, has_liked: true } } } });
    observer.complete();
  });
  mutation.configure(() => {
    const target = JSON.parse(String(mutation.form?.text_post_app_info)).reply_id;
    expect([old.pk, fresh.pk]).toContain(target);
    return target === old.pk ? { status: 200, json: { status: "ok" } } : {
      status: 200, json: { status: "ok", media: { pk: receipt.pk, code: receipt.code, permalink: link(receipt) } },
    };
  });
  const nativeEvaluate: Page["evaluate"] = async (fn, arg) => runInNewContext(`(${fn.toString()})`, {
    window: { require(name: string) {
      if (!(name in mutation.modules)) throw new Error("Unapproved native module");
      return mutation.modules[name];
    } },
    location: { origin: "https://www.threads.com", pathname: (arg as { path: string }).path },
    document: { querySelectorAll() { throw new Error("Unexpected UI access"); } },
    URL, setTimeout, clearTimeout,
  })(arg);
  const { browser } = await open(h, { nativeEvaluate });
  const read = async (post: ReturnType<typeof media>) => {
    const found = await browser.incomingComment({ commenter: "actor", replyPath: new URL(link(post)).pathname, cardAt: now - 1 });
    if (found.status !== "ok") throw new Error(found.detail);
    return found.value;
  };
  const priorComment = await read(old), nextComment = await read(fresh);
  const settings = { owner: "owner", execute: true }, ports = { store, now: () => now,
    reply: (comment: typeof priorComment, text: string) => browser.replyToComment(comment, text) };
  expect(await replyToIncomingComment(priorComment, "thanks", settings, ports))
    .toMatchObject({ status: "reply_recorded", acknowledgement: { status: "uncertain", proof: { replyId: "6001", commenterWebId: "200" } } });
  const pending = (await store.read()).acknowledgements?.[0];
  expect(await likeIncomingComment(nextComment, settings, { store, now: () => now, browser }))
    .toMatchObject({ status: "comment_like_recorded", like: { status: "succeeded", proof: { replyId: "6002" } } });
  expect(await replyToIncomingComment(nextComment, "great point", settings, ports))
    .toMatchObject({ status: "reply_recorded", acknowledgement: { status: "succeeded", proof: { replyId: "6002" } } });
  expect((await store.read()).acknowledgements?.[0]).toEqual(pending);
  expect(await replyToIncomingComment(priorComment, "thanks", settings, ports))
    .toMatchObject({ status: "unresolved", entry: pending });
  expect(await browser.replyToComment(priorComment, "thanks")).toEqual({ status: "uncertain" });
  expect(await browser.followBack({ id: "200", username: "actor" }))
    .toMatchObject({ status: "blocked", reason: "missing_data", detail: "native_pending_actor" });
  expect(mutation.counts).toMatchObject({ postCount: 2, subscribeCount: 1 });
  const restarted = (await open(h, { nativeEvaluate })).browser;
  expect(await likeIncomingComment(nextComment, settings, { store: createReciprocityStore(dir, "7001"), now: () => now, browser: restarted }))
    .toMatchObject({ status: "comment_like_duplicate" });
  expect(await replyToIncomingComment(nextComment, "great point", settings, {
    ...ports, store: createReciprocityStore(dir, "7001"), reply: (comment, text) => restarted.replyToComment(comment, text),
  })).toMatchObject({ status: "reply_duplicate" });
  expect(mutation.counts).toMatchObject({ postCount: 2, subscribeCount: 1 });
});

test("factory exposes native reads and all followers without controls or a second transport", async () => {
  const h = harness({ payloads: { BarcelonaFriendshipsFollowersTabQuery: [
    { data: { user: { id: "100", followers: connection([user()], true, "next") } } },
    { data: { user: { id: "100", followers: connection([user("300", "second")]) } } },
  ] } });
  const { browser, resources } = await open(h);
  expect(await browser.identity()).toEqual({ status: "ok", value: "owner" });
  expect(await browser.followers(20)).toMatchObject({ status: "ok", value: {
    complete: true, pages: 2, members: [{ id: "200", username: "actor" }, { id: "300", username: "second" }],
  } });
  await browser.close();
  expect(resources.slice(-3)).toEqual(["close:owned-only", "dispose", "connection.close"]);
  expect(await browser.identity()).toMatchObject({ status: "blocked", reason: "closed" });
});

test("factory waits for the selected canonical document commitment before native evaluation", async () => {
  const post = media("64", user("100", "owner")), path = `/@owner/post/${post.code}`;
  const h = harness({ byPath: { [path]: [post] } }), events: string[] = [];
  const boundary = Promise.withResolvers<void>(), commit = Promise.withResolvers<void>();
  let selected = false, committed = false;
  const { browser, resources } = await open(h, {
    beforeGoto: async url => {
      if (new URL(url).pathname !== path) return;
      selected = true;
      events.push("selected:navigate");
      boundary.resolve();
      await commit.promise;
    },
    beforeEvaluate: async () => {
      if (!selected) return;
      events.push(committed ? "selected:evaluate-after-commit" : "selected:evaluate-before-commit");
      boundary.resolve();
    },
  });
  // A ready prior document must not supply readiness for the next canonical read.
  expect(await browser.identity()).toEqual({ status: "ok", value: "owner" });
  const reading = browser.ownedPost(`https://www.threads.com${path}`);
  await boundary.promise;
  const beforeCommit = [...events];
  committed = true;
  commit.resolve();
  const found = await reading;
  expect(beforeCommit).toEqual(["selected:navigate"]);
  expect(found).toMatchObject({ status: "ok", value: {
    id: post.fbid, mediaId: post.pk, authorId: "100", username: "owner",
    permalink: `https://www.threads.com${path}`, text: "hello", isReply: false,
  } });
  expect(events).toEqual(["selected:navigate", "selected:evaluate-after-commit"]);
  expect(h.navigations).toEqual(["/@owner", path]);
  await browser.close();
  expect(resources.slice(-3)).toEqual(["close:owned-only", "dispose", "connection.close"]);
});

test.each([false, true])("factory reads the exact document when load cannot complete (late viewer=%s)", async late => {
  const post = media("64", user("100", "owner")), path = `/@owner/post/${post.code}`;
  const h = harness({ byPath: { [path]: [post] }, lateOnNavigation: late });
  const { browser, resources } = await open(h, {
    afterGoto: async (url, settings) => {
      if (new URL(url).pathname === path && settings?.waitUntil !== "commit")
        throw new Error('Timed out waiting for "load" after goto');
    },
  });
  // The previous ready document cannot supply the selected post's viewer or data.
  expect(await browser.identity()).toEqual({ status: "ok", value: "owner" });
  expect(await browser.ownedPost(`https://www.threads.com${path}`)).toMatchObject({
    status: "ok", value: { id: post.fbid, mediaId: post.pk, authorId: "100", username: "owner",
      permalink: `https://www.threads.com${path}`, text: "hello", isReply: false },
  });
  expect(h.navigations).toEqual(["/@owner", path]);
  expect(h.counters.observers).toBe(late ? 2 : 0);
  expect(h.executions).toEqual([]);
  await browser.close();
  expect(resources.slice(-3)).toEqual(["close:owned-only", "dispose", "connection.close"]);
});

test("selected document navigation failure poisons the factory before native evaluation", async () => {
  let navigations = 0, evaluations = 0;
  const { browser, resources } = await open(harness(), {
    beforeGoto: async () => { navigations++; throw new TypeError("selected document load failed"); },
    beforeEvaluate: async () => { evaluations++; },
  });
  const found = await browser.identity();
  expect(found).toEqual({ status: "blocked", reason: "browser_error", detail: "native_api_operation_failed" });
  if (found.status !== "blocked") throw new TypeError("Expected load failure");
  expect(await browser.followers(1)).toEqual(found);
  expect(navigations).toBe(1);
  expect(evaluations).toBe(0);
  await browser.close();
  expect(resources.slice(-3)).toEqual(["close:owned-only", "dispose", "connection.close"]);
});

test("factory rejects overlapping operations and close while its owned page is busy", async () => {
  let release: () => void = () => { throw new TypeError("not started"); };
  let started: () => void = () => { throw new TypeError("not listening"); };
  const entered = new Promise<void>(resolve => { started = resolve; });
  const gate = new Promise<void>(resolve => { release = resolve; });
  const { browser } = await open(harness(), { beforeGoto: async () => { started(); await gate; } });
  const first = browser.identity();
  await entered;
  expect(await browser.identity()).toMatchObject({ status: "blocked", detail: "concurrent_operation" });
  await expect(browser.close()).rejects.toThrow("Cannot close");
  release();
  expect(await first).toEqual({ status: "ok", value: "owner" });
});

test.each([undefined, 60])("provider wait %s stops the instance and preserves only supplied deadlines", async seconds => {
  const writes: number[] = [];
  const h = harness({ payloads: { BarcelonaFriendshipsFollowersTabQuery: [{
    errors: [{ code: 1675004, ...(seconds === undefined ? {} : { retry_after: seconds }) }],
  }] } });
  const { browser } = await open(h, { onRateLimit: async at => { writes.push(at); } });
  expect(await browser.followers(2)).toMatchObject({ status: "blocked", reason: "rate_limit" });
  expect(await browser.identity()).toMatchObject({ status: "blocked", reason: "rate_limit",
    ...(seconds === undefined ? {} : { retryAt: now + seconds * 1000 }) });
  expect(writes).toEqual(seconds === undefined ? [] : [now + seconds * 1000]);
  expect(h.executions).toHaveLength(1);
});

test("wrong numeric viewer and missing native capability fail truthfully", async () => {
  const wrong = await open(harness({ viewer: { id: "999", username: "owner" } }));
  expect(await wrong.browser.identity()).toMatchObject({ status: "blocked", reason: "identity_mismatch" });
  const missing = await open(harness({ missing: ["BarcelonaFriendshipsFollowersTabQuery"] }));
  expect(await missing.browser.followers(1)).toMatchObject({ status: "blocked", detail: "native_read_module_unavailable" });
});

test.each([false, true])("controller saves intent before native invocation; failed save=%s invokes nothing", async failed => {
  const dir = await createTempDir("native-factory-");
  onTestFinished(() => removeTempDir(dir));
  const store = createReciprocityStore(dir, "7001");
  const h = harness({ payloads: { BarcelonaProfilePageDirectQuery: [
    { data: { user: user() } }, { data: { user: user() } },
    { data: { user: { ...user("300", "second"), friendship_status: {
      followed_by: true, following: true, outgoing_request: false,
    } } } },
  ] } });
  const mutation = pageFixture();
  mutation.modules.BarcelonaSharedData = { viewer: { id: "100", username: "owner" } };
  mutation.location.pathname = "/@actor";
  mutation.sequence(observer => {
    expect(JSON.parse(readFileSync(join(dir, "reciprocity-7001.json"), "utf8"))).toMatchObject({
      followReturns: [{ status: "intent", targetId: "200" }],
    });
    observer.error({ code: 1 });
  });
  let invocations = 0;
  const { browser } = await open(h, { nativeMutation: true, beforeEvaluate: async name => {
    if (name !== "executeNativeMutation") return;
    invocations++;
    expect((await store.read()).followReturns).toMatchObject([{ status: "intent", targetId: "200" }]);
  } });
  const actualStore = failed ? { ...store, save: async () => { throw new TypeError("durable save failed"); } } : store;
  const result = executeFollowReturn({ id: "200", username: "actor", observedAt: now - 1000 },
    { browser, store: actualStore, now: () => now });
  if (failed) await expect(result).rejects.toThrow("durable save failed");
  else {
    expect(await result).toMatchObject({ status: "recorded", followReturn: { status: "uncertain" } });
    expect(await browser.followBack({ id: "200", username: "actor" })).toEqual({ status: "uncertain" });
    expect(await browser.followBack({ id: "200", username: "renamed" })).toEqual({ status: "uncertain" });
    expect(await browser.followBack({ id: "300", username: "second" })).toEqual({ status: "already" });
    expect((await store.read()).followReturns).toMatchObject([{ status: "uncertain", targetId: "200" }]);
  }
  expect(invocations).toBe(failed ? 0 : 1);
  expect(mutation.counts.subscribeCount).toBe(failed ? 0 : 1);
});

test("tab creation failure disposes its SDK connection", async () => {
  const resources: string[] = [];
  setRuntime({
    connect: async () => ({ cdp: { close: async () => { resources.push("connection"); } } }),
    createAgentTabs: () => ({ create: async () => { throw new TypeError("create"); },
      close: async () => { throw new TypeError("not owned"); }, dispose: async () => { resources.push("dispose"); } }),
    createNetworkSnoop: () => { throw new TypeError("forbidden"); },
  });
  onTestFinished(() => setRuntime(null));
  await expect(createThreadsNativeApi(options)).rejects.toThrow("create");
  expect(resources).toEqual(["dispose", "connection"]);
});

test("owned tab close failure still disposes its SDK and connection", async () => {
  const { browser, resources } = await open(harness(), { closeFails: true });
  await expect(browser.close()).rejects.toThrow("close failed");
  expect(resources.slice(-3)).toEqual(["close:owned-only", "dispose", "connection.close"]);
});
