// Log-only activity reporter CLI. `status` and `plan` read only; `execute` (alias `run`) is the single command that may send.
import { parseArgs } from "node:util";
import { ActivityReportError, executeActivityReport, parseReporterConfig, planActivityReport } from "./activity-report";
import type { ActivityReportPorts, ReportResult, ReporterConfig } from "./activity-report";
import { readEnv } from "../config/env";
import { defaultNotifyTransport as defaultReviewTelegramTransport, SLACK_BOT_TOKEN, type NotifyTransport as ReviewTelegramTransport } from "../integrations/notify";

export interface ActivityReportCliPorts {
  readonly ambient: Readonly<Record<string, string | undefined>>;
  readonly readConfig: (path: string) => Promise<unknown>;
  /** Separately mounted bot credentials (token + bot username); never the owner-review chat or thread. */
  readonly telegramEnvironment: (path: string) => Promise<Record<string, string>>;
  readonly transport: ReviewTelegramTransport;
  readonly now: () => number;
  readonly batchId: () => string;
}
export type ActivityCliValue = ReportResult | { readonly status: "error"; readonly reason: string };
export interface ActivityCliResult { readonly code: 0 | 1; readonly value: ActivityCliValue }

const defaults: ActivityReportCliPorts = {
  ambient: process.env,
  readConfig: async path => Bun.file(path).json(),
  telegramEnvironment: path => readEnv(path),
  transport: defaultReviewTelegramTransport,
  now: () => Date.now(),
  batchId: () => `activity-${crypto.randomUUID()}`,
};
const error = (reason: string): ActivityCliResult => ({ code: 1, value: { status: "error", reason } });

/** Sources are never mutated; only `execute` can send, and a clean exit means only that this invocation had no failed topic. */
export async function runActivityReport(args: readonly string[], ports: ActivityReportCliPorts = defaults): Promise<ActivityCliResult> {
  let command: string | undefined, configPath: string | undefined;
  try {
    const parsed = parseArgs({ args: [...args], strict: true, allowPositionals: true, options: { config: { type: "string" } } });
    if (parsed.positionals.length !== 1) return error("invalid_arguments");
    command = parsed.positionals[0];
    configPath = parsed.values.config ?? ports.ambient["SNS_ACTIVITY_REPORT_CONFIG"];
  } catch { // no-excuse-ok: catch (argument errors are reported as one category)
    return error("invalid_arguments");
  }
  if (command !== "status" && command !== "plan" && command !== "execute" && command !== "run") return error("invalid_arguments");
  let config: ReporterConfig;
  try {
    if (!configPath) return error("invalid_config");
    config = parseReporterConfig(await ports.readConfig(configPath));
  } catch (cause) { // no-excuse-ok: catch (config contents are never echoed)
    return error(cause instanceof ActivityReportError ? cause.reason : "invalid_config");
  }
  if (command === "status" || command === "plan") {
    const result = await planActivityReport(config, ports);
    // status is counts only; plan additionally exposes the next batch's event keys and exact message text for inspection.
    const value: ActivityCliValue = command === "plan" ? result : { ...result, topics: result.topics.map(topic => ({ ...topic, next: topic.next === null ? null : { ...topic.next, keys: [], text: "" } })) };
    return { code: result.status === "error" ? 1 : 0, value };
  }
  if (config.provider === "slack") {
    let slack: ActivityReportPorts["slack"];
    try {
      const credentialPath = ports.ambient["SNS_ACTIVITY_SLACK_PATH"] || ports.ambient["SNS_ACTIVITY_TELEGRAM_PATH"] || "/run/secrets/activity-telegram/config";
      const file = await ports.telegramEnvironment(credentialPath);
      const token = file["SNS_SLACK_BOT_TOKEN"], expectedBotUser = file["SNS_SLACK_BOT_USER"];
      if (!token || !SLACK_BOT_TOKEN.test(token) || !expectedBotUser || !expectedBotUser.trim()) return error("slack_config");
      slack = { token, expectedBotUser: expectedBotUser.trim() };
    } catch { // no-excuse-ok: catch
      return error("slack_config");
    }
    const result = await executeActivityReport(config, { now: ports.now, batchId: ports.batchId, transport: ports.transport, slack });
    const clean = result.status === "executed" &&
      result.topics.every(topic => topic.outcome === "idle" || topic.outcome === "sent" || topic.outcome === "deferred");
    return { code: clean ? 0 : 1, value: result };
  }
  let telegram: ActivityReportPorts["telegram"];
  try {
    const credentialPath = ports.ambient["SNS_ACTIVITY_TELEGRAM_PATH"] || "/run/secrets/activity-telegram/config"; // never the review-bot Secret
    const file = await ports.telegramEnvironment(credentialPath);
    const token = file["SNS_TELEGRAM_BOT_TOKEN"], expectedBotUsername = file["SNS_TELEGRAM_BOT_USERNAME"];
    if (!token || !expectedBotUsername) return error("telegram_config");
    telegram = { token, expectedBotUsername };
  } catch { // no-excuse-ok: catch (credential-file errors can echo paths)
    return error("telegram_config");
  }
  const result = await executeActivityReport(config, { now: ports.now, batchId: ports.batchId, transport: ports.transport, telegram });
  const clean = result.status === "executed" && result.topics.every(topic => topic.outcome === "idle" || topic.outcome === "sent");
  return { code: clean ? 0 : 1, value: result };
}
export async function runActivityReportCli(args: readonly string[] = Bun.argv.slice(2)): Promise<number> {
  const result = await runActivityReport(args);
  console.log(JSON.stringify(result.value));
  return result.code;
}
if (import.meta.main) process.exitCode = await runActivityReportCli();
