import { KST_OFFSET_MS } from "../config/kst";
import { COALESCED, PRIORITY_JOBS, QUEUE_CLI } from "../config/publish-queue";
import { watchPriceRequests } from "../content/deal-price-signal";
import { DEAL_AUTO_SLOTS } from "../content/deal-slot-policy";
import {
  activePublishEntry,
  consumeUnadmittedTurn,
  createDiagnosticsCollector,
  jobFailureKey,
  nextJobOutcome,
  observeRunOutput,
  readJobOutcome,
  saveJobOutcome,
  saveUnadmittedTurn,
  TARGET_SCOPED_FAILURE_KEY,
} from "./job-outcomes";
import type { JobOutcome, JobRunOutcome, RunObservation, UnadmittedTurn } from "./job-outcomes";

type Job = {
  readonly schedule: string; readonly timeout: number; readonly argv: readonly string[];
  /** Disjoint regular hours for long-running jobs sharing the publish queue with a deal. */
  readonly dealHourSchedule?: string;
  /** Extra slots that run only while the latest recorded run failed or was deferred; never a replay of a success. */
  readonly retry?: string;
  /** Extra quota checks; the command checks durable coverage under its existing lock. */
  readonly refill?: readonly string[];
  /** Let each scheduled quota check through without run-level failure backoff. */
  readonly quotaCadence?: true;
  /** After this many consecutive exit-0 runs that only deferred or found nothing, skip ticks for `minutes` after the last. */
  readonly idleStretch?: { readonly runs: number; readonly minutes: number };
  /** Resume a `shutdown_unadmitted` regular turn once on restart while still inside its dropped slot window. */
  readonly resumeUnadmitted?: true;
};

type JobMeta = Omit<Job, "argv">;
const BUN = "/usr/local/bin/bun";
const FLOCK = "/usr/bin/flock";
const queuedJob = <T extends JobMeta>(name: string, script: string, args: readonly string[], meta: T) =>
  ({ ...meta, argv: [BUN, QUEUE_CLI, "/state/publish.lock", name, BUN, script, ...args] as const });
const flockJob = <T extends JobMeta>(lock: string, script: string, args: readonly string[], meta: T, waitSec?: number) =>
  ({ ...meta, argv: [FLOCK, ...(waitSec === undefined ? ["-n", "-E", "75", lock] : ["-w", String(waitSec), "-E", "75", lock]), BUN, script, ...args] as const });
const directJob = <T extends JobMeta>(script: string, args: readonly string[], meta: T) =>
  ({ ...meta, argv: [BUN, script, ...args] as const });

// A queued deal cannot interrupt a holder that has already begun a multi-target engagement run.
// Leave the first three minutes of each automatic deal hour for its preview, price checks and publication.
const DEAL_PUBLISH_HOURS = new Set<number>(DEAL_AUTO_SLOTS.map(slot => slot.publishHour));
const compactHours = (hours: readonly number[]): string => {
  const ranges: string[] = [];
  for (let i = 0; i < hours.length; ) {
    const start = hours[i]!;
    let end = start;
    while (i + 1 < hours.length && hours[i + 1] === end + 1) end = hours[++i]!;
    ranges.push(start === end ? String(start) : `${start}-${end}`);
    i++;
  }
  return ranges.join(",");
};
const ORDINARY_ENGAGEMENT_HOURS = compactHours(Array.from({ length: 24 }, (_, hour) => hour).filter(hour => !DEAL_PUBLISH_HOURS.has(hour)));
const DEAL_ENGAGEMENT_HOURS = compactHours([...DEAL_PUBLISH_HOURS].sort((a, b) => a - b));
const engagementSchedule = (ordinaryMinutes: string, dealMinutes: string) => ({
  schedule: `${ordinaryMinutes} ${ORDINARY_ENGAGEMENT_HOURS} * * *`,
  dealHourSchedule: `${dealMinutes} ${DEAL_ENGAGEMENT_HOURS} * * *`,
});

const DEAL_PRE_OPEN_MINUTES = 2; // :58..:59 before each deal publish hour (protects :59 deal-collect)
const DEAL_OPENING_CLEAR_MINUTES = 3; // :00..:02 of each deal publish hour (protects preview, price checks & publish)
/** True during the :58..:02 KST window surrounding automatic deal collection and publication. */
export function inDealProtectedWindow(ms: number): boolean {
  const kst = new Date(ms + KST_OFFSET_MS);
  const hour = kst.getUTCHours(), minute = kst.getUTCMinutes();
  return DEAL_PUBLISH_HOURS.has(hour) && minute < DEAL_OPENING_CLEAR_MINUTES ||
    DEAL_PUBLISH_HOURS.has((hour + 1) % 24) && minute >= 60 - DEAL_PRE_OPEN_MINUTES;
}

export const JOBS = {
  // Phase-separated across each 30-minute cycle so exchange (:02/:32), followers (:05/:20/:35/:50) and
  // invitations (:11/:41) never pile into /state/publish.queue together or collide with :00/:10/:30/:40
  // comments full-polls. Deal hours shift exchange (:03) and followers (:06) off :00..:02; invitations (:11/:41)
  // is already clear of :00..:02 in every hour.
  exchange: queuedJob("exchange", "src/engagement/reciprocity-cli.ts", ["run", "--execute", "--native-api", "--all-interactions", "--limit", "20"], {
    ...engagementSchedule("2,32", "3,32"), timeout: 1200, resumeUnadmitted: true,
  }),
  // Rebalanced to 2 turns/hour with a tighter per-run scan limit (10) and 45m idle stretch so outbound reciprocity
  // does not drown own-post reach and buyer-interest followers stay prioritized.
  invitations: queuedJob("invitations", "src/engagement/reciprocity-cli.ts", ["run", "--execute", "--native-api", "--invitation-first", "--discovery-only", "--limit", "10"], {
    schedule: "11,41 * * * *", timeout: 900, idleStretch: { runs: 3, minutes: 45 }, resumeUnadmitted: true,
  }),
  // Independent admission under the existing reactor grant; failed owed-return discovery cannot consume this turn.
  followers: queuedJob("followers", "src/engagement/reciprocity-cli.ts", ["run", "--execute", "--native-api", "--followers-only", "--limit", "10"], {
    ...engagementSchedule("5,20,35,50", "6,20,35,50"), timeout: 600, resumeUnadmitted: true,
  }),
  // Every minute so signed reply notifications are answered soon; the CLI still polls fully only every ten minutes.
  // Comments and time-sensitive deals share priority. They wait for earlier priority tickets and the current holder.
  comments: queuedJob("comments", "src/engagement/reciprocity-cli.ts", ["run", "--execute", "--native-api", "--incoming-comments-only", "--limit", "5"], {
    schedule: "* * * * *", timeout: 600,
  }),
  "auto-post": queuedJob("auto-post", "src/content/autonomous-photo-cli.ts", ["run", "--execute"], {
    schedule: "*/10 0,17-23 * * *", timeout: 1500,
  }),
  "review-generate": flockJob("/state/review-generation.lock", "src/content/invitation-photo-cli.ts", ["run", "--execute"], {
    schedule: "*/30 0,17-23 * * *", timeout: 1500,
  }),
  "card-news": flockJob("/state/review-generation.lock", "src/review/review-cli.ts", ["card-news-tick"], {
    schedule: "* * * * *", timeout: 1800, quotaCadence: true,
  }),
  // Owner 2026-11-19 "22시 일상": the daily-life candidate is generated from 21:00 KST so it is previewed before the 22:00 publication;
  // a tick without a stored candidate (provider failure, owner rejection) tries again 15 minutes later until 22:45.
  // The minute-0 card-news tick takes the same lock at the same second, so this lane waits briefly for it instead of losing every retry.
  "daily-life": flockJob("/state/review-generation.lock", "src/review/review-cli.ts", ["daily-tick"], {
    schedule: "*/15 21-22 * * *", timeout: 1500,
  }, 120),
  webtoon: flockJob("/state/review-generation.lock", "src/review/review-cli.ts", ["webtoon-tick"], {
    schedule: "*/30 20-23 * * 1,3,5", timeout: 900, quotaCadence: true,
  }, 120),
  "text-story": flockJob("/state/review-generation.lock", "src/review/review-cli.ts", ["story-tick"], {
    schedule: "*/30 21-23 * * *", timeout: 600, quotaCadence: true,
  }, 120),
  // Separate deal lane with its own lock, so a long card run cannot hold an owner deal behind review-generation.lock.
  // Its container stays behind an operator marker (deploy/k3s/card-news.yaml): this direct verb is not the queued tick.
  "deal-generate": flockJob("/locks/deal-generation.lock", "src/review/review-cli.ts", ["deal-tick"], {
    schedule: "* * * * *", timeout: 900, quotaCadence: true,
  }),
  // Join the queue one minute before publication, ahead of the hourly engagement jobs. Never replace a covered slot.
  "deal-collect": queuedJob("deal-collect", "src/content/deal-collect-cli.ts", ["run"], {
    schedule: "59 11,15,19 * * *", timeout: 900, retry: "25 12,16,20 * * *",
    refill: ["29,59 12-13 * * *", "29,59 16-17 * * *", "29,59 20-22 * * *", "29 23 * * *"],
  }),
  // Pick up newly generated offers on the next tick. A prepared Graph container wakes this same locked worker directly.
  // The five-minute interval for routine refreshes and the Partners budget still apply.
  "deal-confirm": flockJob("/state/deal-confirm.lock", "src/content/deal-confirm-cli.ts", ["run"], {
    schedule: "* * * * *", timeout: 240,
  }),
  "review-buttons": flockJob("/state/review-buttons.lock", "src/review/review-buttons-cli.ts", ["poll"], {
    schedule: "* * * * *", timeout: 120,
  }),
  growth: flockJob("/state/growth.lock", "src/growth/growth-cli.ts", ["collect"], {
    schedule: "37 */6 * * *", timeout: 600,
  }),
  // Read-only UI follower measurement through the session browser (CDP), daily; it records source "browser-ui" and never writes to Threads.
  "growth-browser": flockJob("/state/growth.lock", "src/growth/growth-browser-cli.ts", ["collect"], {
    schedule: "47 3 * * *", timeout: 600,
  }),
  // Read-only Coupang Partners reports after their ~15:00 KST refresh; a 429 wait or failure retries later the same day.
  "deal-revenue": flockJob("/state/growth.lock", "src/growth/deal-revenue.ts", ["collect"], {
    schedule: "41 15 * * *", timeout: 300, retry: "41 17,21 * * *",
  }),
  // A deferred or failed daily run is retried later the same day.
  "token-refresh": queuedJob("token-refresh", "src/integrations/threads-token-refresh.ts", ["run"], {
    schedule: "17 0 * * *", timeout: 420, retry: "17 6,12,18 * * *",
  }),
  // Read-only watchdog; alerts go only to its configured forum topic, one reserved message per incident.
  health: directJob("src/runtime/health-cli.ts", ["execute"], {
    schedule: "*/5 * * * *", timeout: 120,
  }),
  "activity-report": directJob("src/reporting/activity-report-cli.ts", ["execute"], {
    schedule: "*/2 * * * *", timeout: 180,
  }),
  // Every ten minutes in the evening; the day ledger makes repeats no-ops and an uncertain day is never resent.
  "performance-report": flockJob("/state/activity-report/performance.lock", "src/reporting/performance-report-cli.ts", ["execute"], {
    schedule: "*/10 18-23 * * *", timeout: 120,
  }),
  // Waits for the shared publish lock, then copies the always-on browser session without logging in or touching holds.
  "web-session-refresh": queuedJob("web-session-refresh", "src/integrations/web-session-refresh-cli.ts", ["run", "--execute"], {
    schedule: "*/10 * * * *", timeout: 420, resumeUnadmitted: true,
  }),
} as const satisfies Readonly<Record<string, Job>>;

type Child = {
  readonly exited: Promise<number>;
  readonly killGroup: (signal?: "SIGTERM" | "SIGKILL") => void;
  // Settles only after stderr EOF: null proves the tracked wrapper never entered.
  readonly admission?: Promise<number | null>;
  readonly outcomeReason?: Promise<JobOutcome["reason"]>;
  // Final result tokens from stdout plus the last allowlisted stderr diagnostics; settles after both streams end.
  readonly observed?: Promise<RunObservation>;
};
type Ports = {
  readonly cron: (schedule: string, tick: () => void, options: { readonly tz: string }) => { readonly stop: () => unknown };
  readonly spawn: (argv: readonly string[], env?: Readonly<Record<string, string>>, entered?: (at: number) => void) => Child;
  readonly now?: () => number;
  readonly log: (event: Readonly<Record<string, unknown>>) => void;
  readonly deadline?: (milliseconds: number, fire: () => void) => () => void;
  readonly recordOutcome?: (outcome: JobRunOutcome) => Promise<void>;
  readonly initialOutcome?: JobOutcome | null;
  /** True while this job's queued child still waits for the publish lock, by the child's own live stamp. */
  readonly waiting?: () => Promise<boolean>;
  /** Consumed handoff from a prior `shutdown_unadmitted` exit; resumed once on startup while still inside its slot. */
  readonly pendingUnadmitted?: UnadmittedTurn | null;
  readonly recordUnadmitted?: (turn: Omit<UnadmittedTurn, "version">) => Promise<void>;
};

/** Machine code plus a path-free, bounded message: enough to see why a receipt failed, never a secret location. */
function describeError(error: unknown): { readonly code: string; readonly message: string } {
  const code = error instanceof Error && "code" in error && typeof error.code === "string" ? error.code : error instanceof Error ? error.name : "unknown";
  const message = error instanceof Error ? error.message.replace(/(?:\/[^\s:'"]*)+/g, "<path>").slice(0, 200) : "non_error_thrown";
  return { code, message };
}

export class SchedulerError extends Error {
  constructor(readonly reason: "invalid_job" | "admission_stream_failed") { super(`Scheduler refused: ${reason}`); }
}

const cronValues = (field: string, size: number): number[] => field.split(",").flatMap(part => {
    const match = /^(?:(\*)|(\d+)(?:-(\d+))?)(?:\/(\d+))?$/.exec(part);
    if (match === null) throw new SchedulerError("invalid_job");
    const start = match[1] ? 0 : Number(match[2]), step = Number(match[4] ?? 1);
    const end = match[1] || (match[3] === undefined && match[4] !== undefined) ? size - 1 : Number(match[3] ?? start);
    if (start > end || end >= size || step < 1) throw new SchedulerError("invalid_job");
    return Array.from({ length: Math.floor((end - start) / step) + 1 }, (_, index) => start + index * step);
});
/** Sorted minutes fired within an eligible KST day. */
export function dailyFireMinutes(schedule: string): readonly number[] {
  const [minute, hour, date, month, weekday, extra] = schedule.split(" ");
  if (minute === undefined || hour === undefined || date !== "*" || month !== "*" || weekday === undefined || extra !== undefined)
    throw new SchedulerError("invalid_job");
  cronValues(weekday, 7);
  const minutes = cronValues(minute, 60);
  return [...new Set(cronValues(hour, 24).flatMap(value => minutes.map(at => value * 60 + at)))].sort((a, b) => a - b);
}
/** Sorted minute-of-week values across a KST week (Sunday 00:00 = 0). */
function weeklyFireMinutes(schedule: string, dealHourSchedule?: string): readonly number[] {
  const weekly = (cron: string) => {
    const minutes = dailyFireMinutes(cron);
    return cronValues(cron.split(" ")[4] ?? "", 7).flatMap(day => minutes.map(minute => day * 1440 + minute));
  };
  const fires = [...new Set([...weekly(schedule), ...(dealHourSchedule ? weekly(dealHourSchedule) : [])])].sort((a, b) => a - b);
  if (fires.length === 0) throw new SchedulerError("invalid_job");
  return fires;
}
/** Shortest and longest wait between consecutive fires, wrapping across the KST week. */
export function scheduleGaps(schedule: string, dealHourSchedule?: string): { readonly shortest: number; readonly longest: number } {
  const fires = weeklyFireMinutes(schedule, dealHourSchedule);
  const first = fires[0]!;
  const gaps = fires.map((minute, index) => ((fires[index + 1] ?? first + 7 * 1440) - minute) * 60_000);
  return { shortest: Math.min(...gaps), longest: Math.max(...gaps) };
}
/** Earliest regular KST fire epoch strictly after `afterMs` across the job's regular and deal-hour schedules. */
export function nextScheduledFire(schedule: string, afterMs: number, dealHourSchedule?: string): number {
  const fires = weeklyFireMinutes(schedule, dealHourSchedule);
  const kst = new Date(afterMs + KST_OFFSET_MS);
  const kstSundayUtcMs = Date.UTC(kst.getUTCFullYear(), kst.getUTCMonth(), kst.getUTCDate() - kst.getUTCDay()) - KST_OFFSET_MS;
  const afterMinute = Math.floor((afterMs - kstSundayUtcMs) / 60_000);
  const next = fires.find(minute => minute > afterMinute);
  return kstSundayUtcMs + (next !== undefined ? next : fires[0]! + 7 * 1440) * 60_000;
}
/** Consecutive identical run-level failures required before `scheduler.ts` pauses a job via backoff. */
export const FAILURE_BACKOFF_STREAK = 3;
/** Three identical run-level failures pause the job for twice its interval, at least 15 minutes and at most 2 hours. */
export const failureBackoffMs = (schedule: string): number =>
  Math.min(2 * 3_600_000, Math.max(15 * 60_000, 2 * scheduleGaps(schedule).shortest));
const IDLE_STATUSES: readonly (string | undefined)[] = ["deferred", "no_action"];

/** Retry epoch for an active repeated-failure backoff, or null when no backoff applies. Shared with `health-probes.ts`. */
export function failureBackoffRetryAt(
  job: Pick<Job, "schedule" | "quotaCadence">,
  outcome: JobOutcome | null,
): number | null {
  const failure = outcome?.repeatedFailure;
  if (job.quotaCadence || !failure || failure.key === TARGET_SCOPED_FAILURE_KEY || failure.count < FAILURE_BACKOFF_STREAK) {
    return null;
  }
  return failure.finishedAt + failureBackoffMs(job.schedule);
}

/** Retry epoch for an active idle-stretch pause, or null when no stretch applies. Shared with `health-probes.ts`. */
export function idleStretchRetryAt(
  job: Pick<Job, "schedule" | "idleStretch">,
  outcome: JobOutcome | null,
): number | null {
  if (!job.idleStretch || !outcome) return null;
  const settled = (outcome.history ?? [outcome]).filter(run => run.exitCode !== 75).slice(-job.idleStretch.runs);
  if (settled.length !== job.idleStretch.runs) return null;
  if (!settled.every(run => jobFailureKey(run) === null && run.exitCode === 0 && IDLE_STATUSES.includes(run.status))) {
    return null;
  }
  return (settled.at(-1)?.finishedAt ?? 0) + job.idleStretch.minutes * 60_000;
}

const defaults: Ports = {
  cron: (schedule, tick, options) => Bun.cron(schedule, tick, options),
  spawn: (argv, env, entered) => {
    // Insert the entry proof inside the queue or flock, never before lock acquisition.
    const queued = argv[1] === QUEUE_CLI;
    const commandAt = queued ? 4 : argv[0] !== "/usr/bin/flock" ? undefined :
      argv[1] === "-n" && argv[2] === "-E" && argv[3] === "75" ? 5 :
        argv[1] === "-w" && /^[1-9]\d{0,3}$/.test(argv[2] ?? "") && argv[3] === "-E" && argv[4] === "75" ? 6 : undefined;
    if (commandAt === undefined) {
      const child = Bun.spawn([...argv], { env: { ...process.env, ...env },
        stdin: "ignore", stdout: "inherit", stderr: "inherit", detached: true });
      return { exited: child.exited, killGroup: (signal = "SIGTERM") => process.kill(-child.pid, signal) };
    }
    const token = crypto.randomUUID();
    const waiting = `\x1eSNS_FLOCK:${token}:waiting\n`, entry = `\x1eSNS_FLOCK:${token}:entered\n`;
    const entryMarker = new TextEncoder().encode(entry);
    const signal = 'printf "%s" "$1" >&2 || exit 74; shift; exec "$@"';
    const enteredSignal = queued ? signal.replace('shift;', 'printf "%s\\n" "$SNS_PUBLISH_ENTERED_AT" >&2 || exit 74; shift;') : signal;
    const command = ["/bin/sh", "-c", signal, "scheduler-flock", waiting,
      ...argv.slice(0, commandAt), "/bin/sh", "-c", enteredSignal, "scheduler-child", entry, ...argv.slice(commandAt)];
    const child = Bun.spawn(command, { env: { ...process.env, ...env },
      stdin: "ignore", stdout: "pipe", stderr: "pipe", detached: true });
    const stdoutSeen = observeRunOutput(child.stdout, bytes =>
      new Promise<void>((resolve, reject) => process.stdout.write(bytes, error => error ? reject(error) : resolve())));
    const outcomeReason = stdoutSeen.then(seen => seen.reason);
    const diagnostics = createDiagnosticsCollector();
    const admission = (async () => {
      // Parse only the bounded prefix; never search application bytes for a marker.
      let stage = 0, matched = 0, valid = true, enteredAt: number | null = null;
      let timestamp = "";
      let marker = new TextEncoder().encode(waiting);
      const forward = (bytes: Uint8Array) => {
        diagnostics.push(bytes);
        return new Promise<void>((resolve, reject) => process.stderr.write(bytes, error => error ? reject(error) : resolve()));
      };
      const reader = child.stderr.getReader();
      try {
      for (;;) {
        const { value: chunk, done } = await reader.read();
        if (done) break;
        let offset = 0;
        while (valid && stage < 2 && offset < chunk.length) {
          if (chunk[offset] !== marker[matched]) {
            valid = false;
            if (matched > 0) await forward(marker.subarray(0, matched));
            matched = 0;
            break;
          }
          offset++; matched++;
          if (matched === marker.length) {
            stage++; matched = 0; marker = entryMarker;
            if (stage === 2 && !queued) { enteredAt = Date.now(); entered?.(enteredAt); }
          }
        }
        while (queued && valid && stage === 2 && offset < chunk.length) {
          const byte = chunk[offset++]!;
          if (byte === 10 && timestamp && Number.isSafeInteger(Number(timestamp))) {
            enteredAt = Number(timestamp); entered?.(enteredAt); stage++;
          } else if (byte >= 48 && byte <= 57 && timestamp.length < 16) timestamp += String.fromCharCode(byte);
          else valid = false;
        }
        if (offset < chunk.length) await forward(chunk.subarray(offset));
      }
      } finally { reader.releaseLock(); }
      if (matched > 0) await forward(marker.subarray(0, matched));
      if (!valid || stage === 0 || matched > 0 || queued && stage === 2) throw new SchedulerError("admission_stream_failed");
      return enteredAt;
    })();
    const observed = Promise.all([stdoutSeen, admission.then(() => diagnostics.finish(), () => diagnostics.finish())])
      .then(([{ reason: _reason, ...observation }, last]): RunObservation => {
        const commentRejections = diagnostics.commentRejections();
        return { ...observation, ...(last.length === 0 ? {} : { diagnostics: last }),
          ...(Object.keys(commentRejections).length === 0 ? {} : { commentRejections }) };
      });
    return { exited: child.exited, admission, outcomeReason, observed, killGroup: (signal = "SIGTERM") => process.kill(-child.pid, signal) };
  },
  log: event => console.log(JSON.stringify(event)),
};

export function startScheduler(name: string, ports: Ports = defaults) {
  const job: Job | undefined = Object.entries(JOBS).find(([key]) => key === name)?.[1];
  if (job === undefined) throw new SchedulerError("invalid_job");
  const backoffMs = failureBackoffMs(job.schedule);
  const queued = job.argv[1] === QUEUE_CLI;
  let active: Promise<void> | undefined;
  /** Ends the current queued child; shutdown calls it only after the child's own stamp proved it is still waiting. */
  let stopUnadmitted: (() => void) | undefined;
  let stopping = false;
  let lastOutcome = ports.initialOutcome ?? null;
  const log = (event: string, extra: Record<string, unknown> = {}) =>
    ports.log({ event, job: name, timestamp: new Date().toISOString(), ...extra });
  const recordOutcome = async (outcome: JobRunOutcome) => {
    const next = nextJobOutcome(lastOutcome, outcome);
    await ports.recordOutcome?.(outcome);
    lastOutcome = next;
    const failure = lastOutcome.repeatedFailure;
    // Once per streak: the watchdog and the pod log keep the cause of the run that started the backoff.
    if (failure && failure.key !== TARGET_SCOPED_FAILURE_KEY && failure.count === FAILURE_BACKOFF_STREAK)
      log("repeated_failure", { reason: failure.key, consecutiveFailures: failure.count, retryAt: failure.finishedAt + backoffMs,
        runId: outcome.runId, exitCode: outcome.exitCode, ...(outcome.status === undefined ? {} : { status: outcome.status }),
        ...(outcome.stopReason === undefined ? {} : { stopReason: outcome.stopReason }),
        ...(outcome.detail === undefined ? {} : { detail: outcome.detail }),
        ...(outcome.diagnostics === undefined ? {} : { diagnostics: outcome.diagnostics }) });
  };

  const tick = (slot: "regular" | "retry" | "refill", slotRequestedAt?: number) => {
    if (stopping) return;
    if (active) { if (queued) log("coalesced", { reason: "already_active" }); return; }
    // A retry slot only follows a run that failed or was deferred; a success or an empty history needs no retry.
    if (slot === "retry" && (lastOutcome === null || jobFailureKey(lastOutcome) === null && lastOutcome.exitCode !== 75)) return;
    const now = ports.now ?? Date.now, requestedAt = now(), originRequestedAt = slotRequestedAt ?? requestedAt, budgetMs = job.timeout * 1000;
    // A key change resets the streak, so only FAILURE_BACKOFF_STREAK consecutive identical run-level failures reach this count.
    const backoffRetryAt = slot !== "refill" ? failureBackoffRetryAt(job, lastOutcome) : null;
    if (backoffRetryAt !== null && requestedAt < backoffRetryAt) {
      const failure = lastOutcome!.repeatedFailure!;
      log("backoff", { reason: failure.key, consecutiveFailures: failure.count, retryAt: backoffRetryAt });
      return;
    }
    const stretchRetryAt = idleStretchRetryAt(job, lastOutcome);
    if (stretchRetryAt !== null && requestedAt < stretchRetryAt) {
      log("idle_stretch", { idleRuns: job.idleStretch!.runs, retryAt: stretchRetryAt });
      return;
    }
    const runId = crypto.randomUUID();
    const runLog = (event: string, extra: Record<string, unknown> = {}) => log(event, { runId, requestedAt, ...extra });
    runLog("start");
    try {
      let observedEntry: number | undefined;
      let timedOut = false, escalated = false, abandoned = false;
      let cancelDeadline: (() => void) | undefined;
      let cancelEscalation: (() => void) | undefined;
      const deadline = ports.deadline ?? ((milliseconds: number, fire: () => void) => {
        const timer = setTimeout(fire, milliseconds); return () => clearTimeout(timer);
      });
      const signalGroup = (signal: "SIGTERM" | "SIGKILL") => {
        try {
          child.killGroup(signal);
        } catch (error) {
          if (!(error instanceof Error) || !("code" in error) || error.code !== "ESRCH") throw error;
        }
      };
      const expire = () => {
        if (timedOut) return;
        timedOut = true;
        // TERM reaches the CLI through the same group. Its inherited flock and
        // stderr remain alive while owned native work and durable writes drain.
        signalGroup("SIGTERM");
        cancelEscalation = deadline(5_000, () => {
          escalated = true;
          signalGroup("SIGKILL");
        });
      };
      const arm = (start: number) => deadline(Math.max(0, start + budgetMs - now()), expire);
      const child = ports.spawn(slot === "refill" || name === "deal-collect" ? [...job.argv, "--refill"] : job.argv,
        // The requested time lets a queued job report its own FIFO wait beside its stage timings.
        queued ? { SNS_PUBLISH_BUDGET_MS: String(budgetMs), SNS_JOB_REQUESTED_AT: String(requestedAt) } : undefined,
        enteredAt => {
          observedEntry = enteredAt;
          if (queued) cancelDeadline = arm(enteredAt);
          runLog("admitted", { admission: "entered", enteredAt, waitMs: Math.max(0, enteredAt - requestedAt) });
        });
      if (!queued) cancelDeadline = arm(requestedAt);
      // A child still waiting in the FIFO has had no effect yet: shutdown ends it instead of waiting for unrelated
      // lock holders and then running the whole job (a Recreate rollout kept old pods terminating for minutes, their
      // tickets ahead of the new pods' runs). An entered child is never abandoned; it drains within its budget.
      else stopUnadmitted = () => {
        if (observedEntry !== undefined || abandoned) return;
        abandoned = true;
        signalGroup("SIGTERM");
        cancelEscalation = deadline(5_000, () => { escalated = true; signalGroup("SIGKILL"); });
      };
      // Exit can precede the final marker read. Keep overlap suppression and the
      // deadline active until both settle; a stream/wait failure is never busy.
      active = Promise.allSettled([child.exited, child.admission, child.outcomeReason, child.observed]).then(async ([exit, entry, output, observed]) => {
        const exitCode = exit.status === "fulfilled" ? exit.value : null;
        const enteredAt = observedEntry ?? (entry.status === "fulfilled" ? entry.value : undefined);
        const admission = enteredAt === undefined ? "unknown" : enteredAt === null ? "not_entered" : "entered";
        const error = exit.status === "rejected" ? "child_wait_failed" :
          entry.status === "rejected" ? "admission_stream_failed" : output.status === "rejected" ? "outcome_stream_failed" : undefined;
        const reason = output.status === "fulfilled" ? output.value ?? null : null;
        const facts = { exitCode, timedOut, escalated, admission, enteredAt: enteredAt ?? null,
          waitMs: enteredAt === undefined ? null : Math.max(0, (enteredAt ?? now()) - requestedAt),
          ...(error === undefined ? {} : { error }) };
        if (queued && exitCode === COALESCED && admission === "not_entered" && error === undefined) {
          runLog("coalesced", { reason: "already_active", ...facts });
          return; // Not a run: never replace the owner's receipt or change its failure streak.
        }
        if (abandoned && admission === "not_entered" && error === undefined) {
          runLog("shutdown_unadmitted", facts);
          if (slot === "regular" && job.resumeUnadmitted) {
            await ports.recordUnadmitted?.({ job: name, requestedAt: originRequestedAt, abandonedAt: Math.max(originRequestedAt, now()) })
              .catch(unadmittedError => {
                runLog("unadmitted_error", { reason: "unadmitted_persistence_failed", ...describeError(unadmittedError) });
              });
          }
          return; // Not a run either: it never entered the lock, so it leaves no receipt and no streak change.
        }
        if (!queued && exitCode === 75 && !timedOut && error === undefined && admission === "not_entered") {
          runLog("deferred", { status: "busy", reason: "flock_wait_expired", ...facts });
        } else runLog("finish", facts);
        await recordOutcome({ job: name, runId, finishedAt: now(), exitCode, timedOut, error: error ?? null, reason,
          startedAt: requestedAt, waitMs: facts.waitMs, admission, ...(observed.status === "fulfilled" ? observed.value : {}) });
      }).catch(error => {
        // The scheduler remains alive, but never silently claims a persisted receipt.
        runLog("outcome_error", { reason: "outcome_persistence_failed", ...describeError(error) });
      }).finally(() => { cancelDeadline?.(); cancelEscalation?.(); stopUnadmitted = undefined; active = undefined; });
    } catch (error) {
      if (!(error instanceof Error)) throw error;
      runLog("finish", { exitCode: null, timedOut: false, admission: "unknown", error: "spawn_failed" });
      active = recordOutcome({ job: name, runId, finishedAt: now(), exitCode: null,
        timedOut: false, error: "spawn_failed", reason: null, startedAt: requestedAt, waitMs: null }).catch(error => {
        runLog("outcome_error", { reason: "outcome_persistence_failed", ...describeError(error) });
      }).finally(() => { active = undefined; });
    }
  };
  const crons = [ports.cron(job.schedule, () => tick("regular"), { tz: "Asia/Seoul" }),
    ...(job.dealHourSchedule ? [ports.cron(job.dealHourSchedule, () => tick("regular"), { tz: "Asia/Seoul" })] : []),
    ...(job.retry === undefined ? [] : [ports.cron(job.retry, () => tick("retry"), { tz: "Asia/Seoul" })]),
    ...(job.refill ?? []).map(schedule => ports.cron(schedule, () => tick("refill"), { tz: "Asia/Seoul" }))];
  log("ready");
  const pending = ports.pendingUnadmitted;
  if (pending !== undefined && pending !== null && job.resumeUnadmitted && pending.job === name) {
    const at = (ports.now ?? Date.now)();
    const gap = scheduleGaps(job.schedule, job.dealHourSchedule);
    const jitter = Math.min(5_000, Math.floor(gap.shortest / 2));
    const expiresAt = nextScheduledFire(job.schedule, pending.requestedAt + jitter, job.dealHourSchedule);
    if (pending.requestedAt > at) {
      log("resume_unadmitted_skipped", { reason: "future_request", requestedAt: pending.requestedAt, abandonedAt: pending.abandonedAt });
    } else if (lastOutcome !== null && (lastOutcome.finishedAt >= pending.requestedAt ||
      lastOutcome.startedAt !== undefined && lastOutcome.startedAt >= pending.requestedAt)) {
      log("resume_unadmitted_skipped", { reason: "already_covered", requestedAt: pending.requestedAt, abandonedAt: pending.abandonedAt });
    } else if (at >= expiresAt) {
      log("resume_unadmitted_skipped", { reason: "slot_expired", requestedAt: pending.requestedAt, abandonedAt: pending.abandonedAt, expiresAt });
    } else if (!PRIORITY_JOBS.has(name) && inDealProtectedWindow(at)) {
      log("resume_unadmitted_skipped", { reason: "deal_opening_window", requestedAt: pending.requestedAt, abandonedAt: pending.abandonedAt });
    } else {
      log("resume_unadmitted", { requestedAt: pending.requestedAt, abandonedAt: pending.abandonedAt, expiresAt });
      tick("regular", pending.requestedAt);
    }
  }

  return {
    async confirmPrice() {
      if (name !== "deal-confirm") return;
      // A request arriving while a routine check owns the lock must get its own turn after the current read.
      await active;
      tick("regular");
    },
    async stop() {
      if (!stopping) {
        stopping = true;
        for (const cron of crons) cron.stop();
        // The scheduler reads entry from stderr a moment after it happens, so the child's own stamp decides, not that lag.
        const pending = stopUnadmitted;
        if (pending !== undefined && ports.waiting !== undefined) {
          try { if (await ports.waiting() && stopUnadmitted === pending) pending(); }
          catch (error) { log("shutdown_probe_failed", describeError(error)); }
        }
      }
      await active;
    },
  };
}

export async function runSchedulerCli() {
  const name = process.argv[2];
  if (process.argv.length !== 3 || name === undefined || !Object.hasOwn(JOBS, name)) {
    console.error("Invalid scheduler job");
    process.exitCode = 1;
  } else {
    const outcomesDir = process.env["SNS_JOB_OUTCOMES_DIR"] || "/state/scheduler-outcomes";
    let pendingUnadmitted: UnadmittedTurn | null = null;
    if ("resumeUnadmitted" in JOBS[name as keyof typeof JOBS]) {
      try { pendingUnadmitted = await consumeUnadmittedTurn(outcomesDir, name); }
      catch (error) {
        defaults.log({ event: "unadmitted_error", job: name, timestamp: new Date().toISOString(),
          reason: "unadmitted_read_failed", ...describeError(error) });
      }
    }
    const scheduler = startScheduler(name, { ...defaults,
      spawn: (argv, env, entered) => defaults.spawn(argv, { ...env, SNS_JOB_OUTCOMES_DIR: outcomesDir }, entered),
      initialOutcome: await readJobOutcome(outcomesDir, name),
      pendingUnadmitted,
      waiting: async () => await activePublishEntry(outcomesDir, name) === 0,
      recordOutcome: outcome => saveJobOutcome(outcomesDir, outcome),
      recordUnadmitted: turn => saveUnadmittedTurn(outcomesDir, turn) });
    const priceRequests = name === "deal-confirm"
      ? watchPriceRequests(process.env.SNS_DATA_DIR || "/data", () => { void scheduler.confirmPrice(); }) : undefined;
    const shutdown = () => {
      priceRequests?.close();
      void scheduler.stop().then(() => {
        process.off("SIGTERM", shutdown);
        process.off("SIGINT", shutdown);
      });
    };
    process.on("SIGTERM", shutdown);
    process.on("SIGINT", shutdown);
  }
}

if (import.meta.main) await runSchedulerCli();
