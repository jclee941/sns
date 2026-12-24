import { afterEach, beforeEach, expect, test } from "bun:test";
import { runNormalBrowser } from "../../../src/content/normal-browser-cli";
import type { NormalWorkerPorts } from "../../../src/content/normal-browser-cli";
import { createNormalPostStore } from "../../../src/content/normal-posts";
import type { NormalDraft } from "../../../src/content/normal-posts";
import { NORMAL_STYLE } from "../../../src/content/writer";
import { createTempDir, removeTempDir } from "../shared/temp-dir";

const NOW = Date.parse("2026-11-01T09:00:00Z"), ACCOUNT = "111", USERNAME = "demo_acct";
const saved = { ...process.env }, roots: string[] = [];
beforeEach(() => {
  for (const key of ["SNS_OPERATION_MODE", "SNS_WRITES_PAUSED", "SNS_WRITES_PAUSED_REASON", "SNS_ENGAGEMENT_RETRY_AT"])
    delete process.env[key];
});
afterEach(async () => {
  process.env = { ...saved };
  await Promise.all(roots.splice(0).map(root => removeTempDir(root)));
});

async function world(enabled: boolean, unresolved = false) {
  const root = await createTempDir("sns-auto-manual-");
  roots.push(root);
  const store = createNormalPostStore(root, ACCOUNT);
  const previous: NormalDraft = {
    id: "normal-previous", createdAt: new Date(NOW - 60_000).toISOString(),
    persona: "eunji", kind: "normal", main: "Previous original", reply: "", links: [], images: [],
    publishChannel: "browser", mainAttemptedAt: new Date(NOW - 1000).toISOString(),
    ...(unresolved ? { status: "publishing" as const } : {
      status: "published" as const, publishedAt: new Date(NOW - 1000).toISOString(),
      mainId: "9001", mainPermalink: `https://www.threads.com/@${USERNAME}/post/PreviousFixture`,
    }),
  };
  const queued: NormalDraft = {
    id: "normal-queued", createdAt: new Date(NOW).toISOString(), persona: "eunji", kind: "normal",
    normalStyle: NORMAL_STYLE, normalTheme: "reciprocity-invite", main: "A different invitation",
    reply: "", links: [], images: [], status: "draft",
  };
  if (!await store.lock()) throw new TypeError("Unexpected fixture lock");
  try { await store.save(previous); await store.save(queued); } finally { await store.unlock(); }
  const env: Record<string, string> = {
    SNS_OPERATION_MODE: "legacy-public", SNS_PERSONA: "eunji", THREADS_USERNAME: USERNAME, THREADS_USER_ID: ACCOUNT,
    ...(enabled ? { SNS_EUNJI_AUTO_POSTS_ENABLED: "true" } : {}),
  };
  let opened = 0, submitted = 0;
  const ports: NormalWorkerPorts = {
    dataDir: root, environment: async () => env, now: () => NOW,
    write: async () => { throw new TypeError("Queued fixture must be reused"); },
    publisher: async () => {
      opened += 1;
      return {
        publish: async () => {
          submitted += 1;
          return { status: "published", id: "9002", permalink: `https://www.threads.com/@${USERNAME}/post/NextFixture` };
        },
        close: async () => {},
      };
    },
  };
  return { store, env, ports, counts: () => ({ opened, submitted }) };
}

test("trusted autonomous policy makes manual legacy publication honor an already occupied KST day", async () => {
  // Given: a real published record and another genuine queued draft.
  const w = await world(true), before = await w.store.read();
  // When: the legacy manual browser command is executed under the same policy.
  const result = await runNormalBrowser(["run", "--execute", "--kind", "community"], w.ports);
  // Then: shared daily admission stops before a browser or intent is created.
  expect(result).toEqual({ code: 0, value: { status: "no_action", reason: "daily_cap_reached" } });
  expect(w.counts()).toEqual({ opened: 0, submitted: 0 });
  expect(await w.store.read()).toEqual(before);
});

test("a newly activated automatic day policy is rechecked before manual submission", async () => {
  // Given: the policy is enabled while a publisher is being opened.
  const w = await world(false), before = await w.store.read();
  let submitted = 0;
  const ports: NormalWorkerPorts = { ...w.ports, publisher: async () => {
    w.env["SNS_EUNJI_AUTO_POSTS_ENABLED"] = "true";
    return { publish: async () => { submitted += 1; return { status: "uncertain" }; }, close: async () => {} };
  } };
  // When: the existing manual command reaches its late admission boundary.
  const result = await runNormalBrowser(["run", "--execute", "--kind", "community"], ports);
  // Then: no public submit or durable intent slips past the changed policy.
  expect(result).toEqual({ code: 0, value: { status: "no_action", reason: "daily_cap_reached" } });
  expect(submitted).toBe(0);
  expect(await w.store.read()).toEqual(before);
});

test("an unresolved manual browser intent remains explicit and unchanged under automatic policy", async () => {
  // Given: the day contains a genuine unresolved browser reservation.
  const w = await world(true, true), before = await w.store.read();
  // When: another manual execution is requested.
  const result = await runNormalBrowser(["run", "--execute", "--kind", "community"], w.ports);
  // Then: the original unresolved contract, not a new attempt, is returned.
  expect(result).toEqual({ code: 1, value: { status: "unresolved", draftId: "normal-previous" } });
  expect(w.counts()).toEqual({ opened: 0, submitted: 0 });
  expect(await w.store.read()).toEqual(before);
});

test("legacy manual behavior stays unchanged when the autonomous daily policy is not granted", async () => {
  // Given: a legacy-public runtime without the new automatic policy.
  const w = await world(false);
  // When: its existing queued invitation is published.
  const result = await runNormalBrowser(["run", "--execute", "--kind", "community"], w.ports);
  // Then: no unrelated quota was added to legacy operation.
  expect(result).toMatchObject({ code: 0, value: { status: "published", draftId: "normal-queued" } });
  expect(w.counts()).toEqual({ opened: 1, submitted: 1 });
});
