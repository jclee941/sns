import { expect, test } from "bun:test";
import { runIncomingCommentsCommand } from "../../../src/engagement/incoming-cli";
import { owedReturnCards, runAllInteractions } from "../../../src/engagement/reciprocity-browser-run";
import { createReciprocityStore, unresolvedRecord } from "../../../src/engagement/reciprocity-journal";
import { ACTOR, NOW, OWNER, wireFixture } from "../web-api/fixture";

test("a deadline-deferred return remains owed next turn without replaying its earning reply or losing pending actions", async () => {
  const fixture = await wireFixture(), store = createReciprocityStore(fixture.dir, "70007");
  fixture.original.caption.text = "오늘도 스하리 같이 해요";
  const previous = process.env.SNS_COMMENTS_DEADLINE_AT;
  const deadlineAt = NOW + 600_000, cutoff = deadlineAt - 240_000;
  process.env.SNS_COMMENTS_DEADLINE_AT = String(deadlineAt);
  let at = NOW + 299_000, nextTurn = false;
  const effects: string[] = [];
  const browser = { ...fixture.api,
    close: async () => {},
    replyToComment: async (...args: Parameters<typeof fixture.api.replyToComment>) => {
      const sent = await fixture.api.replyToComment(...args);
      at = cutoff - 1;
      return sent;
    },
    plan: async () => ({ status: "ok" as const, value: { follow: "ready" as const, like: "ready" as const } }),
    planRepost: async () => ({ status: "ok" as const, value: "ready" as const }),
    follow: async () => { effects.push("follow"); at += 30_000; return { status: "done" as const }; },
    like: async () => {
      // This is the rejected hook's truthful no-dispatch response, not dispatch uncertainty.
      if (!nextTurn && at >= cutoff) return { status: "blocked" as const,
        reason: "missing_data" as const, detail: "deadline_no_dispatch" };
      effects.push("like"); return { status: "done" as const };
    },
    repost: async () => { effects.push("repost"); return { status: "done" as const }; },
  };
  try {
    const first = await runIncomingCommentsCommand({
      env: { SNS_BROWSER_ACCOUNT_ID: OWNER.webId },
      binding: { persona: "eunji", accountId: "70007", accountNamespace: "app", username: OWNER.username },
      store, limit: 1, execute: true,
    }, { environment: async () => ({}), dataDir: fixture.dir, now: () => at, webApi: async () => browser,
      writeReply: async () => ({ source: "model", text: "소식 나누니 반가워" }) });
    const before = await store.read();
    // Before the fix this is zero: follow:done plus a rejected pending suffix permanently consumes both actor and proof.
    expect(owedReturnCards(before, { owner: OWNER.username, now: at }).map(card => card.commenter)).toEqual([ACTOR.username]);
    expect(first).toMatchObject({ code: 0, value: { returns: [{ status: "deferred", reason: "deadline" }] } });
    expect(before.entries).toEqual([]);
    expect(effects).toEqual([]);
    expect(unresolvedRecord(before)).toBeUndefined();

    nextTurn = true;
    at = deadlineAt + 1;
    const nextStore = createReciprocityStore(fixture.dir, "70007");
    const second = await runAllInteractions({
      owner: OWNER.username, persona: "eunji", queries: [], limit: 3, execute: true, invitations: false,
    }, { browser, store: nextStore, now: () => at, owner: OWNER.username, incomingCommentOwner: "dedicated" });
    const after = await nextStore.read();
    expect(second).toMatchObject({ code: 0, value: { status: "recorded", entry: { status: "succeeded" } } });
    expect(effects).toEqual(["follow", "like", "repost"]);
    expect(after.entries).toMatchObject([{ actions: { follow: "done", like: "done", repost: "done" } }]);
    expect(after.acknowledgements).toEqual(before.acknowledgements);
    expect(after.commentLikes).toEqual(before.commentLikes);
    expect(fixture.effects.map(effect => effect.kind)).toEqual(["like", "reply"]);
    expect(owedReturnCards(after, { owner: OWNER.username, now: at })).toEqual([]);
    expect(unresolvedRecord(after)).toBeUndefined();
  } finally {
    if (previous === undefined) delete process.env.SNS_COMMENTS_DEADLINE_AT;
    else process.env.SNS_COMMENTS_DEADLINE_AT = previous;
    await fixture.dispose();
  }
});
