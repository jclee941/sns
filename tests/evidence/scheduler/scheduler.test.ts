import { expect, test } from "bun:test";
import { dailyFireMinutes, FAILURE_BACKOFF_STREAK, failureBackoffMs, failureBackoffRetryAt, idleStretchRetryAt, inDealProtectedWindow, JOBS, nextScheduledFire, scheduleGaps, startScheduler } from "../../../src/runtime/scheduler";
import { DEAL_AUTO_SLOTS } from "../../../src/content/deal-slot-policy";
import { nextJobOutcome } from "../../../src/runtime/job-outcomes";
import type { JobOutcome, JobRunOutcome } from "../../../src/runtime/job-outcomes";

test.each(["exit", "spawn"] as const)("identical %s failures back off before launch and success resets", async mode => {
  let at = 1_793_548_800_000, tick = () => {}, launches = 0;
  let finished = Promise.withResolvers<void>();
  const events: Readonly<Record<string, unknown>>[] = [];
  const codes = [1, 75, 1, 1, 0, 1];
  const scheduler = startScheduler("review-buttons", {
    now: () => at,
    cron: (_schedule, callback) => { tick = callback; return { stop() {} }; },
    spawn: () => {
      const code = codes[launches++]!;
      if (mode === "spawn" && code === 1) throw new Error("fixture");
      return { exited: Promise.resolve(code), killGroup() {} };
    },
    recordOutcome: async () => { if (mode === "spawn" && codes[launches - 1] === 1) finished.resolve(); },
    deadline: () => () => { finished.resolve(); },
    log: event => events.push(event),
  });
  const run = async () => {
    finished = Promise.withResolvers<void>();
    tick();
    await finished.promise;
    // Spawn errors settle through persistence without a child deadline.
    await Promise.resolve();
    await Promise.resolve();
    at += 60_000;
  };
  await run(); await run(); await run(); await run();
  expect(launches).toBe(4);
  const lastFailureAt = at - 60_000;
  tick();
  expect(launches).toBe(4);
  expect(events.at(-1)).toMatchObject({ event: "backoff", reason: mode === "spawn" ? "spawn_failed" : "exit_1",
    consecutiveFailures: 3, retryAt: lastFailureAt + 15 * 60_000 });
  at = lastFailureAt + 15 * 60_000 - 1; tick();
  expect(launches).toBe(4);
  at++; await run(); await run();
  expect(launches).toBe(6);
  await scheduler.stop();
});

test("backoff resumes from persisted state and different reasons start a fresh streak", async () => {
  let seed: JobOutcome | null = null;
  const base = { job: "review-buttons", finishedAt: 1_000_000, exitCode: 1, timedOut: false, error: null } as const;
  for (let i = 0; i < 3; i++) seed = nextJobOutcome(seed, { ...base, runId: `old-${i}`, reason: "account_mismatch" });
  let at = base.finishedAt + 1, tick = () => {}, launches = 0;
  let finished = Promise.withResolvers<void>();
  const events: Readonly<Record<string, unknown>>[] = [];
  const scheduler = startScheduler("review-buttons", {
    initialOutcome: seed,
    now: () => at, cron: (_schedule, callback) => { tick = callback; return { stop() {} }; },
    spawn: () => { launches++; return { exited: Promise.resolve(1), outcomeReason: Promise.resolve("bot_mismatch"), killGroup() {} }; },
    deadline: () => () => { finished.resolve(); }, log: event => events.push(event),
  });
  tick(); expect(launches).toBe(0);
  at = base.finishedAt + 15 * 60_000;
  for (let i = 0; i < 3; i++) {
    finished = Promise.withResolvers<void>(); tick(); await finished.promise; at++;
  }
  expect(launches).toBe(3);
  tick(); expect(launches).toBe(3);
  expect(events.at(-1)).toMatchObject({ event: "backoff", reason: "bot_mismatch", consecutiveFailures: 3 });
  await scheduler.stop();
});

const dealPublishHours = new Set<number>(DEAL_AUTO_SLOTS.map(slot => slot.publishHour));
const compactHours = (hours: readonly number[]) => {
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
const ordinaryEngagementHours = compactHours(Array.from({ length: 24 }, (_, hour) => hour).filter(hour => !dealPublishHours.has(hour)));
const dealEngagementHours = compactHours([...dealPublishHours].sort((a, b) => a - b));

const expected = {
  exchange: [`2,32 ${ordinaryEngagementHours} * * *`, 1200, ["/usr/local/bin/bun", "src/runtime/publish-queue-cli.ts", "/state/publish.lock", "exchange", "/usr/local/bin/bun", "src/engagement/reciprocity-cli.ts", "run", "--execute", "--native-api", "--all-interactions", "--limit", "20"]],
  invitations: ["11,41 * * * *", 900, ["/usr/local/bin/bun", "src/runtime/publish-queue-cli.ts", "/state/publish.lock", "invitations", "/usr/local/bin/bun", "src/engagement/reciprocity-cli.ts", "run", "--execute", "--native-api", "--invitation-first", "--discovery-only", "--limit", "10"]],
  followers: [`5,20,35,50 ${ordinaryEngagementHours} * * *`, 600, ["/usr/local/bin/bun", "src/runtime/publish-queue-cli.ts", "/state/publish.lock", "followers", "/usr/local/bin/bun", "src/engagement/reciprocity-cli.ts", "run", "--execute", "--native-api", "--followers-only", "--limit", "10"]],
  comments: ["* * * * *", 600, ["/usr/local/bin/bun", "src/runtime/publish-queue-cli.ts", "/state/publish.lock", "comments", "/usr/local/bin/bun", "src/engagement/reciprocity-cli.ts", "run", "--execute", "--native-api", "--incoming-comments-only", "--limit", "5"]],
  "auto-post": ["*/10 0,17-23 * * *", 1500, ["/usr/local/bin/bun", "src/runtime/publish-queue-cli.ts", "/state/publish.lock", "auto-post", "/usr/local/bin/bun", "src/content/autonomous-photo-cli.ts", "run", "--execute"]],
  "review-generate": ["*/30 0,17-23 * * *", 1500, ["/usr/bin/flock", "-n", "-E", "75", "/state/review-generation.lock", "/usr/local/bin/bun", "src/content/invitation-photo-cli.ts", "run", "--execute"]],
  "card-news": ["* * * * *", 1800, ["/usr/bin/flock", "-n", "-E", "75", "/state/review-generation.lock", "/usr/local/bin/bun", "src/review/review-cli.ts", "card-news-tick"]],
  "daily-life": ["*/15 21-22 * * *", 1500, ["/usr/bin/flock", "-w", "120", "-E", "75", "/state/review-generation.lock", "/usr/local/bin/bun", "src/review/review-cli.ts", "daily-tick"]],
  webtoon: ["*/30 20-23 * * 1,3,5", 900, ["/usr/bin/flock", "-w", "120", "-E", "75", "/state/review-generation.lock", "/usr/local/bin/bun", "src/review/review-cli.ts", "webtoon-tick"]],
  "text-story": ["*/30 21-23 * * *", 600, ["/usr/bin/flock", "-w", "120", "-E", "75", "/state/review-generation.lock", "/usr/local/bin/bun", "src/review/review-cli.ts", "story-tick"]],
  "deal-generate": ["* * * * *", 900, ["/usr/bin/flock", "-n", "-E", "75", "/locks/deal-generation.lock", "/usr/local/bin/bun", "src/review/review-cli.ts", "deal-tick"]],
  "deal-collect": ["59 11,15,19 * * *", 900, ["/usr/local/bin/bun", "src/runtime/publish-queue-cli.ts", "/state/publish.lock", "deal-collect", "/usr/local/bin/bun", "src/content/deal-collect-cli.ts", "run"]],
  "deal-confirm": ["* * * * *", 240, ["/usr/bin/flock", "-n", "-E", "75", "/state/deal-confirm.lock", "/usr/local/bin/bun", "src/content/deal-confirm-cli.ts", "run"]],
  "review-buttons": ["* * * * *", 120, ["/usr/bin/flock", "-n", "-E", "75", "/state/review-buttons.lock", "/usr/local/bin/bun", "src/review/review-buttons-cli.ts", "poll"]],
  growth: ["37 */6 * * *", 600, ["/usr/bin/flock", "-n", "-E", "75", "/state/growth.lock", "/usr/local/bin/bun", "src/growth/growth-cli.ts", "collect"]],
  "growth-browser": ["47 3 * * *", 600, ["/usr/bin/flock", "-n", "-E", "75", "/state/growth.lock", "/usr/local/bin/bun", "src/growth/growth-browser-cli.ts", "collect"]],
  "deal-revenue": ["41 15 * * *", 300, ["/usr/bin/flock", "-n", "-E", "75", "/state/growth.lock", "/usr/local/bin/bun", "src/growth/deal-revenue.ts", "collect"]],
  "token-refresh": ["17 0 * * *", 420, ["/usr/local/bin/bun", "src/runtime/publish-queue-cli.ts", "/state/publish.lock", "token-refresh", "/usr/local/bin/bun", "src/integrations/threads-token-refresh.ts", "run"]],
  health: ["*/5 * * * *", 120, ["/usr/local/bin/bun", "src/runtime/health-cli.ts", "execute"]],
  "activity-report": ["*/2 * * * *", 180, ["/usr/local/bin/bun", "src/reporting/activity-report-cli.ts", "execute"]],
  "performance-report": ["*/10 18-23 * * *", 120, ["/usr/bin/flock", "-n", "-E", "75", "/state/activity-report/performance.lock", "/usr/local/bin/bun", "src/reporting/performance-report-cli.ts", "execute"]],
  "web-session-refresh": ["*/10 * * * *", 420, ["/usr/local/bin/bun", "src/runtime/publish-queue-cli.ts", "/state/publish.lock", "web-session-refresh", "/usr/local/bin/bun", "src/integrations/web-session-refresh-cli.ts", "run", "--execute"]],
} as const;

const extras: Readonly<Record<string, Readonly<Record<string, unknown>>>> = {
  invitations: { idleStretch: { runs: 3, minutes: 45 }, resumeUnadmitted: true },
  followers: { dealHourSchedule: `6,20,35,50 ${dealEngagementHours} * * *`, resumeUnadmitted: true },
  exchange: { dealHourSchedule: `3,32 ${dealEngagementHours} * * *`, resumeUnadmitted: true },
  "web-session-refresh": { resumeUnadmitted: true },
  "card-news": { quotaCadence: true },
  "deal-generate": { quotaCadence: true },
  webtoon: { quotaCadence: true },
  "text-story": { quotaCadence: true },
  "deal-collect": { retry: "25 12,16,20 * * *", refill: ["29,59 12-13 * * *", "29,59 16-17 * * *", "29,59 20-22 * * *", "29 23 * * *"] },
  "token-refresh": { retry: "17 6,12,18 * * *" },
  "deal-revenue": { retry: "41 17,21 * * *" },
};

test("fixed jobs use exact schedules, timeouts and commands", () => {
  expect(Object.keys(JOBS).sort()).toEqual(Object.keys(expected).sort());
  for (const [name, [schedule, timeout, argv]] of Object.entries(expected)) {
    const actual: Readonly<Record<string, unknown>> | undefined = Object.entries(JOBS).find(([key]) => key === name)?.[1];
    expect(actual).toEqual({ schedule, timeout, argv: [...argv], ...extras[name] });
  }
});

test("daily-life, webtoon and text-story wait briefly for the shared generation lock, while deals keep their own", () => {
  for (const [name, job] of Object.entries(JOBS)) if (name !== "daily-life" && name !== "webtoon" && name !== "text-story") expect(job.argv).not.toContain("-w");
  expect(JOBS["daily-life"].argv.slice(0, 5)).toEqual(["/usr/bin/flock", "-w", "120", "-E", "75"]);
  expect(JOBS.webtoon.argv.slice(0, 6)).toEqual(["/usr/bin/flock", "-w", "120", "-E", "75", "/state/review-generation.lock"]);
  expect(JOBS["text-story"].argv.slice(0, 6)).toEqual(["/usr/bin/flock", "-w", "120", "-E", "75", "/state/review-generation.lock"]);
  expect(JOBS["deal-generate"].argv).not.toContain("/state/review-generation.lock");
  expect(JOBS["card-news"].argv).not.toContain("/locks/deal-generation.lock");
});

test("schedule gaps wrap midnight and the failure backoff is twice the interval within 15 minutes and 2 hours", () => {
  expect(dailyFireMinutes("7 10,13,16,19 * * *")).toEqual([607, 787, 967, 1147]);
  expect(scheduleGaps("*/10 0,17-23 * * *")).toEqual({ shortest: 600_000, longest: (17 * 60 - 50) * 60_000 });
  expect(scheduleGaps("17 0 * * *")).toEqual({ shortest: 86_400_000, longest: 86_400_000 });
  expect(scheduleGaps(JOBS.webtoon.schedule)).toEqual({ shortest: 30 * 60_000, longest: (3 * 1440 - 210) * 60_000 });
  expect(FAILURE_BACKOFF_STREAK).toBe(3);
  expect(failureBackoffMs(JOBS.exchange.schedule)).toBe(60 * 60_000);
  expect(failureBackoffMs("1,21,41 * * * *")).toBe(40 * 60_000);
  expect(failureBackoffMs(JOBS.comments.schedule)).toBe(15 * 60_000);
  expect(failureBackoffMs(JOBS["deal-collect"].schedule)).toBe(2 * 3_600_000);
  expect(failureBackoffRetryAt(JOBS.followers, null)).toBeNull();
  expect(idleStretchRetryAt(JOBS.invitations, null)).toBeNull();
  for (const schedule of ["* * 1 * *", "61 * * * *", "5-3 * * * *", "x * * * *", "* *"]) expect(() => dailyFireMinutes(schedule)).toThrow();
  for (const job of Object.values(JOBS) as { readonly schedule: string; readonly retry?: string }[]) {
    expect(dailyFireMinutes(job.schedule).length).toBeGreaterThan(0);
    if (job.retry !== undefined) expect(dailyFireMinutes(job.retry).length).toBeGreaterThan(0);
  }
});

/** A scheduler on a fake clock whose crons are captured by schedule; every run exits with the next queued result. */
function harness(name: string, results: { readonly code: number; readonly status?: string }[], initialOutcome: JobOutcome | null = null) {
  const ticks = new Map<string, () => void>(), events: Readonly<Record<string, unknown>>[] = [];
  const recorded: JobRunOutcome[] = [];
  const commands: (readonly string[])[] = [];
  let at = 1_793_548_800_000, launches = 0, settled = Promise.withResolvers<void>();
  const scheduler = startScheduler(name, {
    initialOutcome, now: () => at,
    cron: (schedule, callback) => { ticks.set(schedule, callback); return { stop() {} }; },
    spawn: argv => {
      commands.push(argv);
      const { code, status } = results[launches++]!;
      return { exited: Promise.resolve(code), killGroup() {},
        observed: Promise.resolve(status === undefined ? {} : { status }) };
    },
    recordOutcome: async outcome => { recorded.push(outcome); settled.resolve(); },
    deadline: () => () => {}, log: event => events.push(event),
  });
  return {
    scheduler, events, recorded, ticks, commands,
    get launches() { return launches; },
    get at() { return at; },
    set at(value: number) { at = value; },
    async fire(schedule: string) {
      settled = Promise.withResolvers<void>();
      const before = launches;
      ticks.get(schedule)!();
      if (launches > before) await settled.promise;
      // The active run clears itself in the settled promise chain's finally; every step is a microtask, so one
      // macrotask turn drains the whole chain without depending on time.
      await new Promise<void>(resolve => setImmediate(resolve));
    },
  };
}

test.each([
  ["followers", [5, 20, 35, 50], 6],
  ["exchange", [2, 32], 3],
] as const)("%s leaves each deal opening clear and keeps every other tick in the KST day", async (name, minutes, first) => {
  const run = harness(name, [{ code: 0 }, { code: 0 }]), job = JOBS[name];
  const clocks = [...run.ticks.keys()];
  expect(clocks).toEqual([job.schedule, job.dealHourSchedule]);
  const fires = clocks.flatMap(dailyFireMinutes).sort((a, b) => a - b);
  expect(fires).toHaveLength(24 * minutes.length);
  expect(new Set(fires).size).toBe(fires.length);
  for (let hour = 0; hour < 24; hour++) {
    const actual = fires.filter(at => Math.floor(at / 60) === hour).map(at => at % 60);
    const isDealHour = DEAL_AUTO_SLOTS.some(slot => slot.publishHour === hour);
    const wanted = isDealHour ? [first, ...minutes.slice(1)] : [...minutes];
    expect(actual).toEqual(wanted);
    const start = Date.parse("2026-12-17T00:00:00+09:00") + hour * 3_600_000;
    const next = Math.min(...clocks.map(cron => Bun.cron.parse(cron, start - 1000, { tz: "Asia/Seoul" })!.getTime()));
    expect(next).toBe(start + wanted[0]! * 60_000);
  }
  const interval = 60 / minutes.length, shift = first - minutes[0];
  expect(scheduleGaps(job.schedule, job.dealHourSchedule)).toEqual({
    shortest: (interval - shift) * 60_000, longest: (interval + shift) * 60_000,
  });
  await run.fire(job.schedule);
  await run.fire(job.dealHourSchedule);
  expect(run.commands).toEqual([job.argv, job.argv]);
  await run.scheduler.stop();
});

test("engagement jobs are phase-separated with zero minute collisions and keep :00..:02 clear in every deal hour", () => {
  const minutesOf = (job: { readonly schedule: string; readonly dealHourSchedule?: string }) =>
    [job.schedule, ...(job.dealHourSchedule ? [job.dealHourSchedule] : [])].flatMap(dailyFireMinutes).sort((a, b) => a - b);
  const exchange = minutesOf(JOBS.exchange), followers = minutesOf(JOBS.followers), invitations = minutesOf(JOBS.invitations);
  expect(exchange).toHaveLength(48);
  expect(followers).toHaveLength(96);
  expect(invitations).toHaveLength(48);
  expect(scheduleGaps(JOBS.invitations.schedule)).toEqual({ shortest: 30 * 60_000, longest: 30 * 60_000 });
  const combined = [...exchange, ...followers, ...invitations].sort((a, b) => a - b);
  // Zero overlapping minutes across the entire 24h KST day, and every consecutive pair stays >= 3 minutes apart.
  expect(new Set(combined).size).toBe(combined.length);
  for (let i = 0; i < combined.length; i++) {
    const gap = (combined[i + 1] ?? combined[0]! + 1440) - combined[i]!;
    expect(gap).toBeGreaterThanOrEqual(3);
  }
  // Deal publish hours keep :00, :01 and :02 completely free of non-priority engagement ticks.
  for (const slot of DEAL_AUTO_SLOTS) {
    const opening = combined.filter(at => Math.floor(at / 60) === slot.publishHour && at % 60 < 3);
    expect(opening).toEqual([]);
  }
});

test("nextScheduledFire and inDealProtectedWindow track KST boundaries, deal-hour shifts and month/week wraps", () => {
  const t = (iso: string) => Date.parse(iso);
  // Exact minute advances to the following slot; 1ms before hits the current slot.
  expect(nextScheduledFire(JOBS.exchange.schedule, t("2026-12-30T10:02:00+09:00"), JOBS.exchange.dealHourSchedule))
    .toBe(t("2026-12-30T10:32:00+09:00"));
  expect(nextScheduledFire(JOBS.exchange.schedule, t("2026-12-30T10:01:59.999+09:00"), JOBS.exchange.dealHourSchedule))
    .toBe(t("2026-12-30T10:02:00+09:00"));
  // Transitions into the 12:00 KST deal hour shift exchange from :02 to :03.
  expect(nextScheduledFire(JOBS.exchange.schedule, t("2026-12-30T11:32:00+09:00"), JOBS.exchange.dealHourSchedule))
    .toBe(t("2026-12-30T12:03:00+09:00"));
  // Month-boundary Tuesday (Sunday lies in previous month) and Saturday->Sunday week wrap.
  expect(nextScheduledFire(JOBS.exchange.schedule, t("2026-12-01T00:02:00+09:00"), JOBS.exchange.dealHourSchedule))
    .toBe(t("2026-12-01T00:32:00+09:00"));
  expect(nextScheduledFire(JOBS.exchange.schedule, t("2027-01-02T23:32:00+09:00"), JOBS.exchange.dealHourSchedule))
    .toBe(t("2027-01-03T00:02:00+09:00"));
  // Protected deal window spans :58..:59 before each deal publish hour through :00..:02 of that hour.
  expect(inDealProtectedWindow(t("2026-12-30T11:57:59+09:00"))).toBe(false);
  expect(inDealProtectedWindow(t("2026-12-30T11:58:00+09:00"))).toBe(true);
  expect(inDealProtectedWindow(t("2026-12-30T11:59:30+09:00"))).toBe(true);
  expect(inDealProtectedWindow(t("2026-12-30T12:00:00+09:00"))).toBe(true);
  expect(inDealProtectedWindow(t("2026-12-30T12:02:59+09:00"))).toBe(true);
  expect(inDealProtectedWindow(t("2026-12-30T12:03:00+09:00"))).toBe(false);
  expect(inDealProtectedWindow(t("2026-12-30T19:58:00+09:00"))).toBe(true);
  expect(inDealProtectedWindow(t("2026-12-30T20:02:59+09:00"))).toBe(true);
  expect(inDealProtectedWindow(t("2026-12-30T20:03:00+09:00"))).toBe(false);
});

test("a final price signal waits for an active routine check and uses its same lock once before shutdown", async () => {
  const first = Promise.withResolvers<number>(), second = Promise.withResolvers<number>();
  const commands: (readonly string[])[] = [];
  let fire = () => {};
  const scheduler = startScheduler("deal-confirm", {
    cron: (_schedule, callback) => { fire = callback; return { stop() {} }; },
    spawn: argv => {
      commands.push(argv);
      return { exited: commands.length === 1 ? first.promise : second.promise, killGroup() {} };
    },
    log() {}, deadline: () => () => {},
  });
  fire();
  const signal = scheduler.confirmPrice(), duplicate = scheduler.confirmPrice();
  expect(commands).toHaveLength(1);
  first.resolve(0);
  await Promise.all([signal, duplicate]);
  expect(commands).toEqual([JOBS["deal-confirm"].argv, JOBS["deal-confirm"].argv]);
  second.resolve(0);
  await scheduler.stop();
  await scheduler.confirmPrice();
  expect(commands).toHaveLength(2);
});

test("deal evening checks run every 30 minutes through the cutoff under the same queue, even after success or failures", async () => {
  const job = JOBS["deal-collect"];
  const slots = job.refill.flatMap(schedule => dailyFireMinutes(schedule).map(minute => ({ schedule, minute })));
  expect(slots.map(slot => slot.minute)).toEqual([
    ...Array.from({ length: 4 }, (_, i) => 12 * 60 + 29 + 30 * i),
    ...Array.from({ length: 4 }, (_, i) => 16 * 60 + 29 + 30 * i),
    ...Array.from({ length: 7 }, (_, i) => 20 * 60 + 29 + 30 * i),
  ]);
  const run = harness("deal-collect", slots.map((_, i) => ({ code: i === 0 ? 0 : 2 })));
  for (const slot of slots) {
    run.at = Date.parse("2026-11-15T00:00:00+09:00") + slot.minute * 60_000;
    await run.fire(slot.schedule);
  }
  expect(run.commands).toEqual(slots.map(() => [...job.argv, "--refill"]));
  await run.scheduler.stop();
});

test("a 30-minute job backs off for 60 minutes after three identical failures and logs one repeated_failure event", async () => {
  const run = harness("exchange", [{ code: 1, status: "blocked" }, { code: 1, status: "blocked" }, { code: 1, status: "blocked" }, { code: 0 }]);
  for (let i = 0; i < 3; i++) { await run.fire(JOBS.exchange.schedule); run.at += 30 * 60_000; }
  expect(run.launches).toBe(3);
  expect(run.events.filter(event => event["event"] === "repeated_failure")).toEqual([
    expect.objectContaining({ reason: "exit_1", consecutiveFailures: 3, status: "blocked", retryAt: run.recorded[2]!.finishedAt + 60 * 60_000 }),
  ]);
  // Twice the interval: the next 30-minute slot is skipped.
  await run.fire(JOBS.exchange.schedule);
  expect(run.launches).toBe(3);
  expect(run.events.at(-1)).toMatchObject({ event: "backoff", retryAt: run.recorded[2]!.finishedAt + 60 * 60_000 });
  run.at = run.recorded[2]!.finishedAt + 60 * 60_000;
  await run.fire(JOBS.exchange.schedule);
  expect(run.launches).toBe(4);
  expect(run.recorded.map(outcome => [outcome.startedAt, typeof outcome.waitMs])).toEqual(
    run.recorded.map(outcome => [outcome.finishedAt, "object"]));
  await run.scheduler.stop();
});

test("a retry slot runs only after a failed or deferred run, never after a success or with no history", async () => {
  const job = JOBS["deal-collect"];
  const run = harness("deal-collect", [{ code: 2, status: "no_action" }, { code: 0, status: "collected" }, { code: 75 }, { code: 0, status: "collected" }]);
  await run.fire(job.retry);
  expect(run.launches).toBe(0);
  await run.fire(job.schedule);
  await run.fire(job.retry);
  expect(run.launches).toBe(2);
  expect(run.commands).toEqual([[...job.argv, "--refill"], [...job.argv, "--refill"]]);
  await run.fire(job.retry);
  expect(run.launches).toBe(2);
  await run.fire(job.schedule);
  await run.fire(job.retry);
  expect(run.launches).toBe(4);
  await run.scheduler.stop();
  expect(run.ticks.size).toBe(2 + job.refill.length);
});

test("invitations stretch after three runs without effect and resume at forty-five minutes", async () => {
  const idle = Array.from({ length: 3 }, () => ({ code: 0, status: "deferred" }));
  const run = harness("invitations", [...idle.slice(0, 2), { code: 0, status: "recorded" }, ...idle, { code: 0, status: "recorded" }]);
  for (let i = 0; i < 3; i++) { await run.fire(JOBS.invitations.schedule); run.at += 30 * 60_000; }
  // The third run had an effect, so the stretch does not apply.
  await run.fire(JOBS.invitations.schedule); run.at += 30 * 60_000;
  expect(run.launches).toBe(4);
  for (let i = 0; i < 2; i++) { await run.fire(JOBS.invitations.schedule); run.at += 30 * 60_000; }
  expect(run.launches).toBe(6);
  await run.fire(JOBS.invitations.schedule);
  expect(run.launches).toBe(6);
  const retryAt = run.recorded[5]!.finishedAt + 45 * 60_000;
  expect(run.events.at(-1)).toMatchObject({ event: "idle_stretch", idleRuns: 3, retryAt });
  run.at = retryAt - 1;
  await run.fire(JOBS.invitations.schedule);
  expect(run.launches).toBe(6);
  run.at = retryAt;
  await run.fire(JOBS.invitations.schedule);
  expect(run.launches).toBe(7);
  await run.scheduler.stop();
});

test("discovery gets two hourly opportunities and never overlaps an active run", async () => {
  const first = Promise.withResolvers<number>(), second = Promise.withResolvers<number>();
  const finished = Promise.withResolvers<void>();
  let tick = () => {}, launches = 0;
  const scheduler = startScheduler("invitations", {
    cron: (schedule, callback) => {
      expect(schedule).toBe(expected.invitations[0]);
      tick = callback;
      return { stop() {} };
    },
    spawn: (argv, _env, entered) => {
      entered?.(1_793_548_800_000);
      expect(argv).toEqual([...expected.invitations[2]]);
      launches++;
      return { exited: launches === 1 ? first.promise : second.promise, killGroup() {} };
    },
    now: () => 1_793_548_800_000,
    deadline: milliseconds => { expect(milliseconds).toBe(900_000); return () => { finished.resolve(); }; },
    log() {},
  });
  tick(); tick(); tick();
  expect(launches).toBe(1);
  first.resolve(0);
  await finished.promise;
  tick();
  expect(launches).toBe(2);
  second.resolve(0);
  await scheduler.stop();
});

test("invalid jobs are rejected without scheduling, including inherited keys", () => {
  for (const name of ["", "unknown", "toString", "__proto__", "approved-post"]) {
    expect(() => startScheduler(name)).toThrow();
  }
});

test.each(["comments", "invitations", "exchange"] as const)("%s coalesces and gets its whole deadline after a long wait", async name => {
  const completion = Promise.withResolvers<number>(), timers: number[] = [], events: string[] = [], records: JobRunOutcome[] = [];
  let tick = () => {}, at = 1_793_548_800_000, enter: ((at: number) => void) | undefined;
  const budget = JOBS[name].timeout * 1000;
  const scheduler = startScheduler(name, {
    now: () => at, cron: (_schedule, callback) => { tick = callback; return { stop() {} }; },
    spawn: (argv, env, entered) => {
      expect(argv).toEqual([...expected[name][2]]); expect(env).toEqual({ SNS_PUBLISH_BUDGET_MS: String(budget),
        SNS_JOB_REQUESTED_AT: String(1_793_548_800_000) });
      enter = entered; return { exited: completion.promise, killGroup() {} };
    },
    recordOutcome: async run => { records.push(run); }, log: event => events.push(String(event.event)),
    deadline: ms => { timers.push(ms); return () => {}; },
  });
  tick(); at += 9_000_000; tick(); expect(timers).toEqual([]);
  enter!(at); tick(); expect(timers).toEqual([budget]);
  completion.resolve(0); await scheduler.stop();
  expect(records).toHaveLength(1); expect(records[0]).toMatchObject({ waitMs: 9_000_000, timedOut: false });
  expect(events).toEqual(["ready", "start", "coalesced", "admitted", "coalesced", "finish"]);
});

test("followers have their own tick while exchange is still active", async () => {
  const completion = Promise.withResolvers<number>();
  const ticks: Record<string, () => void> = {};
  const calls: (readonly string[])[] = [];
  const schedulers = ["exchange", "followers"].map(name => startScheduler(name, {
    cron: (_schedule, tick) => { ticks[name] = tick; return { stop() {} }; },
    spawn: argv => { calls.push(argv); return { exited: completion.promise, killGroup() {} }; },
    log() {},
  }));
  ticks.exchange!();
  ticks.followers!();
  expect(calls).toEqual([[...expected.exchange[2]], [...expected.followers[2]]]);
  completion.resolve(0);
  await Promise.all(schedulers.map(scheduler => scheduler.stop()));
});

test("a duplicate ticket in another pod logs a skip without writing an outcome or clearing a failure streak", async () => {
  let tick = () => {};
  const events: Readonly<Record<string, unknown>>[] = [], records: JobRunOutcome[] = [];
  const scheduler = startScheduler("comments", {
    initialOutcome: nextJobOutcome(null, { job: "comments", runId: "failed", finishedAt: 100,
      exitCode: 1, reason: null, error: null, timedOut: false }),
    cron: (_schedule, cb) => { tick = cb; return { stop() {} }; },
    spawn: () => ({ exited: Promise.resolve(76), admission: Promise.resolve(null), killGroup() {} }),
    deadline: () => { throw new Error("no entry; no budget"); },
    recordOutcome: async run => { records.push(run); }, log: event => events.push(event),
  });
  tick(); await scheduler.stop();
  expect(events.map(e => e.event)).toEqual(["ready", "start", "coalesced"]);
  expect(records).toEqual([]);
});

test("only ticks spawn, overlapping ticks are suppressed, and shutdown waits", async () => {
  let tick = () => {};
  const completion = Promise.withResolvers<number>();
  let stopped = 0;
  const calls: (readonly string[])[] = [];
  const events: Record<string, unknown>[] = [];
  const scheduler = startScheduler("exchange", {
    cron: (schedule, callback, options) => {
      expect([expected.exchange[0], JOBS.exchange.dealHourSchedule]).toContain(schedule);
      expect(options).toEqual({ tz: "Asia/Seoul" });
      tick = callback;
      return { stop: () => { stopped++; } };
    },
    spawn: argv => {
      calls.push(argv);
      return { exited: completion.promise, killGroup: () => {} };
    },
    log: event => events.push(event),
  });
  expect(calls).toHaveLength(0);
  tick();
  tick();
  expect(calls).toEqual([[...expected.exchange[2]]]);
  let shutdownFinished = false;
  const shutdown = scheduler.stop().then(() => { shutdownFinished = true; });
  tick();
  expect(stopped).toBe(2);
  expect(calls).toHaveLength(1);
  expect(shutdownFinished).toBe(false);
  completion.resolve(75);
  await shutdown;
  expect(shutdownFinished).toBe(true);
  expect(events.map(event => event.event)).toEqual(["ready", "start", "coalesced", "finish"]);
  expect(events[3]).toMatchObject({ job: "exchange", exitCode: 75, timedOut: false });
  await scheduler.stop();
  expect(stopped).toBe(2);
});

test("deadline requests group cancellation then bounds cleanup and drains exit without another tick", async () => {
  const completion = Promise.withResolvers<number>();
  let tick = () => {}, expire = () => {}, escalate = () => {}, cancelled = 0;
  const signals: (string | undefined)[] = [], deadlines: number[] = [];
  const events: Readonly<Record<string, unknown>>[] = [];
  const scheduler = startScheduler("exchange", {
    now: () => 1_793_548_800_000,
    cron: (_schedule, callback) => { tick = callback; return { stop: () => {} }; },
    spawn: (_argv, _env, entered) => { entered?.(1_793_548_800_000); return { exited: completion.promise, killGroup: signal => { signals.push(signal); } }; },
    log: event => events.push(event),
    deadline: (milliseconds, fire) => {
      deadlines.push(milliseconds);
      if (deadlines.length === 1) expire = fire;
      else escalate = fire;
      return () => { cancelled++; };
    },
  });
  tick();
  expire();
  expect(signals).toEqual(["SIGTERM"]);
  expect(deadlines).toEqual([1_200_000, 5000]);
  const shutdown = scheduler.stop();
  tick();
  escalate();
  expect(signals).toEqual(["SIGTERM", "SIGKILL"]);
  completion.resolve(137);
  await shutdown;
  expect(events.filter(event => event.event === "finish")).toEqual([
    expect.objectContaining({ exitCode: 137, timedOut: true, escalated: true }),
  ]);
  expect(cancelled).toBe(2);
});

test("exit75 cannot finish or release overlap suppression before admission EOF", async () => {
  const admission = Promise.withResolvers<number | null>();
  let tick = () => {}, cancelled = 0, launches = 0, drained = false;
  const events: Readonly<Record<string, unknown>>[] = [];
  const scheduler = startScheduler("comments", {
    cron: (_schedule, callback) => { tick = callback; return { stop() {} }; },
    spawn: () => { launches++; return { exited: Promise.resolve(75), admission: admission.promise, killGroup() {} }; },
    deadline: () => () => { cancelled++; },
    log: event => events.push(event),
  });
  tick();
  await Promise.resolve();
  tick();
  const stop = scheduler.stop().then(() => { drained = true; });
  await Promise.resolve();
  expect(launches).toBe(1);
  expect(events.some(event => event.event === "finish")).toBe(false);
  expect(cancelled).toBe(0);
  expect(drained).toBe(false);
  admission.resolve(1_793_548_800_000);
  await stop;
  expect(events.at(-1)).toMatchObject({ exitCode: 75, admission: "entered" });
  expect(events.some(event => event.status === "busy")).toBe(false);
  expect(cancelled).toBe(0);
});

test.each(["wait", "stream", "entered-stream"] as const)("%s errors stay failures after all child evidence settles", async failure => {
  let tick = () => {};
  const events: Readonly<Record<string, unknown>>[] = [];
  const scheduler = startScheduler("comments", {
    cron: (_schedule, callback) => { tick = callback; return { stop() {} }; },
    spawn: (_argv, _env, entered) => {
      if (failure === "entered-stream") entered?.(123);
      return {
        exited: failure === "wait" ? Promise.reject(new Error("wait failed")) : Promise.resolve(75),
        admission: failure === "wait" ? Promise.resolve(null) : Promise.reject(new Error("stream failed")),
        killGroup() {},
      };
    },
    log: event => events.push(event),
  });
  tick();
  await scheduler.stop();
  expect(events.at(-1)).toMatchObject({
    exitCode: failure === "wait" ? null : 75,
    admission: failure === "wait" ? "not_entered" : failure === "entered-stream" ? "entered" : "unknown",
    error: failure === "wait" ? "child_wait_failed" : "admission_stream_failed",
  });
  expect(events.some(event => event.status === "busy")).toBe(false);
});

test("a failed receipt write logs a bounded path-free cause and the scheduler stays alive", async () => {
  const logged = Promise.withResolvers<void>();
  let tick = () => {};
  const events: Readonly<Record<string, unknown>>[] = [];
  startScheduler("activity-report", {
    now: () => 1_793_548_800_000,
    cron: (_schedule, callback) => { tick = callback; return { stop() {} }; },
    spawn: () => ({ exited: Promise.resolve(0), killGroup() {} }),
    deadline: () => () => {},
    recordOutcome: async () => {
      throw Object.assign(new Error("EROFS: read-only file system, mkdir '/data/scheduler-outcomes/secret-dir'"), { code: "EROFS" });
    },
    log: event => { events.push(event); if (event.event === "outcome_error") logged.resolve(); },
  });
  tick();
  await logged.promise;
  const failure = events.find(event => event.event === "outcome_error");
  expect(failure).toMatchObject({ reason: "outcome_persistence_failed", code: "EROFS" });
  expect(JSON.stringify(failure)).not.toContain("/data/scheduler-outcomes");
  expect(JSON.stringify(failure)).not.toContain("secret-dir");
});

test("failed outcome persistence does not advance in-memory failure streak or trigger backoff", async () => {
  const settled = () => Promise.withResolvers<void>();
  let wait = settled();
  let tick = () => {};
  let launches = 0;
  const events: Readonly<Record<string, unknown>>[] = [];
  const scheduler = startScheduler("exchange", {
    now: () => 1_793_548_800_000,
    cron: (_schedule, callback) => { tick = callback; return { stop() {} }; },
    spawn: () => { launches++; return { exited: Promise.resolve(1), killGroup() {} }; },
    deadline: () => () => {},
    recordOutcome: async () => { throw new Error("disk_full"); },
    log: event => {
      events.push(event);
      if (event.event === "outcome_error") wait.resolve();
    },
  });
  for (let i = 0; i < 4; i++) {
    wait = settled();
    tick();
    await wait.promise;
    // Allow startScheduler's `.finally()` microtask to clear `active` before firing the next tick.
    await Promise.resolve();
    await Promise.resolve();
  }
  await scheduler.stop();
  expect(launches).toBe(4);
  expect(events.some(event => event.event === "repeated_failure")).toBe(false);
  expect(events.some(event => event.event === "backoff")).toBe(false);
});
