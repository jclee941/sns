import { expect, test } from "bun:test";
import { runInvitationFirst } from "../../../src/engagement/reciprocity-browser-run";
import { evaluateAcknowledgement } from "../../../src/engagement/reciprocity-journal";
import type { BrowserCandidate, IncomingComment } from "../../../src/engagement/browser";
import { createNativeApiReader } from "../../../src/engagement/native-api-read";
import { createNativeApiEffects } from "../../../src/engagement/native-api-mutations";
import { executeNativeReply } from "../../../src/engagement/native-api-reply-page";
import { connection, harness, media, now, user } from "../native-api/read-fixture";
import { ACCOUNT, fixture, NOW, options, OWNER, pending, post } from "./fixture";

test.each(["inner", "outer", "own reply", "unknown dispatch"] as const)(
  "native invitation admission handles %s before context and reservation and preserves unknown-effect isolation", async kind => {
    const f = await fixture([]);
    const first = media(), second = media("66", user("300", "bob"));
    first.caption = { text: "first target 스하리 = 반하리 같이 해요" };
    second.caption = { text: "second target 스하리 = 반하리 같이 해요" };
    const own = media("65", user("100", "owner"), 1);
    own.text_post_app_info.reply_to_author = { username: "actor" };
    const link = (p: ReturnType<typeof media>) => `https://www.threads.com/@${p.user.username}/post/${p.code}`;
    const inventory = (p: ReturnType<typeof media>, rows: unknown[], more = false) => ({
      data: { media: { id: p.id, text_post_app_info: {
        direct_replies: connection(rows, more, more ? "outer-next" : null),
      } } },
    });
    const refused = inventory(first, kind === "inner" ? [{ posts: connection([], true, "inner-next") }] :
      kind === "own reply" ? [{ posts: connection([own]) }] : [], kind === "outer");
    const profiles: unknown[] = [];
    const h = harness({ byPath: {
      [new URL(link(first)).pathname]: [first], "/@actor": [first.user],
      [new URL(link(second)).pathname]: [second], "/@bob": [second.user],
    }, payloads: { BarcelonaProfilePageDirectQuery: profiles, BarcelonaPostPageDirectRepliesRefetchQuery: [
      refused,
      ...Array.from({ length: 3 }, () => inventory(kind === "unknown dispatch" ? first : second, [])),
    ] } });
    const dispatched: string[] = [];
    const reserved: string[] = [];
    const context = { ...h.context, navigate: async (path: string) => {
      if (path === "/@actor" || path === "/@bob")
        profiles.push({ data: { user: path === "/@actor" ? first.user : second.user } });
      return h.context.navigate(path);
    } };
    const native = createNativeApiEffects({ ...context, page: { ...h.context.page, evaluate: async (fn, arg) => {
      if (fn.name === executeNativeReply.name) {
        dispatched.push("actor");
        expect((await f.store().read()).entries).toMatchObject([{
          targetUsername: "actor", status: "uncertain",
          actions: { follow: "done", like: "done", repost: "done" },
          comment: { status: "pending", text: "자주 소식 전하자" },
        }]);
        throw new Error("reply dispatched without receipt");
      }
      return h.context.page.evaluate(fn, arg);
    } } }, createNativeApiReader(context));
    const reader = createNativeApiReader(context);
    try {
      const candidates: BrowserCandidate[] = [];
      for (const row of [first, second]) {
        const found = await reader.post(link(row));
        if (found.status !== "ok") throw new Error("canonical fixture target");
        candidates.push(found.value.candidate);
      }
      const store = f.store();
      const result = await runInvitationFirst({ ...options, owner: "owner" }, {
        ...f.ports(), now: () => now, store: { ...store, save: async (journal, admission) => {
          const last = journal.entries.at(-1);
          if (last?.status === "intent" && journal.entries.length > (await store.read()).entries.length)
            reserved.push(last.targetUsername);
          return store.save(journal, admission);
        } }, browser: { ...f.browser, plan: native.plan,
          discover: async () => ({ status: "ok", value: candidates }),
          reply: async (target, text) => {
            expect(text).toBe(target.username === "bob" ? "함께 글 나누자" : "자주 소식 전하자");
            if (target.username === "actor") return native.reply(target, text);
            expect((await f.store().read()).entries).toMatchObject([{
              targetUsername: "bob", status: "uncertain",
              actions: { follow: "done", like: "done", repost: "done" },
              comment: { status: "pending", text: "함께 글 나누자" },
            }]);
            return { status: "done", permalink: "https://www.threads.com/@owner/post/Reply" };
          } },
      });
      const unknown = kind === "unknown dispatch";
      expect(result).toMatchObject({ code: unknown ? 1 : 0, value: { status: "recorded", entry: {
        targetUsername: unknown ? "actor" : "bob", status: unknown ? "uncertain" : "succeeded",
      } } });
      expect(reserved).toEqual([unknown ? "actor" : "bob"]);
      expect(dispatched).toEqual(unknown ? ["actor"] : []);
      const actor = unknown ? "actor" : "bob";
      expect(f.calls).toEqual([`follow:${actor}`, `like:${actor}`, `repost:${actor}`]);
      expect((await f.store().read()).entries).toHaveLength(1);
      expect(h.executions.filter(row => row.name === "BarcelonaPostPageDirectRepliesRefetchQuery")
        .every(row => row.variables.after === null)).toBe(true);
    } finally { await f.close(); }
  });

test.each(["bundle", "acknowledgement"] as const)(
  "standalone invitation discovery persists legacy %s identity before a renamed alias can consume its page budget", async kind => {
    const f = await fixture(kind === "bundle" ? [pending] : []);
    const proof = { commenter: "alice", replyId: "6001", replyPermalink: "https://www.threads.com/@alice/post/Comment",
      parentId: "6000", parentPermalink: `https://www.threads.com/@${OWNER}/post/Own`,
      repliedAt: NOW - 10, observedAt: NOW - 2 };
    try {
      if (kind === "acknowledgement") {
        const store = f.store();
        expect(await store.lock()).toBe(true);
        try {
          const plan = evaluateAcknowledgement(await store.read(), {
            accountId: ACCOUNT, proof, incomingText: "hello", text: "hello", now: NOW - 1,
          });
          if (plan.status !== "planned") throw new Error("fixture acknowledgement");
          await store.save(plan.journal);
          await store.save({ ...plan.journal, acknowledgements: [{ ...plan.acknowledgement,
            status: "uncertain", comment: { status: "uncertain", text: "hello" } }] });
        } finally { await store.unlock(); }
      }
      const before = await f.store().read(), pages: number[][] = [], lockedReads: boolean[] = [];
      const observedUnderLock = async () => {
        const other = f.store(), acquired = await other.lock();
        lockedReads.push(!acquired);
        if (acquired) await other.unlock();
      };
      const results: string[] = [];
      for (const [index, actor] of (["bob", "carol"] as const).entries()) {
        const selectedPages: number[] = [];
        pages.push(selectedPages);
        const browser = { ...f.browser, discover: async (_query: string, limit: number,
          include?: Parameters<typeof f.browser.discover>[2]) => {
          const accepted = [];
          const boundedPages = [[post("renamed", "8999")], [post(actor, String(8002 + index))]];
          for (const [page, rows] of boundedPages.entries()) {
            selectedPages.push(page);
            accepted.push(...rows.filter(row => include?.(row) !== false));
            if (accepted.length >= limit) break;
          }
          return { status: "ok" as const, value: accepted.slice(0, limit) };
        }, incomingComment: async (): Promise<{ status: "ok"; value: IncomingComment }> => {
          await observedUnderLock();
          const { observedAt: _observedAt, ...evidence } = proof;
          return { status: "ok", value: { body: "hello", replyLevel: 1,
            evidence: { ...evidence, commenterWebId: "9001" } } };
        } };
        const result = await runInvitationFirst({ ...options, limit: 1 }, {
          ...f.ports(), browser, store: f.store(), originalPost: async input => {
            expect(input).toEqual({ username: "alice", postId: "8001" });
            await observedUnderLock();
            return { status: "ok", value: post("alice", "8001") };
          },
        });
        results.push(result.value.status);
        f.tick();
      }
      expect(results).toEqual(["recorded", "recorded"]);
      expect(pages).toEqual([[0, 1], [0, 1]]);
      expect(lockedReads).toEqual([true]);
      expect(f.calls).toEqual(["follow:bob", "like:bob", "repost:bob", "reply:bob",
        "follow:carol", "like:carol", "repost:carol", "reply:carol"]);
      const after = await f.store().read();
      expect(after.actorIdentities).toHaveLength(1);
      expect(after.actorIdentities?.[0]).toMatchObject({ username: "alice", webId: "9001",
        kind: kind === "bundle" ? "bundle" : "reply",
        postId: kind === "bundle" ? "8001" : "6001",
        attemptedAt: kind === "bundle" ? pending.attemptedAt : NOW - 1 });
      if (kind === "bundle") expect(after.entries[0]).toEqual(before.entries[0]);
      else expect(after.acknowledgements).toEqual(before.acknowledgements);
      expect(after.quarantines).toBeUndefined();
      expect(after.followQuarantines).toBeUndefined();
    } finally { await f.close(); }
  });
