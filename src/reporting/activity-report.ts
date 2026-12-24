// Log-only SNS activity reporter: reads durable reciprocity journals and drafts (never writes them), derives immutable
// events and sends concise batches to five Telegram forum topics. It performs no Threads action, browser step or model call.
import { isAbsolute } from "node:path";
import { ReciprocityStateError, createReciprocityStore } from "../engagement/reciprocity-journal";
import { NormalPostError, createNormalPostStore, normalKind } from "../content/normal-posts";
import { readNotices } from "../engagement/threads-notices";
import type { PersonaId } from "../config/personas";
import { formatTelegram, isSlackChannelId, sendPrivateText, type NotifyMessageId as ReviewMessageId, type NotifyTargetConfig as ReviewTargetConfig, type NotifyTransport as ReviewTelegramTransport, type TelegramKind } from "../integrations/notify";
import { formatActivityDigestSlackPayload } from "./report-slack-blocks";
import { ActivityLedgerError, TOPICS, coveredKeys, createLedgerStore, emptyLedger, holdUntil, sameRoute } from "./activity-report-state";
import type { BatchFailure, Ledger, LedgerBatch, ReportRoute, Topic } from "./activity-report-state";

import { ActivityReportError, accountKey, adDrafts, draftEvent, noticeEvents, journalEvents, groupByTopic, plannedPostsEvent } from "./activity-report-events";
import { readAutomaticCardPreviewGrants } from "../review/card-auto-preview";
import type { DraftView } from "./activity-report-events";
import { isRecord as record } from "../config/record";

export { ActivityReportError, accountKey };
export { TOPICS } from "./activity-report-state";
export type { Topic } from "./activity-report-state";

export type ReporterNamespace = "app" | "browser";
/** One trusted persona/account binding supplied by the deployer; identifiers are configuration, never inferred from journals. */
export interface ReporterAccount {
  readonly persona: PersonaId;
  readonly dataDir: string;
  readonly namespace: ReporterNamespace;
  readonly accountId: string;
  /** Optional owner handle; when set, a published permalink must belong to it or the post is labelled unconfirmed. */
  readonly username?: string;
}
export type TelegramReporterConfig = {
  readonly provider?: "telegram";
  readonly version: 1;
  readonly chatId: string;
  readonly topics: Readonly<Record<Topic, number>>;
  readonly ledgerPath: string;
  readonly accounts: readonly ReporterAccount[];
  readonly since?: number;
};
export type SlackReporterConfig = {
  readonly provider: "slack";
  readonly version: 1;
  readonly topics: Readonly<Partial<Record<Topic, string>>>;
  readonly ledgerPath: string;
  readonly accounts: readonly ReporterAccount[];
  readonly since?: number;
  readonly batchWindowMinutes?: number;
  readonly batchMaxEvents?: number;
  readonly collapseBundleSubEvents?: boolean;
};
export type ReporterConfig = TelegramReporterConfig | SlackReporterConfig;

/** Strict parse of the reporter's own config; unknown keys, relative paths or non-positive topic IDs are refused. */
export function parseReporterConfig(value: unknown): ReporterConfig {
  const bad = (): never => { throw new ActivityReportError("invalid_config"); };
  if (!record(value) || value["version"] !== 1 || typeof value["ledgerPath"] !== "string" || !isAbsolute(value["ledgerPath"]) ||
    !record(value["topics"]) || !Array.isArray(value["accounts"]) || value["accounts"].length === 0) return bad();
  const since = value["since"];
  if (since !== undefined && (typeof since !== "number" || !Number.isSafeInteger(since) || since < 0)) return bad();
  const slack = value["provider"] === "slack";
  const rawTopics = value["topics"] as Record<string, unknown>;
  const topicKeys = Object.keys(rawTopics);
  if (slack) {
    const allowed = ["version", "provider", "topics", "ledgerPath", "accounts", "since",
      "batchWindowMinutes", "batchMaxEvents", "collapseBundleSubEvents"];
    if (!Object.keys(value).every(key => allowed.includes(key)) || value["chatId"] !== undefined ||
      topicKeys.length === 0 || topicKeys.length > TOPICS.length || !topicKeys.every(k => TOPICS.includes(k as Topic))) return bad();
    const bw = value["batchWindowMinutes"];
    const bmax = value["batchMaxEvents"];
    const collapse = value["collapseBundleSubEvents"];
    if ((bw !== undefined && (typeof bw !== "number" || !Number.isSafeInteger(bw) || bw < 0 || bw > 1440)) ||
      (bmax !== undefined && (typeof bmax !== "number" || !Number.isSafeInteger(bmax) || bmax < 1 || bmax > 100)) ||
      (collapse !== undefined && typeof collapse !== "boolean")) return bad();
  } else {
    const allowed = ["version", "provider", "chatId", "topics", "ledgerPath", "accounts", "since"];
    if (topicKeys.length !== TOPICS.length || !Object.keys(value).every(key => allowed.includes(key)) ||
      (value["provider"] !== undefined && value["provider"] !== "telegram") ||
      typeof value["chatId"] !== "string" || !/^-?[1-9]\d{0,15}$/.test(value["chatId"])) return bad();
  }
  const seen = new Set<string>();
  const accounts = value["accounts"].map((raw: unknown): ReporterAccount => {
    if (!record(raw)) return bad();
    const { persona, dataDir, namespace, accountId, username } = raw;
    const allowed = ["persona", "dataDir", "namespace", "accountId", "username"];
    if (!Object.keys(raw).every(key => allowed.includes(key)) || (persona !== "eunji" && persona !== "jieun") ||
      typeof dataDir !== "string" || !isAbsolute(dataDir) || (namespace !== "app" && namespace !== "browser") ||
      typeof accountId !== "string" || !/^[1-9]\d{0,63}$/.test(accountId) ||
      (username !== undefined && (typeof username !== "string" || !/^[a-zA-Z0-9._]{1,30}$/.test(username)))) return bad();
    const key = accountKey({ persona, namespace, accountId });
    if (seen.has(key)) return bad();
    seen.add(key);
    return { persona, dataDir, namespace, accountId, ...(username === undefined ? {} : { username }) };
  });
  if (slack) {
    const topics = Object.fromEntries(topicKeys.map(topic => {
      const id = rawTopics[topic];
      return [topic, isSlackChannelId(id) ? id : bad()] as const;
    })) as Partial<Record<Topic, string>>;
    const bw = value["batchWindowMinutes"] as number | undefined;
    const bmax = value["batchMaxEvents"] as number | undefined;
    const collapse = value["collapseBundleSubEvents"] as boolean | undefined;
    return {
      provider: "slack",
      version: 1,
      topics,
      ledgerPath: value["ledgerPath"],
      accounts,
      ...(since === undefined ? {} : { since }),
      ...(bw === undefined ? {} : { batchWindowMinutes: bw }),
      ...(bmax === undefined ? {} : { batchMaxEvents: bmax }),
      ...(collapse === undefined ? {} : { collapseBundleSubEvents: collapse }),
    };
  }
  const topics = Object.fromEntries(TOPICS.map(topic => {
    const id = rawTopics[topic];
    return [topic, typeof id === "number" && Number.isSafeInteger(id) && id > 0 ? id : bad()] as const;
  })) as Record<Topic, number>;
  if (new Set(Object.values(topics)).size !== TOPICS.length) return bad();
  return { version: 1, chatId: value["chatId"] as string, topics, ledgerPath: value["ledgerPath"], accounts, ...(since === undefined ? {} : { since }) };
}
export const routeOf = (config: ReporterConfig): ReportRoute =>
  config.provider === "slack" ? { provider: "slack", topics: config.topics } : { chatId: config.chatId, topics: config.topics };

export type Fact = string | number | boolean | null;
/** An immutable observed record. `key` never changes for the same stored fact; `facts` is the machine-readable form of `text`. */
export interface ActivityEvent {
  readonly key: string;
  readonly topic: Topic;
  readonly account: string;
  /** Best honest instant: completion when stored, else the attempt/observation. Never a per-action time. */
  readonly at: number;
  readonly facts: Readonly<Record<string, Fact>>;
  readonly text: string;
  readonly commentPermalink?: string;
  readonly telegramKind?: TelegramKind;
  /** Sent alone with its own header and bullet details instead of inside a collected batch. */
  readonly notice?: { readonly action: string; readonly details: readonly (readonly [string, string])[] };
}

export interface SourceSummary {
  readonly account: string;
  readonly entries: number; readonly acknowledgements: number; readonly followReturns: number;
  readonly drafts: number; readonly ads: number; readonly otherPersonaDrafts: number;
}
export interface Collected { readonly events: readonly ActivityEvent[]; readonly sources: readonly SourceSummary[] }

/** Read-only collection through the existing journal and draft stores; any malformed source fails the whole pass closed.
 * With `now`, the day's planned-posts notice is derived from the credential-free grant projection (absent projection: no notice). */
export async function collectEvents(config: ReporterConfig, now?: number): Promise<Collected> {
  const byKey = new Map<string, ActivityEvent>(), sources: SourceSummary[] = [];
  try {
    for (const a of config.accounts) {
      const journal = await createReciprocityStore(a.dataDir, a.accountId, { accountNamespace: a.namespace }).read();
      const snapshot = await createNormalPostStore(a.dataDir, a.accountId).read();
      const ads = await adDrafts(a.dataDir);
      const notices = await readNotices(a.dataDir, a.accountId);
      const views: DraftView[] = [...snapshot.drafts.map((d: (typeof snapshot.drafts)[number]): DraftView => ({
        id: d.id, kind: normalKind(d), persona: d.persona, createdAt: d.createdAt, status: d.status, main: d.main, images: d.images.length,
        mainId: d.mainId, mainPermalink: d.mainPermalink, mainAttemptedAt: d.mainAttemptedAt, mainPublishedAt: d.mainPublishedAt,
        publishedAt: d.publishedAt, nativeSchedule: d.nativeSchedule, normalTheme: d.normalTheme })), ...ads];
      const own = views.filter(view => view.persona === undefined || view.persona === a.persona);
      const events = [...journalEvents(a, journal), ...own.flatMap(view => draftEvent(a, view, notices) ?? []), ...noticeEvents(a, notices)];
      const grants = now === undefined ? null : await readAutomaticCardPreviewGrants(a.dataDir, a.accountId);
      const planned = grants === null || now === undefined ? null : plannedPostsEvent(a, grants, now);
      if (planned !== null) events.push(planned);
      for (const event of events) {
        if (config.since !== undefined && event.at < config.since) continue;
        if (config.provider === "slack") {
          if (config.topics[event.topic] === undefined) continue;
          const factKind = event.facts["kind"];
          if (config.collapseBundleSubEvents === true && (factKind === "follow" || factKind === "like")) continue;
        }
        byKey.set(`${event.topic}\u0000${event.key}`, event);
      }
      sources.push({ account: accountKey(a), entries: journal.entries.length, acknowledgements: journal.acknowledgements?.length ?? 0,
        followReturns: journal.followReturns?.length ?? 0, drafts: snapshot.drafts.length, ads: ads.length, otherPersonaDrafts: views.length - own.length });
    }
  } catch (error) {
    if (error instanceof ActivityReportError) throw error;
    const detail = error instanceof ReciprocityStateError || error instanceof NormalPostError ? error.reason : error instanceof SyntaxError ? "json" : "io";
    throw new ActivityReportError("source_invalid", detail);
  }
  const events = [...byKey.values()].toSorted((x, y) => x.at - y.at || (x.key < y.key ? -1 : x.key > y.key ? 1 : 0));
  return { events, sources };
}

const TEXT_LIMIT = 3600, EVENT_LIMIT = 1200;
export interface NextBatch {
  readonly historical: boolean;
  readonly keys: readonly string[];
  readonly remaining: number;
  readonly text: string;
}
/** Oldest pending events of one class (historical backfill precedes newly observed records) that fit one message. */
function nextBatch(topic: Topic, pending: readonly ActivityEvent[], baseline: number): NextBatch | null {
  const first = pending[0];
  if (first === undefined) return null;
  const historical = first.at < baseline;
  if (first.notice !== undefined) {
    return { historical, keys: [first.key], remaining: pending.length - 1, text: formatTelegram({ kind: first.telegramKind ?? "게시",
      action: first.notice.action, at: first.at, html: true, summary: first.text, details: first.notice.details, id: first.key }) };
  }
  const same = pending.filter(event => event.notice === undefined && (event.at < baseline) === historical);
  const bounded = (event: ActivityEvent): string => [...event.text.trim()].slice(0, EVENT_LIMIT).join("");
  const render = (events: readonly ActivityEvent[]): string => formatTelegram({
    kind: first.telegramKind ?? (topic === "게시기록" ? "일상글" : "교류"),
    action: `${topic}을 모았어요`, at: first.at, html: true,
    summary: `${historical ? "지난 기록" : "새 기록"} ${events.length}건`,
    bodyHtml: events.map(bounded).join("\n\n"),
    ...(pending.length > events.length ? { next: `남은 ${pending.length - events.length}건은 다음 알림에 담아요.` } : {}),
    id: first.key,
  });
  const chosen: ActivityEvent[] = [];
  let text = "";
  for (const event of same) {
    const proposed = render([...chosen, event]);
    if (chosen.length > 0 && proposed.length > TEXT_LIMIT) break;
    chosen.push(event);
    text = proposed;
  }
  return { historical, keys: chosen.map(event => event.key), remaining: pending.length - chosen.length, text };
}

export type TopicOutcome = "idle" | "planned" | "deferred" | "sent" | "rejected" | "wait" | "uncertain" | "held" | "ledger_error";

const KST_CLOCK = new Intl.DateTimeFormat("en-US", {
  timeZone: "Asia/Seoul", hour: "2-digit", minute: "2-digit", hourCycle: "h23",
});
const kstClock = (ms: number): string => (Number.isFinite(ms) ? KST_CLOCK.format(new Date(ms)) : "--:--");

const COMPACT_ACTION_BADGE: Readonly<Record<string, string>> = {
  done: "✅", already: "☑️", uncertain: "❓", pending: "➖", requested: "📨 요청",
};
const escAttr = (value: string): string =>
  value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

function formatSlackEventLine(event: ActivityEvent): string {
  const lines = event.text.split("\n").map(line => line.trim()).filter(Boolean);
  const head = lines[0] ?? "";
  const clock = `<code>${kstClock(event.at)}</code>`;
  if (event.facts["kind"] === "bundle") {
    const badge = (field: string): string | null => {
      const value = event.facts[field];
      return typeof value === "string" && value in COMPACT_ACTION_BADGE ? COMPACT_ACTION_BADGE[value]! : null;
    };
    const parts: string[] = [];
    for (const [field, label] of [["follow", "팔"], ["like", "좋"], ["repost", "리"], ["comment", "댓"]] as const) {
      const symbol = badge(field);
      if (symbol !== null) parts.push(`${label}${symbol}`);
    }
    const actionFlags = parts.join(" · ");
    const extra = event.commentPermalink !== undefined ? ` · <a href="${escAttr(event.commentPermalink)}">내 댓글</a>` : "";
    return `• ${head}${actionFlags ? ` · ${actionFlags}` : ""}${extra} ${clock}`;
  }
  const rest = lines.slice(1)
    .filter(line => !line.startsWith("🕒"))
    .map(line => line.replace(/\s*·\s*🕒\s*.*$/, ""))
    .filter(Boolean);
  return `• ${[head, ...rest].join(" · ")} ${clock}`;
}

interface SlackChannelBatch {
  readonly channelId: string;
  readonly topics: readonly Topic[];
  readonly readyTopics: readonly Topic[];
  readonly deferredTopics: readonly Topic[];
  readonly historical: boolean;
  readonly chosenByTopic: ReadonlyMap<Topic, readonly ActivityEvent[]>;
  readonly text: string;
}

function slackChannelOrder(config: SlackReporterConfig): readonly { readonly channelId: string; readonly topics: readonly Topic[] }[] {
  const byChannel = new Map<string, Topic[]>();
  for (const topic of TOPICS) {
    const ch = config.topics[topic];
    if (ch === undefined) continue;
    const list = byChannel.get(ch) ?? [];
    list.push(topic);
    byChannel.set(ch, list);
  }
  return [...byChannel.entries()].map(([channelId, topics]) => ({ channelId, topics }));
}

function planSlackChannelBatch(
  channelId: string,
  channelTopics: readonly Topic[],
  grouped: Readonly<Record<Topic, ActivityEvent[]>>,
  ledger: Ledger | null,
  baseline: number,
  now: number,
  config: SlackReporterConfig,
): SlackChannelBatch | null {
  const pendingByTopic = new Map<Topic, readonly ActivityEvent[]>();
  for (const topic of channelTopics) {
    const covered = coveredKeys(ledger, topic);
    const pending = grouped[topic].filter(event => !covered.has(event.key));
    if (pending.length > 0) pendingByTopic.set(topic, pending);
  }
  if (pendingByTopic.size === 0) return null;

  const windowMs = (config.batchWindowMinutes ?? 0) * 60_000;
  const maxEvents = config.batchMaxEvents ?? 20;
  const engagementPending = channelTopics
    .filter(topic => topic !== "게시기록")
    .flatMap(topic => (pendingByTopic.get(topic) ?? []).filter(event => event.notice === undefined));
  let engagementReady = true;
  if (windowMs > 0 && engagementPending.length > 0) {
    const sentTimes = (ledger?.batches ?? [])
      .filter(batch => batch.state === "sent" && batch.topic !== "게시기록" && channelTopics.includes(batch.topic))
      .map(batch => batch.settledAt ?? batch.reservedAt);
    const lastSentAt = sentTimes.length > 0 ? Math.max(...sentTimes) : null;
    const oldestAt = Math.min(...engagementPending.map(event => event.at));
    const anchor = lastSentAt !== null ? lastSentAt : oldestAt;
    engagementReady = now - anchor >= windowMs || engagementPending.length >= maxEvents;
  }

  const readyTopics: Topic[] = [];
  const deferredTopics: Topic[] = [];
  for (const topic of channelTopics) {
    if (!pendingByTopic.has(topic)) continue;
    if (topic === "게시기록" || engagementReady) readyTopics.push(topic);
    else deferredTopics.push(topic);
  }

  for (const topic of readyTopics) {
    const first = pendingByTopic.get(topic)?.[0];
    if (first?.notice !== undefined) {
      const noticeText = formatTelegram({
        kind: first.telegramKind ?? "게시",
        action: first.notice.action,
        at: first.at,
        html: true,
        summary: first.text,
        details: first.notice.details,
        id: first.key,
      });
      return {
        channelId,
        topics: channelTopics,
        readyTopics: [topic],
        deferredTopics,
        historical: first.at < baseline,
        chosenByTopic: new Map([[topic, [first]]]),
        text: noticeText,
      };
    }
  }

  if (readyTopics.length === 0) {
    return {
      channelId,
      topics: channelTopics,
      readyTopics: [],
      deferredTopics,
      historical: false,
      chosenByTopic: new Map(),
      text: "",
    };
  }

  const allReady = readyTopics
    .flatMap(topic => (pendingByTopic.get(topic) ?? []).filter(event => event.notice === undefined))
    .toSorted((a, b) => a.at - b.at || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  const first = allReady[0]!;
  const historical = first.at < baseline;
  const sameClass = allReady.filter(event => (event.at < baseline) === historical);
  const totalReady = allReady.length;

  const renderMerged = (selected: readonly ActivityEvent[]): string => {
    const countsByTopic = readyTopics
      .map(topic => [topic, selected.filter(event => event.topic === topic)] as const)
      .filter(([, list]) => list.length > 0);
    const remaining = totalReady - selected.length;
    const summaryCounts = countsByTopic.map(([topic, list]) => `${topic} ${list.length}건`).join(" · ");
    const sections = countsByTopic.map(([topic, list]) =>
      `<b>${topic} (${list.length}건)</b>\n${list.map(formatSlackEventLine).join("\n")}`);
    return formatTelegram({
      kind: readyTopics.length === 1 ? (first.telegramKind ?? (readyTopics[0] === "게시기록" ? "게시" : "교류")) : "교류",
      action: readyTopics.length === 1 ? `${readyTopics[0]} 활동 요약` : "활동 요약을 모았어요",
      at: selected[selected.length - 1]!.at,
      html: true,
      summary: `${historical ? "지난 기록" : "새 기록"} · ${summaryCounts}`,
      bodyHtml: sections.join("\n\n"),
      ...(remaining > 0 ? { next: `남은 ${remaining}건은 다음 알림에 담아요.` } : {}),
      id: first.key,
    });
  };

  const chosen: ActivityEvent[] = [];
  let text = "";
  for (const event of sameClass) {
    const proposed = renderMerged([...chosen, event]);
    if (chosen.length > 0 && proposed.length > TEXT_LIMIT) break;
    chosen.push(event);
    text = proposed;
  }
  const chosenByTopic = new Map<Topic, readonly ActivityEvent[]>();
  for (const topic of readyTopics) {
    const list = chosen.filter(event => event.topic === topic);
    if (list.length > 0) chosenByTopic.set(topic, list);
  }
  return { channelId, topics: channelTopics, readyTopics, deferredTopics, historical, chosenByTopic, text };
}

export interface TopicReport {
  readonly topic: Topic;
  readonly events: number;
  readonly delivered: number;
  readonly pending: number;
  readonly historicalPending: number;
  readonly outcome: TopicOutcome;
  readonly next: { readonly historical: boolean; readonly events: number; readonly remaining: number; readonly keys: readonly string[]; readonly text: string } | null;
  readonly batch?: { readonly id: string; readonly historical: boolean; readonly events: number; readonly state: LedgerBatch["state"];
    readonly messageId?: ReviewMessageId; readonly retryAfter?: number; readonly failure?: BatchFailure };
}
export interface ReportResult {
  readonly status: "plan" | "executed" | "error";
  readonly reason?: string;
  readonly now: number;
  readonly sources: readonly SourceSummary[];
  readonly ledger: { readonly exists: boolean; readonly createdAt: number | null; readonly uncertainBatches: number; readonly waitingUntil: number | null };
  readonly topics: readonly TopicReport[];
  readonly counts: { readonly events: number; readonly delivered: number; readonly pending: number; readonly sentThisRun: number };
}
export interface ActivityReportPorts {
  readonly now: () => number;
  readonly batchId: () => string;
  readonly transport: ReviewTelegramTransport;
  /** Required for execute only. */
  readonly telegram?: { readonly token: string; readonly expectedBotUsername: string };
  readonly slack?: { readonly token: string; readonly expectedBotUser: string };
}

function topicView(topic: Topic, events: readonly ActivityEvent[], ledger: Ledger | null, baseline: number, outcome: TopicOutcome): TopicReport {
  const covered = coveredKeys(ledger, topic), pending = events.filter(event => !covered.has(event.key));
  const sent = new Set((ledger?.batches ?? []).filter(batch => batch.topic === topic && batch.state === "sent").flatMap(batch => batch.eventKeys));
  const next = nextBatch(topic, pending, baseline);
  return { topic, events: events.length, delivered: events.filter(event => sent.has(event.key)).length, pending: pending.length,
    historicalPending: pending.filter(event => event.at < baseline).length, outcome: pending.length === 0 ? "idle" : outcome,
    next: next === null ? null : { historical: next.historical, events: next.keys.length, remaining: next.remaining, keys: next.keys, text: next.text } };
}
function summarize(status: ReportResult["status"], now: number, collected: Collected, ledger: Ledger | null, topics: readonly TopicReport[], sent: number, reason?: string): ReportResult {
  return { status, ...(reason === undefined ? {} : { reason }), now, sources: collected.sources,
    ledger: { exists: ledger !== null, createdAt: ledger?.createdAt ?? null,
      uncertainBatches: ledger?.batches.filter(batch => batch.state === "uncertain").length ?? 0, waitingUntil: holdUntil(ledger, now) },
    topics, counts: { events: topics.reduce((n, t) => n + t.events, 0), delivered: topics.reduce((n, t) => n + t.delivered, 0),
      pending: topics.reduce((n, t) => n + t.pending, 0), sentThisRun: sent } };
}
const failureReason = (error: unknown): string =>
  error instanceof ActivityReportError ? (error.detail === undefined ? error.reason : `${error.reason}:${error.detail}`) :
  error instanceof ActivityLedgerError ? error.reason : "operation_failed";
/** Inspect only: reads sources and the ledger, never locks, writes or contacts Telegram/Slack. */
export async function planActivityReport(config: ReporterConfig, ports: Pick<ActivityReportPorts, "now">): Promise<ReportResult> {
  const now = ports.now();
  let collected: Collected = { events: [], sources: [] }, ledger: Ledger | null = null;
  try {
    collected = await collectEvents(config, now);
    ledger = await createLedgerStore(config.ledgerPath).read();
    if (ledger !== null && !sameRoute(ledger.route, routeOf(config))) throw new ActivityLedgerError("route_mismatch");
    const grouped = groupByTopic(collected.events), baseline = ledger?.createdAt ?? now;
    if (config.provider === "slack") {
      const outcomeByTopic = new Map<Topic, TopicOutcome>();
      for (const group of slackChannelOrder(config)) {
        const plan = planSlackChannelBatch(group.channelId, group.topics, grouped, ledger, baseline, now, config);
        if (plan === null) continue;
        for (const t of plan.readyTopics) outcomeByTopic.set(t, "planned");
        for (const t of plan.deferredTopics) outcomeByTopic.set(t, "deferred");
      }
      return summarize("plan", now, collected, ledger, TOPICS.map(topic =>
        topicView(topic, grouped[topic], ledger, baseline, outcomeByTopic.get(topic) ?? "idle")), 0);
    }
    return summarize("plan", now, collected, ledger, TOPICS.map(topic => topicView(topic, grouped[topic], ledger, baseline, "planned")), 0);
  } catch (error) {
    return summarize("error", now, collected, ledger, [], 0, failureReason(error));
  }
}

const SECOND = 1000;
/** Send at most one batch per topic (or per Slack channel digest). Each batch is reserved and synced before dispatch; a crash or uncertain result is never replayed. */
export async function executeActivityReport(config: ReporterConfig, ports: ActivityReportPorts): Promise<ReportResult> {
  const now = ports.now(), route = routeOf(config), reports: TopicReport[] = [];
  let collected: Collected = { events: [], sources: [] }, ledger: Ledger | null = null, sent = 0, failedWrite = false;
  const store = createLedgerStore(config.ledgerPath);
  if (config.provider === "slack" ? ports.slack === undefined : ports.telegram === undefined) {
    return summarize("error", now, collected, null, [], 0, config.provider === "slack" ? "slack_config" : "telegram_config");
  }
  let locked = false;
  try {
    collected = await collectEvents(config, now);
    if (!(await store.lock())) return summarize("error", now, collected, null, [], 0, "busy");
    locked = true;
    let current = (await store.read()) ?? emptyLedger(route, now);
    ledger = current;
    if (!sameRoute(current.route, route)) throw new ActivityLedgerError("route_mismatch");
    const persist = async (next: Ledger): Promise<void> => {
      try { await store.save(next); current = next; ledger = next; } catch (error) { failedWrite = true; throw error; }
    };
    if (current.batches.some(batch => batch.state === "sending")) { // a reservation without a settlement: unknown outcome, never resent
      await persist({ ...current, updatedAt: Math.max(now, current.updatedAt), batches: current.batches.map((batch): LedgerBatch =>
        batch.state === "sending" ? { ...batch, state: "uncertain", settledAt: Math.max(now, batch.reservedAt), failure: { phase: "ledger", kind: "interrupted" } } : batch) });
    }
    const grouped = groupByTopic(collected.events);
    let holdFrom = holdUntil(current, now);
    if (config.provider === "slack") {
      const topicReports = new Map<Topic, TopicReport>();
      for (const group of slackChannelOrder(config)) {
        const baseline = current.createdAt;
        if (holdFrom !== null) {
          for (const topic of group.topics) topicReports.set(topic, topicView(topic, grouped[topic], current, baseline, "held"));
          continue;
        }
        const plan = planSlackChannelBatch(group.channelId, group.topics, grouped, current, baseline, now, config);
        if (plan === null) {
          for (const topic of group.topics) topicReports.set(topic, topicView(topic, grouped[topic], current, baseline, "idle"));
          continue;
        }
        for (const topic of plan.deferredTopics) {
          topicReports.set(topic, topicView(topic, grouped[topic], current, baseline, "deferred"));
        }
        if (plan.chosenByTopic.size === 0) {
          for (const topic of group.topics) {
            if (!topicReports.has(topic)) topicReports.set(topic, topicView(topic, grouped[topic], current, baseline, "idle"));
          }
          continue;
        }
        const includedTopics = [...plan.chosenByTopic.keys()];
        const baseId = ports.batchId();
        const failedToDrop: LedgerBatch[] = [];
        const reservedList: LedgerBatch[] = [];
        for (const topic of includedTopics) {
          const failed = current.batches.filter(item => item.topic === topic && (item.state === "rejected" || item.state === "waiting"));
          failedToDrop.push(...failed);
          const superseded = failed.reduce((n, item) => n + 1 + (item.supersededFailures ?? 0), 0);
          const keys = plan.chosenByTopic.get(topic)!.map(event => event.key);
          const id = includedTopics.length === 1 ? baseId : `${baseId}:${topic}`;
          reservedList.push({
            id, topic, historical: plan.historical, eventKeys: keys, state: "sending", reservedAt: now,
            ...(superseded === 0 ? {} : { supersededFailures: superseded }),
          });
        }
        const reservedIds = new Set(reservedList.map(item => item.id));
        await persist({
          ...current,
          updatedAt: Math.max(now, current.updatedAt),
          batches: [...current.batches.filter(item => !failedToDrop.includes(item)), ...reservedList],
        });
        const target: ReviewTargetConfig = {
          provider: "slack", ...ports.slack!, channelId: group.channelId, chatId: group.channelId, threadId: null,
        };
        const result = await sendPrivateText(target, {
          id: baseId, text: plan.text, html: true, slackPayload: formatActivityDigestSlackPayload(plan.text, true),
        }, ports.transport);
        const settledAt = Math.max(ports.now(), now);
        const settledMap = new Map<string, LedgerBatch>();
        for (const reserved of reservedList) {
          let settled: LedgerBatch;
          if (result.kind === "sent") {
            settled = { ...reserved, state: "sent", settledAt, messageId: result.messageId };
            sent += reserved.eventKeys.length;
          } else if (result.kind === "wait") {
            settled = {
              ...reserved, state: "waiting", settledAt, retryAfter: settledAt + result.retryAfterSeconds * SECOND,
              failure: { phase: result.phase, kind: "wait", reason: `retry_after_${result.retryAfterSeconds}` },
            };
          } else if (result.kind === "rejected" || result.phase === "verify") {
            settled = { ...reserved, state: "rejected", settledAt, failure: { phase: result.phase, kind: result.kind, reason: result.reason } };
          } else {
            settled = { ...reserved, state: "uncertain", settledAt, failure: { phase: result.phase, kind: "uncertain", reason: result.reason } };
          }
          settledMap.set(reserved.id, settled);
        }
        await persist({
          ...current,
          updatedAt: Math.max(settledAt, current.updatedAt),
          batches: current.batches.map(item => (reservedIds.has(item.id) ? settledMap.get(item.id)! : item)),
        });
        for (const reserved of reservedList) {
          const settled = settledMap.get(reserved.id)!;
          const batchOutcome: TopicOutcome = settled.state === "sent" ? "sent" : settled.state === "waiting" ? "wait" : settled.state === "rejected" ? "rejected" : "uncertain";
          const view = topicView(reserved.topic, grouped[reserved.topic], current, baseline, batchOutcome);
          topicReports.set(reserved.topic, {
            ...view, outcome: batchOutcome,
            batch: {
              id: reserved.id, historical: reserved.historical, events: reserved.eventKeys.length, state: settled.state,
              ...(settled.messageId === undefined ? {} : { messageId: settled.messageId }),
              ...(settled.retryAfter === undefined ? {} : { retryAfter: settled.retryAfter }),
              ...(settled.failure === undefined ? {} : { failure: settled.failure }),
            },
          });
        }
        for (const topic of group.topics) {
          if (!topicReports.has(topic)) topicReports.set(topic, topicView(topic, grouped[topic], current, baseline, "idle"));
        }
        if (result.kind === "wait") holdFrom = settledAt + result.retryAfterSeconds * SECOND;
      }
      for (const topic of TOPICS) {
        reports.push(topicReports.get(topic) ?? topicView(topic, grouped[topic], current, current.createdAt, "idle"));
      }
      return summarize("executed", now, collected, current, reports, sent);
    }

    for (const topic of TOPICS) {
      const events = grouped[topic], baseline = current.createdAt;
      if (holdFrom !== null) { reports.push(topicView(topic, events, current, baseline, "held")); continue; }
      const pending = events.filter(event => !coveredKeys(current, topic).has(event.key));
      const batch = nextBatch(topic, pending, baseline);
      if (batch === null) { reports.push(topicView(topic, events, current, baseline, "idle")); continue; }
      const failed = current.batches.filter(item => item.topic === topic && (item.state === "rejected" || item.state === "waiting"));
      const id = ports.batchId(), superseded = failed.reduce((n, item) => n + 1 + (item.supersededFailures ?? 0), 0);
      const reserved: LedgerBatch = { id, topic, historical: batch.historical, eventKeys: batch.keys, state: "sending", reservedAt: now,
        ...(superseded === 0 ? {} : { supersededFailures: superseded }) };
      await persist({ ...current, updatedAt: Math.max(now, current.updatedAt), batches: [...current.batches.filter(item => !failed.includes(item)), reserved] });
      const target: ReviewTargetConfig = { ...ports.telegram!, chatId: config.chatId, threadId: config.topics[topic] };
      const result = await sendPrivateText(target, { id, text: batch.text, html: true }, ports.transport);
      const settledAt = Math.max(ports.now(), now);
      let settled: LedgerBatch, outcome: TopicOutcome;
      if (result.kind === "sent") { settled = { ...reserved, state: "sent", settledAt, messageId: result.messageId }; outcome = "sent"; }
      else if (result.kind === "wait") {
        settled = { ...reserved, state: "waiting", settledAt, retryAfter: settledAt + result.retryAfterSeconds * SECOND, failure: { phase: result.phase, kind: "wait", reason: `retry_after_${result.retryAfterSeconds}` } };
        outcome = "wait";
      } else if (result.kind === "rejected" || result.phase === "verify") { // verify-phase failures transmitted no content
        settled = { ...reserved, state: "rejected", settledAt, failure: { phase: result.phase, kind: result.kind, reason: result.reason } };
        outcome = "rejected";
      } else { settled = { ...reserved, state: "uncertain", settledAt, failure: { phase: result.phase, kind: "uncertain", reason: result.reason } }; outcome = "uncertain"; }
      await persist({ ...current, updatedAt: Math.max(settledAt, current.updatedAt), batches: current.batches.map(item => (item.id === id ? settled : item)) });
      if (settled.state === "sent") sent += batch.keys.length;
      const view = topicView(topic, events, current, baseline, outcome);
      reports.push({ ...view, outcome, batch: { id, historical: batch.historical, events: batch.keys.length, state: settled.state,
        ...(settled.messageId === undefined ? {} : { messageId: settled.messageId }), ...(settled.retryAfter === undefined ? {} : { retryAfter: settled.retryAfter }),
        ...(settled.failure === undefined ? {} : { failure: settled.failure }) } });
      if (settled.state === "waiting") holdFrom = settled.retryAfter ?? null;
    }
    return summarize("executed", now, collected, current, reports, sent);
  } catch (error) {
    return summarize("error", now, collected, ledger, reports, sent, failureReason(error));
  } finally {
    // A failed durable write keeps ownership: an operator must inspect the ledger before anything else is sent.
    if (locked && !failedWrite) await store.unlock();
  }
}
