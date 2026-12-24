// One dedicated review-bot poller handles owner callbacks and explicit /persona inputs with one durable offset.
// `apply` remains a callback-only operator relay; stdin persona declarations use the separate owner-cli route.
import { parseArgs } from "node:util";
import { readEnv } from "../config/env";
import { REVIEW_RUNTIME_PATHS } from "../config/runtime-paths";
import { resolveReviewRuntime, storeOf } from "./publish-runtime";
import type { ResolvedRuntime } from "./publish-runtime";
import { recordButtonDecision, recordNormalizedButtonDecision } from "./review-buttons";
import type { ButtonDecision } from "./review-buttons";
import {
  ButtonCliError, createOutcomeRecorder, errorReasonOf, lockStore, routeMatches,
  type ButtonCliPorts, type ButtonCliResult,
} from "./review-buttons-common";
import { notifySlack, watchSlackButtons } from "./review-buttons-slack";
import { guardedPoll, notifyTelegram, watchTelegramButtons } from "./review-buttons-telegram";
import { dedicated, load, ReviewCliError, reviewTargetConfig, telegramConfig } from "./review-target-config";
import { defaultReviewTelegramTransport } from "./review-telegram";
import type { ReviewTargetConfig } from "./review-telegram";
import { isSlackConfig } from "./slack";
import { isSlackChannelId } from "./slack-format";
import { parseSlackButtonAction } from "./slack-socket";
export { dedicated } from "./review-target-config";
export type { ButtonCliPorts, ButtonCliResult, ButtonCliValue, TelegramCause, TelegramUnavailable } from "./review-buttons-common";

const defaults: ButtonCliPorts = {
  publishTransport: process.env["SNS_THREADS_TRANSPORT"] === "web-api" ? "web-api" : "browser",
  environment: readEnv, processEnv: process.env, paths: REVIEW_RUNTIME_PATHS,
  telegramEnvironment: () => readEnv(process.env["SNS_REVIEW_SLACK_PATH"] || process.env["SNS_REVIEW_TELEGRAM_PATH"] || "/run/secrets/review-telegram/config"),
  transport: defaultReviewTelegramTransport, now: Date.now,
  offsetPath: process.env["SNS_REVIEW_BUTTONS_STATE"] || "/state/review-buttons-offset.json", stdin: () => Bun.stdin.text(),
  pollWindowMs: 40_000,
};

async function apply(ports: ButtonCliPorts, runtime: ResolvedRuntime, target: ReviewTargetConfig | null, update: unknown): Promise<ButtonCliResult> {
  const store = storeOf(runtime);
  const slackAction = parseSlackButtonAction(update);
  if (slackAction !== null) {
    if (!(await lockStore(store, ports))) return { code: 1, value: { status: "busy" } };
    let decision: ButtonDecision;
    try { decision = await recordNormalizedButtonDecision(slackAction.press, { persona: runtime.persona, runtime: runtime.review, store, now: ports.now }); }
    finally { await store.unlock(); }
    const slackTarget = target !== null && isSlackConfig(target) ? target : null;
    const reported = await notifySlack(decision, slackTarget, slackAction.press.fromId, slackAction.originalText, slackAction.originalBlocks, ports.transport);
    return { code: decision.status === "refused" ? 1 : 0, value: { status: "applied", decision: reported } };
  }
  if (!(await lockStore(store, ports))) return { code: 1, value: { status: "busy" } };
  let decision: ButtonDecision;
  try { decision = await recordButtonDecision(update, { persona: runtime.persona, runtime: runtime.review, store, now: ports.now }); }
  finally { await store.unlock(); }
  const telegramTarget = target !== null && !isSlackConfig(target) ? target : null;
  const reported = await notifyTelegram(decision, telegramTarget, ports.transport);
  return { code: decision.status === "refused" ? 1 : 0, value: { status: "applied", decision: reported } };
}

function parseRelayed(text: string): unknown {
  if (text.length > 65_536) throw new ButtonCliError("invalid_update");
  try { return JSON.parse(text); } catch (error) { if (error instanceof SyntaxError) throw new ButtonCliError("invalid_update"); throw error; }
}

async function watch(ports: ButtonCliPorts, runtime: ResolvedRuntime, file: Readonly<Record<string, string>>): Promise<ButtonCliResult> {
  const outcomes = createOutcomeRecorder(ports);
  const slackMode = file["SNS_SLACK_BOT_TOKEN"] !== undefined || isSlackChannelId(runtime.review.chatId);
  return slackMode
    ? watchSlackButtons(ports, runtime, file, outcomes)
    : watchTelegramButtons(ports, runtime, file, outcomes);
}

export async function runReviewButtons(args: readonly string[], ports: ButtonCliPorts = defaults): Promise<ButtonCliResult> {
  try {
    const { positionals } = parseArgs({ args: [...args], strict: true, allowPositionals: true, options: {} });
    const command = positionals[0];
    if (positionals.length !== 1 || (command !== "poll" && command !== "apply" && command !== "watch")) throw new ButtonCliError("invalid_arguments");
    if (command === "watch") {
      const file = await load(ports.telegramEnvironment, "telegram_config");
      const runtime = await resolveReviewRuntime(ports);
      return await watch(ports, runtime, file);
    }
    if (command === "poll") {
      // The dedicated-bot gate precedes the runtime binding, the store and every network call.
      const file = await load(ports.telegramEnvironment, "telegram_config");
      if (!dedicated(file, ports.processEnv)) return { code: 0, value: { status: "paused", reason: "review_bot_not_dedicated" } };
      const telegram = telegramConfig(file), runtime = await resolveReviewRuntime(ports);
      if (!routeMatches(telegram, runtime)) throw new ButtonCliError("route_mismatch");
      return await guardedPoll(ports, runtime, telegram);
    }
    const update = parseRelayed(await ports.stdin()), runtime = await resolveReviewRuntime(ports);
    let target: ReviewTargetConfig | null = null;
    try {
      const file = await load(ports.telegramEnvironment, "telegram_config");
      const candidate = reviewTargetConfig(file, runtime.env, false);
      if (isSlackConfig(candidate)) {
        if (candidate.channelId === runtime.review.chatId || candidate.channelId === runtime.review.cardChatId) target = candidate;
      } else if (routeMatches(candidate, runtime)) {
        target = candidate;
      }
    } catch (error) { if (!(error instanceof ReviewCliError)) throw error; } // feedback is optional: the decision is recorded either way
    return await apply(ports, runtime, target, update);
  } catch (error) {
    return { code: 1, value: { status: "error", reason: errorReasonOf(error) } };
  }
}

if (import.meta.main) {
  const controller = new AbortController();
  const shutdown = () => { controller.abort(); };
  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);
  const result = await runReviewButtons(Bun.argv.slice(2), { ...defaults, abortSignal: controller.signal });
  process.off("SIGTERM", shutdown);
  process.off("SIGINT", shutdown);
  console.log(JSON.stringify(result.value));
  process.exitCode = result.code;
}
