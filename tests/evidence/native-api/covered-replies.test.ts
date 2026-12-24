import { expect, test } from "bun:test";
import { readFailureScope } from "../../../src/engagement/browser";
import { createNativeApiReader } from "../../../src/engagement/native-api-read";
import { createNativeApiEffects } from "../../../src/engagement/native-api-mutations";
import type { NativeApiContext } from "../../../src/engagement/native-api-types";
import { account, connection, harness, keyed, media, now, user } from "./read-fixture";

const REPLIES = "BarcelonaPostPageDirectRepliesRefetchQuery";
const link = (p: ReturnType<typeof media>) => `https://www.threads.com/@${p.user.username}/post/${p.code}`;

function fixture() {
  const root = media(), own = media("65", user(account.webId, account.username), 1);
  const covered = media("66", user("300", "foreign"), 1);
  own.text_post_app_info.reply_to_author = { username: root.user.username };
  covered.text_post_app_info.reply_to_author = { username: root.user.username };
  Object.assign(covered.text_post_app_info, {
    is_post_unavailable: true, hush_info: { is_post_covered: true },
  });
  const threads = [{ posts: connection([covered]) }, { posts: connection([own]) }];
  const inventory = connection(threads);
  const settings = {
    byPath: {
      "/@actor": [user()],
      [new URL(link(root)).pathname]: [root],
      [new URL(link(own)).pathname]: [own, keyed(own, [root], [root.pk])],
    },
    payloads: {
      BarcelonaProfileThreadsTabDirectQuery: [{ data: {
        xdt_text_app_user: { id: root.user.pk }, mediaData: connection([{ thread_items: [{ post: root }] }]),
      } }],
      [REPLIES]: [{ data: { media: {
        id: root.id, text_post_app_info: { direct_replies: inventory },
      } } }],
    },
  };
  const h = harness(settings), reader = createNativeApiReader(h.context);
  const input = { parentUsername: root.user.username, parentId: root.fbid, text: "hello", since: now - 200_000 };
  return { root, own, covered, threads, inventory, settings, h, reader, input };
}

test("positive reconciliation skips a covered foreign reply at outer zero before the exact own reply", async () => {
  const f = fixture();
  expect(await f.reader.port.persistedReply(f.input)).toMatchObject({
    status: "ok", value: { permalink: link(f.own), parent: { id: f.root.fbid } },
  });
  expect(f.h.executions.map(e => e.name)).toEqual(["BarcelonaProfileThreadsTabDirectQuery", REPLIES]);
  expect(f.h.context.uncertain.size).toBe(0);
});

test("a nested covered foreign sibling does not hide the valid direct own reply", async () => {
  const f = fixture();
  f.covered.text_post_app_info.reply_level = 2;
  f.covered.text_post_app_info.reply_to_author = { username: account.username };
  f.inventory.edges = connection([{ posts: connection([f.own, f.covered]) }]).edges;
  expect(await f.reader.port.persistedReply(f.input)).toMatchObject({
    status: "ok", value: { permalink: link(f.own), parent: { id: f.root.fbid } },
  });
});

test.each(["own", "unknown", "invalid-pk", "invalid-username", "own-pk", "own-username"] as const)(
  "an unavailable row with %s author proof remains unresolved", async kind => {
    const f = fixture();
    switch (kind) {
      case "own": Object.assign(f.covered.user, { pk: account.webId, username: account.username }); break;
      case "unknown": Reflect.deleteProperty(f.covered, "user"); break;
      case "invalid-pk": f.covered.user.pk = "not-numeric"; break;
      case "invalid-username": f.covered.user.username = "INVALID"; break;
      case "own-pk": f.covered.user.pk = account.webId; break;
      case "own-username": f.covered.user.username = account.username; break;
    }
    expect(await f.reader.port.persistedReply(f.input)).toMatchObject({
      status: "blocked", reason: "missing_data", detail: "native_read_reply_shape",
    });
    expect(f.h.context.uncertain.size).toBe(0);
  },
);

test.each(["reply-id", "media-id", "author-id", "author-username"] as const)(
  "a covered foreign row cannot conceal conflicting %s association", async kind => {
    const f = fixture();
    switch (kind) {
      case "reply-id": f.covered.fbid = f.own.fbid; break;
      case "media-id": f.covered.pk = f.own.pk; f.covered.code = f.own.code; break;
      case "author-id": f.own.user.pk = f.covered.user.pk; break;
      case "author-username": f.own.user.username = f.covered.user.username; break;
    }
    expect(await f.reader.port.persistedReply(f.input)).toMatchObject({
      status: "blocked", reason: "missing_data", detail: "native_read_reply_shape",
    });
  },
);

test("covered foreign rows never remove ambiguity between two exact own replies", async () => {
  const f = fixture(), second = media("67", user(account.webId, account.username), 1);
  second.text_post_app_info.reply_to_author = { username: f.root.user.username };
  f.inventory.edges.push({ node: { posts: connection([second]) } });
  expect(await f.reader.port.persistedReply(f.input)).toMatchObject({
    status: "blocked", detail: "native_read_persisted_reply_ambiguous_or_absent",
  });
  expect(f.h.navigations).not.toContain(new URL(link(f.own)).pathname);
});

test("covered foreign rows without an exact own reply stay unresolved", async () => {
  const f = fixture();
  f.inventory.edges.pop();
  expect(await f.reader.port.persistedReply(f.input)).toMatchObject({
    status: "blocked", detail: "native_read_persisted_reply_ambiguous_or_absent",
  });
});

test("positive reconciliation retains the incomplete inner inventory stop", async () => {
  const f = fixture(), first = f.threads[0];
  if (!first) throw new TypeError("Missing covered thread");
  first.posts.page_info = { has_next_page: true, end_cursor: "inner-next" };
  expect(await f.reader.port.persistedReply(f.input)).toMatchObject({
    status: "blocked", detail: "native_read_reply_inventory_incomplete",
  });
  expect(f.h.executions.filter(e => e.name === REPLIES)).toHaveLength(1);
});

test("positive reconciliation still requires the outer inventory to finish", async () => {
  const f = fixture(), payload = f.settings.payloads[REPLIES][0];
  if (!payload) throw new TypeError("Missing reply payload");
  f.settings.payloads[REPLIES] = Array.from({ length: 20 }, (_, index) => ({
    data: { media: { ...payload.data.media, text_post_app_info: {
      direct_replies: connection(f.threads, true, `outer-${index}`),
    } } },
  }));
  expect(await f.reader.port.persistedReply(f.input)).toMatchObject({
    status: "blocked", detail: "native_read_persisted_reply_incomplete",
  });
  expect(f.h.executions.filter(e => e.name === REPLIES)).toHaveLength(20);
  expect(f.h.navigations).not.toContain(new URL(link(f.own)).pathname);
});

test.each(["covered", "inner", "outer"] as const)(
  "after positive recovery, %s inventory never authorizes another comment dispatch", async kind => {
    const f = fixture();
    const foreign = structuredClone(f.covered);
    if (kind === "outer") Object.assign(foreign.text_post_app_info, { is_post_unavailable: false });
    const next = { data: { media: {
      id: f.root.id, text_post_app_info: { direct_replies: connection([
        { posts: connection([foreign], kind === "inner", kind === "inner" ? "inner-next" : null) },
      ], kind === "outer", kind === "outer" ? "outer-next" : null) },
    } } };
    f.settings.payloads[REPLIES].push(next, ...(kind === "outer" ? [next] : []));
    let dispatches = 0;
    const context: NativeApiContext = { ...f.h.context, page: { ...f.h.context.page,
      evaluate: async (fn, input) => {
        if (fn.name !== "readNativeApiPage") dispatches++;
        return f.h.context.page.evaluate(fn, input);
      },
    } };
    const reader = createNativeApiReader(context);
    expect((await reader.port.persistedReply(f.input)).status).toBe("ok");
    const parent = await reader.post(link(f.root));
    if (parent.status !== "ok") throw new TypeError("Missing canonical parent");
    expect(await createNativeApiEffects(context, reader).reply(parent.value.candidate, "another comment"))
      .toMatchObject({ status: "blocked",
        detail: kind === "covered" ? "native_read_reply_shape" : "native_read_reply_inventory_incomplete" });
    expect(dispatches).toBe(0);
    expect(context.uncertain.size).toBe(0);
    expect(f.h.executions.every(e => e.name === REPLIES || e.name === "BarcelonaProfileThreadsTabDirectQuery")).toBe(true);
  },
);

test.each(["unavailable", "owner-id", "owner-username", "body", "stale", "future", "original", "quote", "parent"] as const)(
  "skipping foreign covered rows does not weaken canonical own %s proof", async kind => {
    const f = fixture(), child = structuredClone(f.own), otherParent = media("68");
    switch (kind) {
      case "unavailable": Object.assign(child.text_post_app_info, { is_post_unavailable: true }); break;
      case "owner-id": child.user.pk = "999"; break;
      case "owner-username": child.user.username = "other"; break;
      case "body": child.caption = { text: "different" }; break;
      case "stale": child.taken_at = f.input.since / 1000 - 1; break;
      case "future": child.taken_at = now / 1000 + 1; break;
      case "original":
        child.text_post_app_info.is_reply = false;
        child.text_post_app_info.reply_level = 0;
        child.text_post_app_info.reply_to_author = null;
        break;
      case "quote": child.text_post_app_info.share_info.quoted_post = { pk: "999" }; break;
      case "parent": break;
    }
    const parent = kind === "parent" ? otherParent : f.root;
    const h = harness({ ...f.settings, byPath: { ...f.settings.byPath,
      [new URL(link(f.own)).pathname]: [child, keyed(child, [parent], [parent.pk])],
      [new URL(link(parent)).pathname]: [parent],
    } });
    expect(await createNativeApiReader(h.context).port.persistedReply(f.input)).toMatchObject({
      status: "blocked", reason: "missing_data",
    });
    expect(h.context.uncertain.size).toBe(0);
  },
);

test.each(["identity", "provider", "rate-limit"] as const)(
  "positive foreign-row projection preserves the %s instance stop", async kind => {
    const f = fixture();
    const settings = { ...f.settings,
      ...(kind === "identity" ? { viewer: { id: "999", username: account.username } } : {
        payloads: { ...f.settings.payloads, [REPLIES]: [{ errors: [{ code: kind === "rate-limit" ? 429 : 1 }] }] },
      }),
    };
    const h = harness(settings), reader = createNativeApiReader(h.context);
    const failed = await reader.port.persistedReply(f.input);
    if (failed.status !== "blocked") throw new Error("Expected instance stop");
    expect(failed).toMatchObject({
      status: "blocked", reason: kind === "identity" ? "identity_mismatch" : kind === "rate-limit" ? "rate_limit" : "browser_error",
    });
    const count = h.navigations.length;
    if (kind === "provider") {
      expect(readFailureScope(failed)).toBe("target");
      expect(await reader.port.identity()).toMatchObject({ status: "ok" });
    } else {
      expect(await reader.port.identity()).toEqual(failed);
      expect(h.navigations).toHaveLength(count);
    }
  },
);
