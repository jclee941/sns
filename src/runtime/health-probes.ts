// Read-only health probes. No ledger, credential, network access, or repair of claims, locks, holds or unresolved effects.
import { readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { unverifiedAccountLock } from "../config/file-lock";
import { QUEUE_CLI } from "../config/publish-queue";
import { isRecord as object } from "../config/record";
import { cardPublicationDay } from "../content/card-news-policy";
import { DEAL_THEME } from "../content/deal-source";
import { readStoredDrafts } from "../content/draft-storage";
import { TEXT_STORY_THEME } from "../content/story-policy";
import { isWebtoonDay, WEBTOON_THEME } from "../content/webtoon-policy";
import { readAutomaticCardPreviewGrants } from "../review/card-auto-preview";
import { cardRequestPath, parseCardRequests } from "../review/card-news-requests";
import { graphAttemptState } from "../review/graph-publish";
import { PUBLISH_MEDIA_BLOCK_THRESHOLD, readPublishMediaHealth } from "../review/publish-media-health";
import {
  activePublishEntry,
  dealCollectionEmptyAttempt,
  dealEmptyStreakFromHistory,
  jobFailureKey,
  OUTCOME_CLOCK_SKEW_MS,
  readJobOutcome,
  TARGET_SCOPED_FAILURE_KEY,
} from "./job-outcomes";
import type { JobOutcome, JobRunOutcome } from "./job-outcomes";
import { REPEATED_FAILURE_THRESHOLD } from "./health-types";
import type { HealthConfig, HealthFinding, HealthResult } from "./health-types";
import { failureBackoffMs, JOBS, nextScheduledFire, scheduleGaps } from "./scheduler";

/** A run may be in flight for its whole timeout after the longest schedule gap; beyond this the job is not running. */
const FRESHNESS_GRACE_MS = 10 * 60_000;
const CLAIM_AGE_MS = 30 * 60_000;
/** Incoming replies are judged over this trailing window, and only once enough comment likes prove the job is acting. */
const REPLY_WINDOW_MS = 4 * 3_600_000, REPLY_WINDOW_LIKES = 3;
/** KST deadline after which an enabled daily post that is neither published nor owner-rejected that day is missed. Daily-life posts are not watched. */
const POST_SLOTS = [
  { type: "card", job: "card-news", theme: "card-news", deadline: "21:30", weekdaysOnly: false },
  { type: "deal", job: "deal-generate", theme: DEAL_THEME, deadline: "22:00", weekdaysOnly: false },
  { type: "webtoon", job: "webtoon", theme: WEBTOON_THEME, deadline: "22:30", weekdaysOnly: true },
  { type: "story", job: "text-story", theme: TEXT_STORY_THEME, deadline: "23:00", weekdaysOnly: false },
] as const;

/** Reciprocity jobs whose exit 2 with one of these CLI statuses means durably recorded target-scoped outcomes, not a run failure. */
const TARGET_ONLY_JOBS: ReadonlySet<string> = new Set(["exchange", "invitations", "followers", "comments"] as const satisfies readonly (keyof typeof JOBS)[]);
const TARGET_ONLY_STATUSES: ReadonlySet<string> = new Set(["recorded", "follow_back_recorded", "no_action", "deferred", "partial", "uncertain"]);
const targetOnly = (run: JobRunOutcome): boolean => run.exitCode === 2 && !run.timedOut && run.error === null && run.reason === null &&
  run.status !== undefined && TARGET_ONLY_STATUSES.has(run.status);

/** Run-level failure streak. For reciprocity jobs a positively identified target-only exit 2 ends the streak and exit 75 is walked over. */
function failureStreak(job: string, outcome: JobOutcome): { readonly count: number; readonly runId: string | null } {
  const existing = { count: outcome.consecutiveFailures, runId: outcome.failureRunId };
  if (!TARGET_ONLY_JOBS.has(job) || outcome.history === undefined) return existing;
  let count = 0, runId: string | null = null;
  for (let i = outcome.history.length - 1; i >= 0; i--) {
    const run = outcome.history[i]!;
    if (run.exitCode === 75 && jobFailureKey(run) === null) continue;
    if (targetOnly(run) || jobFailureKey(run) === null) return { count, runId };
    count++; runId = run.runId;
  }
  // No boundary in the retained history: older runs are unknown, so keep the stored accounting.
  return existing;
}

/** When a run began: the tick's request time, or its finish on older receipts. */
export const runAt = (run: JobRunOutcome): number => run.startedAt ?? run.finishedAt;

/** The first failing run of the streak, when it is still in the retained history. */
function firstFailure(outcome: JobOutcome, runId: string | null): { readonly since?: number } {
  const run = runId === null ? undefined : runId === outcome.runId ? outcome : outcome.history?.find(entry => entry.runId === runId);
  return run === undefined ? {} : { since: runAt(run) };
}

const errorCode = (error: unknown): unknown => error instanceof Error && "code" in error ? error.code : undefined;

const dealEmptyStreakOf = (outcome: JobOutcome) =>
  outcome.dealEmptyStreak !== undefined ? outcome.dealEmptyStreak : dealEmptyStreakFromHistory(outcome.history ?? [outcome]);

/** Legacy transition helper: runIds of the current trailing empty deal-collect streak still retained in history. */
export function dealEmptyStreakRunIds(outcome: JobOutcome): readonly string[] {
  const settled = (outcome.history ?? [outcome]).filter(run => run.exitCode !== 75);
  let first = settled.length;
  while (first > 0 && dealCollectionEmptyAttempt(settled[first - 1]!)) first--;
  return settled.slice(first).map(run => run.runId);
}

/** Outcome-only checks for one job: freshness, lock starvation and an empty deal collection slot. */
function outcomeFindings(job: string, outcome: JobOutcome, config: HealthConfig, now: number, active: boolean): HealthFinding[] {
  const findings: HealthFinding[] = [];
  const spec = JOBS[job as keyof typeof JOBS];
  const dealHourSchedule = "dealHourSchedule" in spec ? spec.dealHourSchedule : undefined;
  const gap = scheduleGaps(spec.schedule, dealHourSchedule);
  const runBudgetMs = spec.timeout * 1000 + FRESHNESS_GRACE_MS;
  let staleDeadline = outcome.finishedAt + gap.longest + runBudgetMs;
  const failure = outcome.repeatedFailure;
  if (!("quotaCadence" in spec && spec.quotaCadence) &&
    failure !== undefined && failure !== null && failure.count >= 3 && failure.key !== TARGET_SCOPED_FAILURE_KEY) {
    const retryAt = failure.finishedAt + failureBackoffMs(spec.schedule);
    // Scheduler launches when requestedAt >= retryAt; querying after retryAt - 1 finds the exact first eligible fire.
    const backoffDeadline = nextScheduledFire(spec.schedule, retryAt - 1, dealHourSchedule) + runBudgetMs;
    staleDeadline = Math.max(staleDeadline, backoffDeadline);
  }
  if (!active && now > staleDeadline)
    findings.push({ id: `stale:${job}:${outcome.runId}`, kind: "stale_outcome",
      detail: `${job}: no finished run for ${Math.floor((now - outcome.finishedAt) / 60_000)} minutes; scheduler stopped, stuck or backing off`,
      job, since: outcome.finishedAt, count: Math.floor((now - outcome.finishedAt) / 60_000) });
  const history = outcome.history ?? [outcome];
  if ((outcome.deferredStreak ?? 0) >= config.deferredRuns) {
    // The first deferred run of the current streak names the incident, so one streak is one alert.
    let first = history.length - 1;
    while (first > 0 && history[first - 1]!.exitCode === 75) first--;
    const kinds = new Set(history.slice(first).map(run => run.busyKind ?? "unknown"));
    const result = kinds.size === 1 ? [...kinds][0]! : "mixed";
    findings.push({ id: `deferred:${job}:${history[first]?.runId ?? outcome.runId}`, kind: "deferred_streak",
      detail: `${job}: ${outcome.deferredStreak} consecutive runs deferred on a busy lock`,
      job, since: runAt(history[first] ?? outcome), count: outcome.deferredStreak, result });
  }
  if (job === "deal-collect") {
    // Two or more consecutive non-busy runs attempted a collection without a batch: that evening has no automatic deal.
    // Runs that report an existing batch, a reached cap or a closed refill window made no attempt and clear an earlier streak.
    // The first empty run of the current streak (preserved past MAX_HISTORY rollover) names the incident, so later refills stay one alert.
    const streak = dealEmptyStreakOf(outcome);
    const last = history.filter(run => run.exitCode !== 75).at(-1) ?? outcome;
    if (streak !== null && streak.count >= 2) {
      const result = `${last.status ?? "none"}/${last.stopReason ?? last.error ?? "none"}`;
      findings.push({ id: `deal-slot:${streak.runId}`, kind: "deal_slot_empty",
        detail: `deal-collect: two collection runs without a batch; last=${result}`,
        job, since: streak.since, count: streak.count, result });
    }
  }
  return findings;
}

/** Claimed queue requests that never produced a draft. Legacy claims have no claimedAt: an unchanged file proves the age. */
async function staleClaims(kind: "card" | "deal", path: string, requests: readonly { readonly id: string; readonly at: string; readonly status: string }[],
  drafts: () => Promise<readonly unknown[]>, config: HealthConfig, now: number): Promise<HealthFinding[]> {
  const metadata = await stat(path), findings: HealthFinding[] = [];
  const candidate = kind === "card" ? "cardCandidate" : "dealCandidate";
  for (const request of requests) {
    const since = Math.max(Date.parse(request.at), metadata.mtimeMs);
    if (request.status === "claimed" && now - since > CLAIM_AGE_MS &&
      !(await drafts()).some(value => object(value) && object(value[candidate]) && value[candidate]["requestId"] === request.id))
      findings.push({ id: `claim:${config.accountId}:${request.id}:${request.at}`, kind: kind === "card" ? "stale_card_claim" : "stale_deal_claim",
        detail: `${request.id}: claimed for at least 30 minutes without a draft; generation outcome unknown; operator inspection required`,
        job: kind === "card" ? "card-news" : "deal-generate", since, result: request.id });
  }
  return findings;
}

/** A failed request that reached generation (it stores a failure detail) and when it was requested. Gate refusals carry no detail. */
interface QueuedFailure { readonly at: string; readonly status: string; readonly reason: string | null; readonly cause?: string }

/** The same stored failure on today's KST requests at least `REPEATED_FAILURE_THRESHOLD` times: one id per kind, day and cause. */
function repeatedFailures(kind: "card" | "deal", requests: readonly QueuedFailure[], now: number): HealthFinding[] {
  const day = cardPublicationDay(now), groups = new Map<string, { since: number; count: number }>();
  for (const request of requests) {
    const at = Date.parse(request.at);
    if (request.status !== "failed" || request.cause === undefined || at > now || cardPublicationDay(at) !== day) continue;
    const key = `${request.reason ?? "none"}/${request.cause}`, group = groups.get(key);
    groups.set(key, { since: Math.min(group?.since ?? at, at), count: (group?.count ?? 0) + 1 });
  }
  const job = kind === "card" ? "card-news" : "deal-generate";
  return [...groups].filter(([, group]) => group.count >= REPEATED_FAILURE_THRESHOLD).map(([key, group]) => ({
    id: `repeat-failure:${kind}:${day}:${key}`, kind: "repeated_generation_failure",
    detail: `${job}: ${group.count} failed ${kind} requests with the same cause on ${day}`,
    job, since: group.since, count: group.count, result: key }));
}

/** Deal queue: same account binding as the generator; a missing file has no claims or failures. */
async function dealQueueFindings(config: HealthConfig, drafts: () => Promise<readonly unknown[]>, now: number): Promise<HealthFinding[]> {
  const path = join(config.dataDir, `deal-requests-${config.accountId}.json`);
  let text: string;
  try { text = await readFile(path, "utf8"); }
  catch (error) { if (errorCode(error) === "ENOENT") return []; throw error; }
  const raw: unknown = JSON.parse(text);
  if (!object(raw) || typeof raw["binding"] !== "string" || !Array.isArray(raw["requests"])) throw new Error("invalid_deal_requests");
  const binding: unknown = JSON.parse(raw["binding"]);
  if (!Array.isArray(binding) || !object(binding[0]) || binding[0]["id"] !== config.accountId) throw new Error("account_mismatch");
  const requests = raw["requests"].map(request => {
    if (!object(request) || typeof request["id"] !== "string" || typeof request["at"] !== "string" ||
      !Number.isFinite(Date.parse(request["at"])) || typeof request["status"] !== "string") throw new Error("invalid_deal_requests");
    const detail = request["detail"], diagnostic = request["diagnostic"];
    const cause = [object(detail) ? detail["step"] : undefined, object(diagnostic) ? diagnostic["message"] : undefined]
      .filter(part => typeof part === "string").join("/");
    return { id: request["id"], at: request["at"], status: request["status"],
      reason: typeof request["reason"] === "string" ? request["reason"] : null, ...(cause === "" ? {} : { cause }) };
  });
  return [...await staleClaims("deal", path, requests, drafts, config, now), ...repeatedFailures("deal", requests, now)];
}

/** Comment likes keep succeeding while no incoming reply does: the reply path is failing silently. */
async function replyStarvation(config: HealthConfig, now: number): Promise<HealthFinding[]> {
  let text: string;
  try { text = await readFile(join(config.dataDir, `reciprocity-${config.accountId}.json`), "utf8"); }
  catch (error) { if (errorCode(error) === "ENOENT") return []; throw error; }
  const journal: unknown = JSON.parse(text);
  if (!object(journal) || journal["accountId"] !== config.accountId) throw new Error("account_mismatch");
  const succeeded = (key: string) => (Array.isArray(journal[key]) ? journal[key] : []).flatMap(entry =>
    object(entry) && entry["status"] === "succeeded" && typeof entry["completedAt"] === "number" ? [entry["completedAt"]] : []);
  const replies = succeeded("acknowledgements"), inWindow = (at: number) => at <= now && now - at <= REPLY_WINDOW_MS;
  if (replies.some(inWindow) || succeeded("commentLikes").filter(inWindow).length < REPLY_WINDOW_LIKES) return [];
  // Keyed by the last successful reply, so the incident is reported once until a reply succeeds again.
  const last = replies.length === 0 ? "none" : String(Math.max(...replies));
  return [{ id: `replies:${config.accountId}:${last}`, kind: "reply_starvation",
    detail: `Incoming comments: ${REPLY_WINDOW_LIKES}+ comment likes but no reply in the last ${REPLY_WINDOW_MS / 3_600_000} hours`,
    job: "comments", ...(replies.length === 0 ? {} : { since: Math.max(...replies) }) }];
}

/** An enabled automatic post past its deadline with no publication and no owner rejection on the current KST day. One id per type and day. */
async function postSlotFindings(config: HealthConfig, drafts: readonly unknown[], now: number): Promise<HealthFinding[]> {
  const grants = await readAutomaticCardPreviewGrants(config.dataDir, config.accountId);
  if (grants === null) return [];
  const day = cardPublicationDay(now), findings: HealthFinding[] = [];
  const today = (stamp: unknown) => typeof stamp === "string" && Number.isFinite(Date.parse(stamp)) && cardPublicationDay(Date.parse(stamp)) === day;
  for (const slot of POST_SLOTS) {
    const deadline = Date.parse(`${day}T${slot.deadline}:00+09:00`);
    if (now < deadline || !grants[slot.type] || slot.weekdaysOnly && !isWebtoonDay(now)) continue;
    const handled = drafts.some(value => {
      if (!object(value) || (value["persona"] ?? "eunji") !== "eunji" || value["normalTheme"] !== slot.theme) return false;
      const review = value["ownerReview"], rejection = object(review) ? review["rejection"] : undefined;
      return (value["status"] === "published" || value["status"] === "partial") && today(value["mainPublishedAt"] ?? value["publishedAt"]) ||
        object(rejection) && object(rejection["ownerMessage"]) && today(rejection["ownerMessage"]["at"]);
    });
    if (handled) continue;
    // An unknown effect outranks a confirmed refusal; neither attempt is ever eligible again, so this only reports.
    const attempts = drafts.flatMap(value => object(value) && (value["persona"] ?? "eunji") === "eunji" && value["normalTheme"] === slot.theme &&
      today(value["mainAttemptedAt"]) ? [graphAttemptState(value)] : []);
    const slotState = attempts.includes("unresolved") ? "unresolved" as const : attempts.includes("refused") ? "refused" as const : undefined;
    findings.push({ id: `post-slot${slotState === "refused" ? "-refused" : ""}:${slot.type}:${day}`, kind: "post_slot_missed",
      detail: `${slot.job}: no ${slot.type} publication or owner rejection by ${slot.deadline} KST on ${day}`,
      job: slot.job, since: deadline, result: slot.type, ...(slotState === undefined ? {} : { slotState }) });
  }
  return findings;
}

/** Public-media availability blocks (`media_unavailable`) before Graph container creation; absent file yields no finding. */
async function publishMediaFindings(config: HealthConfig, now: number): Promise<HealthFinding[]> {
  const media = await readPublishMediaHealth(config.dataDir, config.accountId);
  if (media === null) return [];
  if (media.observedAt > now + OUTCOME_CLOCK_SKEW_MS) throw new Error("future_publish_media_health");
  if (media.status !== "blocked" || media.count < PUBLISH_MEDIA_BLOCK_THRESHOLD) return [];
  return [{
    id: `publish-media:${config.accountId}:${media.since}`,
    kind: "publish_media_unavailable",
    detail: `approved-post: public media unavailable ${media.count} consecutive times`,
    job: "approved-post",
    since: media.since,
    count: media.count,
    result: media.reason,
  }];
}

/** No ledger, credential or network access. Missing enabled-job evidence is unavailable, never healthy. */
export async function checkHealth(config: HealthConfig, now: number): Promise<HealthResult> {
  const findings: HealthFinding[] = [], healthyJobs: string[] = [];
  try {
    const instance = await unverifiedAccountLock(config.dataDir, config.accountId);
    if (instance !== null) findings.push({ id: `legacy-account-lock:${config.accountId}:${instance}`, kind: "evidence_unavailable",
      detail: "Account lock lacks a verified owner record; automatic recovery refused; operator inspection required",
      result: "account_lock_owner_unverified" });
  } catch {
    findings.push({ id: `evidence:account-lock:${config.accountId}`, kind: "evidence_unavailable",
      detail: "Account lock ownership evidence unreadable; operator inspection required", result: "account_lock_owner_unverified" });
  }
  for (const job of config.jobs) {
    const before = findings.length;
    try {
      const outcome = await readJobOutcome(config.outcomesDir, job);
      const spec = JOBS[job as keyof typeof JOBS];
      const entry = spec.argv[1] === QUEUE_CLI ? await activePublishEntry(config.outcomesDir, job) : null;
      const active = entry === 0 || entry !== null && entry <= now && now - entry <= spec.timeout * 1000 + FRESHNESS_GRACE_MS;
      if (active && outcome === null) continue; // first run has not finished yet
      if (outcome === null || outcome.finishedAt > now + OUTCOME_CLOCK_SKEW_MS) throw new Error("missing_outcome");
      findings.push(...outcomeFindings(job, outcome, config, now, active));
      if (job === "review-buttons" && outcome.reason !== null)
        findings.push({ id: `mismatch:${job}:${outcome.failureRunId}:${outcome.reason}`, kind: "review_mismatch",
          detail: `${job}: ${outcome.reason}`, job, since: outcome.finishedAt, result: outcome.reason });
      const streak = failureStreak(job, outcome);
      // A Threads rate-limit hold is the protective wait working (the job resumes at its deadline), not a failure to alert.
      const providerWait = outcome.stopReason === "rate_limit" || outcome.detail === "native_read_provider_wait";
      if (streak.count >= config.consecutiveFailures && !providerWait) {
        const codes = [outcome.status, outcome.stopReason, outcome.detail].filter(code => code !== undefined).join("/");
        findings.push({ id: `failure:${job}:${streak.runId}`, kind: "job_failure",
          detail: `${job}: ${streak.count} consecutive failures; exit=${outcome.exitCode}; timedOut=${outcome.timedOut}; error=${outcome.error ?? "none"}`,
          job, count: streak.count, exitCode: outcome.exitCode, timedOut: outcome.timedOut, error: outcome.error,
          ...firstFailure(outcome, streak.runId), ...(codes === "" ? {} : { result: codes }) });
      }
      if (findings.length === before && !active && outcome.consecutiveFailures === 0) healthyJobs.push(job);
    } catch {
      findings.push({ id: `evidence:job:${job}`, kind: "evidence_unavailable", detail: `${job}: scheduler outcome missing or unreadable`, job });
    }
  }
  let drafts: readonly unknown[] | null = null;
  const storedDrafts = async () => {
    if (drafts === null) {
      const rows = await readStoredDrafts(config.dataDir);
      if (rows.some(row => !object(row.value))) throw new Error("invalid_draft");
      drafts = rows.map(row => row.value);
    }
    return drafts;
  };
  const requestPath = cardRequestPath(config.dataDir, config.accountId);
  try {
    let text: string | null = null;
    try { text = await readFile(requestPath, "utf8"); }
    catch (error) { if (errorCode(error) !== "ENOENT") throw error; }
    if (text !== null) {
      const raw: unknown = JSON.parse(text);
      if (!object(raw) || typeof raw["binding"] !== "string") throw new Error("invalid_binding");
      const binding: unknown = JSON.parse(raw["binding"]);
      if (!object(binding) || !object(binding["account"]) || binding["account"]["id"] !== config.accountId) throw new Error("account_mismatch");
      const state = parseCardRequests(text, raw["binding"]);
      findings.push(...await staleClaims("card", requestPath,
        state.requests.map(request => ({ id: request.id, at: request.requestedAt, status: request.status })), storedDrafts, config, now),
        ...repeatedFailures("card", state.requests.map(request => ({ at: request.requestedAt, status: request.status, reason: request.reason,
          ...(request.detail === undefined ? {} : { cause: request.detail.step }) })), now));
    }
  } catch {
    findings.push({ id: `evidence:cards:${config.accountId}`, kind: "evidence_unavailable", detail: "Card requests or draft evidence unreadable or account binding mismatched", job: "card-news" });
  }
  try { findings.push(...await dealQueueFindings(config, storedDrafts, now)); }
  catch {
    findings.push({ id: `evidence:deals:${config.accountId}`, kind: "evidence_unavailable", detail: "Deal requests or draft evidence unreadable or account binding mismatched", job: "deal-generate" });
  }
  try { findings.push(...await postSlotFindings(config, await storedDrafts(), now)); }
  catch {
    findings.push({ id: `evidence:post-slots:${config.accountId}`, kind: "evidence_unavailable", detail: "Draft evidence unreadable for the daily post slots", job: "card-news" });
  }
  try { findings.push(...await replyStarvation(config, now)); }
  catch {
    findings.push({ id: `evidence:journal:${config.accountId}`, kind: "evidence_unavailable", detail: "Reciprocity journal unreadable or bound to another account", job: "comments" });
  }
  try { findings.push(...await publishMediaFindings(config, now)); }
  catch {
    findings.push({ id: `evidence:publish-media:${config.accountId}`, kind: "evidence_unavailable",
      detail: "Publish media health evidence unreadable or bound to another account", job: "health" });
  }
  return { status: findings.length ? "alert" : "healthy", at: now, findings, healthyJobs };
}
