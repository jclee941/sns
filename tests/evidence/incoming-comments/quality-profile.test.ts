import { expect, spyOn, test } from "bun:test";
import { runIncomingCommentsCommand } from "../../../src/engagement/incoming-cli";
import { runReciprocityCli } from "../../../src/engagement/reciprocity-cli";
import type { ReciprocityCliPorts } from "../../../src/engagement/reciprocity-cli";
import { createReciprocityStore, evaluateFollowReturn } from "../../../src/engagement/reciprocity-journal";
import { createNativeApiReader } from "../../../src/engagement/native-api-read";
import { createNativeApiEffects } from "../../../src/engagement/native-api-mutations";
import { harness } from "../native-api/read-fixture";
import { NOW, OWNER, wireFixture } from "../web-api/fixture";

test("genuine incoming likes and replies never request advisory author profiles", async () => {
  const fixture = await wireFixture(), store = createReciprocityStore(fixture.dir, "70007");
  let qualityReads = 0;
  const browser = { ...fixture.api, accountQualityEvidence: async () => {
    qualityReads++;
    return { status: "blocked" as const, reason: "missing_data" as const, detail: "native_read_module_unavailable" };
  } };
  try {
    const result = await runIncomingCommentsCommand({
      env: { SNS_BROWSER_ACCOUNT_ID: OWNER.webId },
      binding: { persona: "eunji", accountId: "70007", accountNamespace: "app", username: OWNER.username },
      store, limit: 5, execute: true,
    }, { environment: async () => ({}), dataDir: fixture.dir, now: () => NOW, webApi: async () => browser,
      writeReply: async () => ({ source: "model", text: "소식 나누니 반가워" }) });
    expect(result.code).toBe(0);
    expect(fixture.effects.map(effect => effect.kind)).toEqual(["like", "reply"]);
    expect(qualityReads).toBe(0);
  } finally { await fixture.dispose(); }
});

test("comments continue after the production profile-resource recovery timeout without replaying the follow", async () => {
  const previousOwner = OWNER.username;
  OWNER.username = "demo_acct";
  const fixture = await wireFixture(), store = createReciprocityStore(fixture.dir, "70007");
  const log = spyOn(console, "log").mockImplementation(() => undefined);
  const diagnostics: { event?: string; mode?: string; stage?: string; outcome?: string; readyState?: string;
    count?: number; retryAt?: number }[] = [];
  const errors = spyOn(console, "error").mockImplementation(line => diagnostics.push(JSON.parse(String(line))));
  const account = { username: OWNER.username, webId: OWNER.webId };
  // Keep the serialized viewer bound to the same account as the CLI.
  const nativeHarness = harness({ viewer: { id: account.webId, username: account.username },
    missing: ["BarcelonaProfilePageDirectQuery"],
    nativeModules: { JSResourceForInteraction: () => ({ load: () => new Promise<never>(() => {}) }) },
    readiness: { event: "timeline", initialReadyState: "complete", scripts: [],
      steps: [{ at: 30_000, event: "checkpoint" }] } });
  const reader = createNativeApiReader({ ...nativeHarness.context, account });
  const native = { ...reader.port, ...reader.persona,
    ...createNativeApiEffects({ ...nativeHarness.context, account }, reader), close: async () => {} };
  let qualityReads = 0, incomingFactories = 0;
  try {
    expect(await store.lock()).toBe(true);
    try {
      const plan = evaluateFollowReturn(await store.read(), { accountId: "70007", targetUsername: "actor",
        targetId: "200", followedBy: true, observedAt: NOW, now: NOW });
      if (plan.status !== "planned") throw new Error("Expected fresh follow plan");
      await store.save(plan.journal);
      await store.save({ ...plan.journal, followReturns: [{
        ...plan.followReturn, status: "uncertain", action: "uncertain",
      }] });
      const other = evaluateFollowReturn(await store.read(), { accountId: "70007", targetUsername: "other",
        targetId: "201", followedBy: true, observedAt: NOW, now: NOW });
      if (other.status !== "planned") throw new Error("Expected independent follow plan");
      await store.save(other.journal);
      await store.save({ ...other.journal, followReturns: [
        ...other.journal.followReturns!.slice(0, -1),
        { ...other.followReturn, status: "uncertain", action: "uncertain" },
      ] });
    } finally { await store.unlock(); }
    const before = (await store.read()).followReturns;
    const ports: ReciprocityCliPorts = {
      environment: async () => ({ SNS_PERSONA: "eunji", THREADS_USERNAME: account.username, THREADS_USER_ID: "70007",
        SNS_BROWSER_ACCOUNT_ID: account.webId, SNS_OPERATION_MODE: "review", SNS_REACTOR_RETURNS_ENABLED: "true" }),
      dataDir: fixture.dir, now: () => NOW, browser: async () => { throw new Error("unused"); },
      nativeApi: async () => {
        incomingFactories++;
        return incomingFactories === 1 ? native : { ...native, ...fixture.api,
          close: async () => {},
          relationship: async (target: { readonly id: string; readonly username: string }) => {
            expect(target).toEqual({ id: "201", username: "other" });
            return { status: "ok", value: { ownerId: account.webId, ownerUsername: account.username, observedAt: NOW,
              targetId: "201", targetUsername: "other",
              relation: { following: true, followedBy: true, outgoingRequest: false } } };
          },
          accountQualityEvidence: async (target: { readonly username: string; readonly webActorId?: string }) => {
            qualityReads++; return reader.port.accountQualityEvidence!(target);
          } };
      },
      writeReply: async () => ({ source: "model" as const, text: "소식 나누니 반가워" }),
    };
    const args = ["run", "--execute", "--native-api", "--incoming-comments-only"];
    const code = await runReciprocityCli(args, ports);
    expect(JSON.parse(String(log.mock.calls.at(-1)?.[0]))).toMatchObject({
      status: "recorded",
      reconciliations: [
        { status: "deferred", reason: "recovery_read_unavailable", retryAt: NOW + 30 * 60_000 },
        { status: "recorded", followReturn: { targetId: "201", status: "succeeded", action: "already" } },
      ],
    });
    expect(code).toBe(0);
    expect(incomingFactories).toBe(3);
    expect(qualityReads).toBe(0);
    expect(fixture.effects.map(effect => effect.kind)).toEqual(["like", "reply"]);
    expect((await store.read()).followReturns?.[0]).toEqual(before?.[0]);
    expect(nativeHarness.deadlines).toEqual([30_000]);
    expect(await runReciprocityCli(args, { ...ports, now: () => NOW + 60_000 })).toBe(0);
    // A record still inside its backoff is not reopened; it is counted once in the run summary instead.
    const waiting = JSON.parse(String(log.mock.calls.at(-1)?.[0]));
    expect(waiting).toMatchObject({ status: "no_action", reason: "poll_interval" });
    expect(waiting.reconciliations).toBeUndefined();
    expect(diagnostics).toContainEqual({ event: "recovery_backoff_summary", count: 1, retryAt: NOW + 30 * 60_000 });
    expect(incomingFactories).toBe(3);
    expect(fixture.effects.map(effect => effect.kind)).toEqual(["like", "reply"]);
    expect(diagnostics.filter(row => row.event === "follow_return_recovery_deferred")).toHaveLength(1);
    expect(diagnostics).toContainEqual({
      event: "native_read_module_diagnostic", mode: "profile", stage: "resource", outcome: "timeout", readyState: "complete",
    });
  } finally { log.mockRestore(); errors.mockRestore(); await fixture.dispose(); OWNER.username = previousOwner; }
});
