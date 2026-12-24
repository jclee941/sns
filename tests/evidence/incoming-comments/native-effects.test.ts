import { afterEach, beforeEach, expect, setSystemTime, test } from "bun:test";
import type { Page, Sdk } from "../../../src/engagement/browser";
import { createNativeIncomingPort } from "../../../src/engagement/browser-incoming";
import { probeNativeIncoming } from "../../../src/engagement/browser-incoming-dom";
import { runIncomingComments } from "../../../src/engagement/incoming-comments";
import { createDiscoveryStore } from "../../../src/engagement/incoming-discovery";
import { createReciprocityStore } from "../../../src/engagement/reciprocity-journal";
import { wireFixture, NOW, OWNER } from "../web-api/fixture";

beforeEach(() => { setSystemTime(NOW); });
afterEach(() => { setSystemTime(); });

test.each([false, true])("webhook native likes reserve exactly once and preserve unknown readback: unknown=%s", async unknown => {
  const fixture = await wireFixture(), target = fixture.comment(), effects: string[] = [];
  const childPath = new URL(target.evidence.replyPermalink).pathname;
  const parentPath = new URL(target.evidence.parentPermalink).pathname;
  const child = { id: target.evidence.replyId, mediaId: "1003", providerId: "1003_20002", userId: "20002",
    username: target.evidence.commenter, permalink: target.evidence.replyPermalink, text: target.body,
    publishedAt: target.evidence.repliedAt, isReply: true, replyTo: OWNER.username, level: 1, replyable: false, liked: false };
  const parent = { id: target.evidence.parentId, mediaId: "1002", providerId: `1002_${OWNER.webId}`, userId: OWNER.webId,
    username: OWNER.username, permalink: target.evidence.parentPermalink, text: "Owner post",
    publishedAt: target.evidence.repliedAt - 1000, isReply: false, replyTo: null, level: 0, replyable: true, liked: false };
  let navigations = 0;
  const locator = { first() { return this; }, async waitFor() {}, async fill() {} };
  const page: Page = {
    goto: async () => { navigations++; }, locator: () => locator, resolveSessionId: async () => "owned",
    cdp: { send: async (_method, params) => {
      if (params.type === "mouseReleased") effects.push("like");
      return {};
    } },
    evaluate: async (fn, arg) => {
      let result: unknown;
      if (fn.name === "probeNativeIncoming") {
        const input = arg as Parameters<typeof probeNativeIncoming>[0];
        if (unknown && effects.length > 0) result = { status: "blocked", reason: "missing_data", detail: "unknown_readback" };
        else if (input.mode === "identity") result = { status: "ok", value: { username: OWNER.username, post: null, parent: null, page: null } };
        else if (input.path === childPath) result = { status: "ok", value: {
          username: OWNER.username, post: { ...child, liked: effects.length > 0 }, parent, page: null,
        } };
        else if (input.path === parentPath) result = { status: "ok", value: { username: OWNER.username, post: parent, parent: null, page: null } };
        else throw new Error("Unexpected native path");
      } else if (fn.name === "locateRepostControl") result = { x: 10, y: 10 };
      else if (fn.name === "completeRepostInput") result = true;
      else throw new Error(`Unexpected page read: ${fn.name}`);
      return result as Awaited<ReturnType<typeof fn>>;
    },
  };
  const sdk: Sdk = {
    connect: async () => { throw new Error("The native port must reuse the owned page"); },
    createAgentTabs: () => { throw new Error("The native port must not create another tab"); },
    createNetworkSnoop: () => ({ waitFor: async () => ({
      method: "POST", url: "https://www.threads.com/api/graphql", requestHeaders: {}, status: 200, failed: false,
    }), pop: () => [], dispose: () => {} }),
  };
  const native = createNativeIncomingPort({ page, sdk, owner: OWNER.username, browserId: OWNER.webId,
    navigate: async url => { await page.goto(url); }, run: work => work(), uncertain: new Set(), now: () => NOW });
  const store = createReciprocityStore(fixture.dir, "70007");
  const ports = { browser: { ...fixture.api, ...native }, official: null, store, now: () => NOW,
    discovery: createDiscoveryStore(fixture.dir, "70007"),
    notifications: [{ id: "123456", path: childPath, commenter: child.username }],
    writeReply: async () => { throw new Error("A proven prior owner reply must prevent another reply"); } };
  const options = { owner: OWNER.username, limit: 5, execute: true };
  try {
    expect(await native.incomingComment({ commenter: child.username, replyPath: childPath, cardAt: NOW }))
      .toMatchObject({ status: "ok", value: { replyLevel: 1 } });
    const result = await runIncomingComments(options, ports);
    expect(result.code).toBe(unknown ? 1 : 0);
    expect(effects).toEqual(["like"]);
    const journal = await store.read();
    expect(journal.commentLikes).toMatchObject([{ status: unknown ? "uncertain" : "succeeded", proof: { replyId: child.id } }]);
    const reads = navigations;
    const next = await runIncomingComments(options, ports);
    expect(effects).toEqual(["like"]);
    if (unknown) {
      expect(next).toMatchObject({ code: 1, value: { status: "blocked", reason: "no_transport" } });
      expect(navigations).toBe(reads + 1);
    }
    expect(journal.acknowledgements ?? []).toEqual([]);
  } finally { await fixture.dispose(); }
});

test.each([0, 900_000])("a native rate limit stops the run and persists only a supplied wait: %s", async duration => {
  const held: number[] = [];
  let navigations = 0;
  const page = {
    evaluate: async () => ({ status: "blocked", reason: "rate_limit", detail: "provider", retryAt: NOW + duration }),
  } as unknown as Page;
  const native = createNativeIncomingPort({ page, sdk: {} as Sdk, owner: OWNER.username, browserId: OWNER.webId,
    navigate: async () => { navigations++; }, run: work => work(), uncertain: new Set(), now: () => NOW,
    onRateLimit: async until => { held.push(until); } });
  expect(await native.identity()).toMatchObject({ status: "blocked", reason: "rate_limit" });
  expect(await native.identity()).toMatchObject({ status: "blocked", reason: "rate_limit" });
  expect(held).toEqual(duration === 0 ? [] : [NOW + duration]);
  expect(navigations).toBe(1);
});

test.each([false, true])("native replies never replay a success or an unproven provider parent: unknown=%s", async unknown => {
  const fixture = await wireFixture(), target = fixture.comment(), now = NOW;
  const path = new URL(target.evidence.replyPermalink).pathname, ownPath = `/@${OWNER.username}/post/OwnReply`;
  const parentPath = new URL(target.evidence.parentPermalink).pathname;
  let submitted = 0;
  const child = { id: target.evidence.replyId, mediaId: "1003", providerId: "1003_20002", userId: "20002",
    username: target.evidence.commenter, permalink: target.evidence.replyPermalink, text: target.body,
    publishedAt: target.evidence.repliedAt, isReply: true, replyTo: OWNER.username, level: 1, replyable: true, liked: true };
  const parent = { ...child, id: target.evidence.parentId, mediaId: "1002", providerId: `1002_${OWNER.webId}`, userId: OWNER.webId,
    username: OWNER.username, permalink: target.evidence.parentPermalink, text: "Owner post",
    publishedAt: target.evidence.repliedAt - 1000, isReply: false, replyTo: null, level: 0 };
  const own = { ...child, id: "90099", mediaId: "1099", providerId: `1099_${OWNER.webId}`, userId: OWNER.webId,
    username: OWNER.username, permalink: "https://www.threads.com" + ownPath, text: "반하리",
    publishedAt: Math.floor(now / 1000) * 1000, replyTo: child.username, level: 2 };
  const locator = { first() { return this; }, async waitFor() {}, async fill() {} };
  const page: Page = {
    goto: async () => {}, locator: () => locator, resolveSessionId: async () => "owned",
    cdp: { send: async () => ({}) },
    evaluate: async (fn, arg) => {
      let result: unknown;
      if (fn.name === "probeNativeIncoming") {
        const input = arg as Parameters<typeof probeNativeIncoming>[0];
        const post = input.path === path ? child : input.path === parentPath ? parent : input.path === ownPath ? own : null;
        result = { status: "ok", value: { username: OWNER.username, post, page: null,
          parent: post === child ? parent : post === own && !unknown ? child : null } };
      } else if (fn.name === "readReplyPage") {
        const input = arg as { path: string };
        const post = input.path === ownPath ? own : child;
        result = { owner: OWNER.username, path: input.path,
          anchors: input.path === ownPath ? [path, ownPath] : [parentPath, path],
          facts: [{ code: input.path.slice(input.path.lastIndexOf("/") + 1), id: post.id, username: post.username, text: post.text,
            takenAt: post.publishedAt / 1000, isReply: true, replyTo: post.replyTo }], replyable: [true] };
      } else if (fn.name === "inspectComposer") {
        if ((arg as { submit: boolean }).submit) submitted++;
        result = true;
      } else if (fn.name === "waitForComment") result = own.permalink;
      else throw new Error(`Unexpected read: ${fn.name}`);
      return result as Awaited<ReturnType<typeof fn>>;
    },
  };
  const sdk: Sdk = {
    connect: async () => { throw new Error("No additional connection"); },
    createAgentTabs: () => { throw new Error("No additional tab"); },
    createNetworkSnoop: () => ({ waitFor: async () => ({
      method: "POST", url: "https://www.threads.com/api/graphql", requestHeaders: {}, status: 200, failed: false,
    }), pop: () => [], dispose: () => {} }),
  };
  const native = createNativeIncomingPort({ page, sdk, owner: OWNER.username, browserId: OWNER.webId,
    navigate: async () => {}, run: work => work(), uncertain: new Set(), now: () => now });
  const store = createReciprocityStore(fixture.dir, "70007");
  const ports = { browser: { ...fixture.api, ...native }, official: null, store, now: () => now,
    discovery: createDiscoveryStore(fixture.dir, "70007"),
    notifications: [{ id: "123456", path, commenter: child.username }],
    writeReply: async () => ({ text: "반하리", source: "model" as const }) };
  const options = { owner: OWNER.username, limit: 5, execute: true };
  try {
    expect((await runIncomingComments(options, ports)).code).toBe(unknown ? 1 : 0);
    expect((await store.read()).acknowledgements).toMatchObject([{ status: unknown ? "uncertain" : "succeeded" }]);
    expect(submitted).toBe(1);
    await runIncomingComments(options, ports);
    expect(submitted).toBe(1);
  } finally { await fixture.dispose(); }
});
