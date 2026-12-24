import { afterEach, describe, expect, test } from "bun:test";
import { createNativeApiEffects } from "../../../src/engagement/native-api-mutations";
import { effectFixture } from "./mutation-fixture";
import { readJobOutcome, saveJobOutcome, sanitizeDiagnostic } from "../../../src/runtime/job-outcomes";
import { createTempDir, removeTempDir } from "../shared/temp-dir";

type Fixture = ReturnType<typeof effectFixture>;
const writes: string[] = [], original = console.error;
afterEach(() => { console.error = original; writes.length = 0; });
const capture = () => { console.error = (line: unknown) => { writes.push(String(line)); }; };
const events = () => writes.map(line => JSON.parse(line) as Record<string, unknown>).filter(row => row.event === "native_effect_failure");

function scripted(f: Fixture, steps: readonly unknown[]) {
  let reads = 0;
  (f.reader as { profile: unknown }).profile = async () => steps[Math.min(reads++, steps.length - 1)];
  f.page.sequence(observer => {
    observer.next({ data: { data: { user: { id: "20", friendship_status: { following: true, outgoing_request: false } } } } });
    observer.complete();
  });
  return { reads: () => reads };
}
const person = (f: Fixture, following: boolean) => ({ status: "ok", value: { ...f.page.root.user,
  relation: { followedBy: false, following, outgoingRequest: false } } });
const unavailable = { status: "blocked", reason: "missing_data", detail: "fixture_unavailable" };

describe("post-follow readback retry", () => {
  test("readback blocked twice then following is done with exactly one follow mutation", async () => {
    const f = effectFixture(), waits: number[] = [];
    const s = scripted(f, [person(f, false), unavailable, unavailable, person(f, true)]);
    const api = createNativeApiEffects(f.context, f.reader, async ms => { waits.push(ms); });
    expect(await api.follow(f.page.root.candidate)).toEqual({ status: "done" });
    expect(f.page.counts.subscribeCount).toBe(1);
    expect(s.reads()).toBe(4);
    expect(waits).toEqual([1_000, 2_000]);
  });

  test("a readback that never confirms is uncertain after three reads and one mutation", async () => {
    capture();
    const f = effectFixture(), waits: number[] = [];
    const s = scripted(f, [person(f, false)]);
    const api = createNativeApiEffects(f.context, f.reader, async ms => { waits.push(ms); });
    expect(await api.follow(f.page.root.candidate)).toEqual({ status: "uncertain" });
    expect(f.page.counts.subscribeCount).toBe(1);
    expect(s.reads()).toBe(4);
    expect(waits).toEqual([1_000, 2_000]);
    expect(events()).toEqual([{ event: "native_effect_failure", action: "follow", stage: "readback", status: "mismatch",
      reason: "association", detail: "follow_relation", mutationRelation: "following", confirmRelation: "ready", confirmReads: 3 }]);
    expect(await api.follow(f.page.root.candidate)).toEqual({ status: "uncertain" });
    expect(f.page.counts.subscribeCount).toBe(1);
  });

  test("a rate-limited readback is not retried", async () => {
    capture();
    const f = effectFixture(), waits: number[] = [];
    const s = scripted(f, [person(f, false), { status: "blocked", reason: "rate_limit", detail: "native_read_rate_limit" }]);
    const api = createNativeApiEffects(f.context, f.reader, async ms => { waits.push(ms); });
    expect(await api.follow(f.page.root.candidate)).toEqual({ status: "uncertain" });
    expect(s.reads()).toBe(2);
    expect(waits).toEqual([]);
    expect(events()).toMatchObject([{ action: "follow", stage: "readback", status: "blocked", reason: "rate_limit",
      mutationRelation: "following", confirmRelation: "blocked", confirmReads: 1, blockedDetail: "native_read_rate_limit" }]);
  });

  test("blocked confirmation diagnostics survive the scheduler outcome file", async () => {
    capture();
    const f = effectFixture(), waits: number[] = [];
    scripted(f, [person(f, false), { status: "blocked", reason: "missing_data", detail: "native_read_navigation" }]);
    const api = createNativeApiEffects(f.context, f.reader, async ms => { waits.push(ms); });
    expect(await api.follow(f.page.root.candidate)).toEqual({ status: "uncertain" });
    expect(f.page.counts.subscribeCount).toBe(1);
    expect(waits).toEqual([1_000, 2_000]);
    const event = { event: "native_effect_failure", action: "follow", stage: "readback", status: "blocked",
      reason: "missing_data", detail: "native_read_navigation", mutationRelation: "following", confirmRelation: "blocked",
      confirmReads: 3, blockedDetail: "native_read_navigation" } as const;
    expect(events()).toEqual([event]);
    expect(sanitizeDiagnostic({ ...event, username: "private-user", providerText: "private text" })).toEqual(event);
    const directory = await createTempDir("follow-diagnostic-");
    try {
      await saveJobOutcome(directory, { job: "invitations", runId: "fixture", finishedAt: 1000, exitCode: 0, timedOut: false,
        error: null, reason: null, diagnostics: [sanitizeDiagnostic(event)!] });
      expect((await readJobOutcome(directory, "invitations"))?.diagnostics).toEqual([event]);
    } finally { await removeTempDir(directory); }
  });

  test("a following mutation and requested read disagree without replay", async () => {
    capture();
    const f = effectFixture();
    scripted(f, [person(f, false), { status: "ok", value: { ...f.page.root.user,
      relation: { followedBy: false, following: false, outgoingRequest: true } } }]);
    const api = createNativeApiEffects(f.context, f.reader, async () => { throw new Error("unexpected delay"); });
    expect(await api.follow(f.page.root.candidate)).toEqual({ status: "uncertain" });
    expect(events()).toMatchObject([{ mutationRelation: "following", confirmRelation: "requested", confirmReads: 1 }]);
    expect(await api.follow(f.page.root.candidate)).toEqual({ status: "uncertain" });
    expect(f.page.counts.subscribeCount).toBe(1);
  });
});

describe("uncertain effect diagnostics", () => {
  test("an uncertain like prints one event made only of lowercase tokens", async () => {
    capture();
    const f = effectFixture(), api = createNativeApiEffects(f.context, f.reader);
    f.afterDispatch(() => f.readFailure(true));
    expect(await api.like(f.page.root.candidate)).toEqual({ status: "uncertain" });
    const found = events();
    expect(found).toEqual([{ event: "native_effect_failure", action: "like", stage: "readback", status: "blocked",
      reason: "missing_data", detail: "fixture_unavailable" }]);
    for (const value of Object.values(found[0]!)) expect(String(value)).toMatch(/^[a-z0-9_]+$/);
  });
});
