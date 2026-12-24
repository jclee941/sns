import { expect, test } from "bun:test";
import { candidates } from "../../../src/engagement/incoming-candidates";
import { createNativeApiReader } from "../../../src/engagement/native-api-read";
import { harness, keyed, media, now, user } from "./read-fixture";

const journal = { version: 1 as const, accountId: "7001", updatedAt: 0, entries: [] };

test.each(["pending", "discovered"] as const)(
  "%s candidates retain the zero sentinel through canonical native comment reads",
  async source => {
    const child = media("65", user(), 1), owner = media("64", user("100", "owner"));
    const path = `/@actor/post/${child.code}`;
    const row = { id: child.fbid, path, commenter: "actor" };
    const target = candidates(journal, {
      activity: [],
      pending: source === "pending" ? [row] : [],
      discovered: source === "discovered" ? [row] : [],
    })[0];
    if (target === undefined) throw new Error("missing incoming candidate");

    const h = harness({ byPath: {
      [path]: [child, keyed(child, [owner], [owner.pk])],
      [`/@owner/post/${owner.code}`]: [owner],
    } });
    expect(target.cardAt).toBe(0);
    expect(await createNativeApiReader(h.context).port.incomingCommentState({
      commenter: target.commenter, replyPath: target.path, cardAt: target.cardAt,
    }))
      .toMatchObject({ status: "ok", value: { replyLevel: 1, comment: { replyLevel: 1, evidence: {
        commenter: "actor", parentId: owner.fbid, replyId: child.fbid,
      } } } });
    expect(h.navigations).toEqual([path, path, `/@owner/post/${owner.code}`]);
    expect(h.executions).toEqual([]);
  },
);

test.each([
  { label: "negative", cardAt: -1 },
  { label: "noninteger", cardAt: 1.5 },
  { label: "future", cardAt: now + 1 },
])("$label timestamps remain invalid before navigation", async ({ cardAt }) => {
  const h = harness();
  expect(await createNativeApiReader(h.context).port.incomingCommentState({
    commenter: "actor", replyPath: "/@actor/post/BA", cardAt,
  })).toMatchObject({ status: "blocked", reason: "invalid_input", detail: "native_read_reply_card" });
  expect(h.navigations).toEqual([]);
});

test("zero does not weaken exact commenter or account identity checks", async () => {
  const child = media("65", user(), 1), owner = media("64", user("100", "owner"));
  const path = `/@actor/post/${child.code}`;
  const target = candidates(journal, { activity: [], pending: [{ id: child.fbid, path, commenter: "actor" }], discovered: [] })[0];
  if (target === undefined) throw new Error("missing incoming candidate");
  const byPath = {
    [path]: [child, keyed(child, [owner], [owner.pk])],
    [`/@owner/post/${owner.code}`]: [owner],
  };

  const mismatchedCommenter = harness({ byPath });
  expect(await createNativeApiReader(mismatchedCommenter.context).port.incomingCommentState({
    commenter: "other", replyPath: target.path, cardAt: target.cardAt,
  })).toMatchObject({ status: "blocked", reason: "invalid_input", detail: "native_read_reply_card" });
  expect(mismatchedCommenter.navigations).toEqual([]);

  const mismatchedAccount = harness({ byPath, viewer: { id: "999", username: "owner" } });
  expect(await createNativeApiReader(mismatchedAccount.context).port.incomingCommentState({
    commenter: target.commenter, replyPath: target.path, cardAt: target.cardAt,
  }))
    .toMatchObject({ status: "blocked", reason: "identity_mismatch" });
  expect(mismatchedAccount.navigations).toEqual([path]);
  expect(mismatchedAccount.executions).toEqual([]);
});

test.each([
  { label: "owner id", author: user("999", "owner"), detail: "native_read_comment_parent", readsParent: true },
  { label: "owner username", author: user("100", "other"), detail: "native_read_parent_level", readsParent: false },
])("zero still requires the exact canonical parent $label", async ({ author, detail, readsParent }) => {
  const child = media("65", user(), 1), owner = media("64", author);
  const path = `/@actor/post/${child.code}`;
  const target = candidates(journal, { activity: [], pending: [{ id: child.fbid, path, commenter: "actor" }], discovered: [] })[0];
  if (target === undefined) throw new Error("missing incoming candidate");
  const h = harness({ byPath: {
    [path]: [child, keyed(child, [owner], [owner.pk])],
    [`/@${author.username}/post/${owner.code}`]: [owner],
  } });
  expect(await createNativeApiReader(h.context).port.incomingCommentState({
    commenter: target.commenter, replyPath: target.path, cardAt: target.cardAt,
  }))
    .toMatchObject({ status: "blocked", reason: "missing_data", detail });
  expect(h.navigations).toEqual(readsParent
    ? [path, path, `/@owner/post/${owner.code}`]
    : [path, path]);
});
