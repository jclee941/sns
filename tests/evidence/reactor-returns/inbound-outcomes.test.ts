import { expect, onTestFinished, test } from "bun:test";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { runIncomingComments } from "../../../src/engagement/incoming-comments";
import { createDiscoveryStore } from "../../../src/engagement/incoming-discovery";
import { createReciprocityStore } from "../../../src/engagement/reciprocity-journal";
import { NOW, OWNER, wireFixture } from "../web-api/fixture";

test("useful incoming work reports recorded while an unrelated inbound effect stays pending", async () => {
  const fixture = await wireFixture();
  onTestFinished(() => fixture.dispose());
  const pending = { source: "inbound", targetUsername: "pending_actor", targetWebId: "9999",
    postId: "123", attemptedAt: NOW - 2000, status: "uncertain",
    actions: { follow: "already", like: "uncertain", repost: "pending" } } as const;
  await writeFile(join(fixture.dir, "reciprocity-70007.json"), JSON.stringify({
    version: 1, accountId: "70007", updatedAt: NOW - 1000, entries: [pending],
  }));
  const store = createReciprocityStore(fixture.dir, "70007");
  const result = await runIncomingComments({ owner: OWNER.username, limit: 1, execute: true }, {
    browser: fixture.api, store, discovery: createDiscoveryStore(fixture.dir, "70007"), now: () => NOW,
    writeReply: async () => ({ source: "model", text: "반가워 또 얘기하자" }),
  });
  expect(result).toMatchObject({ code: 0, value: { status: "recorded", liked: 1, replied: 1, pending: [pending] } });
  expect(result.value).not.toHaveProperty("reason", "target_pending");
  expect((await store.read()).entries).toEqual([pending]);
});
