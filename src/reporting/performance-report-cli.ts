// Daily performance report CLI. `status`, `plan`, and `snapshot` read only; `execute` is the single command that may send.
import { parseArgs } from "node:util";
import { executePerformanceReport, parsePerformanceConfig, PerformanceReportError, planPerformanceReport, planPerformanceSnapshot } from "./performance-report";
import type { PerformanceConfig, PerformancePorts, PerformanceResult } from "./performance-report";
import { readEnv } from "../config/env";
import { defaultNotifyTransport as defaultReviewTelegramTransport, SLACK_BOT_TOKEN, type NotifyTransport as ReviewTelegramTransport } from "../integrations/notify";

export interface PerformanceCliPorts {
  readonly ambient: Readonly<Record<string, string | undefined>>;
  readonly readConfig: (path: string) => Promise<unknown>;
  /** Separately mounted bot credentials (token + bot username); never the owner-review chat or thread. */
  readonly telegramEnvironment: (path: string) => Promise<Record<string, string>>;
  readonly transport: ReviewTelegramTransport;
  readonly now: () => number;
}
export type PerformanceCliValue = PerformanceResult | { readonly status: "error"; readonly reason: string };
export interface PerformanceCliResult { readonly code: 0 | 1; readonly value: PerformanceCliValue }

const defaults: PerformanceCliPorts = {
  ambient: process.env,
  readConfig: async path => Bun.file(path).json(),
  telegramEnvironment: path => readEnv(path),
  transport: defaultReviewTelegramTransport,
  now: () => Date.now(),
};
const error = (reason: string): PerformanceCliResult => ({ code: 1, value: { status: "error", reason } });

export async function runPerformanceReport(args: readonly string[], ports: PerformanceCliPorts = defaults): Promise<PerformanceCliResult> {
  let command: string | undefined, configPath: string | undefined;
  try {
    const parsed = parseArgs({ args: [...args], strict: true, allowPositionals: true, options: { config: { type: "string" } } });
    if (parsed.positionals.length !== 1) return error("invalid_arguments");
    command = parsed.positionals[0];
    configPath = parsed.values.config ?? ports.ambient["SNS_PERFORMANCE_REPORT_CONFIG"];
  } catch { // no-excuse-ok: catch (argument errors are reported as one category)
    return error("invalid_arguments");
  }
  if (command !== "status" && command !== "plan" && command !== "snapshot" && command !== "execute") return error("invalid_arguments");
  let config: PerformanceConfig;
  try {
    if (!configPath) return error("invalid_config");
    config = parsePerformanceConfig(await ports.readConfig(configPath));
  } catch (cause) { // no-excuse-ok: catch (config contents are never echoed)
    return error(cause instanceof PerformanceReportError ? cause.reason : "invalid_config");
  }
  if (command === "snapshot") {
    const result = await planPerformanceSnapshot(config, ports.now());
    return { code: result.status === "error" ? 1 : 0, value: result };
  }
  if (command === "status" || command === "plan") {
    const result = await planPerformanceReport(config, ports.now());
    // status shows facts only; plan additionally exposes the exact message text.
    const value = command === "plan" || result.report === undefined ? result : { ...result, report: { ...result.report, text: "" } };
    return { code: result.status === "error" ? 1 : 0, value };
  }
  if (config.provider === "slack") {
    let slack: PerformancePorts["slack"];
    try {
      const credentialPath = ports.ambient["SNS_ACTIVITY_SLACK_PATH"] || ports.ambient["SNS_ACTIVITY_TELEGRAM_PATH"] || "/run/secrets/activity-telegram/config";
      const file = await ports.telegramEnvironment(credentialPath);
      const token = file["SNS_SLACK_BOT_TOKEN"], expectedBotUser = file["SNS_SLACK_BOT_USER"];
      if (!token || !SLACK_BOT_TOKEN.test(token) || !expectedBotUser || !expectedBotUser.trim()) return error("slack_config");
      slack = { token, expectedBotUser: expectedBotUser.trim() };
    } catch { // no-excuse-ok: catch
      return error("slack_config");
    }
    const result = await executePerformanceReport(config, { now: ports.now, transport: ports.transport, slack });
    return { code: result.status === "sent" || result.status === "no_action" ? 0 : 1, value: result };
  }
  let telegram: PerformancePorts["telegram"];
  try {
    const credentialPath = ports.ambient["SNS_ACTIVITY_TELEGRAM_PATH"] || "/run/secrets/activity-telegram/config"; // never the review-bot Secret
    const file = await ports.telegramEnvironment(credentialPath);
    const token = file["SNS_TELEGRAM_BOT_TOKEN"], expectedBotUsername = file["SNS_TELEGRAM_BOT_USERNAME"];
    if (!token || !expectedBotUsername) return error("telegram_config");
    telegram = { token, expectedBotUsername };
  } catch { // no-excuse-ok: catch (credential-file errors can echo paths)
    return error("telegram_config");
  }
  const result = await executePerformanceReport(config, { now: ports.now, transport: ports.transport, telegram });
  return { code: result.status === "sent" || result.status === "no_action" ? 0 : 1, value: result };
}
export async function runPerformanceReportCli(args: readonly string[] = Bun.argv.slice(2)): Promise<number> {
  const result = await runPerformanceReport(args);
  console.log(JSON.stringify(result.value));
  return result.code;
}
if (import.meta.main) process.exitCode = await runPerformanceReportCli();
