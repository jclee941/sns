import { expect, test } from "bun:test";
import { runIncomingComments } from "../../../src/engagement/incoming-comments";
import { createReciprocityStore } from "../../../src/engagement/reciprocity-journal";
import { createDiscoveryStore } from "../../../src/engagement/incoming-discovery";
import type { BrowserBlocked } from "../../../src/engagement/browser";
import { ACTOR, NOW, OWNER, media, wireFixture } from "../web-api/fixture";

test.each([
  { reason: "missing_data", detail: "native_read_reply_inventory_incomplete", continues: true },
  { reason: "missing_data", detail: "native_read_reply_thread", continues: false },
  { reason: "identity_mismatch", detail: "native_read_reply_inventory_incomplete", continues: false },
  { reason: "rate_limit", detail: "native_read_reply_inventory_incomplete", continues: false },
  { reason: "browser_error", detail: "native_read_reply_inventory_incomplete", continues: false },
] as const)("only exact target inventory incompleteness can defer and continue: $reason/$detail", async ({ reason, detail, continues }) => {
  const web = await wireFixture();
  try {
    const later = media("1201", "91201", ACTOR, web.own.pk, "반가워", 1);
    web.posts.set(later.pk, later); web.parents.set(later.pk, web.own.pk);
    const calls: string[] = [], store = createReciprocityStore(web.dir, "70007");
    const first: BrowserBlocked = { status: "blocked", reason, detail, ...(reason === "rate_limit" ? { retryAt: NOW + 60_000 } : {}) };
    const result = await runIncomingComments({ owner: OWNER.username, limit: 2, execute: true }, {
      browser: { ...web.api, replyToComment: async (comment, text) => {
        calls.push(comment.evidence.replyId);
        return comment.evidence.replyId === web.incoming.fbid ? first : web.api.replyToComment(comment, text);
      } },
      replyTransport: "web", store, discovery: createDiscoveryStore(web.dir, "70007"), now: () => NOW,
      notifications: [web.incoming, later].map(post => ({
        id: post.fbid, path: new URL(web.candidate(post).permalink).pathname, commenter: ACTOR.username,
      })),
      writeReply: async (_body, context) => {
        expect(context.previousReplies).toEqual([]);
        return { text: "반가워 또 얘기하자", source: "model" };
      },
    });
    expect(calls).toEqual(continues ? [web.incoming.fbid, later.fbid] : [web.incoming.fbid]);
    expect(web.effects.filter(value => value.kind === "reply")).toEqual(continues ? [{ kind: "reply", target: later.pk }] : []);
    expect((await store.read()).acknowledgements?.[0]).toMatchObject({ status: "rejected" });
    if (continues) expect(result).toMatchObject({ code: 0, value: { deferred: 1, replied: 1, failed: 0 } });
    if (reason === "identity_mismatch") expect(result).toMatchObject({ code: 1, value: { status: "blocked" } });
    if (reason === "rate_limit") expect(result).toMatchObject({ code: 1, value: { waits: [{ provider: "web", retryAt: NOW + 60_000 }] } });
  } finally { await web.dispose(); }
});
