import { expect, onTestFinished, test } from "bun:test";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { ThreadsBrowser } from "../../../src/engagement/browser";
import { createNativeApiReader } from "../../../src/engagement/native-api-read";
import { runAllInteractions } from "../../../src/engagement/reciprocity-browser-run";
import { createReciprocityStore, type ReciprocityEntry } from "../../../src/engagement/reciprocity-journal";
import { account, connection, harness, now, user } from "../native-api/read-fixture";
import { createTempDir, removeTempDir } from "../shared/temp-dir";

test("exchange reaches follower discovery after a posts wait without replaying the uncertain comment", async () => {
  const dataDir = await createTempDir("exchange-posts-wait-");
  onTestFinished(() => removeTempDir(dataDir));
  const entry = { source: "discovery", postId: "964", targetUsername: "actor", targetWebId: "200",
    attemptedAt: now - 100_000, status: "uncertain", comment: { status: "uncertain", text: "hello" },
    actions: { follow: "done", like: "done", repost: "done" } } as const satisfies ReciprocityEntry;
  const store = createReciprocityStore(dataDir, "7001");
  await writeFile(join(dataDir, "reciprocity-7001.json"), JSON.stringify({
    version: 1, accountId: "7001", updatedAt: entry.attemptedAt, entries: [entry],
  }));
  const h = harness({ byPath: { "/@actor": [user()] }, payloads: {
    BarcelonaProfileThreadsTabDirectQuery: [{ errors: [{ code: 1675004 }] }],
    BarcelonaFriendshipsFollowersTabQuery: [{ data: { user: { id: account.webId, followers: connection([]) } } }],
  } });
  const context = { ...h.context, dataDir };
  const forbidden = async (): Promise<never> => { throw new TypeError("unexpected effect"); };
  const browser: ThreadsBrowser = { ...createNativeApiReader(context).port,
    activityCards: async () => ({ status: "ok", value: { cards: 0, items: [], ignored: [] } }),
    plan: forbidden, planRepost: forbidden, like: forbidden, follow: forbidden, repost: forbidden, reply: forbidden,
    replyToComment: forbidden, planFollowBack: forbidden, followBack: forbidden, close: async () => {} };
  const result = await runAllInteractions({ owner: account.username, persona: "eunji", queries: [],
    limit: 10, execute: true, invitations: false }, { browser, store, owner: account.username, now: () => now });
  expect(result.code).toBe(0);
  expect(h.executions.map(row => row.name)).toEqual(["BarcelonaProfileThreadsTabDirectQuery", "BarcelonaFriendshipsFollowersTabQuery"]);
  expect((await store.read()).entries).toEqual([entry]);
});
