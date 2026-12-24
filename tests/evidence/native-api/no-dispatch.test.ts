import { expect, onTestFinished, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { ThreadsBrowser } from "../../../src/engagement/browser";
import { createNativeApiEffects } from "../../../src/engagement/native-api-mutations";
import { executeBrowserReciprocity, executeFollowReturn } from "../../../src/engagement/reciprocity-browser";
import { createReciprocityStore, unresolvedRecord } from "../../../src/engagement/reciprocity-journal";
import { likeIncomingComment, replyToIncomingComment } from "../../../src/engagement/reciprocity-responses";
import { account, effectFixture, incomingPost, now } from "./mutation-fixture";
import { createTempDir, removeTempDir } from "../shared/temp-dir";

const actions = ["like", "follow", "repost", "reply"] as const;
type Action = typeof actions[number];
async function fixture(action: Action) {
  const f = effectFixture(), incoming = incomingPost();
  f.incoming(incoming);
  if (action === "repost") {
    f.post({ ...f.page.root, candidate: { ...f.page.root.candidate,
      evidence: { ...f.page.root.candidate.evidence, liked: true } } });
    f.profile({ ...f.page.root.user, relation: { followedBy: true, following: true, outgoingRequest: false } });
  }
  const dir = await createTempDir("native-no-dispatch-");
  onTestFinished(() => removeTempDir(dir));
  const store = createReciprocityStore(dir, account.webId, { accountNamespace: "browser" });
  const options = { owner: account.username, execute: true };
  const execute = async (api: ReturnType<typeof createNativeApiEffects>) => {
    const browser: ThreadsBrowser = { ...f.reader.port, ...api, close: async () => {} };
    const ports = { browser, store, owner: account.username, now: () => now };
    switch (action) {
      case "like": return likeIncomingComment(incoming.comment, options, ports);
      case "reply": return replyToIncomingComment(incoming.comment, "thanks", options,
        { ...ports, reply: api.replyToComment });
      case "follow": return executeFollowReturn({ ...f.page.root.user, observedAt: now }, ports);
      case "repost": return executeBrowserReciprocity({ ...f.page.root.candidate, source: "discovery" }, undefined, ports);
    }
  };
  const rejectContract = () => {
    if (action === "reply") delete f.page.modules.BarcelonaComposerUploadID;
    else {
      const name = action === "follow" ? "useTHFollowMutationFollowMutation" :
        action === "like" ? "useTHLikeMutationLikeMutation" : "useTHCreateRepostMutation";
      f.page.modules[`${name}.threads.graphql`] = {};
    }
  };
  const record = async () => {
    const journal = await store.read();
    return action === "like" ? journal.commentLikes?.at(-1) : action === "reply" ? journal.acknowledgements?.at(-1) :
      action === "follow" ? journal.followReturns?.at(-1) : journal.entries.at(-1);
  };
  return { ...f, store, incoming, execute, rejectContract, record,
    bytes: () => readFile(join(dir, `reciprocity-browser-${account.webId}.json`), "utf8") };
}

test.each(actions)("%s explicit no-dispatch settles the real reservation as rejected without blocking the account", async action => {
  const f = await fixture(action);
  const prior = { ...f.incoming.comment, evidence: { ...f.incoming.comment.evidence,
    replyId: "500099", replyPermalink: "https://www.threads.com/@author/post/BOI" } };
  await likeIncomingComment(prior, { owner: account.username, execute: true },
    { browser: { likeComment: async () => ({ status: "done" }) }, store: f.store, now: () => now });
  const history = (await f.store.read()).commentLikes![0];
  f.rejectContract();
  const result = await f.execute(createNativeApiEffects(f.context, f.reader));
  expect(result).toMatchObject({ outcome: { status: "blocked", reason: "missing_data" } });
  expect(await f.record()).toMatchObject({ status: "rejected", completedAt: now });
  expect(unresolvedRecord(await f.store.read())).toBeUndefined();
  expect((await f.store.read()).commentLikes![0]).toEqual(history);
  expect(f.context.uncertain.size).toBe(0);
  expect(f.page.counts).toEqual({ executeCount: 0, subscribeCount: 0, unsubscribeCount: 0, postCount: 0 });
  expect(f.calls).toContain("evaluate");
});

test.each(actions)("%s evaluation disconnect retains a non-replayable unresolved reservation", async action => {
  const f = await fixture(action);
  const context = { ...f.context, page: { ...f.context.page, evaluate: async () => { throw new Error("disconnected"); } } };
  const api = createNativeApiEffects(context, f.reader);
  expect(await f.execute(api)).toMatchObject({ outcome: { status: "uncertain" } });
  expect(await f.record()).toMatchObject({ status: "uncertain" });
  expect(unresolvedRecord(await f.store.read())).toBeDefined();
  expect(f.context.uncertain.size).toBeGreaterThan(0);
  const before = await f.bytes();
  expect(await f.execute(api)).toMatchObject({ status: "unresolved" });
  expect(await f.bytes()).toBe(before);
  expect(f.page.counts).toEqual({ executeCount: 0, subscribeCount: 0, unsubscribeCount: 0, postCount: 0 });
});

test.each(actions)("%s provider failure after dispatch retains uncertainty and never replays", async action => {
  const f = await fixture(action);
  f.page.sequence(observer => observer.error({ code: 1 }));
  f.page.configure(() => Promise.reject(new Error("provider failure")));
  const api = createNativeApiEffects(f.context, f.reader);
  expect(await f.execute(api)).toMatchObject({ outcome: { status: "uncertain" } });
  expect(await f.record()).toMatchObject({ status: "uncertain" });
  expect(unresolvedRecord(await f.store.read())).toBeDefined();
  expect(f.context.uncertain.size).toBeGreaterThan(0);
  const before = await f.bytes(), counts = f.page.counts;
  expect(await f.execute(api)).toMatchObject({ status: "unresolved" });
  expect(await f.bytes()).toBe(before);
  expect(f.page.counts).toEqual(counts);
  expect(counts.executeCount + counts.postCount).toBe(1);
});

test("historical unknowns remain byte-identical even when the current native contract rejects before dispatch", async () => {
  const f = await fixture("like");
  await likeIncomingComment(f.incoming.comment, { owner: account.username, execute: true },
    { browser: { likeComment: async () => ({ status: "uncertain" }) }, store: f.store, now: () => now });
  const before = await f.bytes();
  f.rejectContract();
  expect(await f.execute(createNativeApiEffects(f.context, f.reader))).toMatchObject({ status: "unresolved" });
  expect(await f.bytes()).toBe(before);
  expect(f.calls).not.toContain("evaluate");
  expect(f.page.counts.executeCount).toBe(0);
});

test("explicit identity rejection remains a stop without a fabricated unknown", async () => {
  const f = await fixture("like");
  f.page.modules.BarcelonaSharedData = { viewer: { id: "999", username: account.username } };
  expect(await f.execute(createNativeApiEffects(f.context, f.reader))).toMatchObject({
    outcome: { status: "blocked", reason: "identity_mismatch" },
  });
  expect(await f.record()).toMatchObject({ status: "rejected" });
  expect(unresolvedRecord(await f.store.read())).toBeUndefined();
  expect(f.context.uncertain.size).toBe(0);
  expect(f.page.counts.executeCount).toBe(0);
});
