import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createReciprocityStore, ReciprocityStateError } from "../../../src/engagement/reciprocity-journal";
import type { ReciprocityActions, ReciprocityEntry, ReciprocityJournal } from "../../../src/engagement/reciprocity-journal";
import type { ApiIdentity, ApiOutcome } from "../../../src/engagement/browser-api";
import type { BrowserActionResult, BrowserCandidate } from "../../../src/engagement/browser";
import type { PersonaId } from "../../../src/config/personas";
import { RUN } from "./continue-repost";
import { reserveMarker } from "./continue-repost-browser";
import type { OriginalRead } from "./continue-repost-browser";
import { BUNDLES, STEPS, classify, parseBundleArgs, runBundle } from "./continue-bundle";
import type { BundlePorts, Outcome, Request, StepName } from "./continue-bundle";
import { createTempDir, removeTempDir } from "../shared/temp-dir";

const NOW = 1793150000000;
const TEXT = "text exactly as observed on the canonical page";
const PERSONAS: readonly PersonaId[] = ["eunji", "jieun"];
type Raw = Record<string, unknown>;
const OTHER = { source: "discovery", targetUsername: "someone_else", postId: "555", attemptedAt: 1793000000000,
  status: "succeeded", completedAt: 1793000100000, actions: { follow: "done", like: "done", repost: "already" } } as const satisfies ReciprocityEntry;
const PROOF: Raw = { commenter: "fixture_actor_2", parentId: "18000000000000003", parentPermalink: "https://www.threads.com/@x/post/FixturePost05",
  replyId: "18000000000000004", replyPermalink: "https://www.threads.com/@fixture_actor_2/post/FixturePost06", repliedAt: 1793064549000, observedAt: 1793077700800 };
const FIRST: Raw = { follow: "uncertain", like: "pending", repost: "pending" };

let dir: string;
beforeEach(async () => { dir = await createTempDir("continue-bundle-"); });
afterEach(async () => { await removeTempDir(dir); });

const dataDir = (p: PersonaId) => join(dir, p);
const journalPath = (p: PersonaId) => join(dataDir(p), BUNDLES[p].namespace === "browser" ? `reciprocity-browser-${BUNDLES[p].accountId}.json` : `reciprocity-${BUNDLES[p].accountId}.json`);
const lockPath = (p: PersonaId) => join(dataDir(p), `reciprocity-${BUNDLES[p].accountId}.json.lock`);
const markerDir = (p: PersonaId) => join(dataDir(p), "operator-continuations");
const markerPath = (p: PersonaId, step: StepName) =>
  join(markerDir(p), `${RUN}.bundle.${BUNDLES[p].namespace}.${BUNDLES[p].accountId}.${BUNDLES[p].postId}.${step === "follow" ? "follow-confirmation" : step}.json`);
const exists = (path: string) => stat(path).then(() => true, () => false);
const entryOf = (p: PersonaId, actions: Raw = FIRST, over: Raw = {}): Raw => ({ source: "discovery", targetUsername: BUNDLES[p].author, postId: BUNDLES[p].postId,
  attemptedAt: BUNDLES[p].attemptedAt, status: "uncertain", actions, ...over });
const journalOf = (p: PersonaId, entries: readonly Raw[], updatedAt: number = BUNDLES[p].attemptedAt): Raw =>
  ({ version: 1, accountId: BUNDLES[p].accountId, updatedAt, entries });
async function seed(p: PersonaId, journal: Raw): Promise<string> {
  await mkdir(dataDir(p), { recursive: true });
  const text = JSON.stringify(journal) + "\n";
  await writeFile(journalPath(p), text);
  return text;
}
const rawJournal = (p: PersonaId) => readFile(journalPath(p), "utf8");
const parsed = (p: PersonaId): Promise<ReciprocityJournal> => createReciprocityStore(dataDir(p), BUNDLES[p].accountId, { accountNamespace: BUNDLES[p].namespace }).read();
const reserved = async (p: PersonaId) => (await parsed(p)).entries.find(entry => entry.postId === BUNDLES[p].postId);
const settled = (p: PersonaId, actions: ReciprocityActions<"done" | "already">): ReciprocityEntry =>
  ({ source: "discovery", targetUsername: BUNDLES[p].author, postId: BUNDLES[p].postId, attemptedAt: BUNDLES[p].attemptedAt, status: "succeeded", completedAt: NOW, actions });
const DONE = { follow: "done", like: "done", repost: "done" } as const satisfies ReciprocityActions;

const envOf = (p: PersonaId): Record<string, string> => p === "eunji"
  ? { SNS_PERSONA: "eunji", THREADS_USERNAME: BUNDLES.eunji.username, THREADS_USER_ID: BUNDLES.eunji.accountId, SNS_BROWSER_ACCOUNT_ID: BUNDLES.eunji.viewerId,
      SNS_OPERATION_MODE: "review", SNS_REACTOR_RETURNS_ENABLED: "true" }
  : { SNS_PERSONA: "jieun", SNS_JIEUN_THREADS_USERNAME: BUNDLES.jieun.username, THREADS_USERNAME: BUNDLES.jieun.username, SNS_ACCOUNT_NAMESPACE: "browser",
      SNS_BROWSER_ACCOUNT_ID: BUNDLES.jieun.accountId, SNS_OPERATION_MODE: "review", SNS_REACTOR_RETURNS_ENABLED: "true" };

type Plan = "ready" | "already" | "blocked";
type Options = {
  env?: Record<string, string>; ambient?: Record<string, string>; now?: number; viewer?: ApiOutcome<ApiIdentity>; read?: OriginalRead;
  plan?: Partial<Record<StepName, Plan>>; dispatch?: Partial<Record<StepName, BrowserActionResult>>; throwOn?: StepName;
  onDispatch?: (step: StepName) => Promise<void>; reserve?: BundlePorts["reserveMarker"]; closeThrows?: boolean;
};
function harness(p: PersonaId, o: Options = {}) {
  const target = BUNDLES[p];
  const log: string[] = [], candidates: BrowserCandidate[] = [], apiOptions: unknown[] = [];
  const calls = { api: 0, read: 0, browser: 0, closed: 0, log, candidates, apiOptions };
  const candidate: BrowserCandidate = { id: target.postId, username: target.author, text: TEXT, permalink: target.permalink };
  const viewer: ApiOutcome<ApiIdentity> = o.viewer ?? { status: "ok", value: { source: "threads-web-graphql", browserUserId: target.viewerId, username: target.username, capturedAt: NOW } };
  const pathFor = (id: PersonaId) => ({ envPath: `/state/${id}.env`, dataDir: dataDir(id), cdpUrl: `http://browser-${id}:9223`, lockPath: `/state/${id}.lock`, deployment: id });
  const paths: BundlePorts["paths"] = { eunji: pathFor("eunji"), jieun: pathFor("jieun") };
  const state = (step: StepName): "ready" | "already" | null => { const value = o.plan?.[step] ?? "ready"; return value === "blocked" ? null : value; };
  const blocked = { status: "blocked", reason: "missing_data", detail: "unambiguous_action_control" } as const satisfies BrowserActionResult;
  const act = (step: StepName) => async (seen: BrowserCandidate): Promise<BrowserActionResult> => {
    log.push(step); candidates.push(seen);
    await o.onDispatch?.(step);
    if (o.throwOn === step) throw new Error("connection reset");
    return o.dispatch?.[step] ?? { status: "done" };
  };
  const ports: BundlePorts = {
    readEnv: async () => o.env ?? envOf(p),
    ambient: { SNS_ENV_PATH: paths[p].envPath, SNS_DATA_DIR: paths[p].dataDir, SNS_CDP_URL: paths[p].cdpUrl, ...o.ambient },
    paths, loaderPath: "/loader.mjs", now: () => o.now ?? NOW, openStore: createReciprocityStore,
    openApi: async options => { calls.api += 1; apiOptions.push(options); return { status: async () => viewer, close: async () => undefined }; },
    readOriginal: async () => { calls.read += 1; return o.read ?? { status: "ok", candidate }; },
    openBrowser: async () => { calls.browser += 1; return {
      plan: async seen => {
        log.push("plan"); candidates.push(seen);
        const follow = state("follow"), like = state("like");
        return follow === null || like === null ? blocked : { status: "ok", value: { follow, like } };
      },
      planRepost: async seen => {
        log.push("planRepost"); candidates.push(seen);
        const repost = state("repost");
        return repost === null ? blocked : { status: "ok", value: repost };
      },
      follow: act("follow"), like: act("like"), repost: act("repost"),
      close: async () => { calls.closed += 1; if (o.closeThrows) throw new Error("close failed"); },
    }; },
    reserveMarker: o.reserve ?? reserveMarker,
  };
  return { ports, calls, candidate };
}
const go = (p: PersonaId, h: ReturnType<typeof harness>, execute = true, request: Partial<Request> = {}): Promise<Outcome> =>
  runBundle({ persona: p, execute, ...request }, h.ports);
const dispatches = (h: ReturnType<typeof harness>) => h.calls.log.filter(name => name === "follow" || name === "like" || name === "repost");

test("the fixed targets are exactly the real scheduler receipts", () => {
  expect(BUNDLES).toStrictEqual({
    eunji: { username: "demo_acct", namespace: "app", accountId: "10000000000000001", viewerId: "10000000001", author: "fixture_actor_3",
      postId: "18000000000000005", permalink: "https://www.threads.com/@fixture_actor_3/post/FixturePost03", attemptedAt: 1793141208792 },
    jieun: { username: "demo_acct_2", namespace: "browser", accountId: "20000000002", viewerId: "20000000002", author: "fixture_actor_4",
      postId: "18000000000000006", permalink: "https://www.threads.com/@fixture_actor_4/post/FixturePost04", attemptedAt: 1793141175648 },
  });
});

test("the observed preview-only marker is preserved while the final follow confirmation is reserved once", async () => {
  const p = "eunji";
  await seed(p, journalOf(p, [OTHER, entryOf(p)]));
  const preview = join(markerDir(p), `${RUN}.bundle.${BUNDLES[p].namespace}.${BUNDLES[p].accountId}.${BUNDLES[p].postId}.follow.json`);
  await reserveMarker(preview, "observed profile preview only\n");
  const h = harness(p);
  expect((await go(p, h)).value).toMatchObject({ status: "recorded", dispatched: ["follow", "like", "repost"] });
  expect(await readFile(preview, "utf8")).toBe("observed profile preview only\n");
  expect(await exists(markerPath(p, "follow"))).toBe(true);
  expect(h.calls.log.filter(action => action === "follow")).toHaveLength(1);
});

test("an explicitly selected later reservation completes only its unconfirmed repost", async () => {
  const selected = { ...BUNDLES.jieun, author: "later_actor", postId: "9001",
    permalink: "https://www.threads.com/@later_actor/post/Later1", attemptedAt: BUNDLES.jieun.attemptedAt + 1 };
  const actions = { follow: "already", like: "done", repost: "uncertain" } as const;
  await seed("jieun", journalOf("jieun", [OTHER, entryOf("jieun", actions, {
    targetUsername: selected.author, postId: selected.postId, attemptedAt: selected.attemptedAt,
  })], selected.attemptedAt));
  const h = harness("jieun", { read: { status: "ok", candidate: {
    id: selected.postId, username: selected.author, text: TEXT, permalink: selected.permalink,
  } } });
  h.ports = { ...h.ports, targets: { ...BUNDLES, jieun: selected } };
  const before = await parsed("jieun");
  const result = await go("jieun", h);
  expect(result.value).toMatchObject({ status: "recorded", postId: selected.postId, dispatched: ["repost"] });
  expect(dispatches(h)).toEqual(["repost"]);
  expect((await parsed("jieun")).entries).toEqual([OTHER, {
    ...before.entries[1], status: "succeeded", completedAt: NOW, actions: { follow: "already", like: "done", repost: "done" },
  }]);
});

for (const p of PERSONAS) {
  test(`${p}: each step is marked, dispatched once, saved at once, and the finished entry keeps its provenance`, async () => {
    await seed(p, journalOf(p, [OTHER, entryOf(p, FIRST, { source: "inbound", proof: PROOF })]));
    const original = await reserved(p);
    const seen: { step: StepName; status: string | undefined; actions: ReciprocityEntry["actions"] | undefined; marker: boolean }[] = [];
    const h = harness(p, { onDispatch: async step => {
      const entry = await reserved(p);
      seen.push({ step, status: entry?.status, actions: entry?.actions, marker: await exists(markerPath(p, step)) });
      expect(await exists(lockPath(p))).toBe(true);
    } });
    const out = await go(p, h);
    expect(out.value).toMatchObject({ status: "recorded", lock: "released", persona: p, postId: BUNDLES[p].postId, dispatched: ["follow", "like", "repost"], actions: DONE });
    expect(out.code).toBe(0);
    expect(seen).toStrictEqual([
      { step: "follow", status: "uncertain", actions: { follow: "uncertain", like: "pending", repost: "pending" }, marker: true },
      { step: "like", status: "uncertain", actions: { follow: "done", like: "pending", repost: "pending" }, marker: true },
      { step: "repost", status: "uncertain", actions: { follow: "done", like: "done", repost: "pending" }, marker: true },
    ]);
    expect(h.calls.log).toStrictEqual(["plan", "follow", "plan", "like", "planRepost", "repost"]);
    expect(h.calls).toMatchObject({ api: 1, read: 1, browser: 1, closed: 1 });
    expect(h.calls.apiOptions[0]).toMatchObject({ expectedUsername: BUNDLES[p].username, expectedBrowserId: BUNDLES[p].viewerId, cdpUrl: `http://browser-${p}:9223` });
    expect(h.calls.candidates.every(c => c.text === TEXT && c.id === BUNDLES[p].postId && c.username === BUNDLES[p].author)).toBe(true);
    expect(JSON.parse(await readFile(markerPath(p, "like"), "utf8"))).toStrictEqual({ version: 1, run: RUN, persona: p, accountNamespace: BUNDLES[p].namespace,
      accountId: BUNDLES[p].accountId, viewerId: BUNDLES[p].viewerId, postId: BUNDLES[p].postId, permalink: BUNDLES[p].permalink, action: "like", reservedAt: NOW });
    const after = await parsed(p);
    expect(after.updatedAt).toBe(NOW);
    expect(after.entries[0]).toStrictEqual(OTHER);
    expect<unknown>(after.entries[1]).toStrictEqual({ ...original, status: "succeeded", completedAt: NOW, actions: DONE });
    expect(after.entries[1]?.source).toBe("inbound");
    expect(after.entries[1]?.proof).toStrictEqual(original?.proof);
    expect(await exists(lockPath(p))).toBe(false);

    const again = harness(p);
    const rerun = await go(p, again);
    expect(rerun.value).toMatchObject({ status: "already_recorded", lock: "released", dispatched: [], actions: DONE });
    expect(rerun.code).toBe(0);
    expect(again.calls).toMatchObject({ api: 0, read: 0, browser: 0 });
    expect(await parsed(p)).toStrictEqual(after);
  });

  test(`${p}: a succeeded entry is a no-op in both modes`, async () => {
    const before = await seed(p, journalOf(p, [OTHER, { ...entryOf(p, DONE), status: "succeeded", completedAt: NOW }], NOW));
    for (const execute of [true, false]) {
      const h = harness(p);
      const out = await go(p, h, execute);
      expect(out.value).toMatchObject({ status: "already_recorded", dispatched: [] });
      expect(out.code).toBe(0);
      expect(h.calls).toMatchObject({ api: 0, read: 0, browser: 0 });
    }
    expect(await rawJournal(p)).toBe(before);
    expect(await exists(markerDir(p))).toBe(false);
  });

  test(`${p}: the default run is read-only, plans every open step and needs no execution flag`, async () => {
    const before = await seed(p, journalOf(p, [OTHER, entryOf(p)]));
    const env = { ...envOf(p), SNS_REACTOR_RETURNS_ENABLED: "false" };
    for (const [plan, expected] of [
      [{}, { follow: "ready", like: "ready", repost: "ready" }],
      [{ follow: "already", repost: "already" }, { follow: "already", like: "ready", repost: "already" }],
    ] as const) {
      const h = harness(p, { env, plan });
      const out = await go(p, h, false);
      expect(out.value).toMatchObject({ status: "planned", lock: "not_taken", plan: expected, dispatched: [], persona: p });
      expect(out.code).toBe(0);
      expect(dispatches(h)).toStrictEqual([]);
    }
    expect(await rawJournal(p)).toBe(before);
    expect(await exists(lockPath(p))).toBe(false);
    expect(await exists(markerDir(p))).toBe(false);
  });

  test(`${p}: steps already public are recorded as already with no call and no marker`, async () => {
    await seed(p, journalOf(p, [OTHER, entryOf(p)]));
    const h = harness(p, { plan: { follow: "already", like: "already", repost: "already" } });
    const out = await go(p, h);
    const actions = { follow: "already", like: "already", repost: "already" } as const;
    expect(out.value).toMatchObject({ status: "recorded", dispatched: [], actions, lock: "released" });
    expect(h.calls.log).toStrictEqual(["plan", "plan", "planRepost"]);
    expect((await parsed(p)).entries[1]).toStrictEqual(settled(p, actions));
    expect(await exists(markerDir(p))).toBe(false);
  });

  test(`${p}: an unknown result keeps the earlier receipts and the marker, blocks replay, and still allows reconciliation`, async () => {
    await seed(p, journalOf(p, [OTHER, entryOf(p)]));
    const first = harness(p, { dispatch: { like: { status: "uncertain" } } });
    const out = await go(p, first);
    expect(out.value).toMatchObject({ status: "uncertain", reason: "dispatch_unresolved", step: "like", dispatched: ["follow", "like"], marker: "retained",
      lock: "released", actions: { follow: "done", like: "pending", repost: "pending" } });
    expect(out.code).toBe(1);
    expect(first.calls.log).toStrictEqual(["plan", "follow", "plan", "like"]);
    expect((await reserved(p))).toMatchObject({ status: "uncertain", actions: { follow: "done", like: "pending", repost: "pending" } });
    expect(await exists(markerPath(p, "repost"))).toBe(false);
    const after = await rawJournal(p), marker = await readFile(markerPath(p, "like"), "utf8");

    const second = harness(p);
    const blocked = await go(p, second);
    expect(blocked.value).toMatchObject({ status: "uncertain", reason: "marker_exists", step: "like", dispatched: [], lock: "released" });
    expect(dispatches(second)).toStrictEqual([]);
    expect(await rawJournal(p)).toBe(after);

    const third = harness(p, { plan: { like: "already" } });
    expect((await go(p, third)).value).toMatchObject({ status: "recorded", dispatched: ["repost"], actions: { follow: "done", like: "already", repost: "done" } });
    expect(third.calls.log).toStrictEqual(["plan", "planRepost", "repost"]);
    expect(await readFile(markerPath(p, "like"), "utf8")).toBe(marker);
    expect((await parsed(p)).entries[1]).toStrictEqual(settled(p, { follow: "done", like: "already", repost: "done" }));
  });
}

for (const [name, actions, log, final] of [
  ["follow and like confirmed", { follow: "done", like: "already", repost: "pending" }, ["planRepost", "repost"], { follow: "done", like: "already", repost: "done" }],
  ["only follow confirmed", { follow: "already", like: "pending", repost: "pending" }, ["plan", "like", "planRepost", "repost"], { follow: "already", like: "done", repost: "done" }],
] as const) {
  test(`a confirmed step is never planned or repeated: ${name}`, async () => {
    await seed("jieun", journalOf("jieun", [OTHER, entryOf("jieun", actions)]));
    const h = harness("jieun");
    const out = await go("jieun", h);
    expect(out.value).toMatchObject({ status: "recorded", actions: final });
    expect<unknown>(h.calls.log).toStrictEqual(log);
    expect((await parsed("jieun")).entries[1]).toStrictEqual(settled("jieun", final));
  });
}

test("a blocked first dispatch keeps the entry untouched and the marker", async () => {
  const before = await seed("eunji", journalOf("eunji", [OTHER, entryOf("eunji")]));
  const h = harness("eunji", { dispatch: { follow: { status: "blocked", reason: "missing_data", detail: "unambiguous_action_control" } } });
  expect((await go("eunji", h)).value).toMatchObject({ status: "refused", reason: "dispatch_blocked", step: "follow", marker: "retained", lock: "released", dispatched: ["follow"] });
  expect(h.calls.log).toStrictEqual(["plan", "follow"]);
  expect(await rawJournal("eunji")).toBe(before);
  expect(await exists(markerPath("eunji", "follow"))).toBe(true);
});

test("a throwing repost keeps the saved follow and like receipts and stops", async () => {
  await seed("jieun", journalOf("jieun", [entryOf("jieun")]));
  const h = harness("jieun", { throwOn: "repost" });
  const out = await go("jieun", h);
  expect(out.value).toMatchObject({ status: "uncertain", reason: "dispatch_threw", step: "repost", dispatched: ["follow", "like", "repost"], marker: "retained", lock: "released" });
  expect(out.code).toBe(1);
  expect(h.calls.closed).toBe(1);
  expect(await reserved("jieun")).toMatchObject({ status: "uncertain", actions: { follow: "done", like: "done", repost: "pending" } });
  expect(await exists(markerPath("jieun", "repost"))).toBe(true);
});

test("a marker that cannot be reserved prevents the call", async () => {
  const before = await seed("eunji", journalOf("eunji", [entryOf("eunji")]));
  const h = harness("eunji", { reserve: async () => { throw new Error("disk full"); } });
  expect((await go("eunji", h)).value).toMatchObject({ status: "error", reason: "marker_unavailable", step: "follow", dispatched: [], lock: "released" });
  expect(dispatches(h)).toStrictEqual([]);
  expect(await rawJournal("eunji")).toBe(before);
});

test("a hold arriving after a saved step prevents the next public call", async () => {
  await seed("eunji", journalOf("eunji", [entryOf("eunji")]));
  const environment = envOf("eunji");
  const h = harness("eunji", { env: environment, onDispatch: async step => { if (step === "follow") environment["SNS_WRITES_PAUSED"] = "true"; } });
  const out = await go("eunji", h);
  expect(out.value).toMatchObject({ status: "refused", reason: "hold", dispatched: ["follow"], lock: "released" });
  expect(dispatches(h)).toStrictEqual(["follow"]);
  expect(await reserved("eunji")).toMatchObject({ status: "uncertain", actions: { follow: "done", like: "pending", repost: "pending" } });
  expect(await exists(markerPath("eunji", "like"))).toBe(false);
});

test("a browser cleanup failure is disclosed without losing the confirmed receipts", async () => {
  await seed("jieun", journalOf("jieun", [entryOf("jieun")]));
  const out = await go("jieun", harness("jieun", { closeThrows: true }));
  expect(out.code).toBe(1);
  expect(out.value).toMatchObject({ status: "recorded", browserClose: "failed:Error", lock: "released" });
  expect((await parsed("jieun")).entries[0]).toStrictEqual(settled("jieun", DONE));
});

test("a held store lock is reported busy and never reclaimed", async () => {
  const before = await seed("eunji", journalOf("eunji", [entryOf("eunji")]));
  await mkdir(lockPath("eunji"));
  const h = harness("eunji");
  const out = await go("eunji", h);
  expect(out.value).toMatchObject({ status: "busy", lock: "not_taken", persona: "eunji" });
  expect(out.code).toBe(1);
  expect(h.calls).toMatchObject({ api: 0, read: 0, browser: 0 });
  expect(await exists(lockPath("eunji"))).toBe(true);
  expect(await rawJournal("eunji")).toBe(before);
});

test("a durable write failure after a dispatched step retains the unhealthy lock and discloses the effect", async () => {
  const before = await seed("jieun", journalOf("jieun", [OTHER, entryOf("jieun")]));
  const uuid = "00000000-0000-4000-8000-000000000001" as const;
  const entropy = spyOn(crypto, "randomUUID").mockReturnValue(uuid);
  await writeFile(`${journalPath("jieun")}.${uuid}.tmp`, "occupied");
  const h = harness("jieun");
  try {
    const out = await go("jieun", h);
    expect(out.value).toMatchObject({ status: "error", reason: "io", recorded: false, step: "follow", dispatched: ["follow"], lock: "retained" });
    expect(out.code).toBe(1);
    expect(dispatches(h)).toStrictEqual(["follow"]);
    expect(await exists(lockPath("jieun"))).toBe(true);
    expect(await rawJournal("jieun")).toBe(before);
    expect(await exists(markerPath("jieun", "follow"))).toBe(true);
  } finally { entropy.mockRestore(); }
});

type Row = { name: string; persona: PersonaId; reason: string; status?: "refused" | "error"; o?: Options; request?: Partial<Request>;
  entries?: (p: PersonaId) => Raw[]; updatedAt?: number };
const future = String(NOW + 60_000);
const rows: Row[] = [
  { name: "unknown persona", persona: "eunji", request: { persona: "nobody" }, reason: "invalid_request" },
  { name: "ambient data directory differs", persona: "eunji", o: { ambient: { SNS_DATA_DIR: "/elsewhere" } }, reason: "runtime_mismatch" },
  { name: "ambient CDP endpoint differs", persona: "jieun", o: { ambient: { SNS_CDP_URL: "http://other:9223" } }, reason: "runtime_mismatch" },
  { name: "runtime file names the other persona", persona: "eunji", o: { env: { ...envOf("eunji"), SNS_PERSONA: "jieun" } }, reason: "runtime_mismatch" },
  { name: "browser viewer binding differs", persona: "eunji", o: { env: { ...envOf("eunji"), SNS_BROWSER_ACCOUNT_ID: "123" } }, reason: "binding_mismatch" },
  { name: "app account id differs", persona: "eunji", o: { env: { ...envOf("eunji"), THREADS_USER_ID: "10000000000000002" } }, reason: "binding_mismatch" },
  { name: "Eunji bound to the browser namespace", persona: "eunji", o: { env: { ...envOf("eunji"), SNS_ACCOUNT_NAMESPACE: "browser" } }, reason: "binding_mismatch" },
  { name: "Jieun bound to the app namespace", persona: "jieun", o: { env: { ...envOf("jieun"), SNS_ACCOUNT_NAMESPACE: "app", THREADS_USER_ID: "20000000002" } }, reason: "binding_mismatch" },
  { name: "runtime file leaves review mode", persona: "jieun", o: { env: { ...envOf("jieun"), SNS_OPERATION_MODE: "legacy-public" } }, reason: "mode_not_review" },
  { name: "write pause", persona: "eunji", o: { env: { ...envOf("eunji"), SNS_WRITES_PAUSED: "true" } }, reason: "hold" },
  { name: "future retry deadline", persona: "jieun", o: { ambient: { SNS_ENGAGEMENT_RETRY_AT: future } }, reason: "hold" },
  { name: "malformed retry deadline", persona: "eunji", o: { env: { ...envOf("eunji"), SNS_ENGAGEMENT_RETRY_AT: "soon" } }, reason: "hold" },
  { name: "reactor returns not enabled in the runtime file", persona: "eunji", o: { env: { ...envOf("eunji"), SNS_REACTOR_RETURNS_ENABLED: "false" } }, reason: "execution_not_enabled" },
  { name: "reactor returns tightened by the process", persona: "jieun", o: { ambient: { SNS_REACTOR_RETURNS_ENABLED: "false" } }, reason: "execution_not_enabled" },
  { name: "viewer ID differs", persona: "eunji", reason: "viewer_unverified",
    o: { viewer: { status: "ok", value: { source: "threads-web-graphql", browserUserId: BUNDLES.eunji.accountId, username: BUNDLES.eunji.username, capturedAt: NOW } } } },
  { name: "viewer username differs", persona: "jieun", reason: "viewer_unverified",
    o: { viewer: { status: "ok", value: { source: "threads-web-graphql", browserUserId: BUNDLES.jieun.viewerId, username: "someone", capturedAt: NOW } } } },
  { name: "viewer not authenticated", persona: "jieun", o: { viewer: { status: "auth_required" } }, reason: "viewer_unverified" },
  { name: "original cannot be verified", persona: "eunji", o: { read: { status: "blocked", reason: "missing_data", detail: "post_association" } }, reason: "original_unverified" },
  { name: "reader returns another original ID", persona: "eunji", reason: "original_unverified",
    o: { read: { status: "ok", candidate: { id: "999", username: BUNDLES.eunji.author, text: TEXT, permalink: BUNDLES.eunji.permalink } } } },
  { name: "reader returns another author", persona: "jieun", reason: "original_unverified",
    o: { read: { status: "ok", candidate: { id: BUNDLES.jieun.postId, username: "other", text: TEXT, permalink: BUNDLES.jieun.permalink } } } },
  { name: "reader returns another permalink", persona: "jieun", reason: "original_unverified",
    o: { read: { status: "ok", candidate: { id: BUNDLES.jieun.postId, username: BUNDLES.jieun.author, text: TEXT, permalink: BUNDLES.eunji.permalink } } } },
  { name: "follow plan blocked", persona: "jieun", o: { plan: { follow: "blocked" } }, reason: "plan_blocked" },
  { name: "repost plan blocked", persona: "eunji", o: { plan: { repost: "blocked" } }, reason: "plan_blocked",
    entries: p => [entryOf(p, { follow: "already", like: "done", repost: "pending" })] },
  { name: "entry missing", persona: "eunji", entries: () => [OTHER], reason: "entry_missing" },
  { name: "other attempt time", persona: "eunji", entries: p => [entryOf(p, FIRST, { attemptedAt: BUNDLES[p].attemptedAt - 1 })], reason: "entry_drift" },
  { name: "other target author", persona: "jieun", entries: p => [entryOf(p, FIRST, { targetUsername: "someone" })], reason: "entry_drift" },
  { name: "a comment receipt appeared", persona: "jieun", entries: p => [entryOf(p, FIRST, { comment: { status: "pending", text: "hi" } })], reason: "entry_drift" },
  { name: "follow drifted back to pending", persona: "eunji", entries: p => [entryOf(p, { follow: "pending", like: "pending", repost: "pending" })], reason: "entry_drift" },
  { name: "like drifted to uncertain", persona: "jieun", entries: p => [entryOf(p, { follow: "already", like: "uncertain", repost: "pending" })], reason: "entry_drift" },
  { name: "like confirmed before follow", persona: "eunji", entries: p => [entryOf(p, { follow: "uncertain", like: "done", repost: "pending" })], reason: "entry_drift" },
  { name: "repost confirmed before like", persona: "jieun", entries: p => [entryOf(p, { follow: "done", like: "pending", repost: "already" })], reason: "entry_drift" },
  { name: "uncertain entry with every step confirmed", persona: "eunji", entries: p => [entryOf(p, DONE)], reason: "entry_drift" },
  { name: "entry is rejected", persona: "eunji", updatedAt: NOW,
    entries: p => [entryOf(p, { follow: "pending", like: "pending", repost: "pending" }, { status: "rejected", completedAt: BUNDLES[p].attemptedAt + 1 })], reason: "entry_drift" },
  { name: "clock behind the journal", persona: "eunji", o: { now: NOW }, updatedAt: NOW + 1, reason: "clock_rollback" },
  { name: "clock behind the original attempt", persona: "jieun", o: { now: BUNDLES.jieun.attemptedAt - 1 }, reason: "clock_rollback" },
  { name: "another pending record in the journal", persona: "eunji", reason: "other_pending",
    entries: p => [{ ...OTHER, status: "intent", actions: { follow: "pending", like: "pending", repost: "pending" }, completedAt: undefined }, entryOf(p)] },
];
for (const row of rows) {
  test(`refuses without any effect: ${row.name}`, async () => {
    const p = row.persona;
    const updatedAt = row.updatedAt ?? BUNDLES[p].attemptedAt;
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
    const out = await go(p, h, true, row.request);
    expect(out.value).toMatchObject({ status: row.status ?? "refused", reason: row.reason });
    if (row.reason === "other_pending") {
      expect(out.value).toMatchObject({ lock: "released", actions: null, dispatched: [] });
      expect(h.calls).toMatchObject({ api: 0, read: 0, browser: 0 });
    }
    expect(out.code).toBe(1);
    expect(out.value.lock).not.toBe("retained");
    expect(dispatches(h)).toStrictEqual([]);
    expect(await exists(markerDir(p))).toBe(false);
    expect(await exists(lockPath(p))).toBe(false);
    expect(await rawJournal(p)).toBe(before);
  });
}

test("a store of another account is rejected before taking the account lock", async () => {
  const before = await seed("jieun", { ...journalOf("jieun", [entryOf("jieun")]), accountId: "1234" });
  const error = await createReciprocityStore(dataDir("jieun"), BUNDLES.jieun.accountId, { accountNamespace: BUNDLES.jieun.namespace })
    .lock().then(() => undefined, (error: unknown) => error);
  expect(error).toBeInstanceOf(ReciprocityStateError);
  expect(error).toMatchObject({ reason: "account_mismatch" });
  const h = harness("jieun");
  const out = await go("jieun", h);
  expect(out.value).toMatchObject({ status: "error", reason: "account_mismatch", lock: "not_taken" });
  expect(out.code).toBe(1);
  expect(h.calls).toMatchObject({ api: 0, read: 0, browser: 0 });
  expect(dispatches(h)).toStrictEqual([]);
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
  expect(h.calls).toMatchObject({ api: 0, read: 0, browser: 0 });
  expect(dispatches(h)).toStrictEqual([]);
  expect(await exists(markerDir("jieun"))).toBe(false);
  expect(await exists(lockPath("jieun"))).toBe(false);
  expect(await rawJournal("jieun")).toBe(before);
});

test("classify reports another open record on a hand-built journal", () => {
  const entry: ReciprocityEntry = { source: "discovery", targetUsername: BUNDLES.jieun.author, postId: BUNDLES.jieun.postId, attemptedAt: BUNDLES.jieun.attemptedAt,
    status: "uncertain", actions: { follow: "uncertain", like: "pending", repost: "pending" } };
  const other: ReciprocityEntry = { source: "discovery", targetUsername: "someone_else", postId: "555", attemptedAt: 1793000000000,
    status: "uncertain", actions: { follow: "uncertain", like: "pending", repost: "pending" } };
  const journal: ReciprocityJournal = { version: 1, accountId: BUNDLES.jieun.accountId, updatedAt: NOW - 1, entries: [other, entry] };
  expect(classify(journal, BUNDLES.jieun, NOW)).toStrictEqual({ status: "refused", reason: "other_pending" });
  expect(classify({ ...journal, entries: [entry] }, BUNDLES.jieun, NOW)).toStrictEqual({ status: "open", entry });
});

test("parseBundleArgs accepts only a persona and the execution flag", () => {
  expect(STEPS).toStrictEqual(["follow", "like", "repost"]);
  expect(parseBundleArgs(["--persona", "eunji"])).toStrictEqual({ persona: "eunji", execute: false });
  expect(parseBundleArgs(["--execute", "--persona", "jieun"])).toStrictEqual({ persona: "jieun", execute: true });
  expect(parseBundleArgs(["--persona"])).toBeNull();
  expect(parseBundleArgs(["--persona", "--execute"])).toBeNull();
  expect(parseBundleArgs(["--execute"])).toBeNull();
  expect(parseBundleArgs(["--persona", "jieun", "--post", "2"])).toBeNull();
});
