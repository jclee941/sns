import { expect, test } from "bun:test";
import { reconcileGraphAcknowledgement } from "../../../src/engagement/acknowledgement-reconcile";
import { createReciprocityStore, unresolvedRecord } from "../../../src/engagement/reciprocity-journal";
import type { ThreadsPost } from "../../../src/integrations/threads-http";
import { ACCOUNT, ATTEMPT, CHILD, INCOMING, NOW, ROOT, fixture } from "./fixture";

test("a unique exact nested child across exhausted real cursors settles once and preserves all history", async () => {
  const f = await fixture(), before = await f.store.read();
  expect(await f.run()).toMatchObject({ status: "recorded", acknowledgement: { ...f.original, status: "succeeded",
    comment: { status: "already", text: CHILD.text, permalink: CHILD.permalink }, completedAt: NOW } });
  const after = await f.store.read();
  expect(after).toEqual({ ...before, updatedAt: NOW, acknowledgements: [{ ...f.original, status: "succeeded",
    comment: { status: "already", text: CHILD.text, permalink: CHILD.permalink }, completedAt: NOW }] });
  expect(unresolvedRecord(after)).toBeUndefined();
  expect(await f.run()).toEqual({ status: "not_found" });
  expect(f.state.effects).toBe(0);
});

test.each([["Root", "recorded"], ["Other", "unresolved"]] as const)(
  "a proof saved under the owner's former handle settles by the parent's exact ID and shortcode %s: %s", async (code, status) => {
    const f = await fixture(), former = `https://www.threads.com/@old_demo_acct/post/${code}`;
    await Bun.write(f.path, (await f.bytes()).replaceAll(JSON.stringify(ROOT.permalink), JSON.stringify(former)));
    const expected = { ...f.original, proof: { ...f.original.proof, parentPermalink: former } };
    expect(await reconcileGraphAcknowledgement({ ...f.input, expected }, f.ports)).toMatchObject({ status });
    expect(f.state.effects).toBe(0);
  });

const mismatches: readonly [string, Partial<ThreadsPost>][] = [
  ["parent", { replied_to: { id: ROOT.id } }], ["root", { root_post: { id: "999" } }],
  ["owner", { username: "other" }], ["body", { text: "different" }],
  ["stale", { timestamp: new Date(ATTEMPT - 1_000).toISOString() }],
  ["future", { timestamp: new Date(NOW + 1).toISOString() }],
  ["millisecond stale", { timestamp: new Date(ATTEMPT - 1).toISOString() }],
  ["original", { is_reply: false }], ["same child id", { id: INCOMING.id }],
  ["quote", { is_quote_post: true }], ["missing time", { timestamp: "" }],
];
test.each(mismatches)("%s cannot prove the reserved outgoing reply", async (_name, change) => {
  const f = await fixture(), bytes = await f.bytes();
  f.state.pages[0] = { ...f.state.pages[0], data: [{ ...CHILD, ...change }] };
  expect(await f.run()).toMatchObject({ status: "unresolved" });
  expect(await f.bytes()).toBe(bytes);
  expect(f.state.effects).toBe(0);
});

test("provider seconds may cover only the original reservation's own second", async () => {
  const f = await fixture();
  const child = { ...CHILD, timestamp: "2026-11-06T20:24:17Z" };
  f.state.pages[0] = { ...f.state.pages[0], data: [child] };
  f.posts.set(CHILD.id, child);
  expect(await f.run()).toMatchObject({ status: "recorded" });
});

test.each(["incoming parent", "incoming root", "incoming body", "incoming actor", "incoming permalink", "incoming date",
  "parent owner", "parent permalink", "root shape", "canonical child"] as const)("%s mismatch preserves full journal", async name => {
  const f = await fixture(), bytes = await f.bytes();
  switch (name) {
    case "incoming parent": f.posts.set(INCOMING.id, { ...INCOMING, replied_to: { id: "999" } }); break;
    case "incoming root": f.posts.set(INCOMING.id, { ...INCOMING, root_post: { id: "999" } }); break;
    case "incoming body": f.posts.set(INCOMING.id, { ...INCOMING, text: "changed" }); break;
    case "incoming actor": f.posts.set(INCOMING.id, { ...INCOMING, username: "other" }); break;
    case "incoming permalink": f.posts.set(INCOMING.id, { ...INCOMING, permalink: "https://www.threads.com/@fixture_actor_7/post/Other" }); break;
    case "incoming date": f.posts.set(INCOMING.id, { ...INCOMING, timestamp: new Date(ATTEMPT - 9_000).toISOString() }); break;
    case "parent owner": f.posts.set(ROOT.id, { ...ROOT, username: "other" }); break;
    case "parent permalink": f.posts.set(ROOT.id, { ...ROOT, permalink: `https://www.threads.com/@${ACCOUNT.username}/post/Other` }); break;
    case "root shape": f.posts.set(ROOT.id, { ...ROOT, is_reply: true, root_post: { id: ROOT.id } }); break;
    case "canonical child": f.posts.set(CHILD.id, { ...CHILD, replied_to: { id: ROOT.id } }); break;
    default: { const impossible: never = name; throw new Error(String(impossible)); }
  }
  expect(await f.run()).toMatchObject({ status: "unresolved" });
  expect(await f.bytes()).toBe(bytes);
});

test.each(["ambiguous", "cursor loop", "incomplete"] as const)("%s inventory preserves uncertainty", async name => {
  const f = await fixture(), bytes = await f.bytes();
  const second = { ...CHILD, id: "777", permalink: `https://www.threads.com/@${ACCOUNT.username}/post/Second` };
  if (name === "incomplete") f.state.pages = Array.from({ length: 6 }, (_, index) =>
    ({ data: [CHILD], paging: { cursors: { after: `cursor${index + 1}` } } }));
  else f.state.pages[1] = name === "ambiguous" ? { data: [second] } :
    { data: [CHILD], paging: { cursors: { after: "cursor1" } } };
  expect(await f.run()).toMatchObject({ status: "unresolved" });
  expect(await f.bytes()).toBe(bytes);
});

test("an empty page with a cursor cannot conceal a later matching child", async () => {
  const f = await fixture(), bytes = await f.bytes();
  f.state.pages[1] = { data: [], paging: { cursors: { after: "cursor2" } } };
  f.state.pages.push({ data: [{ ...CHILD, id: "777", permalink: `https://www.threads.com/@${ACCOUNT.username}/post/Second` }] });
  expect(await f.run()).toEqual({ status: "unresolved", reason: "receipt_ambiguous" });
  expect(await f.bytes()).toBe(bytes);
});

test.each(["refused", "restriction", "network", "rate", "identity"] as const)("%s preserves journal and Graph waits", async name => {
  const f = await fixture(), bytes = await f.bytes();
  if (name === "identity") f.state.identity = { ...ACCOUNT, id: "999" };
  else f.state.failure = name;
  expect(await f.run()).toMatchObject({ status: "blocked" });
  expect(await f.bytes()).toBe(bytes);
  expect(f.holds).toEqual(name === "rate" ? [NOW + 900_000] : []);
  expect(f.state.effects).toBe(0);
});

test("a dry run observes proof without changing the journal", async () => {
  const f = await fixture(), bytes = await f.bytes();
  expect(await reconcileGraphAcknowledgement({ ...f.input, execute: false }, f.ports)).toMatchObject({ status: "planned" });
  expect(await f.bytes()).toBe(bytes);
});

test("busy, stale expected reservation, bad account and clock never open Graph", async () => {
  const f = await fixture(), bytes = await f.bytes(), other = createReciprocityStore(f.dir, ACCOUNT.id);
  expect(await other.lock()).toBe(true);
  expect(await f.run()).toEqual({ status: "busy" });
  await other.unlock();
  expect(await reconcileGraphAcknowledgement({ ...f.input, expected: { ...f.original, attemptedAt: ATTEMPT - 1 } },
    f.ports)).toEqual({ status: "not_found" });
  expect(await reconcileGraphAcknowledgement({ ...f.input, account: { ...ACCOUNT, id: "999" } },
    f.ports)).toMatchObject({ status: "blocked", reason: "identity_mismatch" });
  expect(await reconcileGraphAcknowledgement(f.input, { ...f.ports, now: () => ATTEMPT - 1 }))
    .toMatchObject({ status: "clock_rollback" });
  expect(f.state.opens).toBe(0);
  expect(await f.bytes()).toBe(bytes);
});

test("compare-and-swap preserves a concurrently settled reservation", async () => {
  const f = await fixture();
  f.state.afterPost = async id => {
    if (id !== CHILD.id) return;
    const current = await f.store.read();
    await f.store.save({ ...current, updatedAt: NOW - 1, acknowledgements: [{ ...f.original, status: "succeeded",
      completedAt: NOW - 1, comment: { status: "done", text: CHILD.text ?? "", permalink: CHILD.permalink ?? "" } }] });
  };
  expect(await f.run()).toEqual({ status: "not_found" });
  expect((await f.store.read()).acknowledgements?.[0]).toMatchObject({ completedAt: NOW - 1, comment: { status: "done" } });
  expect(f.state.effects).toBe(0);
});

test("Graph holds prevent reads while a web-only hold permits the independent Graph proof", async () => {
  const f = await fixture(), bytes = await f.bytes();
  expect(await reconcileGraphAcknowledgement(f.input, { ...f.ports, graphRetryAt: NOW + 1 }))
    .toEqual({ status: "wait", reason: "cooldown", retryAt: NOW + 1 });
  expect(f.state.opens).toBe(0);
  expect(await f.bytes()).toBe(bytes);
  const journal = await f.store.read();
  await Bun.write(f.path, JSON.stringify({ ...journal, nativeExchange: { ...f.native,
    holds: { ...f.native.holds, web: NOW + 1 } } }));
  expect(await f.run()).toMatchObject({ status: "recorded" });
});

test.each(["graph", "restriction", "binding", "claim"] as const)("native history %s blocks Graph and preserves history", async kind => {
  const f = await fixture(), journal = await f.store.read();
  const native = kind === "binding" ? { ...f.native, binding: { ...f.native.binding, webId: "999" } } :
    kind === "claim" ? { ...f.native, runs: [{ id: "run", epoch: 0, startedAt: ATTEMPT - 29_000 }],
      events: [{ id: "event", kind: "discovery", actor: "other", actorId: "444", target: null, incoming: null, createdAt: ATTEMPT - 28_000, evidence: "fixture" }],
      claims: [{ id: "claim", runId: "run", ownerId: ACCOUNT.id, eventId: "event", slot: 0, status: "active", createdAt: ATTEMPT - 27_000, endedAt: null }] } :
    { ...f.native, holds: { ...f.native.holds, graph: kind === "graph" ? NOW + 1 : 0,
      restriction: kind === "restriction" ? "checkpoint" : null } };
  await Bun.write(f.path, JSON.stringify({ ...journal, nativeExchange: native }));
  const bytes = await f.bytes();
  expect(await f.run()).not.toMatchObject({ status: "recorded" });
  expect(f.state.opens).toBe(0);
  expect(await f.bytes()).toBe(bytes);
});
