// Bounded one-shot continuation of the two fixed, already-reserved first-tick follow/like/repost bundles. Read-only unless --execute AND the
// trusted runtime file enables reactor returns. Never selects a target, writes a comment or publishes; every dispatch follows a durable marker.
/// <reference lib="esnext" />
import { join } from "node:path";
import { readEnv } from "../../../src/config/env";
import { createReciprocityStore, ReciprocityStateError, unresolvedRecord, type ReciprocityActions, type ReciprocityEntry, type ReciprocityJournal, type ReciprocityStore } from "../../../src/engagement/reciprocity-journal";
import { createThreadsBrowserApi } from "../../../src/engagement/browser-api";
import { createThreadsBrowser, type BrowserCandidate, type BrowserResult, type ThreadsBrowser } from "../../../src/engagement/browser";
import { PersonaConfigError, getPersona, resolveBrowserAccount, type PersonaId } from "../../../src/config/personas";
import { operationMode } from "../../../src/review/review-policy";
import { ApprovedPublishError, REVIEW_RUNTIME_PATHS, holdOf, type RuntimePaths } from "../../../src/review/review-publish";
import { PRODUCTION_LOADER, RUN, sameValue, type ContinuationPorts } from "./continue-repost";
import { readCanonicalOriginal, reserveMarker } from "./continue-repost-browser";

export const STEPS = ["follow", "like", "repost"] as const;
export type StepName = typeof STEPS[number];
type Confirmed = "done" | "already";
type Open = Extract<ReciprocityEntry, { readonly status: "uncertain" }>;
type Done = Extract<ReciprocityEntry, { readonly status: "succeeded" }>;
export interface BundleTarget {
  readonly username: string;
  readonly namespace: "app" | "browser";
  readonly accountId: string;
  readonly viewerId: string;
  readonly author: string;
  readonly postId: string;
  readonly permalink: string;
  readonly attemptedAt: number;
}
/** Fixed from the real scheduler receipts; Eunji's journal namespace is the official app ID, distinct from her web viewer. */
export const BUNDLES: Readonly<Record<PersonaId, BundleTarget>> = {
  eunji: { username: "demo_acct", namespace: "app", accountId: "10000000000000001", viewerId: "10000000001", author: "fixture_actor_3",
    postId: "18000000000000005", permalink: "https://www.threads.com/@fixture_actor_3/post/FixturePost03", attemptedAt: 1793141208792 },
  jieun: { username: "demo_acct_2", namespace: "browser", accountId: "20000000002", viewerId: "20000000002", author: "fixture_actor_4",
    postId: "18000000000000006", permalink: "https://www.threads.com/@fixture_actor_4/post/FixturePost04", attemptedAt: 1793141175648 },
};

export type Request = { readonly persona: string; readonly execute: boolean };
export type BundleBrowser = Pick<ThreadsBrowser, "plan" | "planRepost" | "follow" | "like" | "repost" | "close">;
export type BundlePorts = Omit<ContinuationPorts, "openBrowser"> & {
  readonly openBrowser: (options: { readonly cdpUrl: string; readonly loaderPath: string; readonly expectedUsername: string }) => Promise<BundleBrowser>;
  readonly targets?: Readonly<Record<PersonaId, BundleTarget>>;
  readonly followStep?: "profile-follow";
};
export type Status = "planned" | "recorded" | "already_recorded" | "uncertain" | "refused" | "busy" | "error";
export type Outcome = {
  readonly code: number;
  readonly value: { readonly status: Status; readonly lock: "not_taken" | "released" | "retained"; readonly [detail: string]: unknown };
};
const result = (status: Status, extra: Record<string, unknown> = {}): Outcome => ({
  code: status === "planned" || status === "recorded" || status === "already_recorded" ? 0 : 1, value: { status, lock: "not_taken", ...extra } });
const refuse = (reason: string, detail = ""): Outcome => result("refused", { reason, ...(detail ? { detail } : {}) });
const failed = (error: Error): Outcome => result("error", { name: error.name, reason: error instanceof ReciprocityStateError ? error.reason : null });
const isConfirmed = (state: string): state is Confirmed => state === "done" || state === "already";
const complete = (actions: ReciprocityActions): actions is ReciprocityActions<Confirmed> =>
  isConfirmed(actions.follow) && isConfirmed(actions.like) && isConfirmed(actions.repost);
const withState = (a: ReciprocityActions, step: StepName, state: Confirmed): ReciprocityActions =>
  ({ follow: step === "follow" ? state : a.follow, like: step === "like" ? state : a.like, repost: step === "repost" ? state : a.repost });

export function parseBundleArgs(argv: readonly string[]): Request | null {
  const execute = argv.includes("--execute"), rest = argv.filter(arg => arg !== "--execute");
  return rest.length === 2 && rest[0] === "--persona" && rest[1] ? { persona: rest[1], execute } : null;
}

type Classified =
  | { readonly status: "refused"; readonly reason: string }
  | { readonly status: "recorded"; readonly entry: ReciprocityEntry }
  | { readonly status: "open"; readonly entry: Open };
/** Pure: the exact reserved entry with a monotone, still-unfinished action set (open), its completed form (recorded), or a typed refusal. */
export function classify(journal: ReciprocityJournal, target: BundleTarget, now: number): Classified {
  if (journal.accountId !== target.accountId) return { status: "refused", reason: "journal_account" };
  const entry = journal.entries.find(item => item.postId === target.postId);
  if (entry === undefined) return { status: "refused", reason: "entry_missing" };
  const { follow, like, repost } = entry.actions;
  const monotone = (follow === "uncertain" || isConfirmed(follow)) && (like === "pending" || isConfirmed(like)) &&
    (repost === "pending" || isConfirmed(repost) || (repost === "uncertain" && isConfirmed(like))) &&
    (!isConfirmed(like) || isConfirmed(follow)) && (!isConfirmed(repost) || isConfirmed(like));
  if (entry.targetUsername !== target.author || entry.attemptedAt !== target.attemptedAt || entry.comment !== undefined || entry.order !== undefined ||
    !monotone) return { status: "refused", reason: "entry_drift" };
  if (entry.status === "succeeded") return { status: "recorded", entry };
  if (entry.status !== "uncertain" || complete(entry.actions)) return { status: "refused", reason: "entry_drift" };
  if (unresolvedRecord({ ...journal, entries: journal.entries.filter(item => item !== entry) }) !== undefined) return { status: "refused", reason: "other_pending" };
  if (!Number.isSafeInteger(now) || now < journal.updatedAt || now < entry.attemptedAt) return { status: "refused", reason: "clock_rollback" };
  return { status: "open", entry };
}

type Admitted = { readonly persona: PersonaId; readonly target: BundleTarget; readonly paths: RuntimePaths; readonly request: Request };
type Admission = ({ readonly status: "admitted" } & Admitted) | { readonly status: "stopped"; readonly outcome: Outcome };
/** Fixed topology, runtime-file binding, review mode and holds. Ambient variables may only tighten, never loosen. */
async function admit(request: Request, ports: BundlePorts): Promise<Admission> {
  const stop = (reason: string, detail = ""): Admission => ({ status: "stopped", outcome: refuse(reason, detail) });
  const persona = request.persona === "eunji" || request.persona === "jieun" ? request.persona : undefined;
  if (persona === undefined) return stop("invalid_request", "persona");
  const target = (ports.targets ?? BUNDLES)[persona], paths = ports.paths[persona], ambient = ports.ambient;
  if (ambient["SNS_ENV_PATH"] !== paths.envPath || ambient["SNS_DATA_DIR"] !== paths.dataDir || ambient["SNS_CDP_URL"] !== paths.cdpUrl) return stop("runtime_mismatch");
  const env = await ports.readEnv(paths.envPath);
  let account: ReturnType<typeof resolveBrowserAccount>;
  try {
    if (getPersona(env["SNS_PERSONA"]).id !== persona) return stop("runtime_mismatch", "persona");
    account = resolveBrowserAccount(env);
  } catch (error) {
    if (!(error instanceof PersonaConfigError)) throw error;
    return stop("binding_mismatch", error.reason);
  }
  if (account.persona !== persona || account.username !== target.username || account.accountNamespace !== target.namespace ||
    account.accountId !== target.accountId || env["SNS_BROWSER_ACCOUNT_ID"] !== target.viewerId) return stop("binding_mismatch");
  if (operationMode(env, ambient) !== "review" || [env["SNS_OPERATION_MODE"], ambient["SNS_OPERATION_MODE"]].includes("legacy-public")) return stop("mode_not_review");
  try {
    const hold = holdOf(env, ambient, ports.now());
    if (hold !== null) return stop("hold", hold.status === "paused" ? hold.reason : String(hold.retryAt));
  } catch (error) {
    if (!(error instanceof ApprovedPublishError)) throw error;
    return stop("hold", error.reason);
  }
  if (request.execute && (env["SNS_REACTOR_RETURNS_ENABLED"] !== "true" || (ambient["SNS_REACTOR_RETURNS_ENABLED"] ?? "true") !== "true")) return stop("execution_not_enabled");
  return { status: "admitted", persona, target, paths, request };
}

type Trace = { persona: string; postId: string | null; actions: ReciprocityEntry["actions"] | null; dispatched: StepName[] };
type Context = { readonly scope: Admitted; readonly store: ReciprocityStore; readonly ports: BundlePorts; readonly trace: Trace };
type Saved = { readonly status: "saved"; readonly entry: Open | Done } | { readonly status: "stop"; readonly outcome: Outcome };

/** Under the held lock: reread, require the exact entry unchanged, change only the one action (and status/completedAt at the end), save, read back. */
async function save(context: Context, entry: Open, step: StepName, state: Confirmed): Promise<Saved> {
  const { store, ports, scope: { target }, trace } = context;
  const stop = (outcome: Outcome): Saved => ({ status: "stop", outcome });
  const journal = await store.read(), now = ports.now(), current = classify(journal, target, now);
  if (current.status !== "open" || !sameValue(current.entry, entry)) {
    return stop(result("refused", { reason: "journal_changed", detail: current.status === "refused" ? current.reason : current.status, recorded: false, step }));
  }
  const actions = withState(entry.actions, step, state);
  const after: Open | Done = complete(actions) ? { ...entry, status: "succeeded", completedAt: now, actions } : { ...entry, status: "uncertain", actions };
  const next: ReciprocityJournal = { ...journal, updatedAt: now, entries: journal.entries.map(item => item === current.entry ? after : item) };
  try {
    await store.save(next);
    if (!sameValue(await store.read(), next)) return stop(result("error", { reason: "verification_failed", recorded: false, step }));
  } catch (error) {
    if (!(error instanceof Error)) throw error;
    return stop({ ...failed(error), value: { ...failed(error).value, recorded: false, step } });
  }
  trace.actions = after.actions;
  return { status: "saved", entry: after };
}

async function planOf(browser: BundleBrowser, candidate: BrowserCandidate, step: StepName): Promise<BrowserResult<"ready" | "already">> {
  if (step === "repost") return browser.planRepost(candidate);
  const plan = await browser.plan(candidate);
  return plan.status === "blocked" ? plan : { status: "ok", value: plan.value[step] };
}

/** One public call at most, and only after a fresh admission and an immutable exclusive per-action marker. */
async function dispatch(context: Context, browser: BundleBrowser, candidate: BrowserCandidate, step: StepName): Promise<Confirmed | Outcome> {
  const { ports, trace, scope: { request, persona, target, paths } } = context;
  const again = await admit(request, ports);
  if (again.status === "stopped") return again.outcome;
  // The earlier follow marker reached only the observed profile-preview trigger; preserve it and reserve the never-submitted confirmation.
  const dispatchStep = step === "follow" ? ports.followStep ?? "follow-confirmation" : step;
  const marker = join(paths.dataDir, "operator-continuations", `${RUN}.bundle.${target.namespace}.${target.accountId}.${target.postId}.${dispatchStep}.json`);
  const body = JSON.stringify({ version: 1, run: RUN, persona, accountNamespace: target.namespace, accountId: target.accountId, viewerId: target.viewerId,
    postId: target.postId, permalink: target.permalink, action: step, reservedAt: ports.now() }) + "\n";
  let reserved: "reserved" | "exists";
  try { reserved = await ports.reserveMarker(marker, body); } catch (error) {
    if (!(error instanceof Error)) throw error;
    return result("error", { reason: "marker_unavailable", name: error.name, step });
  }
  if (reserved === "exists") return result("uncertain", { reason: "marker_exists", step, marker: "retained" });
  trace.dispatched.push(step);
  let outcome: Awaited<ReturnType<BundleBrowser["follow"]>>;
  try { outcome = await browser[step](candidate); } catch (error) {
    if (!(error instanceof Error)) throw error;
    return result("uncertain", { reason: "dispatch_threw", name: error.name, step, marker: "retained" });
  }
  switch (outcome.status) {
    case "done": case "already": return outcome.status;
    case "uncertain": return result("uncertain", { reason: "dispatch_unresolved", step, marker: "retained" });
    case "requested": return result("refused", { reason: "dispatch_requested", step, marker: "retained" });
    case "blocked": return result("refused", { reason: "dispatch_blocked", detail: `${outcome.reason}:${outcome.detail}`, step, marker: "retained" });
    default: { const impossible: never = outcome; throw new TypeError(`Unexpected outcome: ${typeof impossible}`); }
  }
}

/** Steps run follow, like, repost; confirmed steps are never planned or called, and each confirmation is saved before the next step. */
async function drive(context: Context, browser: BundleBrowser, candidate: BrowserCandidate, start: Open): Promise<Outcome> {
  const { scope: { request }, trace } = context;
  const preview: Partial<Record<StepName, "ready" | "already">> = {};
  let entry: Open | Done = start;
  for (const step of STEPS) {
    if (entry.status !== "uncertain" || isConfirmed(entry.actions[step])) continue;
    const planned = await planOf(browser, candidate, step);
    if (planned.status === "blocked") return refuse("plan_blocked", `${step}:${planned.reason}:${planned.detail}`);
    if (!request.execute) { preview[step] = planned.value; continue; }
    const acted = planned.value === "already" ? "already" : await dispatch(context, browser, candidate, step);
    if (typeof acted !== "string") return acted;
    const saved = await save(context, entry, step, acted);
    if (saved.status === "stop") return saved.outcome;
    entry = saved.entry;
  }
  if (!request.execute) return result("planned", { plan: preview });
  return entry.status === "succeeded" ? result("recorded") : result("error", { reason: "incomplete", recorded: false });
}

/** Numeric viewer, then the exact canonical original, then the narrowed browser; the browser is always closed. */
async function observe(context: Context, start: Open): Promise<Outcome> {
  const { ports, scope: { target, paths } } = context;
  const connection = { cdpUrl: paths.cdpUrl, loaderPath: ports.loaderPath };
  const api = await ports.openApi({ ...connection, expectedUsername: target.username, expectedBrowserId: target.viewerId });
  let viewer: Awaited<ReturnType<typeof api.status>>;
  try { viewer = await api.status(); } finally { await api.close(); }
  if (viewer.status !== "ok" || viewer.value.browserUserId !== target.viewerId || viewer.value.username !== target.username) return refuse("viewer_unverified", viewer.status);
  const read = await ports.readOriginal(connection, { viewer: target.username, author: target.author, postId: target.postId, permalink: target.permalink });
  if (read.status === "blocked") return refuse("original_unverified", `${read.reason}:${read.detail}`);
  if (read.candidate.id !== target.postId || read.candidate.username !== target.author || read.candidate.permalink !== target.permalink) return refuse("original_unverified", "scope_association");
  const browser = await ports.openBrowser({ ...connection, expectedUsername: target.username });
  let outcome: Outcome, browserClose: string | undefined;
  try { outcome = await drive(context, browser, read.candidate, start); }
  finally {
    try { await browser.close(); } catch (error) { if (!(error instanceof Error)) throw error; browserClose = `failed:${error.name}`; }
  }
  return browserClose === undefined ? outcome : { code: 1, value: { ...outcome.value, browserClose } };
}

async function attempt(context: Context): Promise<Outcome> {
  const { store, ports, scope: { target }, trace } = context;
  const first = classify(await store.read(), target, ports.now());
  if (first.status === "refused") return refuse(first.reason);
  trace.actions = first.entry.actions;
  return first.status === "recorded" ? result("already_recorded") : observe(context, first.entry);
}

/** A failed durable write leaves the store unhealthy, so unlock() throws and the lock is deliberately retained. */
async function release(store: ReciprocityStore): Promise<"released" | "retained"> {
  try { await store.unlock(); return "released"; } catch (error) {
    if (!(error instanceof ReciprocityStateError)) throw error;
    return "retained";
  }
}

export async function runBundle(request: Request, ports: BundlePorts): Promise<Outcome> {
  const trace: Trace = { persona: request.persona, postId: null, actions: null, dispatched: [] };
  let store: ReciprocityStore | null = null, held = false, outcome: Outcome;
  try {
    const admission = await admit(request, ports);
    if (admission.status === "stopped") return admission.outcome;
    const { target, paths } = admission;
    trace.postId = target.postId;
    store = ports.openStore(paths.dataDir, target.accountId, { accountNamespace: target.namespace });
    if (request.execute) { held = await store.lock(); if (!held) return result("busy", { persona: request.persona, postId: target.postId }); }
    outcome = await attempt({ scope: admission, store, ports, trace });
  } catch (error) {
    if (!(error instanceof Error)) throw error;
    outcome = failed(error);
  }
  const lock = held && store !== null ? await release(store) : "not_taken";
  return { code: lock === "retained" ? 1 : outcome.code,
    value: { ...outcome.value, persona: trace.persona, postId: trace.postId, actions: trace.actions, dispatched: trace.dispatched, lock } };
}

if (import.meta.main) {
  const request = parseBundleArgs(Bun.argv.slice(2));
  let outcome: Outcome;
  try {
    outcome = request === null ? refuse("usage", "--persona eunji|jieun [--execute]") : await runBundle(request, {
      readEnv, ambient: process.env, paths: REVIEW_RUNTIME_PATHS, loaderPath: PRODUCTION_LOADER, now: Date.now, openStore: createReciprocityStore,
      openApi: createThreadsBrowserApi, readOriginal: readCanonicalOriginal, openBrowser: createThreadsBrowser, reserveMarker });
  } catch (error) {
    if (!(error instanceof Error)) throw error;
    outcome = failed(error);
  }
  console.log(JSON.stringify(outcome.value));
  process.exitCode = outcome.code;
}
