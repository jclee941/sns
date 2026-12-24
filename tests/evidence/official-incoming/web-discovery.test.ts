import { expect, test } from "bun:test";
import { createWebDiscoveryStore, traverseWebDiscovery } from "../../../src/engagement/incoming-web-discovery";
import type { OfficialIncoming } from "../../../src/engagement/official-incoming";
import { wireFixture, OWNER, NOW, ACTOR, media } from "../web-api/fixture";
import { graphWire } from "./fixture";
import { createReciprocityStore } from "../../../src/engagement/reciprocity-journal";
import { createDiscoveryStore } from "../../../src/engagement/incoming-discovery";
import { runIncomingComments } from "../../../src/engagement/incoming-comments";
import { createTempDir, removeTempDir } from "../shared/temp-dir";
import { createCandidateIndex } from "../../../src/engagement/incoming-candidates";

test("persists unread private web rows and advances inventory pages", async () => {
  const fixture = await wireFixture(), dir = await createTempDir("web-discovery-");
  try {
    const store = createWebDiscoveryStore(dir, "42", OWNER.username);
    const root = fixture.candidate(fixture.own).permalink;
    const calls: (string | null)[] = [];
    const official: Pick<OfficialIncoming, "ownPosts"> = { ownPosts: async (after: string | null) => {
      calls.push(after);
      return { status: "ok" as const, value: { rows: after === null ? [{
        id: "555", username: OWNER.username, is_reply: false, permalink: root,
      }] : [], after: after === null ? "page2" : null } };
    } };
    let state = await store.read();
    const first = await traverseWebDiscovery(official, fixture.api, state, new Set(), 1);
    expect(first.rows).toEqual([{ id: fixture.incoming.fbid, path: new URL(fixture.candidate(fixture.incoming).permalink).pathname,
      commenter: fixture.incoming.user.username }]);
    await store.save(first.state);
    state = await store.read();
    expect(state.pending).toEqual(first.rows);
    const firstRow = first.rows[0];
    if (firstRow === undefined) throw new TypeError("Missing fixture discovery row");
    const second = await traverseWebDiscovery(official, fixture.api, state, new Set([firstRow.path]), 1);
    expect(second.rows).toEqual([]);
    expect(calls).toEqual([null, "page2"]);
    await store.save(second.state);
    expect((await store.read()).complete).toBe(true);
    expect(fixture.effects).toEqual([]);
  } finally { await fixture.dispose(); await removeTempDir(dir); }
});

test("rejects cyclic reply cursors without advancing the valid checkpoint", async () => {
  const fixture = await wireFixture(), dir = await createTempDir("web-discovery-");
  try {
    const store = createWebDiscoveryStore(dir, "42", OWNER.username);
    const initial = await store.read(), root = fixture.candidate(fixture.own).permalink;
    const state = { ...initial, root: { permalink: root, after: "seen", cursors: ["seen", "earlier"] } };
    const official: Pick<OfficialIncoming, "ownPosts"> = { ownPosts: async () => { throw new Error("unexpected"); } };
    const web = { incomingRepliesPage: async () => ({ status: "ok" as const, value: { rows: [], branches: [], after: "earlier" } }) };
    const result = await traverseWebDiscovery(official, web, state, new Set(), 1);
    expect(result.blocked?.reason).toBe("missing_data");
    expect(result.state).toEqual(state);
    await store.save(result.state);
    expect(await store.read()).toEqual(state);
  } finally { await fixture.dispose(); await removeTempDir(dir); }
});

test("a changed handle cannot refill the web inventory for a fully settled id, and a like alone leaves the reply reachable", async () => {
  const fixture = await wireFixture();
  try {
    const store = createWebDiscoveryStore(fixture.dir, "42", OWNER.username);
    const item = { id: fixture.incoming.fbid, path: new URL(fixture.candidate(fixture.incoming).permalink).pathname,
      commenter: ACTOR.username };
    const proof = { ...fixture.comment().evidence, observedAt: NOW, commenter: "former_name",
      replyPermalink: "https://www.threads.com" + item.path.replace("@" + ACTOR.username, "@former_name") };
    const root = { permalink: fixture.candidate(fixture.own).permalink, after: null, cursors: [] };
    const initial = { ...await store.read(), root, pending: [item] };
    for (const replied of [false, true]) {
      const index = createCandidateIndex({ version: 1, accountId: "42", updatedAt: NOW, entries: [],
        commentLikes: [{ status: "succeeded", proof, attemptedAt: NOW, completedAt: NOW, result: "done" }],
        acknowledgements: replied ? [{ targetUsername: proof.commenter, proof, status: "succeeded", incomingText: "인사",
          attemptedAt: NOW, completedAt: NOW, comment: { status: "done", text: "반가워", permalink: fixture.candidate(fixture.own).permalink } }] : [] });
      const result = await traverseWebDiscovery(null, fixture.api, initial, new Set(), 10, () => true, row => {
        const need = index.needs(row);
        return !need.like && !need.reply;
      });
      expect(result.state.pending).toEqual(replied ? [] : [item]);
      expect(result.rows).toEqual(result.state.pending);
    }
  } finally { await fixture.dispose(); }
});

test("unvisited web-only replies stay with their own cursor and cannot overflow the Graph checkpoint", async () => {
  const fixture = await wireFixture();
  try {
    const store = createReciprocityStore(fixture.dir, "70007"), discovery = createDiscoveryStore(fixture.dir, "70007");
    const webDiscovery = createWebDiscoveryStore(fixture.dir, "70007", OWNER.username);
    const rows = (from: number, count: number) => Array.from({ length: count }, (_, i) => ({
      id: String(from + i), commenter: "reader", path: `/@reader/post/R${from + i}`,
    }));
    const graphRows = rows(100, 145), webRows = rows(500, 104);
    await discovery.save({ ...await discovery.read(), pending: graphRows });
    await webDiscovery.save({ ...await webDiscovery.read(), pending: webRows });
    let at = NOW;
    const result = await runIncomingComments({ owner: OWNER.username, execute: true, limit: 5 }, {
      browser: { ...fixture.api, activityCards: async () => {
        at += 45_000;
        return { status: "ok", value: { cards: 0, items: [], ignored: [] } };
      } },
      store, discovery, webDiscovery, now: () => at, startBefore: NOW + 45_000,
      writeReply: async () => { throw new Error("deadline"); },
    });
    expect(result).toMatchObject({ code: 0, value: { checked: 0, discovered: webRows.length, stopReason: "deadline" } });
    expect((await discovery.read()).pending).toEqual(graphRows);
    expect((await webDiscovery.read()).pending).toEqual(webRows);
    expect(fixture.effects).toEqual([]);
  } finally { await fixture.dispose(); }
});

test.each([[150, 1], [151, 0]])("a partially full Graph checkpoint with %d waiting reserves only whole pages", async (count, expected) => {
  const fixture = await wireFixture();
  try {
    const discovery = createDiscoveryStore(fixture.dir, "70007"), graph = graphWire(fixture);
    const pending = Array.from({ length: count }, (_, i) => ({ id: String(100 + i), commenter: "read", path: `/@read/post/R${i}` }));
    await discovery.save({ ...await discovery.read(), pending, root: { id: "999", after: null, owners: [] } });
    let reads = 0, at = NOW;
    const run = await runIncomingComments({ owner: OWNER.username, execute: true, limit: 5 }, {
      store: createReciprocityStore(fixture.dir, "70007"), discovery,
      browser: { ...fixture.api, activityCards: async () => {
        at += 45_000;
        return { status: "ok", value: { items: [], cards: 0, ignored: [] } };
      } },
      official: { ...graph.official(), conversation: async () => {
        reads++;
        return { status: "ok", value: { rows: Array.from({ length: 50 }, (_, i) => ({
          id: String(5000 + i), username: "reader", permalink: `https://www.threads.com/@reader/post/R${i}`, replied_to: { id: "999" },
        })), after: "more" } };
      } },
      now: () => at, startBefore: NOW + 45_000, writeReply: async () => { throw new Error("deadline"); },
    });
    expect(run.code).toBe(0);
    expect(reads).toBe(expected);
    const saved = await discovery.read();
    expect(saved.pending).toHaveLength(count + expected * 50);
    expect(saved.pending.slice(0, count)).toEqual(pending);
    expect(saved.root?.after).toBe(expected ? "more" : null);
    expect(fixture.effects).toHaveLength(0);
  } finally { await fixture.dispose(); }
});

test.each([false, true])("old private-author comments remain reachable across web pages and effect budgets, quote=%s", async quote => {
  const fixture = await wireFixture();
  let replyCalls = 0; // owner replies must differ from earlier ones (durable duplicate check)
  try {
    fixture.own.taken_at -= 31 * 86_400;
    fixture.incoming.taken_at -= 30 * 86_400;
    fixture.incoming.caption.text = "반가워";
    if (quote) Reflect.set(fixture.own.text_post_app_info.share_info, "quoted_post", { pk: fixture.original.pk });
    fixture.scenario.replyPageSize = 1;
    const extra = ["1501", "1502"].map((pk, index) => media(pk, String(95001 + index), ACTOR, fixture.own.pk, "나도 반가워", 1));
    for (const post of extra) { fixture.posts.set(post.pk, post); fixture.parents.set(post.pk, fixture.own.pk); }
    const graph = graphWire(fixture);
    graph.scenario.privateAuthors.add(ACTOR.username);
    const journal = createReciprocityStore(fixture.dir, "70007");
    const run = () => runIncomingComments({ owner: OWNER.username, execute: true, limit: 1 }, {
      browser: { ...fixture.api, activityCards: async () => ({ status: "ok" as const, value: { cards: 0, ignored: [], items: [] } }) },
      official: graph.official(), store: journal, discovery: createDiscoveryStore(fixture.dir, "70007"),
      webDiscovery: createWebDiscoveryStore(fixture.dir, "70007", OWNER.username), now: () => NOW,
      writeReply: async () => ({ text: ["반가워", "방문해 주셔서 감사해요", "늘 응원해 주셔서 고마워요", "또 들러 주세요"][replyCalls++ % 4] ?? "반가워", source: "model" }),
    });
    for (let turn = 0; turn < 3; turn++)
      expect(await run()).toMatchObject({ code: 0, value: { liked: 1, replied: 1 } });
    expect((await journal.read()).acknowledgements?.map(item => item.proof.replyId))
      .toEqual([fixture.incoming.fbid, ...extra.map(post => post.fbid)]);
    expect(graph.writes).toEqual([]);
    expect(await run()).toMatchObject({ value: { liked: 0, replied: 0 } });
    expect(fixture.effects.filter(effect => effect.kind === "reply")).toHaveLength(3);
  } finally { await fixture.dispose(); }
});

test("private replies beneath an owner reply are discovered by traversing the original owned conversation", async () => {
  const fixture = await wireFixture();
  try {
    const ownerReply = media("1601", "96001", { id: OWNER.webId, username: OWNER.username }, fixture.incoming.pk, "고마워", 2);
    const nested = media("1602", "96002", ACTOR, ownerReply.pk, "또 반가워", 3);
    nested.text_post_app_info.reply_to_author = { username: OWNER.username };
    for (const [post, parent] of [[ownerReply, fixture.incoming], [nested, ownerReply]] as const) {
      fixture.posts.set(post.pk, post); fixture.parents.set(post.pk, parent.pk);
    }
    fixture.incoming.text_post_app_info.has_viewer_replied = true;
    const graph = graphWire(fixture);
    graph.scenario.privateAuthors.add(ACTOR.username);
    const journal = createReciprocityStore(fixture.dir, "70007");
    const run = () => runIncomingComments({ owner: OWNER.username, execute: true, limit: 1 }, {
      browser: { ...fixture.api, activityCards: async () => ({ status: "ok" as const, value: { cards: 0, ignored: [], items: [] } }) },
      official: graph.official(), store: journal, discovery: createDiscoveryStore(fixture.dir, "70007"),
      webDiscovery: createWebDiscoveryStore(fixture.dir, "70007", OWNER.username), now: () => NOW,
      writeReply: async () => ({ text: "반가워", source: "model" }),
    });
    expect(await run()).toMatchObject({ code: 0, value: { liked: 1, replied: 0 } });
    expect(await run()).toMatchObject({ code: 0, value: { liked: 1, replied: 1 } });
    expect((await journal.read()).acknowledgements?.map(item => item.proof.replyId)).toEqual([nested.fbid]);
    expect(fixture.effects.filter(effect => effect.kind === "reply")).toEqual([{ kind: "reply", target: nested.pk }]);
  } finally { await fixture.dispose(); }
});

test("web discovery rejects a foreign root and a reply whose reported parent author disagrees", async () => {
  const fixture = await wireFixture();
  try {
    expect(await fixture.api.incomingRepliesPage(fixture.candidate(fixture.original).permalink, null))
      .toMatchObject({ status: "blocked", reason: "missing_data" });
    fixture.incoming.text_post_app_info.reply_to_author = { username: ACTOR.username };
    expect(await fixture.api.incomingRepliesPage(fixture.candidate(fixture.own).permalink, null))
      .toMatchObject({ status: "blocked", reason: "missing_data" });
    expect(fixture.effects).toEqual([]);
  } finally { await fixture.dispose(); }
});
