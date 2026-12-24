import { expect, test } from "bun:test";
import { join } from "node:path";
import { readEnv, upsertEnv } from "../../../src/config/env";
import { createNativeApiEffects } from "../../../src/engagement/native-api-mutations";
import { followRateLimitWriter } from "../../../src/engagement/incoming-cli";
import { followHold } from "../../../src/engagement/provider-holds";
import { kstDay } from "../../../src/config/kst";
import { createReciprocityStore } from "../../../src/engagement/reciprocity-journal";
import { executeBrowserReciprocity } from "../../../src/engagement/reciprocity-browser";
import { runFollowerOnly } from "../../../src/engagement/reciprocity-browser-run";
import { effectFixture, now, post } from "./mutation-fixture";
import { createTempDir, removeTempDir } from "../shared/temp-dir";

test.each(["code", "errorCode"] as const)(
  "dispatched follow %s 1675030 defers the next target in this instance and the next run", async field => {
    const directory = await createTempDir("sns-follow-cooldown-");
    const envPath = join(directory, "runtime.env");
    const otherHolds = { SNS_WEB_RETRY_AT: "0", SNS_ENGAGEMENT_RETRY_AT: "0", SNS_GRAPH_RETRY_AT: "0" };
    await Bun.write(envPath, Object.entries(otherHolds).map(([key, value]) => `${key}=${value}\n`).join(""));
    const f = effectFixture();
    let clock = now;
    const context = {
      ...f.context, now: () => clock,
      onFollowRateLimit: followRateLimitWriter({ envPath }),
    };
    const api = createNativeApiEffects(context, f.reader);
    f.page.sequence(observer => observer.error({ source: {
      [field === "code" ? "code" : "error"]: 1675030, is_transient: false, description: "field_exception", path: ["data"],
    } }));
    try {
      expect(await api.follow(f.page.root.candidate)).toEqual({ status: "uncertain" });
      const previousMarkers = [...f.context.uncertain];
      const second = post("4002", "second", "21");
      f.post(second); f.profile({ ...second.user, relation: second.user.relation! });
      expect(await api.follow(second.candidate)).toMatchObject({
        status: "blocked", detail: "follow_provider_wait", retryAt: now + 5 * 60_000,
      });
      expect(f.page.counts.subscribeCount).toBe(1);
      expect([...f.context.uncertain]).toEqual(previousMarkers);
      const persisted = await readEnv(envPath);
      expect(persisted).toEqual({ ...otherHolds, SNS_FOLLOW_RETRY_AT: String(now + 5 * 60_000),
        SNS_FOLLOW_BACKOFF: `${kstDay(now)}:0` });
      const next = createNativeApiEffects({ ...context, uncertain: new Set(),
        followRetryAt: Number(persisted.SNS_FOLLOW_RETRY_AT) }, f.reader);
      expect(await next.followBack(second.user)).toMatchObject({ status: "blocked", detail: "follow_provider_wait" });
      expect(await next.planFollowBack(second.user)).toMatchObject({ status: "blocked", detail: "follow_provider_wait" });
      expect(await next.plan(second.candidate)).toMatchObject({ status: "blocked", detail: "follow_provider_wait" });
      expect(f.page.counts.subscribeCount).toBe(1);
      // A confirmed follow needs no mutation, so the other bundle effects remain eligible.
      f.profile({ ...second.user, relation: { ...second.user.relation!, following: true } });
      expect(await next.follow(second.candidate)).toEqual({ status: "already" });
      expect(await next.plan(second.candidate)).toMatchObject({ status: "ok", value: { follow: "already" } });
      f.page.sequence(observer => {
        f.post({ ...second, candidate: { ...second.candidate, evidence: { ...second.candidate.evidence, liked: true } } });
        observer.next({ data: { record: { media: { id: second.providerId, has_liked: true } } } }); observer.complete();
      });
      expect(await next.like(second.candidate)).toEqual({ status: "done" });
      // Exact expiry automatically admits the still untouched target.
      clock = now + 30 * 60_000;
      f.profile({ ...second.user, relation: second.user.relation! });
      expect(await next.planFollowBack(second.user)).toEqual({ status: "ok", value: "ready" });
      f.page.sequence(observer => {
        f.profile({ ...second.user, relation: { ...second.user.relation!, following: true } });
        observer.next({ data: { data: { user: { id: second.user.id,
          friendship_status: { following: true, outgoing_request: false } } } } }); observer.complete();
      });
      expect(await next.followBack(second.user)).toEqual({ status: "done" });
      expect(f.page.counts.subscribeCount).toBe(3);
      expect(f.rateLimits).toBe(0);
    } finally { await removeTempDir(directory); }
  });

test("a follow wait skips follower and inbound bundle admission without consuming the deferred actor", async () => {
  const directory = await createTempDir("sns-follow-deferred-");
  const f = effectFixture(), first = f.page.root, second = post("4002", "second", "21");
  const followed = new Set<string>();
  let clock = now;
  const reader = { ...f.reader, profile: async (target: typeof first.user) => {
    f.page.location.pathname = `/@${target.username}`;
    return { status: "ok" as const, value: { ...target,
      relation: { followedBy: true, following: followed.has(target.id), outgoingRequest: false } } };
  } };
  const effects = createNativeApiEffects({ ...f.context, now: () => clock }, reader);
  const browser = { ...reader.port, ...effects,
    identity: async () => ({ status: "ok" as const, value: "owner" }),
    followers: async () => ({ status: "ok" as const, value: { ownerId: "10", ownerUsername: "owner",
      members: [first.user, second.user], pages: 1, complete: true, malformed: 0 } }),
    close: async () => {},
  };
  const store = createReciprocityStore(directory, "10"), ports = { browser, store, now: () => clock };
  const options = { owner: "owner", execute: true, limit: 3 };
  f.page.sequence(observer => observer.error({ source: { code: 1675030 } }));
  try {
    const firstRun = await runFollowerOnly(options, ports);
    expect(firstRun.value).toMatchObject({ followers: { skipped: { follow_provider_wait: 1 } } });
    const history = await store.read();
    expect(history.followReturns).toHaveLength(1);
    expect(history.followReturns?.[0]).toMatchObject({ targetId: first.user.id, status: "uncertain", action: "uncertain" });
    f.post(second);
    const bundle = await executeBrowserReciprocity({ ...second.candidate, webActorId: second.user.id, source: "inbound" }, undefined, ports);
    expect(bundle).toMatchObject({ status: "blocked", stage: "preflight", outcome: { detail: "follow_provider_wait" } });
    expect((await store.read()).entries).toEqual([]);
    expect((await runFollowerOnly(options, ports)).value).toMatchObject({ followers: { skipped: {
      target_pending: 1, follow_provider_wait: 1,
    } } });
    expect((await store.read()).followReturns).toEqual(history.followReturns);
    expect(f.page.counts.subscribeCount).toBe(1);
    clock += 30 * 60_000;
    f.page.sequence(observer => {
      followed.add(second.user.id);
      observer.next({ data: { data: { user: { id: second.user.id,
        friendship_status: { following: true, outgoing_request: false } } } } }); observer.complete();
    });
    expect((await runFollowerOnly(options, ports)).value).toMatchObject({ followReturn: { targetId: second.user.id, status: "succeeded" } });
    expect((await store.read()).followReturns?.[0]).toEqual(history.followReturns?.[0]);
  } finally { await removeTempDir(directory); }
});

test("every actual 1675030 response holds follows for a fixed 5 minutes across instances and counts denials per KST day", async () => {
  const directory = await createTempDir("sns-follow-backoff-"), envPath = join(directory, "runtime.env");
  const t0 = Date.parse("2026-11-19T01:00:00+09:00");
  const f = effectFixture();
  const first = f.page.root, next = post("4002", "second", "21");
  try {
    await Bun.write(envPath, "SNS_WEB_RETRY_AT=42\n");
    for (const [observedAt, minutes, day, step] of [
      [t0, 5, "2026-11-19", 0],
      [t0 + 30 * 60_000, 5, "2026-11-19", 1],
      [t0 + 90 * 60_000, 5, "2026-11-19", 2],
      [t0 + 210 * 60_000, 5, "2026-11-19", 2],
      [Date.parse("2026-11-20T00:00:00+09:00"), 5, "2026-11-20", 0],
    ] as const) {
      const api = createNativeApiEffects({ ...f.context, uncertain: new Set(), now: () => observedAt,
        followRetryAt: followHold(await readEnv(envPath)), onFollowRateLimit: followRateLimitWriter({ envPath }) }, f.reader);
      f.post(first); f.profile({ ...first.user, relation: first.user.relation! });
      f.page.sequence(observer => observer.error({ source: { code: 1675030 } }));
      expect(await api.follow(first.candidate)).toEqual({ status: "uncertain" });
      f.post(next); f.profile({ ...next.user, relation: next.user.relation! });
      const expectedDeadline = observedAt + minutes * 60_000;
      expect(await api.plan(next.candidate)).toMatchObject({ status: "blocked", retryAt: expectedDeadline });
      expect(await readEnv(envPath)).toEqual({ SNS_WEB_RETRY_AT: "42", SNS_FOLLOW_RETRY_AT: String(expectedDeadline),
        SNS_FOLLOW_BACKOFF: `${day}:${step}` });
    }
    expect(f.page.counts.subscribeCount).toBe(5);
  } finally { await removeTempDir(directory); }
});

test("a new KST day resets the backoff step without shortening the in-flight hold or touching unrelated keys", async () => {
  const directory = await createTempDir("sns-follow-hold-"), path = join(directory, "runtime.env");
  const observedAt = Date.parse("2026-11-20T00:01:00+09:00");
  const env = { SNS_WEB_RETRY_AT: "42", SNS_ENGAGEMENT_RETRY_AT: "43", SNS_GRAPH_RETRY_AT: "44",
    SNS_FOLLOW_RETRY_AT: String(observedAt + 60 * 60_000), SNS_FOLLOW_BACKOFF: "2026-11-19:2",
    SNS_WRITES_PAUSED_REASON: "preserved" };
  try {
    await Bun.write(path, Object.entries(env).map(([key, value]) => `${key}=${value}\n`).join(""));
    const base = observedAt + 30 * 60_000;
    expect(await followRateLimitWriter({ envPath: path })(base, observedAt)).toBe(Number(env.SNS_FOLLOW_RETRY_AT));
    await upsertEnv({ SNS_FOLLOW_RETRY_AT: String(base) }, path);
    expect(await readEnv(path)).toEqual({ ...env, SNS_FOLLOW_BACKOFF: "2026-11-20:0" });
  } finally { await removeTempDir(directory); }
});
