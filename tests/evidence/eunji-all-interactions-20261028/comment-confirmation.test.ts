import { expect, onTestFinished, spyOn, test } from "bun:test";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { BrowserCandidate, BrowserResult, ThreadsBrowser } from "../../../src/engagement/browser";
import { confirmFinalComment } from "../../../src/engagement/comment-confirmation";
import { ExchangeDeadline } from "../../../src/engagement/exchange-budget";
import { executeBrowserReciprocity, resumeCommentFirst } from "../../../src/engagement/reciprocity-browser";
import { runAllInteractions, runInvitationFirst } from "../../../src/engagement/reciprocity-browser-run";
import { createReciprocityStore, ReciprocityStateError } from "../../../src/engagement/reciprocity-journal";
import type { ReciprocityEntry, ReciprocityJournal } from "../../../src/engagement/reciprocity-journal";
import type { NativeHistory } from "../../../src/engagement/native-history";
import { createNativeApiReader } from "../../../src/engagement/native-api-read";
import { connection, harness, keyed, media, user } from "../native-api/read-fixture";
import { createTempDir, removeTempDir } from "../shared/temp-dir";

const OWNER = "demo_acct", ACCOUNT = "7001", NOW = 1794398400000;
const TEXT = "함께 소통해요";
const RECEIPT = `https://www.threads.com/@${OWNER}/post/RealChild`;
const TARGET = { id: "8001", username: "fixture_actor_6", webActorId: "9001", text: "스하리 반하리 같이 해요",
  permalink: "https://www.threads.com/@fixture_actor_6/post/RealParent", source: "discovery" } as const;
const OPTIONS = { owner: OWNER, persona: "eunji", queries: [], limit: 1, execute: true, invitations: true } as const;

async function fixture() {
  const dir = await createTempDir("comment-confirmation-");
  onTestFinished(() => removeTempDir(dir));
  const store = createReciprocityStore(dir, ACCOUNT), path = join(dir, `reciprocity-${ACCOUNT}.json`);
  const unexpected = async (): Promise<never> => { throw new TypeError("Unexpected mutation or generation"); };
  const parent: BrowserCandidate = { ...TARGET, text: "edited ordinary post", evidence: {
    publishedAt: NOW - 90 * 86_400_000, textOnly: false, quoted: false, canReply: false, replied: true, reposted: true,
  } };
  let reads = 0;
  const browser: ThreadsBrowser = {
    identity: async () => ({ status: "ok", value: OWNER }),
    persistedReply: async () => { reads++; return { status: "ok", value: { permalink: RECEIPT, parent } }; },
    discover: async () => ({ status: "ok", value: [] }),
    activityCards: async () => ({ status: "ok", value: { cards: 0, items: [], ignored: [] } }),
    followers: async () => ({ status: "ok", value: { ownerId: ACCOUNT, ownerUsername: OWNER, members: [], pages: 1, complete: true, malformed: 0 } }),
    inboundAuthors: unexpected, replyCards: unexpected, commenterProof: unexpected, incomingComment: unexpected,
    replyToComment: unexpected, latestPost: unexpected, reactionEvidence: unexpected,
    plan: unexpected, planRepost: unexpected, planFollowBack: unexpected,
    follow: unexpected, like: unexpected, repost: unexpected, reply: unexpected, followBack: unexpected,
    close: async () => undefined,
  };
  await executeBrowserReciprocity(TARGET, TEXT, { owner: OWNER, store, now: () => NOW - 600_000,
    browser: { ...browser, plan: async () => ({ status: "ok", value: { follow: "ready", like: "ready" } }),
      planRepost: async () => ({ status: "ok", value: "ready" }), follow: async () => ({ status: "done" }),
      like: async () => ({ status: "already" }), repost: async () => ({ status: "done" }), reply: async () => ({ status: "uncertain" }) } });
  const before = await readFile(path, "utf8");
  const journal = await store.read();
  const ports = { owner: OWNER, browser, store, now: () => NOW };
  return { store, path, before, ports, parent, journal, reads: () => reads };
}

test.each(["invitations", "all-interactions"] as const)(
  "%s records the canonical final comment without replaying completed effects", async route => {
    const f = await fixture();
    const result = route === "invitations" ? await runInvitationFirst(OPTIONS, f.ports) : await runAllInteractions(OPTIONS, f.ports);
    expect((await f.store.read()).entries).toEqual([{ ...f.journal.entries[0], status: "succeeded",
      completedAt: NOW, actions: { follow: "done", like: "already", repost: "done" },
      comment: { status: "done", text: TEXT, permalink: RECEIPT } }]);
    expect(result.value.status).toBe("recorded");
    expect(f.reads()).toBe(1);
  });

test.each(["absent", "ambiguous", "foreign-owner", "child-suffix", "parent-id", "parent-user", "parent-actor", "parent-url"] as const)(
  "keeps the exact attempt untouched for %s proof", async kind => {
    const f = await fixture();
    let proof: BrowserResult<{ readonly permalink: string; readonly parent: BrowserCandidate }>;
    switch (kind) {
      case "absent": case "ambiguous":
        proof = { status: "blocked", reason: "missing_data", detail: kind, nativeScope: "target" }; break;
      case "foreign-owner": proof = { status: "ok", value: { permalink: RECEIPT.replace(OWNER, "foreign_owner"), parent: f.parent } }; break;
      case "child-suffix": proof = { status: "ok", value: { permalink: `${RECEIPT}?untrusted=1`, parent: f.parent } }; break;
      case "parent-id": proof = { status: "ok", value: { permalink: RECEIPT, parent: { ...f.parent, id: "8002" } } }; break;
      case "parent-user": proof = { status: "ok", value: { permalink: RECEIPT, parent: { ...f.parent, username: "foreign_user" } } }; break;
      case "parent-actor": proof = { status: "ok", value: { permalink: RECEIPT, parent: { ...f.parent, webActorId: "9002" } } }; break;
      case "parent-url": proof = { status: "ok", value: { permalink: RECEIPT, parent: { ...f.parent,
        permalink: "https://www.threads.com/@foreign_user/post/RealParent" } } }; break;
      default: kind satisfies never; throw new TypeError("Unexpected proof fixture");
    }
    const result = await confirmFinalComment({ ...f.ports, browser: { ...f.ports.browser, persistedReply: async () => proof } });
    expect(result).toBeNull();
    expect(await readFile(f.path, "utf8")).toBe(f.before);
  });

test("an otherwise matching canonical reply before this attempt never settles its comment", async () => {
  const f = await fixture(), root = media("64", user(TARGET.webActorId, TARGET.username)), child = media("65", user("100", OWNER), 1);
  root.fbid = TARGET.id; root.taken_at = (NOW - 900_000) / 1000;
  child.caption = { text: TEXT }; child.taken_at = (NOW - 601_000) / 1000;
  child.text_post_app_info.reply_to_author = { username: TARGET.username };
  const h = harness({ viewer: { id: "100", username: OWNER }, byPath: {
    [`/@${TARGET.username}`]: [root.user], [`/@${TARGET.username}/post/${root.code}`]: [root],
    [`/@${OWNER}/post/${child.code}`]: [child, keyed(child, [root], [root.pk])],
  }, payloads: {
    BarcelonaProfileThreadsTabDirectQuery: [{ data: { xdt_text_app_user: { id: TARGET.webActorId },
      mediaData: connection([{ thread_items: [{ post: root }] }]) } }],
    BarcelonaPostPageDirectRepliesRefetchQuery: [{ data: { media: { id: root.id, pk: root.pk,
      text_post_app_info: { direct_replies: connection([{ posts: connection([child]) }]) } } } }],
  } });
  const reader = createNativeApiReader({ ...h.context, account: { webId: "100", username: OWNER }, now: () => NOW });
  expect(await confirmFinalComment({ ...f.ports, browser: reader.port })).toBeNull();
  expect(await readFile(f.path, "utf8")).toBe(f.before);
  expect(h.executions.map(item => item.name)).toEqual(["BarcelonaProfileThreadsTabDirectQuery", "BarcelonaPostPageDirectRepliesRefetchQuery"]);
});

test.each(["native_read_reply_shape", "native_read_reply_inventory_incomplete", "PRIVATE_PROVIDER_BODY"] as const)(
  "confirmation logs only the allowlisted finite detail for %s", async detail => {
    const f = await fixture(), log = spyOn(console, "error").mockImplementation(() => {});
    onTestFinished(() => log.mockRestore());
    expect(await confirmFinalComment({ ...f.ports, browser: { ...f.ports.browser,
      persistedReply: async () => ({ status: "blocked", reason: "missing_data", detail, nativeScope: "target" }),
    } })).toBeNull();
    expect(log.mock.calls.map(call => JSON.parse(String(call[0])))).toEqual([{
      event: "comment_confirmation_read", postId: TARGET.id, attemptedAt: NOW - 600_000,
      status: "blocked", scope: "target", reason: "missing_data",
      ...(detail === "PRIVATE_PROVIDER_BODY" ? {} : { detail }),
    }]);
    expect(JSON.stringify(log.mock.calls)).not.toMatch(/PRIVATE_PROVIDER_BODY|함께 소통해요|threads\.com/);
    expect(await readFile(f.path, "utf8")).toBe(f.before);
  },
);

test.each(["active-claim", "provider-hold", "unknown-native-effect"] as const)(
  "preserves %s without reading or rewriting its effect history", async kind => {
    const f = await fixture(), at = NOW - 600_000;
    const nativeExchange: NativeHistory = { version: 1, binding: { accountId: ACCOUNT, webId: "100", username: OWNER,
      persona: "eunji", accountNamespace: "app" }, initializedAt: at, runs: [{ id: "run", epoch: 0, startedAt: at }],
      events: [{ id: "event", kind: "follow", actor: TARGET.username, actorId: TARGET.webActorId, target: null,
        incoming: null, createdAt: at, evidence: "fixture" }],
      claims: [{ id: "claim", runId: "run", ownerId: "worker", eventId: "event", slot: 0,
        status: kind === "active-claim" ? "active" : "released", createdAt: at, endedAt: kind === "active-claim" ? null : at }],
      actions: kind === "unknown-native-effect" ? [{ id: "action", eventId: "event", claimId: "claim", step: "follow",
        effectKey: `follow:${TARGET.webActorId}`, status: "unknown", createdAt: at, armedAt: at, proof: null,
        childKey: null, textHash: null, grantId: null, episode: "fixture" }] : [],
      replies: [], grants: [], relations: [], checkpoints: [],
      holds: { web: kind === "provider-hold" ? NOW + 1000 : 0, graph: 0, restriction: null, epoch: 0 } };
    const before = JSON.stringify({ ...f.journal, nativeExchange }) + "\n";
    await writeFile(f.path, before);
    if (kind === "unknown-native-effect") expect(await confirmFinalComment(f.ports)).toBeNull();
    else await expect(confirmFinalComment(f.ports)).rejects.toMatchObject({
      reason: kind === "active-claim" ? "native_history_active_claim" : "native_history_hold",
    });
    expect(f.reads()).toBe(0);
    expect(await readFile(f.path, "utf8")).toBe(before);
  });

test.each(["missing-owner", "wrong-identity"] as const)("requires owner binding for %s", async kind => {
  const f = await fixture();
  const { owner: _owner, ...unbound } = f.ports;
  const ports = kind === "missing-owner" ? unbound : { ...f.ports,
    browser: { ...f.ports.browser, identity: async () => ({ status: "ok", value: "foreign_owner" } as const) } };
  expect(await confirmFinalComment(ports)).toMatchObject({ status: "blocked", outcome: { reason: "identity_mismatch" } });
  expect(f.reads()).toBe(0);
  expect(await readFile(f.path, "utf8")).toBe(f.before);
});

test.each(["identity_mismatch", "rate_limit", "instance", "unscoped"] as const)(
  "stops execution on %s read failures", async kind => {
    const f = await fixture();
    const result = await runInvitationFirst({ ...OPTIONS, queries: ["independent"] }, { ...f.ports, browser: {
      ...f.ports.browser, discover: async () => { throw new TypeError("Read failure must stop discovery"); },
      persistedReply: async () => ({ status: "blocked",
        reason: kind === "identity_mismatch" || kind === "rate_limit" ? kind : "missing_data", detail: "fixture",
        ...(kind === "unscoped" ? {} : { nativeScope: kind === "instance" ? "instance" : "target" }) }),
    } });
    expect(result.code).toBe(1);
    expect(result.value.status).toBe("blocked");
    if (kind !== "rate_limit") { expect(await readFile(f.path, "utf8")).toBe(f.before); return; }
    // 2026-11-25 ("스킵하기해 저런건"): the rate-limited record backs off, so the next run skips its read and proceeds.
    const journal = JSON.parse(await readFile(f.path, "utf8"));
    expect(journal.persistedReplyDeferrals).toMatchObject([{ postId: TARGET.id, attemptedAt: NOW - 600_000, failures: 1 }]);
    expect(journal.entries).toEqual(JSON.parse(f.before).entries);
    expect(await confirmFinalComment({ ...f.ports, browser: { ...f.ports.browser,
      persistedReply: async () => { throw new TypeError("a deferred record must not be read"); } } })).toBeNull();
  });

test("a rate-limited receipt read backs off every pending receipt, so the next run issues no receipt read", async () => {
  const f = await fixture();
  // A second uncertain comment on another target, older than the first.
  const [first] = f.journal.entries;
  const second = { ...first, postId: "8002", targetUsername: "second_target", targetWebId: "9002", attemptedAt: NOW - 700_000 };
  await writeFile(f.path, JSON.stringify({ ...f.journal, entries: [second, ...f.journal.entries] }) + "\n");
  let receiptReads = 0;
  const limited = { ...f.ports, browser: { ...f.ports.browser, persistedReply: async () => {
    receiptReads++;
    return { status: "blocked", reason: "rate_limit", detail: "native_read_provider_wait", nativeScope: "instance" } as const;
  } } };
  // This run honours the wait.
  expect(await confirmFinalComment(limited)).toMatchObject({ status: "blocked", outcome: { reason: "rate_limit" } });
  expect(receiptReads).toBe(1);
  // 2026-11-26: deferring only the read record let each later run stop on the next pending one.
  const journal = await f.store.read();
  expect(journal.persistedReplyDeferrals?.map(row => row.postId).toSorted()).toEqual([TARGET.id, "8002"]);
  expect(journal.entries).toEqual([second, first]);
  expect(await confirmFinalComment(limited)).toBeNull();
  expect(receiptReads).toBe(1);
});

test("a receipt confirmed after its backoff expires settles the comment and keeps the earlier backoff row", async () => {
  const f = await fixture();
  const limited = { ...f.ports, browser: { ...f.ports.browser, persistedReply: async () =>
    ({ status: "blocked", reason: "rate_limit", detail: "native_read_provider_wait", nativeScope: "instance" } as const) } };
  expect(await confirmFinalComment(limited)).toMatchObject({ status: "blocked", outcome: { reason: "rate_limit" } });
  // 2026-11-27: the first confirmation after a deferral failed every exchange save as invalid_journal.
  const later = NOW + 86_400_000;
  expect(await confirmFinalComment({ ...f.ports, now: () => later })).toMatchObject({ status: "recorded",
    entry: { status: "succeeded", comment: { status: "done", permalink: RECEIPT } } });
  const journal = await f.store.read();
  expect(journal.persistedReplyDeferrals).toMatchObject([{ postId: TARGET.id, failures: 1 }]);
  expect(journal.entries[0]).toMatchObject({ status: "succeeded", completedAt: later });
});

test.each(["before", "identity", "receipt", "locked-read"] as const)(
  "does not write when the clock rolls back at %s", async moment => {
    const f = await fixture();
    let clock = moment === "before" ? NOW - 700_000 : NOW, reads = 0;
    const result = await confirmFinalComment({ ...f.ports, now: () => clock, store: { ...f.store, read: async () => {
      const journal = await f.store.read();
      if (++reads === 2 && moment === "locked-read") clock = NOW - 700_000;
      return journal;
    } }, browser: { ...f.ports.browser, identity: async () => {
      if (moment === "identity") clock = NOW - 700_000;
      return { status: "ok", value: OWNER };
    }, persistedReply: async () => {
      if (moment === "receipt") clock = NOW - 700_000;
      return { status: "ok", value: { permalink: RECEIPT, parent: f.parent } };
    } } });
    expect(result).toEqual({ status: "clock_rollback", retryAt: NOW - 600_000 });
    expect(await readFile(f.path, "utf8")).toBe(f.before);
  });

test.each(["journal-clock", "text", "attempt"] as const)(
  "rejects a concurrent change to %s before saving the receipt", async kind => {
    const f = await fixture();
    let concurrent = "";
    const result = await confirmFinalComment({ ...f.ports, browser: { ...f.ports.browser, persistedReply: async () => {
      const entries = f.journal.entries.map(entry => ({ ...entry,
        ...(kind === "text" ? { comment: { status: "uncertain" as const, text: "other immutable text" } } : {}),
        ...(kind === "attempt" ? { attemptedAt: entry.attemptedAt + 1 } : {}) }));
      concurrent = JSON.stringify({ ...f.journal, entries, updatedAt: NOW - 1000 }) + "\n";
      await writeFile(f.path, concurrent);
      return { status: "ok", value: { permalink: RECEIPT, parent: f.parent } };
    } } });
    expect(result).toBeNull();
    expect(await readFile(f.path, "utf8")).toBe(concurrent);
  });

test("a failed durable settlement propagates and retains account ownership", async () => {
  const f = await fixture(), failure = new ReciprocityStateError("io");
  const result = confirmFinalComment({ ...f.ports, store: { ...f.store, save: async () => { throw failure; } } });
  await expect(result).rejects.toBe(failure);
  expect(await readFile(f.path, "utf8")).toBe(f.before);
  expect(await f.store.lock()).toBe(false);
});

test("a settled receipt is neither reread nor rewritten on another invocation", async () => {
  const f = await fixture(), inputs: unknown[] = [];
  await confirmFinalComment({ ...f.ports, browser: { ...f.ports.browser, persistedReply: async input => {
    inputs.push(input); return { status: "ok", value: { permalink: RECEIPT, parent: f.parent } };
  } } });
  const settled = await readFile(f.path, "utf8");
  const result = await confirmFinalComment({ ...f.ports, browser: { identity: async () => { throw new TypeError("Settled identity reread"); },
    persistedReply: async () => { throw new TypeError("Settled receipt reread"); } },
    store: { ...f.store, lock: async () => { throw new TypeError("Settled rewrite"); } } });
  expect(result).toBeNull();
  expect(inputs).toEqual([{ parentUsername: TARGET.username, parentId: TARGET.id, text: TEXT, since: NOW - 600_000 }]);
  expect(await readFile(f.path, "utf8")).toBe(settled);
});

test.each(["invitations", "all-interactions"] as const)(
  "%s leaves dry-run history and the receipt reader untouched", async route => {
    const f = await fixture(), options = { ...OPTIONS, execute: false };
    const result = route === "invitations" ? await runInvitationFirst(options, f.ports) : await runAllInteractions(options, f.ports);
    expect(result.value.status).toBe("deferred");
    expect(f.reads()).toBe(0);
    expect(await readFile(f.path, "utf8")).toBe(f.before);
  });

test.each(["inbound", "comment-first", "pending-action", "uncertain-action", "unknown-actor", "quarantine"] as const)(
  "does not read or reinterpret %s history", async kind => {
    const f = await fixture(), original = f.journal.entries[0];
    if (original === undefined || original.status !== "uncertain") throw new TypeError("Missing uncertain fixture entry");
    let entry: ReciprocityEntry = original;
    switch (kind) {
      case "inbound": { const { reengage: _discoveryOnly, ...rest } = original; entry = { ...rest, source: "inbound" }; break; }
      case "comment-first": entry = { ...original, order: "comment-first", actions: { follow: "pending", like: "pending", repost: "pending" } }; break;
      case "pending-action": entry = { ...original, actions: { ...original.actions, repost: "pending" } }; break;
      case "uncertain-action": entry = { ...original, actions: { ...original.actions, repost: "uncertain" } }; break;
      case "unknown-actor": { const { targetWebId: _id, ...legacy } = original; entry = legacy; break; }
      case "quarantine": break;
      default: kind satisfies never;
    }
    const journal: ReciprocityJournal = { ...f.journal, entries: [entry], ...(kind === "quarantine" ? { quarantines: [{
      accountId: ACCOUNT, postId: entry.postId, targetUsername: entry.targetUsername, attemptedAt: entry.attemptedAt, recordedAt: entry.attemptedAt,
    }] } : {}) };
    const before = JSON.stringify(journal) + "\n";
    await writeFile(f.path, before);
    expect(await confirmFinalComment(f.ports)).toBeNull();
    expect(f.reads()).toBe(0);
    expect(await readFile(f.path, "utf8")).toBe(before);
  });

test("the legacy comment-first resumer leaves the action-first attempt untouched", async () => {
  const f = await fixture();
  expect(await resumeCommentFirst(f.ports)).toBeNull();
  expect(f.reads()).toBe(0);
  expect(await readFile(f.path, "utf8")).toBe(f.before);
});

test.each(["invitations", "all-interactions"] as const)(
  "%s still checks independent discovery when receipt proof is target-local", async route => {
    const f = await fixture(), discovered: string[] = [];
    const ports = { ...f.ports, browser: { ...f.ports.browser, discover: async (query: string) => {
      discovered.push(query); return { status: "ok", value: [] } as const;
    }, persistedReply: async () => ({ status: "blocked", reason: "missing_data", detail: "absent", nativeScope: "target" } as const) } };
    const options = { ...OPTIONS, queries: ["independent"] };
    const result = route === "invitations" ? await runInvitationFirst(options, ports) : await runAllInteractions(options, ports);
    expect(result.code).toBe(0);
    expect(discovered).toEqual(["independent"]);
    expect(await readFile(f.path, "utf8")).toBe(f.before);
  });

test("a receipt read that spends its whole window backs off only that record, so the next run reaches independent work", async () => {
  const f = await fixture(), log = spyOn(console, "error").mockImplementation(() => {});
  onTestFinished(() => log.mockRestore());
  const discovered: string[] = [];
  let reads = 0;
  const ports = { ...f.ports, browser: { ...f.ports.browser,
    persistedReply: async (): Promise<never> => { reads++; throw new ExchangeDeadline(); },
    discover: async (query: string) => { discovered.push(query); return { status: "ok", value: [] } as const; } } };
  await expect(confirmFinalComment(ports)).rejects.toBeInstanceOf(ExchangeDeadline);
  const journal = await f.store.read();
  expect(journal.entries).toEqual(f.journal.entries);
  expect(journal.persistedReplyDeferrals).toEqual([{ postId: TARGET.id, attemptedAt: NOW - 600_000,
    targetUsername: TARGET.username, failedAt: NOW, failures: 1, retryAt: NOW + 6 * 3_600_000 }]);
  expect(log.mock.calls.map(call => JSON.parse(String(call[0])))).toEqual([{
    event: "comment_confirmation_read", postId: TARGET.id, attemptedAt: NOW - 600_000, status: "deadline", scope: "target" }]);
  const result = await runAllInteractions({ ...OPTIONS, queries: ["independent"] }, ports);
  expect(result.code).toBe(0);
  expect(reads).toBe(1);
  expect(discovered).toEqual(["independent"]);
});
