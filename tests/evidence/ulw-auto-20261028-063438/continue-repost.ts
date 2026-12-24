// Bounded one-shot continuation of the exact missing repost for two fixed reciprocity entries. Read-only unless --execute
// AND the trusted runtime file enables reactor returns. Never calls follow/like, never retries a repost, never reclaims a lock.
/// <reference lib="esnext" />
import { join } from "node:path";
import { readEnv } from "../../../src/config/env";
import { createReciprocityStore, ReciprocityStateError, unresolvedRecord, type ReciprocityEntry, type ReciprocityJournal, type ReciprocityStore } from "../../../src/engagement/reciprocity-journal";
import { createThreadsBrowserApi, type BrowserIdentityFactory } from "../../../src/engagement/browser-api";
import { createThreadsBrowser, type BrowserCandidate, type ThreadsBrowser } from "../../../src/engagement/browser";
import { PersonaConfigError, getPersona, resolveBrowserAccount, type PersonaId } from "../../../src/config/personas";
import { operationMode } from "../../../src/review/review-policy";
import { ApprovedPublishError, REVIEW_RUNTIME_PATHS, holdOf, type RuntimePaths } from "../../../src/review/review-publish";
import { readCanonicalOriginal, reserveMarker, parseArgs, type OriginalRead, type OriginalTarget } from "./continue-repost-browser";
export { parseArgs } from "./continue-repost-browser";

export const RUN = "ulw-auto-20261028-063438";
export const PRODUCTION_LOADER = "/opt/sns-browser/scripts/omowright.mjs";
export const AUTHOR = "fixture_actor_1";
export interface Target {
  readonly username: string;
  /** Reciprocity journal namespace. Eunji's is the official app ID, distinct from her web viewer. */
  readonly namespace: "app" | "browser";
  readonly accountId: string;
  readonly viewerId: string;
  readonly postId: string;
  readonly permalink: string;
  readonly attemptedAt: number;
}
export const TARGETS: Readonly<Record<PersonaId, Target>> = {
  eunji: { username: "demo_acct", namespace: "app", accountId: "10000000000000001", viewerId: "10000000001",
    postId: "18000000000000001", permalink: "https://www.threads.com/@fixture_actor_1/post/FixturePost01", attemptedAt: 1793080488689 },
  jieun: { username: "demo_acct_2", namespace: "browser", accountId: "20000000002", viewerId: "20000000002",
    postId: "18000000000000002", permalink: "https://www.threads.com/@fixture_actor_1/post/FixturePost02", attemptedAt: 1793107296213 },
};

export type Request = { readonly persona: string; readonly postId: string; readonly execute: boolean };
export type RepostBrowser = Pick<ThreadsBrowser, "plan" | "planRepost" | "repost" | "close">;
export interface ContinuationPorts {
  readonly readEnv: (path: string) => Promise<Readonly<Record<string, string>>>;
  readonly ambient: Readonly<Record<string, string | undefined>>;
  readonly paths: Readonly<Record<PersonaId, RuntimePaths>>;
  readonly loaderPath: string;
  readonly now: () => number;
  readonly openStore: (dataDir: string, accountId: string, options: { readonly accountNamespace: "app" | "browser" }) => ReciprocityStore;
  readonly openApi: BrowserIdentityFactory;
  readonly readOriginal: (connection: { readonly cdpUrl: string; readonly loaderPath: string }, target: OriginalTarget) => Promise<OriginalRead>;
  readonly openBrowser: (options: { readonly cdpUrl: string; readonly loaderPath: string; readonly expectedUsername: string }) => Promise<RepostBrowser>;
  readonly reserveMarker: (path: string, body: string) => Promise<"reserved" | "exists">;
}
export type Status = "planned" | "recorded" | "already_recorded" | "uncertain" | "refused" | "busy" | "error";
export type Outcome = {
  readonly code: number;
  readonly value: { readonly status: Status; readonly lock: "not_taken" | "released" | "retained"; readonly [detail: string]: unknown };
};
const result = (status: Status, extra: Record<string, unknown> = {}): Outcome => ({
  code: status === "planned" || status === "recorded" || status === "already_recorded" ? 0 : 1, value: { status, lock: "not_taken", ...extra } });
const refuse = (reason: string, detail = ""): Outcome => result("refused", { reason, ...(detail ? { detail } : {}) });
const failed = (error: Error): Outcome =>
  result("error", { name: error.name, reason: error instanceof ReciprocityStateError ? error.reason : null });
const summary = (entry: ReciprocityEntry) => ({ postId: entry.postId, status: entry.status, actions: entry.actions,
  attemptedAt: entry.attemptedAt, completedAt: entry.completedAt ?? null });

function isRecord(value: unknown): value is Record<string, unknown> { return typeof value === "object" && value !== null && !Array.isArray(value); }
/** Structural equality independent of key order; a key holding undefined is not equal to a missing key. */
export function sameValue(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (Array.isArray(a) || Array.isArray(b)) return Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((item, index) => sameValue(item, b[index]));
  if (isRecord(a) && isRecord(b)) {
    const keys = Object.keys(a);
    return keys.length === Object.keys(b).length && keys.every(key => Object.hasOwn(b, key) && sameValue(a[key], b[key]));
  }
  return false;
}

type Classified =
  | { readonly status: "refused"; readonly reason: string }
  | { readonly status: "recorded" | "open"; readonly entry: ReciprocityEntry };
/** Pure: the exact expected uncertain entry (open), the exact completed form (recorded), or a typed refusal. */
export function classify(journal: ReciprocityJournal, target: Target, now: number): Classified {
  if (journal.accountId !== target.accountId) return { status: "refused", reason: "journal_account" };
  const entry = journal.entries.find(item => item.postId === target.postId);
  if (entry === undefined) return { status: "refused", reason: "entry_missing" };
  const { follow, like, repost } = entry.actions;
  if (entry.targetUsername !== AUTHOR || entry.attemptedAt !== target.attemptedAt || entry.comment !== undefined || entry.order !== undefined ||
    follow !== "already" || like !== "done") return { status: "refused", reason: "entry_drift" };
  if (entry.status === "succeeded") {
    return repost === "done" || repost === "already" ? { status: "recorded", entry } : { status: "refused", reason: "entry_drift" };
  }
  if (entry.status !== "uncertain" || repost !== "uncertain") return { status: "refused", reason: "entry_drift" };
  if (unresolvedRecord({ ...journal, entries: journal.entries.filter(item => item !== entry) }) !== undefined) return { status: "refused", reason: "other_pending" };
  if (!Number.isSafeInteger(now) || now < journal.updatedAt || now < entry.attemptedAt) return { status: "refused", reason: "clock_rollback" };
  return { status: "open", entry };
}

type Admission = { readonly status: "admitted"; readonly persona: PersonaId; readonly target: Target; readonly paths: RuntimePaths; readonly request: Request } |
  { readonly status: "stopped"; readonly outcome: Outcome };
/** Fixed topology, runtime-file binding, review mode and holds. Ambient variables may only tighten, never loosen. */
async function admit(request: Request, ports: ContinuationPorts): Promise<Admission> {
  const stop = (reason: string, detail = ""): Admission => ({ status: "stopped", outcome: refuse(reason, detail) });
  const persona = request.persona === "eunji" || request.persona === "jieun" ? request.persona : undefined;
  if (persona === undefined) return stop("invalid_request", "persona");
  const target = TARGETS[persona], paths = ports.paths[persona], ambient = ports.ambient;
  if (request.postId !== target.postId) return stop("invalid_request", "post");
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

type Context = { readonly scope: Extract<Admission, { readonly status: "admitted" }>; readonly store: ReciprocityStore; readonly ports: ContinuationPorts };
type Step = { readonly kind: "apply"; readonly repost: "done" | "already"; readonly dispatched: boolean } | { readonly kind: "stop"; readonly outcome: Outcome };
/** Follow/like must already be confirmed. The one repost call happens only after the durable marker is reserved. */
async function act(context: Context, browser: RepostBrowser, candidate: BrowserCandidate): Promise<Step> {
  const { ports, scope: { request, persona, target, paths } } = context;
  const stop = (outcome: Outcome): Step => ({ kind: "stop", outcome });
  const plan = await browser.plan(candidate);
  if (plan.status === "blocked") return stop(refuse("plan_blocked", `${plan.reason}:${plan.detail}`));
  if (plan.value.follow !== "already" || plan.value.like !== "already") return stop(refuse("actions_not_confirmed", `${plan.value.follow},${plan.value.like}`));
  const planned = await browser.planRepost(candidate);
  if (planned.status === "blocked") return stop(refuse("plan_blocked", `${planned.reason}:${planned.detail}`));
  if (planned.value === "already") return { kind: "apply", repost: "already", dispatched: false };
  if (!request.execute) return stop(result("planned", { repost: "ready" }));
  const currentAdmission = await admit(request, ports);
  if (currentAdmission.status === "stopped") return stop(currentAdmission.outcome);
  const marker = join(paths.dataDir, "operator-continuations", `${RUN}.${target.namespace}.${target.accountId}.${target.postId}.repost.json`);
  const body = JSON.stringify({ version: 1, run: RUN, persona, accountNamespace: target.namespace, accountId: target.accountId, viewerId: target.viewerId,
    postId: target.postId, permalink: target.permalink, action: "repost", reservedAt: ports.now() }) + "\n";
  let reserved: "reserved" | "exists";
  try { reserved = await ports.reserveMarker(marker, body); } catch (error) {
    if (!(error instanceof Error)) throw error;
    return stop(result("error", { reason: "marker_unavailable", name: error.name, dispatched: false }));
  }
  if (reserved === "exists") return stop(result("uncertain", { reason: "marker_exists", dispatched: false, marker: "retained" }));
  let reposted: Awaited<ReturnType<RepostBrowser["repost"]>>;
  try { reposted = await browser.repost(candidate); } catch (error) {
    if (!(error instanceof Error)) throw error;
    return stop(result("uncertain", { reason: "repost_threw", name: error.name, dispatched: true, marker: "retained" }));
  }
  switch (reposted.status) {
    case "done": case "already": return { kind: "apply", repost: reposted.status, dispatched: true };
    case "uncertain": return stop(result("uncertain", { reason: "repost_unresolved", dispatched: true, marker: "retained" }));
    case "blocked": return stop(result("refused", { reason: "repost_blocked", detail: `${reposted.reason}:${reposted.detail}`, marker: "retained" }));
    default: { const impossible: never = reposted; throw new TypeError(`Unexpected repost outcome: ${typeof impossible}`); }
  }
}

/** Numeric viewer, then the exact canonical original, then the narrowed browser; the browser is always closed. */
async function observe(context: Context): Promise<Step & { readonly browserClose?: string }> {
  const { ports, scope: { target, paths } } = context;
  const connection = { cdpUrl: paths.cdpUrl, loaderPath: ports.loaderPath };
  const api = await ports.openApi({ ...connection, expectedUsername: target.username, expectedBrowserId: target.viewerId });
  let viewer: Awaited<ReturnType<typeof api.status>>;
  try { viewer = await api.status(); } finally { await api.close(); }
  if (viewer.status !== "ok" || viewer.value.browserUserId !== target.viewerId || viewer.value.username !== target.username) {
    return { kind: "stop", outcome: refuse("viewer_unverified", viewer.status) };
  }
  const read = await ports.readOriginal(connection, { viewer: target.username, author: AUTHOR, postId: target.postId, permalink: target.permalink });
  if (read.status === "blocked") return { kind: "stop", outcome: refuse("original_unverified", `${read.reason}:${read.detail}`) };
  if (read.candidate.id !== target.postId || read.candidate.username !== AUTHOR || read.candidate.permalink !== target.permalink) {
    return { kind: "stop", outcome: refuse("original_unverified", "scope_association") };
  }
  const browser = await ports.openBrowser({ ...connection, expectedUsername: target.username });
  let step: Step, browserClose: string | undefined;
  try { step = await act(context, browser, read.candidate); }
  finally {
    try { await browser.close(); } catch (error) { if (!(error instanceof Error)) throw error; browserClose = `failed:${error.name}`; }
  }
  return browserClose === undefined ? step : { ...step, browserClose };
}

/** Under the held lock: reread, reclassify, change only status/completedAt/actions.repost/updatedAt, save, read back. */
async function record(context: Context, step: { readonly repost: "done" | "already"; readonly dispatched: boolean }): Promise<Outcome> {
  const { store, ports, scope: { target } } = context;
  const effect = { repost: step.repost, dispatched: step.dispatched };
  const journal = await store.read(), now = ports.now(), current = classify(journal, target, now);
  switch (current.status) {
    case "refused": return result("refused", { reason: "journal_changed", detail: current.reason, recorded: false, ...effect });
    case "recorded": return result("already_recorded", { entry: summary(current.entry), ...effect });
    case "open": break;
    default: { const impossible: never = current; throw new TypeError(`Unexpected state: ${typeof impossible}`); }
  }
  const after: ReciprocityEntry = { ...current.entry, status: "succeeded", completedAt: now, actions: { follow: "already", like: "done", repost: step.repost } };
  const next: ReciprocityJournal = { ...journal, updatedAt: now, entries: journal.entries.map(item => item === current.entry ? after : item) };
  try {
    await store.save(next);
    const reread = await store.read();
    return sameValue(reread, next) ? result("recorded", { entry: summary(after), ...effect })
      : result("error", { reason: "verification_failed", recorded: false, ...effect });
  } catch (error) {
    if (!(error instanceof Error)) throw error;
    return { ...failed(error), value: { ...failed(error).value, recorded: false, ...effect } };
  }
}

async function attempt(context: Context): Promise<Outcome> {
  const { store, ports, scope: { target, request } } = context;
  const first = classify(await store.read(), target, ports.now());
  switch (first.status) {
    case "refused": return refuse(first.reason);
    case "recorded": return result("already_recorded", { entry: summary(first.entry) });
    case "open": break;
    default: { const impossible: never = first; throw new TypeError(`Unexpected state: ${typeof impossible}`); }
  }
  const step = await observe(context);
  const outcome = step.kind === "stop" ? step.outcome : request.execute ? await record(context, step)
    : result("planned", { repost: step.repost, wouldRecord: true });
  return step.browserClose === undefined ? outcome : { code: 1, value: { ...outcome.value, browserClose: step.browserClose } };
}

/** A failed durable write leaves the store unhealthy, so unlock() throws and the lock is deliberately retained. */
async function release(store: ReciprocityStore): Promise<"released" | "retained"> {
  try { await store.unlock(); return "released"; } catch (error) {
    if (!(error instanceof ReciprocityStateError)) throw error;
    return "retained";
  }
}

export async function runContinuation(request: Request, ports: ContinuationPorts): Promise<Outcome> {
  let store: ReciprocityStore | null = null, held = false, outcome: Outcome;
  try {
    const admission = await admit(request, ports);
    if (admission.status === "stopped") return admission.outcome;
    const { target, paths } = admission;
    store = ports.openStore(paths.dataDir, target.accountId, { accountNamespace: target.namespace });
    if (request.execute) { held = await store.lock(); if (!held) return result("busy"); }
    outcome = await attempt({ scope: admission, store, ports });
  } catch (error) {
    if (!(error instanceof Error)) throw error;
    outcome = failed(error);
  }
  if (!held || store === null) return outcome;
  const lock = await release(store);
  return { code: lock === "retained" ? 1 : outcome.code, value: { ...outcome.value, lock } };
}

if (import.meta.main) {
  const request = parseArgs(Bun.argv.slice(2));
  let outcome: Outcome;
  try {
    outcome = request === null ? refuse("usage", "--persona eunji|jieun --post <id> [--execute]") : await runContinuation(request, {
      readEnv, ambient: process.env, paths: REVIEW_RUNTIME_PATHS, loaderPath: PRODUCTION_LOADER, now: Date.now, openStore: createReciprocityStore,
      openApi: createThreadsBrowserApi, readOriginal: readCanonicalOriginal, openBrowser: createThreadsBrowser, reserveMarker });
  } catch (error) {
    if (!(error instanceof Error)) throw error;
    outcome = failed(error);
  }
  console.log(JSON.stringify(outcome.value));
  process.exitCode = outcome.code;
}
