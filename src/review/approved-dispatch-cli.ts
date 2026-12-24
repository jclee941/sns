import { existsSync, watch } from "node:fs";
import { accountLockIdentity } from "../config/file-lock";
import { publishQueueArgv } from "../config/publish-queue";
import type { FSWatcher } from "node:fs";
import { mkdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { defaultPorts } from "./approved-publish-cli";
import { approvalQueue, dealReplyPinQueue, dispatchApproved } from "./approved-dispatch";
import type { DispatchWait } from "./approved-dispatch";
import { readEnv } from "../config/env";
import { load, reviewTargetConfig } from "./review-target-config";
import { ApprovedPublishError, resolveReviewRuntime } from "./review-publish";
import type { Outcome, PublishPorts } from "./review-publish";
import { defaultReviewTelegramTransport, previewText, sendPrivateText } from "./review-telegram";
import type { ReviewTelegramTransport } from "./review-telegram";
import { isSlackConfig, updateSlackMessageStatus } from "./slack";
import { isSlackTs } from "./slack-format";
import { callbackData } from "./review-callback";
import { cardTopicCandidate } from "./review";
import { reviewRouteFor, sameRoute } from "./review-delivery";
import { editMessageReplyMarkup } from "./review-telegram-buttons";
import { storeOf } from "./review-publish";
import { cardAutoPublishEnabled, dailyAutoPublishEnabled } from "../content/card-news-policy";
import { dealAutoPublishEnabled, dealSlotPublishHour } from "../content/deal-publication-policy";
import { automaticCardQueue, automaticReconcileQueue, runAutomaticCardDispatch } from "./card-auto-dispatch";
import { reconcileAutomaticCard, recoverDealReplyPin } from "./graph-publish";
import { dealReplyPath } from "./deal-reply";
import { dealPreviewMain } from "./review-preview";
import { writeAutomaticCardPreviewPolicy } from "./card-auto-preview";
import { storyGrant } from "../content/story-policy";
import { webtoonGrant } from "../content/webtoon-policy";
import { publicationKind, publicationNotice } from "./publication-notice";

export interface DispatchPorts {
  readonly publish: PublishPorts;
  readonly telegramEnvironment: () => Promise<Record<string, string>>;
  readonly transport: ReviewTelegramTransport;
}
const defaults: DispatchPorts = {
  publish: defaultPorts, transport: defaultReviewTelegramTransport,
  telegramEnvironment: () => readEnv(process.env["SNS_REVIEW_SLACK_PATH"] || process.env["SNS_REVIEW_TELEGRAM_PATH"] || "/run/secrets/review-telegram/config"),
};

/** Feedback reports the actual result. Persisting the dispatch result before sending also reserves this single notification. */
export async function runApprovedDispatch(id: string, ports: DispatchPorts = defaults) {
  try {
    if (!/^review-(eunji|jieun)-\d{4}-\d{2}-\d{2}-[0-9a-f]{12}$/.test(id)) throw new ApprovedPublishError("invalid_arguments");
    const runtime = await resolveReviewRuntime(ports.publish);
    const selected = (await storeOf(runtime).read()).drafts.find(draft => draft.id === id);
    const card = selected !== undefined && cardTopicCandidate(selected), botFile = await load(ports.telegramEnvironment, "telegram_config");
    const telegram = reviewTargetConfig(botFile, runtime.env, card);
    const expectedRoute = reviewRouteFor(runtime.review, card);
    if (expectedRoute === null || (!isSlackConfig(telegram) && telegram.threadId === null) ||
      !sameRoute({ chatId: telegram.chatId, ...(telegram.threadId === null ? {} : { threadId: telegram.threadId }) }, expectedRoute))
      throw new ApprovedPublishError("invalid_route");
    const result = await dispatchApproved(id, ports.publish);
    if (!result.fresh) return { ...result.outcome, receipt: "skipped" as const };
    const outcome = result.outcome;
    const contentHash = selected?.ownerReview?.contentHash;
    const text = publicationNotice({ id, ...(contentHash === undefined ? {} : { contentHash }),
      ...(selected === undefined ? {} : { main: selected.main }), kind: publicationKind(selected),
      persona: runtime.persona === "eunji" ? "은지" : "지은", at: ports.publish.now(), outcome });
    const receipt = await sendPrivateText(telegram, { id: `dispatch-${id}`, text }, ports.transport);
    const draft = (await storeOf(runtime).read()).drafts.find(draft => draft.id === id);
    const data = draft?.ownerReview === undefined ? null : callbackData("status", id, draft.ownerReview.contentHash);
    const label = outcome.status === "published" || outcome.status === "already_published" ? "게시됨"
      : outcome.status === "uncertain" || outcome.status === "unresolved" ? "게시 결과 확인 필요" : "승인됨 · 게시 보류";
    let marked: string = "skipped";
    if (isSlackConfig(telegram)) {
      if (typeof result.messageId === "string" && isSlackTs(result.messageId)) {
        const body = selected !== undefined && selected.ownerReview !== undefined
          ? previewText({
            id: selected.id,
            persona: selected.persona ?? runtime.persona,
            main: dealPreviewMain(selected.main, selected.dealCandidate),
            contentHash: selected.ownerReview.contentHash,
            ...(selected.ownerReview.slides === undefined ? {} : { slides: selected.ownerReview.slides.map(slide => ({
              path: slide.path, sha256: slide.sha256, mime: slide.mimeType })) }),
            ...(selected.cardCandidate === undefined ? {} : { candidate: selected.cardCandidate }),
            ...(selected.normalTheme === "coupang-deal" ? { deal: true, dealPublishHour: dealSlotPublishHour(selected.dealCandidate?.requestId) } : {}),
            ...(selected.normalTheme === "daily-life" ? { daily: true } : {}),
            ...(selected.normalTheme === "text-story" ? { story: true } : {}),
          }, selected.ownerReview.delivery?.startedAt ?? ports.publish.now(),
          selected.ownerReview.slides === undefined ? "single" : "anchor", selected.ownerReview.slides?.length)
          : (selected?.main ?? id);
        marked = (await updateSlackMessageStatus(telegram, { ts: result.messageId, text: body, label }, ports.transport)).kind;
      }
    } else if (typeof result.messageId === "number" && data !== null) {
      marked = (await editMessageReplyMarkup(telegram, { messageId: result.messageId,
        markup: { inline_keyboard: [[{ text: label, callback_data: data }]] } }, ports.transport)).kind;
    }
    return { ...outcome, receipt: receipt.kind, marked };
  } catch (error) {
    if (!(error instanceof Error)) throw error;
    return { status: "error" as const, reason: "reason" in error ? String(error.reason) : "operation_failed" };
  }
}

/** One watcher-owned child. `exited` settles only after its whole process group has released stderr, so the inherited
 * publish lease is gone too. In-process test fakes may omit `entered`/`killGroup` and are then not budgeted. */
export interface DispatchChild {
  readonly exited: Promise<number>;
  /** Lock entry time (`SNS_PUBLISH_ENTERED_AT`) once the shared FIFO admits the child; never rejects. */
  readonly entered?: Promise<number>;
  readonly killGroup?: (signal: "SIGTERM" | "SIGKILL") => void;
}
/** Whole-child budget measured from publish-lock entry. The slowest legitimate path is an automatic deal carousel:
 * byte check and media serving (<= 90 s), up to ten item containers plus the carousel container, each normally FINISHED
 * within seconds (a stuck one stops at 36 x 5 s polls), publish and read-back, then the affiliate reply, its pin and the
 * Telegram receipt. Observed successful runs take a few minutes; 20 minutes leaves several times that as headroom while
 * budget + KILL grace (1205 s) stays inside the `approved-post` pod's 1560 s termination grace, so shutdown is bounded. */
export const DISPATCH_CHILD_BUDGET_MS = 20 * 60_000;
export const DISPATCH_KILL_GRACE_MS = 5_000;

export interface DispatchWorkerPorts {
  readonly publish: Pick<PublishPorts, "environment" | "processEnv" | "paths" | "publishTransport" | "now">;
  readonly spawn: (argv: readonly string[]) => DispatchChild;
  /** Child budget and KILL-grace timers; tests fire them without advancing wall time. */
  readonly budgetTimer?: (milliseconds: number, fire: () => void) => () => void;
  readonly log: (event: Readonly<Record<string, unknown>>) => void;
  /** One exact saved no-dispatch wait, not a polling interval. Tests fire this deadline without advancing wall time. */
  readonly deadline?: (selection: DispatchWait, fire: () => void) => () => void;
  /** Automatic cards have a minute tick; tests inject the clock and fire it without sleeping. */
  readonly cardTick?: (fire: () => void) => () => void;
  /** Pin recovery and read-only automatic Graph reconciliation remain scheduled when automatic publication grants are off. */
  readonly pinTick?: (fire: () => void) => () => void;
  /** Filesystem notifications are lossy hints; tests wrap this to drop or order them deterministically. */
  readonly watch?: (path: string, listener: (event: string, filename: string | Buffer | null) => void) => FSWatcher;
}
export const dispatchArgv = (lockPath: string, id: string, automatic = false, deal = false): readonly string[] =>
  publishQueueArgv(process.execPath, lockPath, deal ? "deal-publish" : "-", [process.execPath, "src/review/approved-dispatch-cli.ts",
    automatic ? "auto" : "execute", id]);
const dealReplyPinArgv = (lockPath: string, id: string): readonly string[] =>
  [...dispatchArgv(lockPath, id).slice(0, -2), "pin-deal-reply", id];
export const reconcileAutoArgv = (lockPath: string, id: string): readonly string[] =>
  [...dispatchArgv(lockPath, id).slice(0, -2), "reconcile-auto", id];

/** Runs a queued `dispatchArgv` command in its own process group. Inside the queue, before exec, a shell prints one
 * stderr line carrying a per-child token and the queue's entry time; every other stderr byte is forwarded unchanged. */
export function spawnDispatchChild(argv: readonly string[]): DispatchChild {
  const marker = `\x1eSNS_DISPATCH:${crypto.randomUUID()}:entered:`;
  const command = [...argv.slice(0, 4), "/bin/sh", "-c", 'printf "%s%s\\n" "$1" "$SNS_PUBLISH_ENTERED_AT" >&2 || exit 74; shift; exec "$@"',
    "dispatch-entry", marker, ...argv.slice(4)];
  // Like the scheduler, the queue wrapper sees the budget its watcher enforces from `SNS_PUBLISH_ENTERED_AT`.
  const child = Bun.spawn(command, { env: { ...process.env, SNS_PUBLISH_BUDGET_MS: String(DISPATCH_CHILD_BUDGET_MS) },
    stdin: "ignore", stdout: "inherit", stderr: "pipe", detached: true });
  const entered = Promise.withResolvers<number>();
  const drained = (async () => {
    const decoder = new TextDecoder();
    let pending = "", found = false;
    const reader = child.stderr.getReader();
    try {
      for (let read = await reader.read(); !read.done; read = await reader.read()) {
        pending += decoder.decode(read.value, { stream: true });
        for (let newline = pending.indexOf("\n"); !found && newline >= 0; newline = pending.indexOf("\n")) {
          const line = pending.slice(0, newline);
          pending = pending.slice(newline + 1);
          if (!line.startsWith(marker)) { process.stderr.write(`${line}\n`); continue; }
          found = true;
          const at = Number(line.slice(marker.length));
          entered.resolve(Number.isSafeInteger(at) ? at : Date.now());
        }
        if (found) { process.stderr.write(pending); pending = ""; }
      }
    } finally {
      process.stderr.write(pending + decoder.decode());
      // A stream that ends or fails without the marker still bounds whatever may remain of the group.
      entered.resolve(Date.now());
    }
  })();
  return { exited: Promise.all([child.exited, drained]).then(([code]) => code), entered: entered.promise,
    killGroup: signal => process.kill(-child.pid, signal) };
}

/** Watches local bind-mounted durable state. No HTTP listener, bot credential escalation, cron or polling loop.
 * Install watches before scanning and coalesce their hints; one exact selected child runs at a time.
 * Shutdown closes admission first and drains an admitted child within its lock-entry budget, preserving its durable
 * publication intent; a child still waiting in the FIFO is terminated before it can enter. */
export async function startApprovedDispatchWorker(ports: DispatchWorkerPorts = {
  publish: defaultPorts,
  spawn: spawnDispatchChild,
  log: event => console.log(JSON.stringify(event)),
}) {
  const runtime = await resolveReviewRuntime(ports.publish), directory = join(runtime.paths.dataDir, "drafts");
  // Priority only. The child still validates the grant, content hash, rejection, spacing, cap and price under lock.
  const publicationArgv = async (id: string, automatic: boolean) => {
    const draft = (await storeOf(runtime).read()).drafts.find(row => row.id === id);
    return dispatchArgv(runtime.paths.lockPath, id, automatic, draft?.normalTheme === "coupang-deal");
  };
  await mkdir(directory, { recursive: true });
  if (runtime.persona === "eunji") await writeAutomaticCardPreviewPolicy(runtime.paths.dataDir, runtime.review.account,
    cardAutoPublishEnabled(runtime.env, ports.publish.processEnv), dealAutoPublishEnabled(runtime.env, ports.publish.processEnv),
    dailyAutoPublishEnabled(runtime.env, ports.publish.processEnv), webtoonGrant("SNS_WEBTOON_AUTO_PUBLISH", runtime.env, ports.publish.processEnv),
    storyGrant("SNS_TEXT_STORY_AUTO_PUBLISH", runtime.env, ports.publish.processEnv));
  const lockName = `reciprocity-${runtime.review.account.id}.json.lock`, accountLock = join(runtime.paths.dataDir, lockName);
  const watchPath = ports.watch ?? watch;
  let stopping = false, dirty = false, active: Promise<void> | undefined;
  let cancelWait: (() => void) | undefined;
  let releaseWatch: FSWatcher | undefined;
  let releaseWatchIdentity: string | undefined;
  const dropRelease = () => { releaseWatch?.close(); releaseWatch = undefined; releaseWatchIdentity = undefined; };
  /** The parent watch can coalesce a quick lock create/remove pair into one event and lose the removal, so a held lock is
   * also watched directly. Synchronizing with the data-directory allocator flock avoids observing the intermediate gap
   * during dead-lock recovery (archive rename before replacement mkdir), and matching the directory identity ensures the
   * release watch never stays bound to an archived directory. */
  const lockHeld = async (): Promise<boolean> => {
    const id = await accountLockIdentity(runtime.paths.dataDir, runtime.review.account.id);
    if (id === null) { dropRelease(); return false; }
    if (releaseWatch !== undefined && releaseWatchIdentity !== id) dropRelease();
    if (releaseWatch === undefined && !stopping) {
      try {
        const watcher = watchPath(accountLock, () => { dropRelease(); wake(); });
        watcher.on("error", () => { dropRelease(); wake(); });
        releaseWatch = watcher;
        releaseWatchIdentity = id;
      } catch (error) {
        if (error instanceof Error && "code" in error && error.code === "ENOENT") return false;
        throw error;
      }
      const after = await accountLockIdentity(runtime.paths.dataDir, runtime.review.account.id);
      if (after === null) { dropRelease(); return false; }
      if (after !== id) { dropRelease(); return lockHeld(); }
    }
    return true;
  };
  let cancelCardTick: (() => void) | undefined;
  let cancelPinTick: (() => void) | undefined, lastPinSweep: number | undefined, lastReconcileSweep: number | undefined;
  const automaticTicks = new Map<string, number>();
  const timer = ports.budgetTimer ?? ((milliseconds: number, fire: () => void) => {
    const handle = setTimeout(fire, milliseconds); return () => clearTimeout(handle);
  });
  let running: { readonly stopUnadmitted: () => void } | undefined;
  /** The budget starts at lock entry; at expiry the group gets TERM, then KILL after the grace. The child's own reserved
   * attempt is left exactly as written: an interrupted Graph attempt stays unresolved and is never selected again. */
  const runChild = async (argv: readonly string[], kind: "approved" | "auto" | "pin" | "reconcile", draftId: string) => {
    const child = ports.spawn(argv);
    let settled = false, admitted = false, timedOut = false, escalated = false;
    let cancelBudget: (() => void) | undefined, cancelKill: (() => void) | undefined;
    const signal = (name: "SIGTERM" | "SIGKILL") => {
      try { child.killGroup?.(name); }
      catch (error) { if (!(error instanceof Error && "code" in error && error.code === "ESRCH")) throw error; }
    };
    const terminate = (event: "approved_dispatch_timeout" | "approved_dispatch_shutdown_unadmitted") => {
      if (settled || timedOut) return;
      timedOut = true;
      ports.log({ event, kind, draftId, budgetMs: DISPATCH_CHILD_BUDGET_MS, graceMs: DISPATCH_KILL_GRACE_MS });
      signal("SIGTERM");
      cancelKill = timer(DISPATCH_KILL_GRACE_MS, () => {
        if (settled) return;
        escalated = true;
        ports.log({ event: "approved_dispatch_kill", kind, draftId });
        signal("SIGKILL");
      });
    };
    // A child still waiting in the FIFO has no effect yet; shutdown ends it instead of waiting for unrelated holders.
    running = { stopUnadmitted: () => { if (!admitted) terminate("approved_dispatch_shutdown_unadmitted"); } };
    void child.entered?.then(at => {
      if (settled) return;
      admitted = true;
      cancelBudget = timer(Math.max(0, at + DISPATCH_CHILD_BUDGET_MS - ports.publish.now()), () => terminate("approved_dispatch_timeout"));
    });
    try { return { exitCode: await child.exited, timedOut, escalated }; }
    finally { settled = true; cancelBudget?.(); cancelKill?.(); running = undefined; }
  };
  const armWait = (selection: DispatchWait | null) => {
    cancelWait?.(); cancelWait = undefined;
    if (selection === null || stopping) return;
    let live = true;
    const fire = () => { if (live && !stopping) { live = false; cancelWait = undefined; wake(); } };
    const cancel = ports.deadline ? ports.deadline(selection, fire) : (() => {
      const timer = setTimeout(fire, Math.min(2_147_483_647, Math.max(0, selection.retryAt - ports.publish.now())));
      return () => clearTimeout(timer);
    })();
    cancelWait = () => { live = false; cancel(); };
  };
  const wake = () => {
    if (stopping) return;
    dirty = true;
    if (active !== undefined) return;
    active = (async () => {
      while (dirty && !stopping) {
        dirty = false;
        // Saving approval emits the draft event before the callback releases this lock. Its removal is the wakeup.
        if (await lockHeld()) continue;
        const now = ports.publish.now();
        if (lastPinSweep === undefined || now - lastPinSweep >= 10 * 60_000) {
          lastPinSweep = now;
          for (const id of await dealReplyPinQueue(await resolveReviewRuntime(ports.publish), now)) {
            if (stopping || await lockHeld()) break;
            const result = await runChild(dealReplyPinArgv(runtime.paths.lockPath, id), "pin", id);
            if (result.exitCode !== 0) ports.log({ event: "deal_reply_pin_child_error", draftId: id, ...result });
          }
        }
        const reconcileNow = ports.publish.now();
        if (!stopping && !(await lockHeld()) && (lastReconcileSweep === undefined || reconcileNow - lastReconcileSweep >= 10 * 60_000)) {
          lastReconcileSweep = reconcileNow;
          for (const id of await automaticReconcileQueue(await resolveReviewRuntime(ports.publish), ports.publish.processEnv, reconcileNow)) {
            if (stopping || await lockHeld()) break;
            const result = await runChild(reconcileAutoArgv(runtime.paths.lockPath, id), "reconcile", id);
            ports.log({ event: "reconcile_auto_finish", draftId: id, ...result });
          }
        }
        for (const id of (await approvalQueue(await resolveReviewRuntime(ports.publish), ports.publish.now(), ports.publish.processEnv)).pending) {
          if (stopping) break;
          const argv = await publicationArgv(id, false);
          if (stopping || await lockHeld()) break;
          ports.log({ event: "approved_dispatch_finish", draftId: id,
            ...await runChild(argv, "approved", id) });
        }
        const current = await resolveReviewRuntime(ports.publish), tick = Math.floor(ports.publish.now() / 60_000);
        if (current.persona === "eunji") await writeAutomaticCardPreviewPolicy(current.paths.dataDir, current.review.account,
          cardAutoPublishEnabled(current.env, ports.publish.processEnv), dealAutoPublishEnabled(current.env, ports.publish.processEnv),
          dailyAutoPublishEnabled(current.env, ports.publish.processEnv), webtoonGrant("SNS_WEBTOON_AUTO_PUBLISH", current.env, ports.publish.processEnv),
          storyGrant("SNS_TEXT_STORY_AUTO_PUBLISH", current.env, ports.publish.processEnv));
        for (const id of await automaticCardQueue(current, ports.publish.processEnv, ports.publish.now())) {
          if (stopping || await lockHeld()) break;
          // Account unlocks and draft replacements are hints; they must not spin on a known pre-dispatch stop.
          if (automaticTicks.get(id) === tick) continue;
          const argv = await publicationArgv(id, true);
          if (stopping || await lockHeld()) break;
          automaticTicks.set(id, tick);
          ports.log({ event: "card_auto_dispatch_finish", draftId: id,
            ...await runChild(argv, "auto", id) });
        }
        // Reread the exact saved selection after its child returns: a known no-dispatch provider wait may now own a deadline.
        armWait((await approvalQueue(await resolveReviewRuntime(ports.publish), ports.publish.now(), ports.publish.processEnv)).wait);
      }
    })().catch(error => {
      if (!(error instanceof Error)) throw error;
      ports.log({ event: "approved_dispatch_error", reason: "reason" in error ? error.reason : "operation_failed" });
    }).finally(() => { active = undefined; });
  };
  const drafts = watchPath(directory, (_event, filename) => { if (filename === null || filename.toString().endsWith(".json")) wake(); });
  const account = watchPath(runtime.paths.dataDir, (_event, filename) => {
    if ((filename === null || filename.toString() === lockName) && !existsSync(accountLock)) wake();
  });
  const fail = (error: Error) => {
    ports.log({ event: "approved_dispatch_watch_error", reason: error.message });
    process.exitCode = 1;
    stopping = true; cancelWait?.(); cancelCardTick?.(); cancelPinTick?.(); dropRelease(); drafts.close(); account.close();
  };
  drafts.on("error", fail); account.on("error", fail);
  if (cardAutoPublishEnabled(runtime.env, ports.publish.processEnv) || dealAutoPublishEnabled(runtime.env, ports.publish.processEnv) ||
    dailyAutoPublishEnabled(runtime.env, ports.publish.processEnv) || webtoonGrant("SNS_WEBTOON_AUTO_PUBLISH", runtime.env, ports.publish.processEnv) ||
    storyGrant("SNS_TEXT_STORY_AUTO_PUBLISH", runtime.env, ports.publish.processEnv)) {
    cancelCardTick = ports.cardTick ? ports.cardTick(wake) : (() => {
      const timer = setInterval(wake, 60_000);
      return () => clearInterval(timer);
    })();
  }
  if (runtime.persona === "eunji") cancelPinTick = ports.pinTick ? ports.pinTick(wake) : (() => {
    const timer = setInterval(wake, 10 * 60_000);
    return () => clearInterval(timer);
  })();
  wake();
  return {
    async idle() { await active; },
    /** Bounded: an admitted child drains until its budget expires; a child still queued is terminated now. */
    async stop() {
      stopping = true; cancelWait?.(); cancelCardTick?.(); cancelPinTick?.(); dropRelease(); drafts.close(); account.close();
      running?.stopUnadmitted();
      await active;
    },
  };
}

if (import.meta.main) {
  const [command, id] = Bun.argv.slice(2);
  if (command === "watch" && Bun.argv.length === 3) {
    const worker = await startApprovedDispatchWorker();
    const shutdown = () => { void worker.stop().then(() => { process.off("SIGTERM", shutdown); process.off("SIGINT", shutdown); }); };
    process.on("SIGTERM", shutdown); process.on("SIGINT", shutdown);
  } else if (command === "execute" && id !== undefined && Bun.argv.length === 4) {
    const outcome: Outcome | { readonly status: "error"; readonly reason: string } = await runApprovedDispatch(id);
    console.log(JSON.stringify(outcome));
    process.exitCode = outcome.status === "error" || outcome.status === "busy" ? 1 : 0;
  } else if (command === "pin-deal-reply" && id !== undefined &&
    /^review-eunji-\d{4}-\d{2}-\d{2}-[0-9a-f]{12}$/.test(id) && Bun.argv.length === 4) {
    const outcome = await recoverDealReplyPin(id, defaults.publish);
    const runtime = await resolveReviewRuntime(defaults.publish);
    let pin = "deferred";
    try {
      const value = JSON.parse(await readFile(dealReplyPath(runtime.paths.dataDir, id), "utf8"));
      pin = value.pin?.status ?? pin;
    } catch (error) {
      if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
    }
    console.log(JSON.stringify({ event: "deal_reply_pin_outcome", draftId: id, pin, outcome }));
    process.exitCode = outcome.status === "busy" ? 1 : 0;
  } else if ((command === "auto" || command === "reconcile-auto") && id !== undefined && Bun.argv.length === 4) {
    const outcome = command === "auto" ? await runAutomaticCardDispatch(id, defaults) : await reconcileAutomaticCard(id, defaults.publish);
    console.log(JSON.stringify(outcome));
    process.exitCode = outcome.status === "error" || outcome.status === "busy" ? 1 : 0;
  } else {
    console.error("Invalid approved dispatch command");
    process.exitCode = 1;
  }
}
