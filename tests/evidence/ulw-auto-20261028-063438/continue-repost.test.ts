import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createReciprocityStore, ReciprocityStateError } from "../../../src/engagement/reciprocity-journal";
import type { ReciprocityEntry, ReciprocityJournal } from "../../../src/engagement/reciprocity-journal";
import type { ApiIdentity, ApiOutcome } from "../../../src/engagement/browser-api";
import type { BrowserActionResult, BrowserCandidate, BrowserResult } from "../../../src/engagement/browser";
import type { PersonaId } from "../../../src/config/personas";
import { AUTHOR, RUN, TARGETS, classify, parseArgs, runContinuation, sameValue } from "./continue-repost";
import type { ContinuationPorts, Outcome, Request, Status } from "./continue-repost";
import { readCanonicalOriginal, reserveMarker } from "./continue-repost-browser";
import type { OriginalRead } from "./continue-repost-browser";
import { createTempDir, removeTempDir } from "../shared/temp-dir";

const NOW = 1793120000000;
const OBSERVED_TEXT = "text exactly as observed on the canonical page";
const PERSONAS: readonly PersonaId[] = ["eunji", "jieun"];
type Raw = Record<string, unknown>;
const OTHER = { source: "discovery", targetUsername: "someone_else", postId: "555", attemptedAt: 1793000000000,
  status: "succeeded", completedAt: 1793000100000, actions: { follow: "done", like: "done", repost: "already" } } as const satisfies ReciprocityEntry;
const PROOF: Raw = { commenter: "fixture_actor_2", parentId: "18000000000000003", parentPermalink: "https://www.threads.com/@x/post/FixturePost05",
  replyId: "18000000000000004", replyPermalink: "https://www.threads.com/@fixture_actor_2/post/FixturePost06", repliedAt: 1793064549000, observedAt: 1793077700800 };

let dir: string;
beforeEach(async () => { dir = await createTempDir("continue-repost-"); });
afterEach(async () => { await removeTempDir(dir); });

const dataDir = (p: PersonaId) => join(dir, p);
const journalPath = (p: PersonaId) => join(dataDir(p), TARGETS[p].namespace === "browser" ? `reciprocity-browser-${TARGETS[p].accountId}.json` : `reciprocity-${TARGETS[p].accountId}.json`);
const lockPath = (p: PersonaId) => join(dataDir(p), `reciprocity-${TARGETS[p].accountId}.json.lock`);
const markerDir = (p: PersonaId) => join(dataDir(p), "operator-continuations");
const markerPath = (p: PersonaId) => join(markerDir(p), `${RUN}.${TARGETS[p].namespace}.${TARGETS[p].accountId}.${TARGETS[p].postId}.repost.json`);
const exists = (path: string) => stat(path).then(() => true, () => false);
const entryOf = (p: PersonaId, over: Raw = {}): Raw => ({ source: "inbound", targetUsername: AUTHOR, postId: TARGETS[p].postId, attemptedAt: TARGETS[p].attemptedAt,
  status: "uncertain", actions: { follow: "already", like: "done", repost: "uncertain" }, ...over });
const journalOf = (p: PersonaId, entries: readonly Raw[], updatedAt: number = TARGETS[p].attemptedAt): Raw =>
  ({ version: 1, accountId: TARGETS[p].accountId, updatedAt, entries });
async function seed(p: PersonaId, journal: Raw): Promise<string> {
  await mkdir(dataDir(p), { recursive: true });
  const text = JSON.stringify(journal) + "\n";
  await writeFile(journalPath(p), text);
  return text;
}
const rawJournal = (p: PersonaId) => readFile(journalPath(p), "utf8");
const parsed = (p: PersonaId) => createReciprocityStore(dataDir(p), TARGETS[p].accountId, { accountNamespace: TARGETS[p].namespace }).read();
const completed = (p: PersonaId, repost: "done" | "already"): Extract<ReciprocityEntry, { readonly status: "succeeded" }> =>
  ({ source: "inbound", targetUsername: AUTHOR, postId: TARGETS[p].postId, attemptedAt: TARGETS[p].attemptedAt,
    status: "succeeded", completedAt: NOW, actions: { follow: "already", like: "done", repost } });

const envOf = (p: PersonaId): Record<string, string> => p === "eunji"
  ? { SNS_PERSONA: "eunji", THREADS_USERNAME: TARGETS.eunji.username, THREADS_USER_ID: TARGETS.eunji.accountId, SNS_BROWSER_ACCOUNT_ID: TARGETS.eunji.viewerId,
      SNS_OPERATION_MODE: "review", SNS_REACTOR_RETURNS_ENABLED: "true" }
  : { SNS_PERSONA: "jieun", SNS_JIEUN_THREADS_USERNAME: TARGETS.jieun.username, THREADS_USERNAME: TARGETS.jieun.username, SNS_ACCOUNT_NAMESPACE: "browser",
      SNS_BROWSER_ACCOUNT_ID: TARGETS.jieun.accountId, SNS_OPERATION_MODE: "review", SNS_REACTOR_RETURNS_ENABLED: "true" };

type Options = {
  env?: Record<string, string>; ambient?: Record<string, string>; now?: number; viewer?: ApiOutcome<ApiIdentity>; read?: OriginalRead;
  plan?: BrowserResult<{ readonly follow: "ready" | "already"; readonly like: "ready" | "already" }>; planRepost?: BrowserResult<"ready" | "already">;
  dispatch?: BrowserActionResult; throwRepost?: boolean; onRepost?: () => Promise<void>; reserve?: ContinuationPorts["reserveMarker"];
  onRepostPlan?: () => void; closeThrows?: boolean;
};
function harness(p: PersonaId, o: Options = {}) {
  const target = TARGETS[p];
  const candidates: BrowserCandidate[] = [], apiOptions: unknown[] = [];
  const calls = { api: 0, read: 0, browser: 0, plan: 0, planRepost: 0, repost: 0, closed: 0, candidates, apiOptions };
  const candidate: BrowserCandidate = { id: target.postId, username: AUTHOR, text: OBSERVED_TEXT, permalink: target.permalink };
  const viewer: ApiOutcome<ApiIdentity> = o.viewer ?? { status: "ok", value: { source: "threads-web-graphql", browserUserId: target.viewerId, username: target.username, capturedAt: NOW } };
  const pathFor = (id: PersonaId) => ({ envPath: `/state/${id}.env`, dataDir: dataDir(id), cdpUrl: `http://browser-${id}:9223`, lockPath: `/state/${id}.lock`, deployment: id });
  const paths: ContinuationPorts["paths"] = { eunji: pathFor("eunji"), jieun: pathFor("jieun") };
  const ports: ContinuationPorts = {
    readEnv: async () => o.env ?? envOf(p),
    ambient: { SNS_ENV_PATH: paths[p].envPath, SNS_DATA_DIR: paths[p].dataDir, SNS_CDP_URL: paths[p].cdpUrl, ...o.ambient },
    paths, loaderPath: "/loader.mjs", now: () => o.now ?? NOW, openStore: createReciprocityStore,
    openApi: async options => { calls.api += 1; calls.apiOptions.push(options); return { status: async () => viewer, close: async () => undefined }; },
    readOriginal: async () => { calls.read += 1; return o.read ?? { status: "ok", candidate }; },
    openBrowser: async () => { calls.browser += 1; return {
      plan: async c => { calls.plan += 1; calls.candidates.push(c); return o.plan ?? { status: "ok", value: { follow: "already", like: "already" } }; },
      planRepost: async c => { calls.planRepost += 1; calls.candidates.push(c); o.onRepostPlan?.(); return o.planRepost ?? { status: "ok", value: "ready" }; },
      repost: async c => {
        calls.repost += 1; calls.candidates.push(c);
        await o.onRepost?.();
        if (o.throwRepost) throw new Error("connection reset");
        return o.dispatch ?? { status: "done" };
      },
      close: async () => { calls.closed += 1; if (o.closeThrows) throw new Error("close failed"); },
    }; },
    reserveMarker: o.reserve ?? reserveMarker,
  };
  return { ports, calls, candidate };
}
const go = (p: PersonaId, h: ReturnType<typeof harness>, execute = true, request: Partial<Request> = {}): Promise<Outcome> =>
  runContinuation({ persona: p, postId: TARGETS[p].postId, execute, ...request }, h.ports);

for (const p of PERSONAS) {
  test(`${p}: execute records the exact entry durably, reserves the marker before the sole repost, then is idempotent`, async () => {
    const before = await seed(p, journalOf(p, [OTHER, entryOf(p)]));
    const h = harness(p, { planRepost: { status: "ok", value: "ready" }, onRepost: async () => {
      // At the moment of dispatch: the marker is durable and the real lock is held.
      const marker = JSON.parse(await readFile(markerPath(p), "utf8"));
      expect(marker).toStrictEqual({ version: 1, run: RUN, persona: p, accountNamespace: TARGETS[p].namespace, accountId: TARGETS[p].accountId,
        viewerId: TARGETS[p].viewerId, postId: TARGETS[p].postId, permalink: TARGETS[p].permalink, action: "repost", reservedAt: NOW });
      expect(await exists(lockPath(p))).toBe(true);
    } });
    const out = await go(p, h);
    expect(out.value).toMatchObject({ status: "recorded", lock: "released", repost: "done", dispatched: true });
    expect(out.code).toBe(0);
    expect(h.calls).toMatchObject({ api: 1, read: 1, browser: 1, plan: 1, planRepost: 1, repost: 1, closed: 1 });
    expect(h.calls.apiOptions[0]).toMatchObject({ expectedUsername: TARGETS[p].username, expectedBrowserId: TARGETS[p].viewerId, cdpUrl: `http://browser-${p}:9223` });
    expect(h.calls.candidates.every(c => c.text === OBSERVED_TEXT && c.id === TARGETS[p].postId)).toBe(true);
    const after = await parsed(p);
    expect(after).toStrictEqual({ version: 1, accountId: TARGETS[p].accountId, updatedAt: NOW, entries: [OTHER, completed(p, "done")] });
    expect(await exists(lockPath(p))).toBe(false);
    expect(await exists(markerPath(p))).toBe(true);
    expect(before).not.toBe(await rawJournal(p));

    const again = harness(p);
    const rerun = await go(p, again);
    expect(rerun.value).toMatchObject({ status: "already_recorded", lock: "released" });
    expect(rerun.code).toBe(0);
    expect(again.calls).toMatchObject({ api: 0, read: 0, browser: 0, repost: 0 });
    expect(await parsed(p)).toStrictEqual(after);
  });

  test(`${p}: an already-public repost is recorded as already without any repost call or marker`, async () => {
    await seed(p, journalOf(p, [OTHER, entryOf(p)]));
    const h = harness(p, { planRepost: { status: "ok", value: "already" } });
    const out = await go(p, h);
    expect(out.value).toMatchObject({ status: "recorded", repost: "already", dispatched: false, lock: "released" });
    expect(h.calls).toMatchObject({ repost: 0, closed: 1 });
    expect((await parsed(p)).entries).toStrictEqual([OTHER, completed(p, "already")]);
    expect(await exists(markerDir(p))).toBe(false);
  });

  test(`${p}: the default run is read-only and reports what it would do`, async () => {
    const before = await seed(p, journalOf(p, [entryOf(p)]));
    for (const [state, expected] of [["ready", { repost: "ready" }], ["already", { repost: "already", wouldRecord: true }]] as const) {
      const h = harness(p, { planRepost: { status: "ok", value: state }, env: { ...envOf(p), SNS_REACTOR_RETURNS_ENABLED: "false" } });
      const out = await go(p, h, false);
      expect(out.value).toMatchObject({ status: "planned", lock: "not_taken", ...expected });
      expect(out.code).toBe(0);
      expect(h.calls.repost).toBe(0);
    }
    expect(await rawJournal(p)).toBe(before);
    expect(await exists(lockPath(p))).toBe(false);
    expect(await exists(markerDir(p))).toBe(false);
  });

  test(`${p}: an unknown result keeps history and marker, and no later ready run can dispatch again`, async () => {
    const before = await seed(p, journalOf(p, [OTHER, entryOf(p)]));
    const first = harness(p, { dispatch: { status: "uncertain" } });
    const out = await go(p, first);
    expect(out.value).toMatchObject({ status: "uncertain", reason: "repost_unresolved", dispatched: true, marker: "retained", lock: "released" });
    expect(out.code).toBe(1);
    expect(await rawJournal(p)).toBe(before);
    const marker = await readFile(markerPath(p), "utf8");

    const second = harness(p);
    const blocked = await go(p, second);
    expect(blocked.value).toMatchObject({ status: "uncertain", reason: "marker_exists", dispatched: false, lock: "released" });
    expect(second.calls.repost).toBe(0);
    expect(await rawJournal(p)).toBe(before);

    // A later observation that the repost is public can still reconcile, without a call and without touching the marker.
    const third = harness(p, { planRepost: { status: "ok", value: "already" } });
    expect((await go(p, third)).value).toMatchObject({ status: "recorded", repost: "already", dispatched: false });
    expect(third.calls.repost).toBe(0);
    expect(await readFile(markerPath(p), "utf8")).toBe(marker);
    expect((await parsed(p)).entries[1]).toStrictEqual(completed(p, "already"));
  });
}

test("blocked and thrown repost outcomes keep history and marker and are never retried", async () => {
  const before = await seed("jieun", journalOf("jieun", [entryOf("jieun")]));
  const blocked = harness("jieun", { dispatch: { status: "blocked", reason: "missing_data", detail: "unambiguous_action_control" } });
  expect((await go("jieun", blocked)).value).toMatchObject({ status: "refused", reason: "repost_blocked", marker: "retained", lock: "released" });
  expect(blocked.calls.repost).toBe(1);
  await rm(markerDir("jieun"), { recursive: true });
  const thrown = harness("jieun", { throwRepost: true });
  expect((await go("jieun", thrown)).value).toMatchObject({ status: "uncertain", reason: "repost_threw", dispatched: true, lock: "released" });
  expect(thrown.calls).toMatchObject({ repost: 1, closed: 1 });
  expect(await rawJournal("jieun")).toBe(before);
  expect(await exists(markerPath("jieun"))).toBe(true);
});

test("a marker that cannot be reserved prevents the repost", async () => {
  const before = await seed("eunji", journalOf("eunji", [entryOf("eunji")]));
  const h = harness("eunji", { reserve: async () => { throw new Error("disk full"); } });
  expect((await go("eunji", h)).value).toMatchObject({ status: "error", reason: "marker_unavailable", dispatched: false, lock: "released" });
  expect(h.calls.repost).toBe(0);
  expect(await rawJournal("eunji")).toBe(before);
});

test("a runtime hold arriving during planning prevents the public dispatch", async () => {
  const before = await seed("eunji", journalOf("eunji", [entryOf("eunji")]));
  const environment = envOf("eunji");
  const h = harness("eunji", { env: environment, onRepostPlan: () => { environment["SNS_WRITES_PAUSED"] = "true"; } });
  const out = await go("eunji", h);
  expect(out.value).toMatchObject({ status: "refused", reason: "hold", lock: "released" });
  expect(h.calls.repost).toBe(0);
  expect(await exists(markerDir("eunji"))).toBe(false);
  expect(await rawJournal("eunji")).toBe(before);
});

test("a browser cleanup failure is disclosed as failure without losing the confirmed receipt", async () => {
  await seed("jieun", journalOf("jieun", [entryOf("jieun")]));
  const h = harness("jieun", { closeThrows: true });
  const out = await go("jieun", h);
  expect(out.code).toBe(1);
  expect(out.value).toMatchObject({ status: "recorded", browserClose: "failed:Error", lock: "released" });
  expect((await parsed("jieun")).entries[0]).toStrictEqual(completed("jieun", "done"));
});

test("unrelated history and the proof of the exact entry are carried over unchanged", async () => {
  const entry = entryOf("jieun", { proof: PROOF });
  await seed("jieun", journalOf("jieun", [OTHER, { ...OTHER, postId: "556", attemptedAt: 1793000200000, completedAt: 1793000300000, targetUsername: "third" }, entry]));
  const before = await parsed("jieun");
  expect((await go("jieun", harness("jieun"))).value).toMatchObject({ status: "recorded" });
  const after = await parsed("jieun");
  expect(after.entries.slice(0, 2)).toStrictEqual(before.entries.slice(0, 2));
  expect(after.entries[2]).toStrictEqual({ ...before.entries[2], status: "succeeded", completedAt: NOW, actions: { follow: "already", like: "done", repost: "done" } });
  expect(after.updatedAt).toBe(NOW);
});

test("a held store lock is reported busy and never reclaimed", async () => {
  const before = await seed("eunji", journalOf("eunji", [entryOf("eunji")]));
  await mkdir(lockPath("eunji"));
  const h = harness("eunji");
  const out = await go("eunji", h);
  expect(out.value).toMatchObject({ status: "busy", lock: "not_taken" });
  expect(out.code).toBe(1);
  expect(h.calls).toMatchObject({ api: 0, read: 0, browser: 0, repost: 0 });
  expect(await exists(lockPath("eunji"))).toBe(true);
  expect(await rawJournal("eunji")).toBe(before);
});

test("a durable write failure after a dispatched repost retains the unhealthy lock and discloses the effect", async () => {
  const before = await seed("jieun", journalOf("jieun", [OTHER, entryOf("jieun")]));
  const uuid = "00000000-0000-4000-8000-000000000001" as const;
  const entropy = spyOn(crypto, "randomUUID").mockReturnValue(uuid);
  await writeFile(`${journalPath("jieun")}.${uuid}.tmp`, "occupied");
  const h = harness("jieun");
  try {
    const out = await go("jieun", h);
    expect(out.value).toMatchObject({ status: "error", reason: "io", recorded: false, repost: "done", dispatched: true, lock: "retained" });
    expect(out.code).toBe(1);
    expect(await exists(lockPath("jieun"))).toBe(true);
    expect(await rawJournal("jieun")).toBe(before);
    expect(await exists(markerPath("jieun"))).toBe(true);
  } finally { entropy.mockRestore(); }
});

type Row = { name: string; persona: PersonaId; reason: string; status?: Status; o?: Options; execute?: boolean; request?: Partial<Request>;
  entries?: (p: PersonaId) => Raw[]; updatedAt?: number };
const future = String(NOW + 60_000);
const rows: Row[] = [
  { name: "unknown persona", persona: "eunji", request: { persona: "nobody" }, reason: "invalid_request" },
  { name: "another post id", persona: "jieun", request: { postId: "123456" }, reason: "invalid_request" },
  { name: "ambient data directory differs", persona: "eunji", o: { ambient: { SNS_DATA_DIR: "/elsewhere" } }, reason: "runtime_mismatch" },
  { name: "ambient CDP endpoint differs", persona: "jieun", o: { ambient: { SNS_CDP_URL: "http://other:9223" } }, reason: "runtime_mismatch" },
  { name: "runtime file names the other persona", persona: "eunji", o: { env: { ...envOf("eunji"), SNS_PERSONA: "jieun" } }, reason: "runtime_mismatch" },
  { name: "browser viewer binding differs", persona: "eunji", o: { env: { ...envOf("eunji"), SNS_BROWSER_ACCOUNT_ID: "123" } }, reason: "binding_mismatch" },
  { name: "app account id differs", persona: "eunji", o: { env: { ...envOf("eunji"), THREADS_USER_ID: "10000000000000002" } }, reason: "binding_mismatch" },
  { name: "Eunji bound to the browser namespace", persona: "eunji", o: { env: { ...envOf("eunji"), SNS_ACCOUNT_NAMESPACE: "browser" } }, reason: "binding_mismatch" },
  { name: "Jieun bound to the app namespace", persona: "jieun", o: { env: { ...envOf("jieun"), SNS_ACCOUNT_NAMESPACE: "app", THREADS_USER_ID: "20000000002" } }, reason: "binding_mismatch" },
  { name: "runtime file leaves review mode", persona: "jieun", o: { env: { ...envOf("jieun"), SNS_OPERATION_MODE: "legacy-public" } }, reason: "mode_not_review" },
  { name: "ambient legacy mode", persona: "eunji", o: { ambient: { SNS_OPERATION_MODE: "legacy-public" }, env: { ...envOf("eunji"), SNS_OPERATION_MODE: "legacy-public" } }, reason: "mode_not_review" },
  { name: "write pause", persona: "eunji", o: { env: { ...envOf("eunji"), SNS_WRITES_PAUSED: "true" } }, reason: "hold" },
  { name: "ambient pause reason", persona: "jieun", o: { ambient: { SNS_WRITES_PAUSED_REASON: "checkpoint" } }, reason: "hold" },
  { name: "future retry deadline", persona: "jieun", o: { ambient: { SNS_ENGAGEMENT_RETRY_AT: future } }, reason: "hold" },
  { name: "malformed retry deadline", persona: "eunji", o: { env: { ...envOf("eunji"), SNS_ENGAGEMENT_RETRY_AT: "soon" } }, reason: "hold" },
  { name: "reactor returns not enabled in the runtime file", persona: "eunji", o: { env: { ...envOf("eunji"), SNS_REACTOR_RETURNS_ENABLED: "false" } }, reason: "execution_not_enabled" },
  { name: "reactor returns tightened by the process", persona: "jieun", o: { ambient: { SNS_REACTOR_RETURNS_ENABLED: "false" } }, reason: "execution_not_enabled" },
  { name: "viewer ID differs", persona: "eunji", reason: "viewer_unverified",
    o: { viewer: { status: "ok", value: { source: "threads-web-graphql", browserUserId: TARGETS.eunji.accountId, username: TARGETS.eunji.username, capturedAt: NOW } } } },
  { name: "viewer username differs", persona: "jieun", reason: "viewer_unverified",
    o: { viewer: { status: "ok", value: { source: "threads-web-graphql", browserUserId: TARGETS.jieun.viewerId, username: "someone", capturedAt: NOW } } } },
  { name: "viewer not authenticated", persona: "jieun", o: { viewer: { status: "auth_required" } }, reason: "viewer_unverified" },
  { name: "original cannot be verified", persona: "eunji", o: { read: { status: "blocked", reason: "missing_data", detail: "post_association" } }, reason: "original_unverified" },
  { name: "reader returns another original ID", persona: "eunji", reason: "original_unverified",
    o: { read: { status: "ok", candidate: { id: "999", username: AUTHOR, text: OBSERVED_TEXT, permalink: TARGETS.eunji.permalink } } } },
  { name: "reader returns another author", persona: "jieun", reason: "original_unverified",
    o: { read: { status: "ok", candidate: { id: TARGETS.jieun.postId, username: "other", text: OBSERVED_TEXT, permalink: TARGETS.jieun.permalink } } } },
  { name: "reader returns another permalink", persona: "jieun", reason: "original_unverified",
    o: { read: { status: "ok", candidate: { id: TARGETS.jieun.postId, username: AUTHOR, text: OBSERVED_TEXT, permalink: "https://www.threads.com/@fixture_actor_1/post/Other" } } } },
  { name: "follow is not already confirmed", persona: "eunji", o: { plan: { status: "ok", value: { follow: "ready", like: "already" } } }, reason: "actions_not_confirmed" },
  { name: "like is not already confirmed", persona: "jieun", o: { plan: { status: "ok", value: { follow: "already", like: "ready" } } }, reason: "actions_not_confirmed" },
  { name: "plan blocked", persona: "jieun", o: { plan: { status: "blocked", reason: "identity_mismatch", detail: "other" } }, reason: "plan_blocked" },
  { name: "repost plan blocked", persona: "eunji", o: { planRepost: { status: "blocked", reason: "missing_data", detail: "unambiguous_action_control" } }, reason: "plan_blocked" },
  { name: "entry missing", persona: "eunji", entries: () => [OTHER], reason: "entry_missing" },
  { name: "other attempt time", persona: "eunji", entries: p => [entryOf(p, { attemptedAt: TARGETS[p].attemptedAt - 1 })], reason: "entry_drift" },
  { name: "other target author", persona: "jieun", entries: p => [entryOf(p, { targetUsername: "someone" })], reason: "entry_drift" },
  { name: "like drifted to pending", persona: "jieun", entries: p => [entryOf(p, { actions: { follow: "already", like: "pending", repost: "uncertain" } })], reason: "entry_drift" },
  { name: "follow drifted to done", persona: "eunji", entries: p => [entryOf(p, { actions: { follow: "done", like: "done", repost: "uncertain" } })], reason: "entry_drift" },
  { name: "repost already pending", persona: "eunji", entries: p => [entryOf(p, { actions: { follow: "already", like: "done", repost: "pending" } })], reason: "entry_drift" },
  { name: "a comment receipt appeared", persona: "jieun", entries: p => [entryOf(p, { comment: { status: "pending", text: "hi" } })], reason: "entry_drift" },
  { name: "entry is rejected", persona: "eunji", updatedAt: NOW,
    entries: p => [{ ...entryOf(p, { actions: { follow: "already", like: "done", repost: "pending" } }), status: "rejected", completedAt: TARGETS[p].attemptedAt + 1 }], reason: "entry_drift" },
  { name: "completed form with a drifted follow", persona: "jieun", updatedAt: NOW,
    entries: p => [{ ...completed(p, "done"), actions: { follow: "done", like: "done", repost: "done" } }], reason: "entry_drift" },
  { name: "clock behind the journal", persona: "eunji", o: { now: NOW }, updatedAt: NOW + 1, reason: "clock_rollback" },
  { name: "clock behind the original attempt", persona: "jieun", o: { now: TARGETS.jieun.attemptedAt - 1 }, reason: "clock_rollback" },
  { name: "another pending record in the journal", persona: "eunji", reason: "other_pending",
    entries: p => [{ ...OTHER, status: "intent", actions: { follow: "pending", like: "pending", repost: "pending" }, completedAt: undefined }, entryOf(p)] },
];
for (const row of rows) {
  test(`refuses without any effect: ${row.name}`, async () => {
    const p = row.persona;
    const updatedAt = row.updatedAt ?? TARGETS[p].attemptedAt;
    const before = await seed(p, journalOf(p, (row.entries ?? (id => [OTHER, entryOf(id)]))(p).map(e => JSON.parse(JSON.stringify(e))), updatedAt));
    if (row.reason === "other_pending") {
      const journal = await parsed(p);
      expect(journal).toStrictEqual(JSON.parse(before));
      expect(journal.entries.map(entry => entry.status)).toStrictEqual(["intent", "uncertain"]);
      const [first, second] = journal.entries;
      if (!first || !second) throw new Error("Expected two independent pending entries");
      expect(first.targetUsername).not.toBe(second.targetUsername);
      expect(first.postId).not.toBe(second.postId);
    }
    const h = harness(p, row.o ?? {});
    const out = await go(p, h, row.execute ?? true, row.request);
    expect(out.value).toMatchObject({ status: row.status ?? "refused", reason: row.reason });
    if (row.reason === "other_pending") {
      expect(out.value).toMatchObject({ lock: "released" });
      expect(h.calls).toMatchObject({ api: 0, read: 0, browser: 0, repost: 0 });
    }
    expect(out.code).toBe(1);
    expect(out.value.lock).not.toBe("retained");
    expect(h.calls.repost).toBe(0);
    expect(await exists(markerDir(p))).toBe(false);
    expect(await exists(lockPath(p))).toBe(false);
    expect(await rawJournal(p)).toBe(before);
  });
}

test("a store of another account is rejected before taking the account lock", async () => {
  const before = await seed("jieun", { ...journalOf("jieun", [entryOf("jieun")]), accountId: "1234" });
  const error = await createReciprocityStore(dataDir("jieun"), TARGETS.jieun.accountId, { accountNamespace: TARGETS.jieun.namespace })
    .lock().then(() => undefined, (error: unknown) => error);
  expect(error).toBeInstanceOf(ReciprocityStateError);
  expect(error).toMatchObject({ reason: "account_mismatch" });
  const h = harness("jieun");
  const out = await go("jieun", h);
  expect(out.value).toMatchObject({ status: "error", reason: "account_mismatch", lock: "not_taken" });
  expect(out.code).toBe(1);
  expect(h.calls).toMatchObject({ api: 0, read: 0, browser: 0, repost: 0 });
  expect(await exists(markerDir("jieun"))).toBe(false);
  expect(await exists(lockPath("jieun"))).toBe(false);
  expect(await rawJournal("jieun")).toBe(before);
});

test("an account mismatch after taking the legitimate lock releases it without effects", async () => {
  await seed("jieun", journalOf("jieun", [entryOf("jieun")]));
  const before = JSON.stringify({ ...journalOf("jieun", [entryOf("jieun")]), accountId: "1234" }) + "\n";
  const h = harness("jieun");
  h.ports = { ...h.ports, openStore: (...args) => {
    const store = createReciprocityStore(...args);
    return { ...store, lock: async () => {
      const held = await store.lock();
      expect(held).toBe(true);
      expect(await exists(lockPath("jieun"))).toBe(true);
      await writeFile(journalPath("jieun"), before);
      return held;
    } };
  } };
  const out = await go("jieun", h);
  expect(out.value).toMatchObject({ status: "error", reason: "account_mismatch", lock: "released" });
  expect(out.code).toBe(1);
  expect(h.calls).toMatchObject({ api: 0, read: 0, browser: 0, repost: 0 });
  expect(await exists(markerDir("jieun"))).toBe(false);
  expect(await exists(lockPath("jieun"))).toBe(false);
  expect(await rawJournal("jieun")).toBe(before);
});

test("classify reports another open record on a hand-built journal", () => {
  const entry: ReciprocityEntry = { source: "inbound", targetUsername: AUTHOR, postId: TARGETS.jieun.postId, attemptedAt: TARGETS.jieun.attemptedAt,
    status: "uncertain", actions: { follow: "already", like: "done", repost: "uncertain" } };
  const other: ReciprocityEntry = { source: "discovery", targetUsername: "someone_else", postId: "555", attemptedAt: 1793000000000,
    status: "uncertain", actions: { follow: "uncertain", like: "pending", repost: "pending" } };
  const journal: ReciprocityJournal = { version: 1, accountId: TARGETS.jieun.accountId, updatedAt: NOW - 1, entries: [other, entry] };
  expect(classify(journal, TARGETS.jieun, NOW)).toStrictEqual({ status: "refused", reason: "other_pending" });
});

test("sameValue is key-order independent and strict about shape", () => {
  expect(sameValue({ a: 1, b: { c: [1, 2] } }, { b: { c: [1, 2] }, a: 1 })).toBe(true);
  expect(sameValue({ a: 1 }, { a: 1, b: undefined })).toBe(false);
  expect(sameValue([1, 2], [2, 1])).toBe(false);
});

test("parseArgs accepts only the three flags", () => {
  expect(parseArgs(["--persona", "eunji", "--post", "1"])).toStrictEqual({ persona: "eunji", postId: "1", execute: false });
  expect(parseArgs(["--execute", "--persona", "jieun", "--post", "2"])).toStrictEqual({ persona: "jieun", postId: "2", execute: true });
  expect(parseArgs(["--persona", "jieun"])).toBeNull();
  expect(parseArgs(["--persona", "jieun", "--post", "2", "--force"])).toBeNull();
});

test("reserveMarker is exclusive, durable-mode and never rewrites an existing marker", async () => {
  const path = join(dir, "data", "operator-continuations", "m.json");
  expect(await reserveMarker(path, "first\n")).toBe("reserved");
  expect(await reserveMarker(path, "second\n")).toBe("exists");
  expect(await readFile(path, "utf8")).toBe("first\n");
  expect((await stat(path)).mode & 0o777).toBe(0o600);
  expect((await stat(join(dir, "data", "operator-continuations"))).mode & 0o777).toBe(0o700);
});

type Fake = { log: unknown[][]; inputs: unknown[]; inspection: unknown; fail?: boolean };
async function fakeLoader(fake: Fake): Promise<string> {
  const path = join(dir, "loader.mjs");
  await writeFile(path, `export async function loadOmowright() { const f = globalThis.__continueRepostFake; return { omowright: {
    connect: async (url) => { f.log.push(["connect", url]); return { cdp: { close: async () => { f.log.push(["cdp.close"]); } } }; },
    createAgentTabs: () => ({ create: async () => ({ targetId: "t1", page: { goto: async (u) => { f.log.push(["goto", u]); },
      locator: () => ({ first() { return this; }, waitFor: async () => undefined }),
      evaluate: async (fn, arg) => { f.inputs.push(arg); if (f.fail) throw new TypeError("page"); return f.inspection; } } }),
      close: async (id) => { f.log.push(["close", id]); }, dispose: async (o) => { f.log.push(["dispose", o]); } }) } }; }\n`);
  Reflect.set(globalThis, "__continueRepostFake", fake);
  return path;
}
const targetOf = (p: PersonaId) => ({ viewer: TARGETS[p].username, author: AUTHOR, postId: TARGETS[p].postId, permalink: TARGETS[p].permalink });
const inspection = (p: PersonaId, over: Raw = {}) => ({ owner: TARGETS[p].username, links: [], authors: [], original: true, state: "missing", clicked: false,
  candidate: { id: TARGETS[p].postId, username: AUTHOR, text: OBSERVED_TEXT, permalink: TARGETS[p].permalink }, ...over });

test("readCanonicalOriginal reads without dispatch in an owned tab and returns the actual candidate", async () => {
  const fake: Fake = { log: [], inputs: [], inspection: inspection("eunji") };
  const loaderPath = await fakeLoader(fake);
  const out = await readCanonicalOriginal({ cdpUrl: "http://sns-browser:9223", loaderPath }, targetOf("eunji"));
  expect(out).toStrictEqual({ status: "ok", candidate: { id: TARGETS.eunji.postId, username: AUTHOR, text: OBSERVED_TEXT, permalink: TARGETS.eunji.permalink } });
  expect(fake.inputs).toStrictEqual([{ owner: TARGETS.eunji.username, permalink: TARGETS.eunji.permalink, action: null, dispatch: false, candidateId: "" }]);
  expect(fake.log).toStrictEqual([["connect", "http://sns-browser:9223"], ["goto", TARGETS.eunji.permalink], ["close", "t1"], ["dispose", { closeOwned: false }], ["cdp.close"]]);
});

for (const [name, over, detail, reason] of [
  ["viewer differs", { owner: "someone" }, "someone", "identity_mismatch"],
  ["viewer unavailable", { owner: null }, "navigation_profile_unavailable", "identity_mismatch"],
  ["post id differs", { candidate: { id: "999", username: AUTHOR, text: "x", permalink: TARGETS.jieun.permalink } }, "post_association", "missing_data"],
  ["author differs", { candidate: { id: TARGETS.jieun.postId, username: "other", text: "x", permalink: TARGETS.jieun.permalink } }, "post_association", "missing_data"],
  ["not original", { original: false }, "post_association", "missing_data"],
  ["not original and no candidate", { original: false, candidate: null }, "non_original_post", "missing_data"],
  ["candidate absent", { candidate: null, original: null }, "matching_original_post_fbid", "missing_data"],
] as const) {
  test(`readCanonicalOriginal blocks and still cleans up: ${name}`, async () => {
    const fake: Fake = { log: [], inputs: [], inspection: inspection("jieun", over) };
    const out = await readCanonicalOriginal({ cdpUrl: "http://c", loaderPath: await fakeLoader(fake) }, targetOf("jieun"));
    expect(out).toStrictEqual({ status: "blocked", reason, detail });
    expect(fake.log.slice(-3)).toStrictEqual([["close", "t1"], ["dispose", { closeOwned: false }], ["cdp.close"]]);
  });
}

test("readCanonicalOriginal reports a page failure as blocked and cleans up", async () => {
  const fake: Fake = { log: [], inputs: [], inspection: null, fail: true };
  const out = await readCanonicalOriginal({ cdpUrl: "http://c", loaderPath: await fakeLoader(fake) }, targetOf("jieun"));
  expect(out).toStrictEqual({ status: "blocked", reason: "browser_error", detail: "TypeError" });
  expect(fake.log.slice(-3)).toStrictEqual([["close", "t1"], ["dispose", { closeOwned: false }], ["cdp.close"]]);
});
