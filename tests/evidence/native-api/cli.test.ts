import { expect, onTestFinished, spyOn, test } from "bun:test";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createHmac } from "node:crypto";
import type { NormalDraft } from "../../../src/content/normal-posts";
import { INVITE_PHOTO_STYLE, INVITE_THEME } from "../../../src/content/invitation-photo";
import { approveReviewCandidate, beginReviewDelivery, createReviewCandidate, settleReviewDelivery } from "../../../src/review/review";
import { createThreadsHttp } from "../../../src/integrations/threads-http";
import { createThreadsWebhookHandler } from "../../../src/integrations/threads-webhook";
import { createThreadsWebhookInbox } from "../../../src/integrations/threads-webhook-inbox";
import { readNotices } from "../../../src/engagement/threads-notices";
import { runReciprocityCli } from "../../../src/engagement/reciprocity-cli";
import { EngagementConfigError } from "../../../src/engagement/api";
import { EngagementStateError } from "../../../src/engagement/journal";
import { createReciprocityStore, evaluateFollowReturn, evaluateReciprocity, ReciprocityStateError } from "../../../src/engagement/reciprocity-journal";
import { NativeHistoryError } from "../../../src/engagement/native-history";
import { BrowserLoginConfigError } from "../../../src/engagement/browser-login-config";
import { PersonaConfigError } from "../../../src/config/personas";
import { ReciprocityCommentError } from "../../../src/content/writer";
import { createNativeApiReader } from "../../../src/engagement/native-api-read";
import { createNativeApiEffects } from "../../../src/engagement/native-api-mutations";
import { recordFollowerSnapshot } from "../../../src/engagement/follower-snapshot";
import { rankUnfollows } from "../../../src/engagement/unfollow-policy";
import type { NativeApiOptions } from "../../../src/engagement/native-api-types";
import { account, connection, harness, media, now, user } from "./read-fixture";
import { OWNER, wireFixture, NOW } from "../web-api/fixture";
import { graphWire } from "../official-incoming/fixture";
import { createTempDir, removeTempDir } from "../shared/temp-dir";

const owner = "demo_acct";
const env = { SNS_PERSONA: "eunji", THREADS_USERNAME: owner, THREADS_USER_ID: "7001",
  SNS_BROWSER_ACCOUNT_ID: "100", SNS_REACTOR_RETURNS_ENABLED: "true", SNS_INVITATION_FIRST_ENABLED: "true",
  SNS_OPERATION_MODE: "review" };
async function fixture(extra: Readonly<Record<string, string>> = {}, settings: { readonly wrongViewer?: boolean; readonly absent?: boolean } = {}) {
  const dataDir = await createTempDir("native-cli-");
  onTestFinished(() => removeTempDir(dataDir));
  const output: unknown[] = [], calls: string[] = [];
  const diagnostics: unknown[] = [];
  const log = spyOn(console, "log").mockImplementation(text => { output.push(JSON.parse(String(text))); });
  const error = spyOn(console, "error").mockImplementation(text => { diagnostics.push(JSON.parse(String(text))); });
  onTestFinished(() => { log.mockRestore(); error.mockRestore(); });
  const h = harness({ viewer: { id: settings.wrongViewer ? "999" : "100", username: owner },
    missing: settings.absent ? ["BarcelonaFriendshipsFollowersTabQuery"] : [],
    payloads: {
      BarcelonaFriendshipsFollowersTabQuery: [{ data: { user: { id: "100", followers: connection([]) } } }],
      BarcelonaActivityFeedV2ListPaginationQuery: [{ data: { notifications: connection([]) } }],
    } });
  const forbidden = async (): Promise<never> => { calls.push("secondary"); throw new TypeError("secondary transport"); };
  const ports = {
    environment: async () => ({ ...env, ...extra }), dataDir, now: () => now,
    browser: forbidden, webApi: forbidden, officialHttp: () => { throw new TypeError("official transport"); },
    nativeApi: async (options: NativeApiOptions) => {
      calls.push("native");
      expect(options.expectedBrowserId).toBe("100");
      expect(options.expectedUsername).toBe(owner);
      const context = { ...h.context, account: { ...account, username: owner } };
      const reader = createNativeApiReader(context);
      return { ...reader.port, ...reader.persona, ...createNativeApiEffects(context, reader), close: async () => { calls.push("closed"); } };
    },
    writeReply: async () => ({ source: "model" as const, text: "thanks" }),
  };
  return { ports, calls, output, diagnostics, h };
}

test.each(["--web-api", "--browser-only"])("native conflict with %s fails before configuration or connection", async conflict => {
  const f = await fixture();
  let reads = 0;
  const code = await runReciprocityCli(["run", "--native-api", conflict, "--all-interactions", "--execute"],
    { ...f.ports, environment: async () => { reads++; return env; } });
  expect(code).toBe(1);
  expect(f.output).toEqual([{ status: "error", reason: "transport", transport: "native-api" }]);
  expect(f.diagnostics).toEqual([]);
  expect([reads, f.calls.length]).toEqual([0, 0]);
});

test("disabled followers unfollow execution plans legacy targets without reservation or dispatch", async () => {
  const f = await fixture({ SNS_UNFOLLOW_ENABLED: "false" }), store = createReciprocityStore(f.ports.dataDir, "7001");
  await store.lock();
  const plan = evaluateReciprocity(await store.read(), { accountId: "7001", source: "discovery",
    targetUsername: "actor", targetWebId: "200", postId: "900", now: now - 2 * 86_400_000, cap: null });
  if (plan.status !== "planned") throw new Error(plan.status);
  await store.save(plan.journal, { cap: null });
  await store.save({ ...plan.journal, updatedAt: plan.entry.attemptedAt + 1, entries: [{
    ...plan.entry, status: "succeeded", completedAt: plan.entry.attemptedAt + 1,
    actions: { follow: "done", like: "done", repost: "done" },
  }] });
  await store.unlock();
  const before = await readFile(join(f.ports.dataDir, "reciprocity-7001.json"), "utf8");
  let writes = 0, reads = 0;
  expect(await runReciprocityCli(["run", "--native-api", "--followers-only", "--execute"], {
    ...f.ports, nativeApi: async options => ({
      ...await f.ports.nativeApi(options),
      relationship: async target => { reads++; return { status: "ok", value: {
        ownerId: "100", ownerUsername: owner, targetId: target.id, targetUsername: target.username, observedAt: now,
        relation: { following: true, followedBy: false, outgoingRequest: false },
      } }; },
      unfollow: async () => { writes++; throw new Error("unproven contract dispatched"); },
    }),
  })).toBe(0);
  expect(reads).toBe(0);
  expect(writes).toBe(0);
  const current = await store.read();
  expect(await readFile(join(f.ports.dataDir, "reciprocity-7001.json"), "utf8")).toBe(before);
  expect(current.unfollows).toBeUndefined();
  expect(await store.followerSnapshot!.read()).toBeUndefined();
});

test("unfollow plan command stays local and rejects execute", async () => {
  const f = await fixture();
  expect(await runReciprocityCli(["unfollow", "plan"], f.ports)).toBe(0);
  expect(f.output[0]).toMatchObject({ status: "planned", reportOnly: true, enabled: false, candidates: [] });
  expect(await runReciprocityCli(["unfollow", "plan", "--execute"], f.ports)).toBe(1);
  expect(f.calls).toEqual([]);
});
test("a successful nonempty follower read persists only the snapshot sidecar", async () => {
  const f = await fixture(), store = createReciprocityStore(f.ports.dataDir, "7001");
  let scans = 0;
  expect(await runReciprocityCli(["run", "--native-api", "--followers-only", "--execute"], {
    ...f.ports, nativeApi: async options => ({
      ...await f.ports.nativeApi(options),
      followers: async () => { scans++; return { status: "ok", value: {
        ownerId: "100", ownerUsername: owner, pages: 1, complete: true, malformed: 0,
        members: [{ id: "200", username: "actor", relation: { following: true, followedBy: true, outgoingRequest: false } }],
      } }; },
    }),
  })).toBe(0);
  expect(scans).toBe(1);
  expect(await store.followerSnapshot!.read()).toMatchObject({ ownerId: "100", ownerUsername: owner,
    observedAt: now, members: [{ id: "200", firstSeen: now, lastSeen: now }] });
  expect(await Bun.file(join(f.ports.dataDir, "reciprocity-7001.json")).exists()).toBe(false);
});
test("enabled native followers execute unfollow and persist a snapshot despite an unrelated pending inbound bundle", async () => {
  const f = await fixture({ SNS_UNFOLLOW_ENABLED: "true" }), store = createReciprocityStore(f.ports.dataDir, "7001");
  await store.lock();
  const stale = evaluateReciprocity(await store.read(), { accountId: "7001", source: "discovery",
    targetUsername: "actor", targetWebId: "200", postId: "900", now: now - 10 * 86_400_000, cap: null });
  if (stale.status !== "planned") throw new Error(stale.status);
  await store.save(stale.journal, { cap: null });
  await store.save({ ...stale.journal, updatedAt: stale.entry.attemptedAt + 1, entries: [{
    ...stale.entry, status: "succeeded", completedAt: stale.entry.attemptedAt + 1,
    actions: { follow: "done", like: "done", repost: "done" },
  }] });
  const pending = evaluateReciprocity(await store.read(), { accountId: "7001", source: "inbound",
    targetUsername: "pending_actor", targetWebId: "800", postId: "980", now: now - 86_400_000, cap: null });
  if (pending.status !== "planned") throw new Error(pending.status);
  await store.save(pending.journal, { cap: null });
  await store.save({ ...pending.journal, entries: pending.journal.entries.map(e =>
    e === pending.entry ? { ...e, status: "uncertain" as const } : e) });
  await store.unlock();
  const before = (await store.read()).entries;
  const targets: string[] = [];
  const proof = (target: { id: string; username: string }, following: boolean) => ({
    ownerId: "100", ownerUsername: owner, targetId: target.id, targetUsername: target.username, observedAt: now,
    relation: { following, followedBy: false, outgoingRequest: false },
  });
  expect(await runReciprocityCli(["run", "--native-api", "--followers-only", "--execute"], {
    ...f.ports, nativeApi: async options => ({
      ...await f.ports.nativeApi(options),
      followers: async () => ({ status: "ok", value: {
        ownerId: "100", ownerUsername: owner, pages: 1, complete: true, malformed: 0,
        members: [{ id: "800", username: "pending_actor", relation: { following: false, followedBy: true, outgoingRequest: false } }],
      } }),
      planFollowBack: async () => { throw new Error("pending target replayed"); },
      followBack: async () => { throw new Error("pending target replayed"); },
      relationship: async target => ({ status: "ok", value: proof(target, true) }),
      unfollow: async target => { targets.push(target.id); return { status: "done", proof: proof(target, false) }; },
    }),
  })).toBe(0);
  expect(f.output.at(-1)).toMatchObject({ status: "deferred", reason: "target_pending" });
  expect(f.diagnostics).toContainEqual({ event: "unfollow_execution", status: "recorded", attempted: 1, done: 1 });
  expect(targets).toEqual(["200"]);
  expect((await store.read()).entries).toEqual(before);
  expect((await store.read()).unfollows?.[0]).toMatchObject({ status: "succeeded", targetId: "200" });
  expect(await store.followerSnapshot!.read()).toMatchObject({ observedAt: now, members: [{ id: "800" }] });
});

test("a candidate profile resource timeout is reported and retried later while followers finish successfully", async () => {
  const f = await fixture({ SNS_UNFOLLOW_ENABLED: "true" }), store = createReciprocityStore(f.ports.dataDir, "7001");
  await store.lock();
  for (let i = 0; i < 2; i++) {
    const plan = evaluateReciprocity(await store.read(), { accountId: "7001", source: "discovery",
      targetUsername: `actor${i}`, targetWebId: String(200 + i), postId: String(900 + i),
      now: now - 10 * 86_400_000 + i * 1000, cap: null });
    if (plan.status !== "planned") throw new Error(plan.status);
    await store.save(plan.journal, { cap: null });
    await store.save({ ...plan.journal, updatedAt: plan.entry.attemptedAt + 1,
      entries: plan.journal.entries.map(e => e === plan.entry ? {
        ...e, status: "succeeded", completedAt: e.attemptedAt + 1,
        actions: { follow: "done", like: "done", repost: "done" },
      } : e) });
  }
  const pending = evaluateFollowReturn(await store.read(), { accountId: "7001", targetId: "800",
    targetUsername: "pending_actor", followedBy: true, observedAt: now - 86_400_000, now: now - 86_400_000 });
  if (pending.status !== "planned") throw new Error(pending.status);
  await store.save(pending.journal);
  await store.save({ ...pending.journal, followReturns: [{ ...pending.followReturn, status: "uncertain", action: "uncertain" }] });
  await store.unlock();
  const before = await store.read(), targets: string[] = [];
  const query = "BarcelonaProfilePageDirectQuery";
  const artifact = { kind: "Request", params: { id: "123456789", name: query, operationKind: "query" },
    operation: { argumentDefinitions: ["userID", "showLinkedIGStats"].map(name => ({ name })) } };
  const h = harness({
    viewer: { id: "100", username: owner },
    nativeModules: {
      get [`${query}.graphql`]() { return h.navigations.at(-1) === "/@actor0" ? undefined : artifact; },
      get [`${query}.threads.graphql`]() { return h.navigations.at(-1) === "/@actor0" ? undefined : artifact; },
      JSResourceForInteraction: () => ({ load: () => new Promise<void>(() => {}) }),
    },
    readiness: { event: "timeout", initialReadyState: "complete", scripts: [] },
    payloads: { [query]: [{ data: { user: { ...user("201", "actor1"),
      friendship_status: { followed_by: false, following: true, outgoing_request: false } } } }] },
  });
  const reader = createNativeApiReader({ ...h.context, account: { webId: "100", username: owner } });
  const code = await runReciprocityCli(["run", "--native-api", "--followers-only", "--execute"], {
    ...f.ports, nativeApi: async options => ({
      ...await f.ports.nativeApi(options),
      // Match the SDK's page RPC serialization across the fixture's VM boundary.
      relationship: async target => {
        // The pending follow-back recovery reads the exact profile: still not following, so it stays pending.
        if (target.id === "800") return { status: "ok", value: { ownerId: "100", ownerUsername: owner, observedAt: now,
          targetId: "800", targetUsername: "pending_actor",
          relation: { following: false, followedBy: true, outgoingRequest: false } } };
        const result = await reader.port.relationship!(target);
        return result.status === "ok" ? { ...result, value: structuredClone(result.value) } : result;
      },
      followers: async () => ({ status: "ok", value: {
        ownerId: "100", ownerUsername: owner, pages: 1, complete: true, malformed: 0,
        members: [{ id: "800", username: "pending_actor", relation: { following: false, followedBy: true, outgoingRequest: false } }],
      } }),
      planFollowBack: async () => ({ status: "ok", value: "ready" }),
      followBack: async () => { throw new Error("pending target replayed"); },
      unfollow: async target => {
        targets.push(target.id);
        return { status: "done", proof: { ownerId: "100", ownerUsername: owner, targetId: target.id,
          targetUsername: target.username, observedAt: now,
          relation: { following: false, followedBy: false, outgoingRequest: false } } };
      },
    }),
  });
  expect(code, JSON.stringify({ output: f.output, diagnostics: f.diagnostics, navigations: h.navigations })).toBe(0);
  expect(h.navigations).toEqual(["/@actor0", "/@actor1"]);
  expect(targets).toEqual(["201"]);
  expect(f.diagnostics).toContainEqual({ event: "unfollow_execution", status: "recorded", attempted: 1, done: 1,
    skipped: [{ targetId: "200", targetUsername: "actor0", reason: "missing_data", detail: "native_read_module_unavailable" }] });
  const after = await store.read();
  expect(after.entries).toEqual(before.entries);
  expect(after.followReturns).toEqual(before.followReturns);
  expect(after.unfollows?.map(e => e.targetId)).toEqual(["201"]);
  expect(await store.followerSnapshot!.read()).toMatchObject({ observedAt: now });
  // A skipped read reserves nothing, so the next run can read that candidate again.
  expect(rankUnfollows(after, { persona: "eunji", ownerId: "100", ownerUsername: owner,
    now: now + 86_400_000, holdUntil: 0, snapshot: await store.followerSnapshot!.read() }))
    .toContainEqual(expect.objectContaining({ target: expect.objectContaining({ id: "200" }), ready: true }));
});

test.each([{ complete: false, malformed: 0 }, { complete: true, malformed: 1 }])(
  "incomplete or malformed follower runs retain the previous snapshot", async status => {
    const f = await fixture(), store = createReciprocityStore(f.ports.dataDir, "7001");
    const initial = { ownerId: "100", ownerUsername: owner, members: [{
      id: "200", username: "actor", relation: { following: true, followedBy: true, outgoingRequest: false },
    }], pages: 1, complete: true, malformed: 0 };
    await store.lock();
    const prior = recordFollowerSnapshot(undefined, initial, { ownerId: "100", ownerUsername: owner, now: now - 1 })!;
    await store.followerSnapshot!.save(prior);
    await store.unlock();
    let scans = 0;
    expect(await runReciprocityCli(["run", "--native-api", "--followers-only", "--execute"], {
      ...f.ports, nativeApi: async options => ({
        ...await f.ports.nativeApi(options),
        followers: async () => { scans++; return { status: "ok", value: { ...initial, ...status, members: [] } }; },
      }),
    })).toBe(0);
    expect(scans).toBe(1);
    expect(await store.followerSnapshot!.read()).toEqual(prior);
  });

test("read-only discovery reports selected post metadata without serializing private image payloads", async () => {
  const f = await fixture();
  const candidate = {
    id: "1", username: "alice", webActorId: "200", text: "스하리",
    permalink: "https://www.threads.com/@alice/post/B",
    evidence: { publishedAt: now - 1000, textOnly: false, mediaType: 1 as const,
      quoted: false, canReply: true, replied: false, reposted: false },
    imageContext: { status: "ready" as const, source: "threads-native-api" as const,
      observerWebId: "100", observerUsername: owner, authorWebId: "200", authorUsername: "alice",
      permalink: "https://www.threads.com/@alice/post/B", observedAt: now,
      images: [{ dataUrl: "data:image/png;base64,PRIVATE_PIXEL_CANARY", mimeType: "image/png" as const,
        sha256: "a".repeat(64), width: 1, height: 1 }] },
  };
  const code = await runReciprocityCli(["run", "--native-api", "--invitation-first"], {
    ...f.ports,
    nativeApi: async options => ({
      ...await f.ports.nativeApi(options),
      discover: async () => ({ status: "ok" as const, value: [candidate] }),
      accountQualityEvidence: async () => ({ status: "ok" as const, value: {} }),
      originalPost: async () => ({ status: "ok" as const, value: candidate }),
      plan: async () => ({ status: "ok" as const, value: { follow: "ready" as const, like: "ready" as const } }),
      planRepost: async () => ({ status: "ok" as const, value: "ready" as const }),
    }),
  });
  expect(code).toBe(0);
  expect(f.output).toMatchObject([{ status: "planned", candidate: { id: "1", username: "alice" } }]);
  expect(JSON.stringify(f.output)).not.toContain("PRIVATE_PIXEL_CANARY");
  expect(JSON.stringify(f.output)).not.toContain("data:image");
});

test.each([
  ["status"], ["quarantine"], ["run"], ["run", "--followers-only"], ["run", "--all-interactions"],
  ["run", "--incoming-comments-only"], ["run", "--reactors-only"], ["run", "--commenters-only"],
  ["status", "--invitation-first"], ["quarantine", "--invitation-first"],
].map(args => ({ args })))("discovery-only rejects inappropriate selector combination $args before configuration or connection", async ({ args }) => {
  const f = await fixture();
  let reads = 0;
  expect(await runReciprocityCli([...args, "--native-api", "--discovery-only", "--execute"], {
    ...f.ports, environment: async () => { reads++; return env; },
  })).toBe(1);
  expect(f.output).toEqual([{ status: "error", reason: "discovery_only", transport: "native-api" }]);
  expect(reads).toBe(0);
  expect(f.calls).toEqual([]);
  expect(f.h.executions).toEqual([]);
});

test.each(["cli_setup", "native_login", "native_construct", "native_work", "native_close"] as const)(
  "generic native failure retains its result and identifies %s without private exception text", async stage => {
    const f = await fixture({ SNS_EUNJI_AUTO_LOGIN_ENABLED: "true", SNS_EUNJI_LOGIN_INPUT_REVISION: "1" });
    const secret = new TypeError("token=private-token target=private-target https://private.invalid");
    secret.name = "private-name";
    let reads = 0;
    const code = await runReciprocityCli(["run", "--native-api", "--followers-only", "--execute"], {
      ...f.ports, envPath: join(f.ports.dataDir, "runtime.env"),
      environment: async () => {
        if (stage === "cli_setup" && ++reads > 1) throw secret;
        return { ...env, SNS_EUNJI_AUTO_LOGIN_ENABLED: "true", SNS_EUNJI_LOGIN_INPUT_REVISION: "1" };
      },
      login: async () => {
        f.calls.push("login");
        if (stage === "native_login") throw secret;
        return { status: "ready" };
      },
      nativeApi: async options => {
        if (stage === "native_construct") { f.calls.push("native"); throw secret; }
        const browser = await f.ports.nativeApi(options);
        return { ...browser, identity: async () => {
          if (stage === "native_work") throw secret;
          return browser.identity();
        }, close: async () => {
          await browser.close();
          if (stage === "native_close") throw secret;
        } };
      },
    });
    expect(code).toBe(1);
    expect(f.output.at(-1)).toEqual({ status: "error", reason: "operation_failed", transport: "native-api" });
    expect(f.diagnostics).toEqual([{ event: "operation_diagnostic", stage, errorKind: "type_error" }]);
    expect(f.calls).toEqual(stage === "cli_setup" ? [] : stage === "native_login" ? ["login"] :
      stage === "native_construct" ? ["login", "native"] : ["login", "native", "closed"]);
    expect(f.h.executions).toHaveLength(stage === "native_close" ? 1 : 0);
    expect(JSON.stringify(f.diagnostics)).not.toMatch(/private|token=|https:|safe.to.retry|no.effect/);
  },
);

test.each([false, true])("incoming failure labels work versus failed close (close fails=%s)", async closeFails => {
  const f = await fixture();
  const failure = new RangeError("private-incoming-token");
  const code = await runReciprocityCli(["run", "--native-api", "--incoming-comments-only"], {
    ...f.ports, nativeApi: async options => {
      const browser = await f.ports.nativeApi(options);
      return { ...browser, identity: async () => { throw failure; }, close: async () => {
        await browser.close();
        if (closeFails) throw failure;
      } };
    },
  });
  expect(code).toBe(1);
  expect(f.output).toEqual([{ status: "error", reason: "operation_failed", transport: "native-api" }]);
  expect(f.diagnostics).toEqual([{ event: "operation_diagnostic",
    stage: closeFails ? "native_close" : "incoming_work", errorKind: "range_error" }]);
  expect(f.calls).toEqual(["native", "closed"]);
  expect(f.h.executions).toEqual([]);
});

test.each([
  [new NativeHistoryError("native_history_binding"), "native_history_binding"],
  [new BrowserLoginConfigError("binding"), "binding"],
  [new ReciprocityStateError("io"), "io"],
  [new EngagementStateError("invalid_journal"), "invalid_journal"],
  [new PersonaConfigError("account_mismatch"), "account_mismatch"],
  [new ReciprocityCommentError("invalid_comment"), "invalid_comment"],
  [new EngagementConfigError("transport"), "transport"],
  [new EngagementConfigError("operation_failed"), "operation_failed"],
] as const)("typed failure retains its classification without a generic diagnostic %#", async (failure, reason) => {
  const f = await fixture();
  expect(await runReciprocityCli(["run", "--native-api", "--followers-only"], {
    ...f.ports, nativeApi: async () => { throw failure; },
  })).toBe(1);
  expect(f.output).toEqual([{ status: "error", reason, transport: "native-api" }]);
  expect(f.diagnostics).toEqual([]);
  expect(f.calls).toEqual([]);
  expect(f.h.executions).toEqual([]);
});

test("typed native hold retains wait and exit zero without a generic diagnostic", async () => {
  const f = await fixture();
  expect(await runReciprocityCli(["run", "--native-api", "--followers-only"], {
    ...f.ports, nativeApi: async () => { throw new NativeHistoryError("native_history_hold", now + 1000); },
  })).toBe(0);
  expect(f.output).toEqual([{ status: "wait", reason: "native_history_hold", retryAt: now + 1000, transport: "native-api" }]);
  expect(f.diagnostics).toEqual([]);
  expect(f.calls).toEqual([]);
});

test("a non-Error rejection cannot leak object properties through the generic native catch", async () => {
  const f = await fixture();
  expect(await runReciprocityCli(["run", "--native-api", "--followers-only"], {
    ...f.ports, nativeApi: async () => { throw { name: "private-name", message: "private-token", stack: "private-stack" }; },
  })).toBe(1);
  expect(f.output).toEqual([{ status: "error", reason: "operation_failed", transport: "native-api" }]);
  expect(f.diagnostics).toEqual([{ event: "operation_diagnostic", stage: "native_construct", errorKind: "non_error" }]);
  expect(f.calls).toEqual([]);
});

test.each(["--invitation-first", "--incoming-comments-only"])(
  "native %s reports the refresh boundary and preserves the stop before construction", async mode => {
    const f = await fixture();
    expect(await runReciprocityCli(["run", "--native-api", mode, "--execute"], {
      ...f.ports, collectPersona: async () => {
        f.calls.push("refresh");
        return { status: "partial", reason: "missing_data", pages: 1, accepted: 0, revision: 0, gaps: ["private-gap"] };
      },
    })).toBe(1);
    expect(f.output).toEqual([{ status: "error", reason: "operation_failed", transport: "native-api" }]);
    expect(f.diagnostics).toHaveLength(2);
    expect(f.diagnostics[0]).toEqual({ event: "persona_refresh_stopped", stage: "persona_refresh",
      stopKind: "non_budget_stop", reason: "missing_data" });
    expect(f.diagnostics[1]).toMatchObject({ event: "operation_diagnostic", stage: "persona_refresh",
      errorKind: "error", sourceFile: "/app/src/engagement/incoming-cli.ts" });
    expect(f.calls).toEqual(["refresh"]);
    expect(f.h.executions).toEqual([]);
    expect(JSON.stringify(f.diagnostics)).not.toMatch(/private|safe.to.retry|no.effect/);
  },
);

test.each(["preparation", "construction"])("incoming %s throw identifies the current boundary", async boundary => {
  const f = await fixture({ THREADS_ACCESS_TOKEN: "fixture-token" });
  const failure = new Error("private-token");
  expect(await runReciprocityCli(["run", "--native-api", "--incoming-comments-only"], {
    ...f.ports,
    officialHttp: () => {
      f.calls.push("official");
      if (boundary === "preparation") throw failure;
      throw new EngagementConfigError("unused");
    },
    environment: async () => ({ ...env, ...(boundary === "preparation" ? { THREADS_ACCESS_TOKEN: "fixture-token" } : {}) }),
    nativeApi: async () => { f.calls.push("native"); throw failure; },
  })).toBe(1);
  expect(f.output).toEqual([{ status: "error", reason: "operation_failed", transport: "native-api" }]);
  expect(f.diagnostics).toEqual([{ event: "operation_diagnostic",
    stage: boundary === "preparation" ? "incoming_work" : "native_construct", errorKind: "error" }]);
  expect(f.calls).toEqual([boundary === "preparation" ? "official" : "native"]);
  expect(f.h.executions).toEqual([]);
});

test("followers native route uses full follower connection and reports the selected transport", async () => {
  const f = await fixture();
  expect(await runReciprocityCli(["run", "--native-api", "--followers-only"], f.ports)).toBe(0);
  expect(f.calls).toEqual(["native", "closed"]);
  expect(f.h.executions.map(e => e.name)).toEqual(["BarcelonaFriendshipsFollowersTabQuery"]);
  expect(f.output).toMatchObject([{ status: "no_action", transport: "native-api" }]);
});

test("missing followers capability reports unavailable and exits failure", async () => {
  const f = await fixture({}, { absent: true });
  expect(await runReciprocityCli(["run", "--native-api", "--followers-only"], f.ports)).toBe(1);
  expect(f.output).toMatchObject([{ status: "blocked", transport: "native-api",
    reason: "missing_data", detail: "native_read_module_unavailable" }]);
  expect(f.calls).toEqual(["native", "closed"]);
});

test("exact numeric identity mismatch stops native selection without another transport", async () => {
  const f = await fixture({}, { wrongViewer: true });
  expect(await runReciprocityCli(["run", "--native-api", "--followers-only"], f.ports)).toBe(1);
  expect(f.output).toMatchObject([{ status: "blocked", reason: "identity_mismatch", transport: "native-api" }]);
  expect(f.h.executions).toEqual([]);
  expect(f.calls).toEqual(["native", "closed"]);
});

const gates: readonly { readonly state: Readonly<Record<string, string>>; readonly reason: string | undefined }[] = [
  { state: { SNS_REACTOR_RETURNS_ENABLED: "false" }, reason: "owner_review_required" },
  { state: { SNS_WRITES_PAUSED_REASON: "meta_activity_restriction_2207051" }, reason: undefined },
  { state: { SNS_WEB_RETRY_AT: String(now + 60_000) }, reason: "cooldown" },
];
test.each(gates)("native selection preserves existing grant and hold gate $reason", async ({ state, reason }) => {
  const f = await fixture(state);
  expect(await runReciprocityCli(["run", "--native-api", "--followers-only", "--execute"], f.ports)).toBe(0);
  expect(f.calls).toEqual([]);
  expect(f.output).toMatchObject([{ transport: "native-api", ...(reason === undefined ? { status: "paused" } : { reason }) }]);
});

test("native incoming selection retains official discovery without constructing a secondary reply transport", async () => {
  const f = await fixture({ THREADS_ACCESS_TOKEN: "fixture-token" });
  const reads: string[] = [];
  expect(await runReciprocityCli(["run", "--native-api", "--incoming-comments-only"], {
    ...f.ports, officialHttp: options => createThreadsHttp({ ...options, fetch: async request => {
      const path = new URL(request.url).pathname.replace("/v1.0/", "");
      reads.push(path);
      if (path === "me") return Response.json({ id: "7001", username: owner });
      if (path === "7001/threads") return Response.json({ data: [] });
      throw new TypeError("unexpected official operation");
    } }),
  })).toBe(0);
  expect(f.calls).toEqual(["native", "closed"]);
  expect(reads).toEqual(["me", "7001/threads", "7001/threads"]);
  expect(f.output).toMatchObject([{ transport: "native-api" }]);
});

test("native CLI retains Graph ancestry and completes the selected incoming reply during a follow-only hold", async () => {
  const previous = OWNER.username;
  OWNER.username = owner;
  onTestFinished(() => { OWNER.username = previous; });
  const web = await wireFixture();
  onTestFinished(() => web.dispose());
  web.incoming.caption.text = "Nice outfit";
  const graph = graphWire(web), f = await fixture();
  expect(await runReciprocityCli(["run", "--native-api", "--incoming-comments-only", "--execute"], {
    ...f.ports, dataDir: web.dir, now: () => NOW,
    environment: async () => ({ ...env, THREADS_USER_ID: "70007", SNS_BROWSER_ACCOUNT_ID: OWNER.webId,
      THREADS_ACCESS_TOKEN: "fixture-token", SNS_FOLLOW_RETRY_AT: String(NOW + 1_800_000) }),
    nativeApi: async options => {
      expect(options.expectedBrowserId).toBe(OWNER.webId);
      expect(options.followRetryAt).toBe(NOW + 1_800_000);
      const reader = createNativeApiReader(f.h.context);
      return { ...reader.port, ...reader.persona, ...createNativeApiEffects(f.h.context, reader), ...web.api };
    },
    officialHttp: options => createThreadsHttp({ ...options, fetch: graph.fetch }),
  })).toBe(0);
  expect(f.output).toMatchObject([{ replied: 1, transport: "native-api",
    receipts: expect.arrayContaining([expect.objectContaining({ effect: "reply", channel: "web" })]) }]);
  expect(graph.reads).toContain(web.incoming.fbid);
  expect(graph.writes).toEqual([]);
  expect(web.effects).toEqual([{ kind: "like", target: web.incoming.pk }, { kind: "reply", target: web.incoming.pk }]);
});

test("all interactions selects native under the reactor grant without enabling invitation discovery", async () => {
  const f = await fixture({ SNS_INVITATION_FIRST_ENABLED: "false" });
  expect(await runReciprocityCli(["run", "--native-api", "--all-interactions", "--execute"], f.ports)).toBe(0);
  expect(f.calls).toEqual(["native", "closed"]);
  expect(f.output).toMatchObject([{ status: "no_action", transport: "native-api",
    unavailable: [{ source: "invitation_first", detail: "not_enabled" }] }]);
});

test.each(["exact", "legacy", "missing-relation", "negative", "requested"] as const)(
  "native CLI propagates %s original recovery without latest fallback or uncertain follow replay", async kind => {
    const f = await fixture(), journalPath = join(f.ports.dataDir, "reciprocity-7001.json");
    const entry = { source: "inbound", targetUsername: "actor", postId: "964", attemptedAt: now - 60_000,
      status: "uncertain", actions: { follow: "uncertain", like: "pending", repost: "pending" } } as const;
    const before = JSON.stringify({ version: 1, accountId: "7001", updatedAt: now - 1, entries: [entry] }) + "\n";
    await writeFile(journalPath, before);
    const p = media(), newer = media("65"), author = user();
    p.caption = { text: "오늘도 스하리 같이 해요" };
    Reflect.deleteProperty(p.user, "friendship_status");
    newer.taken_at += 10;
    author.friendship_status.following = kind !== "negative" && kind !== "requested";
    author.friendship_status.outgoing_request = kind === "requested";
    if (kind === "missing-relation") Reflect.deleteProperty(author, "friendship_status");
    const h = harness({ viewer: { id: "100", username: owner }, byPath: {
      "/@actor": [user()], "/@actor/post/BA": [p], "/@actor/post/BB": [newer],
    }, payloads: {
      BarcelonaProfileThreadsTabDirectQuery: [{ data: { xdt_text_app_user: { id: "200" },
        mediaData: connection([{ thread_items: [{ post: newer }, { post: p }] }]) } }],
      BarcelonaProfilePageDirectQuery: [{ data: { user: author } }],
    } });
    const state = createReciprocityStore(f.ports.dataDir, "7001");
    const effect = (step: "like" | "repost") => async () => {
      f.calls.push(step);
      expect((await state.read()).entries.at(-1)?.actions[step]).toBe("uncertain");
      return { status: "done" as const };
    };

    const code = await runReciprocityCli(["run", "--native-api", "--all-interactions", "--execute"], {
      ...f.ports, envPath: join(f.ports.dataDir, "runtime.env"),
      collectPersona: async () => ({ status: "partial", reason: "budget", pages: 0, accepted: 0, revision: 0, gaps: [] }),
      nativeApi: async () => {
        f.calls.push("native");
        const context = { ...h.context, account: { ...account, username: owner } };
        const reader = createNativeApiReader(context), { originalPost, ...legacy } = reader.port;
        return { ...legacy, ...reader.persona, ...createNativeApiEffects(context, reader),
          ...(kind === "legacy" || originalPost === undefined ? {} : { originalPost }),
          latestPost: async username => { f.calls.push("latest"); return reader.port.latestPost(username); },
          like: effect("like"), repost: effect("repost"),
          follow: async () => { throw new TypeError("Uncertain follow must never replay"); },
          close: async () => { f.calls.push("closed"); } };
      },
    });

    expect(code).toBe(kind === "exact" ? 0 : 1);
    expect(f.calls).toEqual(kind === "exact" ? ["native", "like", "repost", "closed"] :
      kind === "legacy" ? ["native", "latest", "closed"] : ["native", "closed"]);
    expect(h.context.uncertain.size).toBe(0);
    expect(h.executions.map(e => e.name)).toEqual([
      "BarcelonaProfileThreadsTabDirectQuery", ...(kind === "legacy" ? [] : ["BarcelonaProfilePageDirectQuery"]),
      ...(kind === "exact" ? [] : ["BarcelonaFriendshipsFollowersTabQuery"]),
    ]);
    if (kind === "exact") {
      expect(f.output).toMatchObject([{ status: "recorded", transport: "native-api", entry: {
        ...entry, status: "succeeded", actions: { follow: "already", like: "done", repost: "done" },
      } }]);
      expect((await state.read()).entries).toEqual([{ ...entry, status: "succeeded", completedAt: now,
        actions: { follow: "already", like: "done", repost: "done" } }]);
    } else {
      expect(f.output).toMatchObject([{ status: "blocked", transport: "native-api", pending: [entry],
        reason: "missing_data", detail: "native_read_query_empty" }]);
      expect((await state.read()).entries).toEqual([entry]);
      if (kind === "negative" || kind === "requested") expect((await state.read()).actorIdentities).toEqual([{
        username: "actor", webId: "200", observedAt: now, kind: "bundle", postId: entry.postId, attemptedAt: entry.attemptedAt,
      }]);
      else if (kind === "legacy") expect(await readFile(journalPath, "utf8")).toBe(before);
      else {
        // A target-scoped read failure leaves the pending entry untouched and only appends that target's retry deferral.
        const journal = JSON.parse(await readFile(journalPath, "utf8")), prior = JSON.parse(before);
        expect(journal.entries).toEqual(prior.entries);
        expect(journal.inboundRecoveryDeferrals).toEqual([{ postId: entry.postId, attemptedAt: entry.attemptedAt,
          targetUsername: "actor", failedAt: now, failures: 1, retryAt: expect.any(Number) }]);
      }
    }
  },
);

test("Graph-only deadline leaves explicitly selected native web reads available", async () => {
  const f = await fixture({ SNS_GRAPH_RETRY_AT: String(now + 60_000) });
  expect(await runReciprocityCli(["run", "--native-api", "--followers-only"], f.ports)).toBe(0);
  expect(f.calls).toEqual(["native", "closed"]);
});

test("status keeps its existing default and never connects a transport", async () => {
  const f = await fixture();
  expect(await runReciprocityCli(["status"], f.ports)).toBe(0);
  expect(f.calls).toEqual([]);
  expect(f.output).toMatchObject([{ status: "status", configuredAccountId: "7001" }]);
  expect(f.output[0]).not.toHaveProperty("transport");
});

test.each(["publish", "delete"])("native selection verifies and acknowledges signed own %s notices through Graph", async field => {
  const secret = "fixture-secret", appId = "12345", id = "18000000000000001";
  const f = await fixture({ THREADS_ACCESS_TOKEN: "fixture-token", THREADS_APP_ID: appId,
    SNS_THREADS_WEBHOOK_VERIFY_TOKEN: "fixture-verify", SNS_WEB_RETRY_AT: String(now + 60_000) });
  if (field === "publish") {
    const binding = { namespace: "app" as const, id: "7001", username: owner, browserUserId: "100" };
    const asset = { path: join(f.ports.dataDir, "review-assets", "scheduled.png"), sha256: "a".repeat(64),
      mimeType: "image/png" as const, referenceSha256: [] };
    const createdIso = new Date(now - 3_600_000).toISOString();
    const base = { ...createReviewCandidate({ persona: "eunji", account: binding, main: "scheduled caption", media: asset,
      createdAt: createdIso, normalTheme: INVITE_THEME, publicMediaRoot: join(f.ports.dataDir, "media") }), normalStyle: INVITE_PHOTO_STYLE };
    const sent = settleReviewDelivery(beginReviewDelivery(base, { attemptId: "scheduled-preview", chatId: "-123", at: createdIso }),
      { state: "sent", messageId: 1, at: createdIso });
    const approved = approveReviewCandidate(sent, { contentHash: sent.ownerReview!.contentHash,
      ownerMessage: { source: "telegram-owner", reference: "scheduled-owner", text: "publish", at: createdIso, userId: "555", chatId: "-123" } });
    const scheduled: NormalDraft = { ...approved, status: "scheduled", publishChannel: "native-schedule", images: [asset.path],
      ownerApprovalHash: approved.ownerReview?.approval?.approvalHash,
      nativeSchedule: { version: 1, publishAt: now, attemptedAt: now - 3_600_000, scheduleAttemptedAt: now - 1_200_000,
        verifiedAt: now - 1_198_000, receipt: { draftId: "provider-draft", itemId: "provider-item", uploadId: "1234567890123",
          imageSha256: asset.sha256, authorId: "100", attemptedAt: now - 3_600_000 } } };
    await mkdir(join(f.ports.dataDir, "drafts"), { recursive: true });
    await writeFile(join(f.ports.dataDir, "drafts", `${scheduled.id}.json`), JSON.stringify(scheduled, null, 2));
  }
  const inbox = createThreadsWebhookInbox(f.ports.dataDir);
  const handler = createThreadsWebhookHandler({ environment: async () => ({ THREADS_APP_ID: appId,
    THREADS_APP_SECRET: secret, SNS_THREADS_WEBHOOK_VERIFY_TOKEN: "fixture-verify" }), inbox, now: () => now });
  const raw = JSON.stringify({ app_id: appId, topic: field === "publish" ? "interaction" : "moderate",
    target_id: id, time: now / 1000, subscription_id: "7001", values: [{ field, value: { id, username: owner } }] });
  expect((await handler(new Request("https://callback.invalid/webhook", { method: "POST", body: raw,
    headers: { "x-hub-signature-256": `sha256=${createHmac("sha256", secret).update(raw).digest("hex")}` } }))).status).toBe(200);
  const reads: string[] = [];
  expect(await runReciprocityCli(["run", "--native-api", "--incoming-comments-only", "--execute"], {
    ...f.ports, officialHttp: options => createThreadsHttp({ ...options, fetch: async request => {
      const path = new URL(request.url).pathname.replace("/v1.0/", "");
      reads.push(path);
      if (path === id) return field === "delete"
        ? Response.json({ error: { code: 100, error_subcode: 33 } }, { status: 400 })
        : Response.json({ id, username: owner, text: "hello", media_type: "IMAGE",
          permalink: `https://www.threads.com/@${owner}/post/Notice`, timestamp: new Date(now).toISOString() });
      if (path === "me") return Response.json({ id: "7001", username: owner });
      if (path === "7001/threads") return Response.json({ data: [] });
      throw new TypeError("unexpected official operation");
    } }),
  })).toBe(0);
  expect(reads[0]).toBe(id);
  expect(await readNotices(f.ports.dataDir, "7001")).toEqual(field === "publish" ? [] : [
    { kind: "deleted", mediaId: id, deletedAt: now, verifiedAt: now }]);
  expect(await inbox.pending(appId, 10)).toEqual([]);
  expect(f.output.at(-1)).toMatchObject({ webhook: { received: 1, acknowledged: 1,
    notices: field === "publish" ? { ignored: 1 } : { deleted: 1 } } });
  expect(f.calls).toEqual([]);
});
