import { expect, onTestFinished, spyOn, test } from "bun:test";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createNativeApiEffects } from "../../../src/engagement/native-api-mutations";
import { createNativeApiReader } from "../../../src/engagement/native-api-read";
import { runReciprocityCli } from "../../../src/engagement/reciprocity-cli";
import { account, connection, harness, media, now, user } from "./read-fixture";
import { createTempDir, removeTempDir } from "../shared/temp-dir";

test.each([
  { identity: "healthy", code: 0 },
  { identity: "unavailable", code: 1 },
] as const)("exchange scopes an unreadable owner thread with $identity fresh identity (exit $code)", async ({ code, identity }) => {
  const owner = "demo_acct", profilePath = `/@${owner}`;
  const post = media("64", user(account.webId, owner)), parentPath = `${profilePath}/post/${post.code}`;
  const redirects = { [parentPath]: `${profilePath}/post/${media("65").code}` };
  const other = user("201", "independent");
  other.friendship_status.followed_by = false;
  const notification = { __typename: "XTHNotificationFeedRow", timestamp: now / 1000 - 5 };
  const h = harness({ viewer: { ...account, id: account.webId, username: owner }, redirects,
    byPath: { "/@independent": [other] }, payloads: {
      BarcelonaFriendshipsFollowersTabQuery: [{ data: { user: { id: account.webId, followers: connection([]) } } }],
      BarcelonaProfilePageDirectQuery: [{ data: { user: other } }],
      BarcelonaActivityFeedV2ListPaginationQuery: [{ data: { notifications: connection([
        { ...notification, notif_name: "text_post_app_like", story_type: 947, native_feed_type: 20,
          destination: `barcelona://media?username=${owner}&shortcode=${post.code}&id=${post.id}`,
          sender_users: connection([{ id: "200", username: "actor" }]) },
        { ...notification, notif_name: "text_post_app_user_followed", story_type: 946, native_feed_type: 3,
          destination: "barcelona://follower_list", sender_users: connection([{ id: other.pk, username: other.username }]) },
      ]) } }],
    } });
  const dataDir = await createTempDir("owner-thread-navigation-");
  onTestFinished(() => removeTempDir(dataDir));
  const file = join(dataDir, "reciprocity-7001.json");
  const before = JSON.stringify({ version: 1, accountId: "7001", updatedAt: now - 1, entries: [{
    source: "discovery", targetUsername: "pending", targetWebId: "300", postId: "999",
    attemptedAt: now - 100_000, status: "uncertain", actions: { follow: "done", like: "uncertain", repost: "pending" },
  }] });
  await writeFile(file, before);
  const output: unknown[] = [], diagnostics: unknown[] = [];
  const log = spyOn(console, "log").mockImplementation(line => { output.push(JSON.parse(String(line))); });
  const error = spyOn(console, "error").mockImplementation(line => { diagnostics.push(JSON.parse(String(line))); });
  onTestFinished(() => { log.mockRestore(); error.mockRestore(); });
  const forbidden = async (): Promise<never> => { throw new TypeError("unexpected browser transport or effect"); };
  const env = { SNS_PERSONA: "eunji", THREADS_USERNAME: owner, THREADS_USER_ID: "7001",
    SNS_BROWSER_ACCOUNT_ID: account.webId, SNS_REACTOR_RETURNS_ENABLED: "true", SNS_OPERATION_MODE: "review" };

  const exit = await runReciprocityCli(["run", "--execute", "--native-api", "--all-interactions"], {
    environment: async () => env, dataDir, now: () => now, browser: forbidden,
    nativeApi: async () => {
      const context = { ...h.context, account: { webId: account.webId, username: owner },
        navigate: async (path: string) => {
          await h.context.navigate(identity === "unavailable" && path === profilePath && h.navigations.includes(parentPath)
            ? "/challenge" : path);
        } };
      const reader = createNativeApiReader(context, undefined, async () => {});
      return { ...reader.port, ...reader.persona, ...createNativeApiEffects(context, reader), close: async () => {},
        follow: forbidden, like: forbidden, repost: forbidden, reply: forbidden, followBack: forbidden };
    },
  });

  expect(exit).toBe(code);
  expect(output).toEqual([expect.objectContaining(identity === "healthy" ? {
    status: "deferred", reason: "target_pending", skipped: [
      { username: "actor", reason: "native_read_navigation" },
      { username: "independent", reason: "native_read_not_follower" },
    ],
  } : { status: "blocked", reason: "missing_data", detail: "native_read_navigation" })]);
  expect(diagnostics).toContainEqual({ event: "native_read_navigation_diagnostic", mode: "post", readKind: "owner_thread",
    stage: "readiness", expectedRoute: "post", observedRoute: "post", documentChanged: false,
    navigationRetried: true, freshIdentity: identity === "healthy" ? "ok" : "navigation" });
  expect(h.navigations.filter(path => path === parentPath)).toEqual([parentPath, parentPath]);
  expect(h.navigations.includes("/@independent")).toBe(identity === "healthy");
  expect(await readFile(file, "utf8")).toBe(before);
});
