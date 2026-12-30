import { parseArgs } from "node:util";
import { readEnv } from "../config/env";
import { defaultNotifyTransport as defaultReviewTelegramTransport, SLACK_BOT_TOKEN, type NotifyTransport as ReviewTelegramTransport } from "../integrations/notify";
import { checkHealth, executeHealth, parseHealthConfig } from "./health";
import type { HealthResult } from "./health";
import { githubClient, syncErrorIssues } from "./error-issues";
import type { GithubPort } from "./error-issues";
import { parseDefectCooldownMs, syncT3DefectWebhook, validateT3DefectWebhookUrl } from "./t3-defect-webhook";

export interface HealthCliPorts {
  readonly ambient: Readonly<Record<string, string | undefined>>;
  readonly readConfig: (path: string) => Promise<unknown>;
  readonly readCredentials: (path: string) => Promise<Record<string, string>>;
  readonly transport: ReviewTelegramTransport;
  readonly now: () => number;
  readonly github?: (token: string, signal: AbortSignal) => GithubPort;
  readonly defectWebhookFetch?: typeof fetch;
}
const defaults: HealthCliPorts = { ambient: process.env, readConfig: path => Bun.file(path).json(),
  readCredentials: readEnv, transport: defaultReviewTelegramTransport, now: Date.now };
export async function runHealth(args: readonly string[], ports: HealthCliPorts = defaults): Promise<{ readonly code: 0 | 1; readonly value: HealthResult }> {
  const fail = (reason: string) => ({ code: 1 as const, value: { status: "error" as const, at: ports.now(), findings: [], reason } });
  let command: string | undefined, path: string | undefined;
  try {
    const parsed = parseArgs({ args: [...args], strict: true, allowPositionals: true, options: { config: { type: "string" } } });
    if (parsed.positionals.length !== 1) return fail("invalid_arguments");
    command = parsed.positionals[0];
    path = parsed.values.config ?? ports.ambient["SNS_HEALTH_CONFIG"];
  } catch { return fail("invalid_arguments"); }
  if (command !== "check" && command !== "execute") return fail("invalid_arguments");
  if (!path) return { code: 0, value: { status: "no_action", at: ports.now(), findings: [], reason: "health_config_not_configured" } };
  let raw: unknown;
  try { raw = await ports.readConfig(path); }
  catch (error) {
    // The deployed container points at the operator's config path before the file exists: stay silent until it does.
    if (error instanceof Error && "code" in error && error.code === "ENOENT")
      return { code: 0, value: { status: "no_action", at: ports.now(), findings: [], reason: "health_config_not_configured" } };
    return fail("health_io_or_config");
  }
  try {
    const config = parseHealthConfig(raw);
    if (command === "check") {
      const value = await checkHealth(config, ports.now());
      return { code: value.status === "healthy" ? 0 : 1, value };
    }
    let checked = await checkHealth(config, ports.now());
    // The grant comes only from the protected credential file. Telegram settings or failure cannot disable issue sync.
    // The sync state is always part of the result, so a disabled or unconfigured sync is visible beside the findings.
    const issueEnvPath = ports.ambient["SNS_ERROR_ISSUES_ENV_PATH"];
    let issues: HealthResult["issues"] = issueEnvPath ? "disabled" : "unconfigured";
    if (issueEnvPath && ports.ambient["SNS_ERROR_ISSUES_ENABLED"] !== "false") {
      try {
        const issueEnv = await ports.readCredentials(issueEnvPath);
        if (issueEnv["SNS_ERROR_ISSUES_ENABLED"] === "true") {
          const signal = AbortSignal.timeout(70_000);
          const github = ports.github?.(issueEnv["SNS_ERROR_ISSUES_TOKEN"] ?? "", signal) ??
            githubClient(issueEnv["SNS_ERROR_ISSUES_TOKEN"] ?? "", fetch, signal);
          issues = await syncErrorIssues(checked, `${config.ledgerPath}.issues.json`, github);
        }
      } catch { issues = "error"; }
    }
    checked = { ...checked, issues };
    // Signed T3 Code defect webhook: grant comes only from the protected env file (ambient may only restrict).
    // Fail-open on transport/config errors so Slack/Telegram watchdog alerts are never blocked.
    const defectEnvPath = ports.ambient["SNS_T3_DEFECT_WEBHOOK_ENV_PATH"];
    let defectWebhook: HealthResult["defectWebhook"] = defectEnvPath ? "disabled" : "unconfigured";
    if (defectEnvPath && ports.ambient["SNS_T3_DEFECT_WEBHOOK_ENABLED"] !== "false") {
      let defectEnv: Record<string, string> | null = null;
      try {
        defectEnv = await ports.readCredentials(defectEnvPath);
      } catch (error) {
        if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) defectWebhook = "error";
      }
      if (defectEnv !== null && defectEnv["SNS_T3_DEFECT_WEBHOOK_ENABLED"] === "true") {
        try {
          const validUrl = validateT3DefectWebhookUrl(defectEnv["SNS_T3_DEFECT_WEBHOOK_URL"] ?? "");
          const hmacSecret = (defectEnv["SNS_T3_DEFECT_WEBHOOK_SECRET"] ?? "").trim();
          const r2StatusPath = ports.ambient["SNS_CF_R2_STATUS_PATH"];
          const proxyStatusPath = ports.ambient["SNS_CF_PROXY_STATUS_PATH"];
          defectWebhook = await syncT3DefectWebhook({
            result: checked,
            ledgerPath: `${config.ledgerPath}.t3-defect.json`,
            webhookUrl: validUrl,
            hmacSecret,
            cooldownMs: parseDefectCooldownMs(defectEnv["SNS_T3_DEFECT_WEBHOOK_COOLDOWN_MS"]),
            ...(r2StatusPath || proxyStatusPath
              ? { infraPaths: { ...(r2StatusPath ? { r2StatusPath } : {}), ...(proxyStatusPath ? { proxyStatusPath } : {}) } }
              : {}),
            ...(ports.defectWebhookFetch ? { fetch: ports.defectWebhookFetch } : {}),
          });
        } catch {
          defectWebhook = "error";
        }
      }
    }
    checked = { ...checked, defectWebhook };
    if (config.provider === "slack") {
      if (config.channelId === undefined)
        return { code: 0, value: { ...checked, status: "no_action", reason: "alert_topic_not_configured" } };
      const file = await ports.readCredentials(ports.ambient["SNS_HEALTH_SLACK_PATH"] || ports.ambient["SNS_HEALTH_TELEGRAM_PATH"] || "/run/secrets/activity-telegram/config");
      const token = file["SNS_SLACK_BOT_TOKEN"], expectedBotUser = file["SNS_SLACK_BOT_USER"];
      if (!token || !SLACK_BOT_TOKEN.test(token) || !expectedBotUser || !expectedBotUser.trim()) return fail("slack_config");
      const value = await executeHealth(config, { now: ports.now, transport: ports.transport, slack: { token, expectedBotUser: expectedBotUser.trim() } }, checked);
      return { code: value.status === "sent" || value.status === "no_action" ? 0 : 1, value };
    }
    if (config.chatId === undefined || config.topicId === undefined)
      return { code: 0, value: { ...checked, status: "no_action", reason: "alert_topic_not_configured" } };
    const file = await ports.readCredentials(ports.ambient["SNS_HEALTH_TELEGRAM_PATH"] || "/run/secrets/activity-telegram/config");
    const token = file["SNS_TELEGRAM_BOT_TOKEN"], expectedBotUsername = file["SNS_TELEGRAM_BOT_USERNAME"];
    if (!token || !expectedBotUsername) return fail("telegram_config");
    const value = await executeHealth(config, { now: ports.now, transport: ports.transport, telegram: { token, expectedBotUsername } }, checked);
    return { code: value.status === "sent" || value.status === "no_action" ? 0 : 1, value };
  } catch { return fail("health_io_or_config"); }
}
if (import.meta.main) {
  const result = await runHealth(Bun.argv.slice(2));
  console.log(JSON.stringify(result.value));
  process.exitCode = result.code;
}
