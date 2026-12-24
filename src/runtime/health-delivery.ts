// Watchdog alert reservation and recovery delivery. Reuses the durable reporting ledger store without automatic resend.
import { coveredKeys, createLedgerStore, emptyLedger, sameRoute, TOPICS } from "../reporting/activity-report-state";
import type { Ledger, LedgerBatch, ReportRoute } from "../reporting/activity-report-state";
import { readPublishMediaHealth } from "../review/publish-media-health";
import { sendPrivateText, type NotifyTargetConfig as ReviewTargetConfig } from "../integrations/notify";
import { renderHealthAlert, renderHealthRecovery } from "./health-alert";
import type { HealthRecovery } from "./health-alert";
import { checkHealth, dealEmptyStreakRunIds, runAt } from "./health-probes";
import type { HealthConfig, HealthPorts, HealthResult } from "./health-types";
import { dealCollectionEmptyAttempt, OUTCOME_CLOCK_SKEW_MS, readJobOutcome } from "./job-outcomes";

/** Internal ledger slot kept identical to the live on-disk reporting ledger schema (`TOPICS`) to preserve route compatibility. */
const HEALTH_LEDGER_TOPIC = "게시기록" as const;

function healthLedgerRoute(config: HealthConfig): ReportRoute {
  // Reuse the reporting ledger's durable reservation, locking and monotonic history. Existing on-disk ledgers
  // bind all 5 `TOPICS` keys to this watchdog's single destination, so keep that shape intact.
  return config.provider === "slack"
    ? { provider: "slack", topics: Object.fromEntries(TOPICS.map(topic => [topic, config.channelId!])) as Record<typeof TOPICS[number], string> }
    : { chatId: config.chatId!, topics: Object.fromEntries(TOPICS.map(topic => [topic, config.topicId!])) as Record<typeof TOPICS[number], number> };
}

/** Alert ids that name one scheduler job; only those can be recovered by that job's own clean outcome. */
function alertedJob(key: string): string | undefined {
  const match = /^(?:failure|deferred|stale|mismatch):([a-z-]+):/.exec(key) ?? /^evidence:job:([a-z-]+)$/.exec(key);
  return match?.[1] ?? (key.startsWith("deal-slot:") ? "deal-collect" : undefined);
}

/** Alerts older than this get no recovery message. */
const RECOVERY_WINDOW_MS = 7 * 86_400_000;
const RECOVERED = "recovered:";

/** Delivered or possibly delivered alerts whose job now runs clean and that have no recovery reservation yet. Read-only. */
async function recoveredAlerts(config: HealthConfig, ledger: Ledger, healthyJobs: readonly string[], now: number):
  Promise<{ readonly keys: readonly string[]; readonly recoveries: readonly HealthRecovery[] }> {
  const healthy = new Set(healthyJobs.filter(job => config.jobs.includes(job))), covered = coveredKeys(ledger, HEALTH_LEDGER_TOPIC);
  const alerted = new Map<string, { readonly key: string; readonly at: number }[]>();
  const mediaAlerts: { readonly key: string; readonly since: number }[] = [];
  const mediaPattern = new RegExp(`^publish-media:${config.accountId}:(\\d+)$`);
  for (const batch of ledger.batches) {
    if (batch.topic !== HEALTH_LEDGER_TOPIC || (batch.state !== "sent" && batch.state !== "uncertain") || now - batch.reservedAt > RECOVERY_WINDOW_MS) continue;
    for (const key of batch.eventKeys) {
      const job = alertedJob(key);
      if (job !== undefined && healthy.has(job) && !covered.has(RECOVERED + key)) alerted.set(job, [...alerted.get(job) ?? [], { key, at: batch.reservedAt }]);
      const mediaMatch = mediaPattern.exec(key);
      if (mediaMatch !== null && !covered.has(RECOVERED + key)) mediaAlerts.push({ key, since: Number(mediaMatch[1]) });
    }
  }
  const keys: string[] = [], recoveries: HealthRecovery[] = [];
  for (const [job, alerts] of alerted) {
    const outcome = await readJobOutcome(config.outcomesDir, job);
    if (outcome === null) continue;
    const runs = [...(outcome.history ?? []).filter(run => run.runId !== outcome.runId), outcome];
    // The alert id ends with the run that named the incident; without it in the retained history the alert time stands in.
    const start = (alert: { readonly key: string; readonly at: number }) => {
      const run = runs.find(entry => entry.runId === alert.key.split(":").at(-1));
      return run === undefined ? alert.at : alert.key.startsWith("stale:") ? run.finishedAt : runAt(run);
    };
    const since = Math.min(...alerts.map(start));
    const clean = runs.find(run => run.finishedAt > since && run.exitCode === 0 && !run.timedOut && run.error === null && run.reason === null &&
      (job !== "deal-collect" || !dealCollectionEmptyAttempt(run)));
    keys.push(...alerts.map(alert => RECOVERED + alert.key));
    recoveries.push({ job, since, until: clean?.finishedAt ?? outcome.finishedAt, delayed: alerts.every(alert => alert.key.startsWith("deferred:")) });
  }
  if (mediaAlerts.length > 0) {
    const media = await readPublishMediaHealth(config.dataDir, config.accountId).catch(() => null);
    if (media !== null && media.status === "healthy" && media.observedAt <= now + OUTCOME_CLOCK_SKEW_MS) {
      const resolved = mediaAlerts.filter(alert => alert.since <= media.observedAt);
      if (resolved.length > 0) {
        keys.push(...resolved.map(alert => RECOVERED + alert.key));
        recoveries.push({
          job: "approved-post",
          since: Math.min(...resolved.map(alert => alert.since)),
          until: media.observedAt,
          delayed: false,
        });
      }
    }
  }
  return { keys, recoveries };
}

export async function executeHealth(config: HealthConfig, ports: HealthPorts, snapshot?: HealthResult): Promise<HealthResult> {
  const now = ports.now(), checked = snapshot ?? await checkHealth(config, now);
  const slack = config.provider === "slack";
  if (slack ? config.channelId === undefined : (config.chatId === undefined || config.topicId === undefined))
    return { ...checked, status: "no_action", reason: "alert_topic_not_configured" };
  if (slack ? ports.slack === undefined : ports.telegram === undefined)
    return { ...checked, status: "error", reason: slack ? "slack_config" : "telegram_config" };
  if (checked.findings.length === 0 && (checked.healthyJobs ?? []).length === 0 &&
    (await readPublishMediaHealth(config.dataDir, config.accountId).catch(() => null))?.status !== "healthy")
    return { ...checked, status: "no_action", reason: "healthy" };
  const route = healthLedgerRoute(config);
  const store = createLedgerStore(config.ledgerPath);
  if (checked.findings.length === 0) {
    // Nothing to alert: touch the ledger lock only when a delivered alert is waiting for its recovery message.
    try {
      const ledger = await store.read();
      if (ledger === null || (await recoveredAlerts(config, ledger, checked.healthyJobs ?? [], now)).keys.length === 0)
        return { ...checked, status: "no_action", reason: "healthy" };
    } catch { return { ...checked, status: "error", reason: "ledger_io" }; }
  }
  if (!(await store.lock())) return { ...checked, status: "no_action", reason: "ledger_busy" };
  try {
    let ledger = await store.read() ?? emptyLedger(route, now);
    if (!sameRoute(ledger.route, route)) return { ...checked, status: "error", reason: "route_mismatch" };
    const covered = coveredKeys(ledger, HEALTH_LEDGER_TOPIC);
    // Transition compatibility: an older release keyed `deal_slot_empty` on the latest runId of the same streak.
    let dealStreakCovered = false;
    if (checked.findings.some(f => f.kind === "deal_slot_empty" && !covered.has(f.id))) {
      const dealOutcome = await readJobOutcome(config.outcomesDir, "deal-collect").catch(() => null);
      if (dealOutcome !== null) {
        dealStreakCovered = dealEmptyStreakRunIds(dealOutcome).some(runId => {
          const legacyKey = `deal-slot:${runId}`;
          return covered.has(legacyKey) && !covered.has(RECOVERED + legacyKey);
        });
      }
    }
    const findings = checked.findings
      .filter(f => !covered.has(f.id) && !(f.kind === "deal_slot_empty" && dealStreakCovered))
      .slice(0, 12);
    const recovered = await recoveredAlerts(config, ledger, checked.healthyJobs ?? [], now);
    if (findings.length === 0 && recovered.keys.length === 0)
      return { ...checked, status: "no_action", reason: checked.findings.length === 0 ? "healthy" : "already_reserved" };
    const target: ReviewTargetConfig = slack
      ? { provider: "slack", ...ports.slack!, channelId: config.channelId!, chatId: config.channelId!, threadId: null }
      : { ...ports.telegram!, chatId: config.chatId!, threadId: config.topicId! };
    // Each message is reserved before transport and stays covered whatever the transport reports: no automatic resend.
    const deliver = async (eventKeys: readonly string[], text: string): Promise<"sent" | "rejected" | "uncertain"> => {
      const batch: LedgerBatch = { id: `health-${crypto.randomUUID()}`, topic: HEALTH_LEDGER_TOPIC, historical: false,
        eventKeys, state: "sending", reservedAt: now };
      const before = ledger;
      await store.save({ ...before, updatedAt: Math.max(now, before.updatedAt), batches: [...before.batches, batch] });
      const result = await sendPrivateText(target, { id: batch.id, text, html: true }, ports.transport);
      const settledAt = Math.max(now, ports.now(), before.updatedAt);
      const settled: LedgerBatch = result.kind === "sent" ? { ...batch, state: "sent", settledAt, messageId: result.messageId }
        : { ...batch, state: "uncertain", settledAt,
          failure: { phase: result.phase, kind: "uncertain", reason: result.kind === "wait" ? "provider_wait" : result.reason } };
      ledger = { ...before, updatedAt: settledAt, batches: [...before.batches, settled] };
      await store.save(ledger);
      return result.kind === "sent" ? "sent" : result.kind === "rejected" ? "rejected" : "uncertain";
    };
    const statuses: ("sent" | "rejected" | "uncertain")[] = [];
    if (findings.length > 0) statuses.push(await deliver(findings.map(f => f.id), renderHealthAlert(findings, now)));
    if (recovered.keys.length > 0) statuses.push(await deliver(recovered.keys, renderHealthRecovery(recovered.recoveries, now)));
    const status = statuses.includes("uncertain") ? "uncertain" : statuses.includes("rejected") ? "rejected" : "sent";
    return { ...checked, status };
  } catch {
    return { ...checked, status: "error", reason: "ledger_io" };
  } finally { await store.unlock(); }
}
