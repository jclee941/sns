import { constants } from "node:fs";
import { chmod, copyFile, mkdir, stat } from "node:fs/promises";
import { dirname, join } from "node:path";
import { readEnv, replaceEnvFile } from "../config/env";
import { PersonaConfigError } from "../config/personas";
import { ReviewCliError, telegramConfig } from "./review-target-config";
import { ApprovedPublishError, resolveReviewRuntime, REVIEW_RUNTIME_PATHS } from "./review-publish";
import type { PublishPorts } from "./review-publish";
import { defaultReviewTelegramTransport, verifyPrivateReviewTarget } from "./review-telegram";
import type { ReviewTelegramTransport } from "./review-telegram";

type SetupPorts = Pick<PublishPorts, "environment" | "processEnv" | "paths"> & {
  readonly botPath: string;
  readonly transport: ReviewTelegramTransport;
};
const defaults: SetupPorts = {
  environment: readEnv, processEnv: process.env, paths: REVIEW_RUNTIME_PATHS,
  botPath: "/run/secrets/sns-telegram/config", transport: defaultReviewTelegramTransport,
};
const bindingKeys = [
  "SNS_PERSONA", "SNS_ACCOUNT_NAMESPACE", "THREADS_USER_ID", "THREADS_USERNAME", "SNS_BROWSER_ACCOUNT_ID",
  "SNS_THREADS_TRANSPORT", "SNS_REVIEW_OWNER_ID", "SNS_REVIEW_CHAT_ID", "SNS_REVIEW_THREAD_ID",
  "SNS_OPERATION_MODE", "SNS_EUNJI_AUTO_POSTS_ENABLED", "SNS_WRITES_PAUSED", "SNS_WRITES_PAUSED_REASON",
  "SNS_ENGAGEMENT_RETRY_AT", "SNS_WEB_RETRY_AT", "SNS_GRAPH_RETRY_AT", "SNS_FOLLOW_RETRY_AT",
] as const;
const modelKeys = ["CLIPROXY_API_KEY", "SNS_LLM_BASE_URL", "SNS_LLM_MODEL", "SNS_POST_LLM_MODEL"] as const;
type SetupReason = "invalid_arguments" | "review_mode_required" | "auto_posts_enabled" | "model_config" |
  "telegram_config" | "target_unverified" | "operation_failed";
class SetupError extends Error {
  constructor(readonly reason: SetupReason) { super(reason); }
}
const selected = (env: Readonly<Record<string, string>>, keys: readonly string[]): Record<string, string> =>
  Object.fromEntries(keys.flatMap(key => env[key] === undefined ? [] : [[key, env[key]]]));
const envText = (env: Readonly<Record<string, string>>): string =>
  Object.entries(env).map(([key, value]) => `${key}=${value}\n`).join("");

/** Provision isolated configuration only; no draft, decision or publication is created. */
export async function runReviewSetup(args: readonly string[], ports: SetupPorts = defaults) {
  try {
    const command = args[0], enable = args.length === 2 && args[1] === "--enable";
    if ((command !== "plan" && command !== "configure") ||
      (args.length !== 1 && !enable) || (command === "plan" && enable)) throw new SetupError("invalid_arguments");
    const runtime = await resolveReviewRuntime({ ...ports, publishTransport: "web-api" });
    if (runtime.persona !== "eunji") throw new ApprovedPublishError("runtime_mismatch");
    if (runtime.env["SNS_OPERATION_MODE"] !== "review") throw new SetupError("review_mode_required");
    if (runtime.env["SNS_EUNJI_AUTO_POSTS_ENABLED"] === "true") throw new SetupError("auto_posts_enabled");
    if (!runtime.env["CLIPROXY_API_KEY"]?.trim()) throw new SetupError("model_config");
    const source = await ports.environment(ports.botPath);
    const bot = selected(source, ["SNS_TELEGRAM_BOT_TOKEN", "SNS_TELEGRAM_BOT_USERNAME"]);
    const route = selected(runtime.env, ["SNS_REVIEW_CHAT_ID", "SNS_REVIEW_THREAD_ID"]);
    const botEnv = { ...bot, ...route, SNS_REVIEW_BOT_DEDICATED: "true" };
    const telegram = telegramConfig(botEnv);
    const verified = await verifyPrivateReviewTarget(telegram, ports.transport);
    if (verified.kind !== "verified") throw new SetupError("target_unverified");
    const root = dirname(runtime.paths.envPath);
    const generationDir = join(root, "review-generation"), buttonsDir = join(root, "review-buttons");
    const paths = { generation: join(generationDir, "runtime.env"), buttons: join(buttonsDir, "runtime.env"),
      bot: join(root, "review-telegram.env"), marker: join(root, "review-posts.enabled") };
    let enabled = false;
    try { enabled = (await stat(paths.marker)).isFile(); }
    catch (error) { if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error; }
    if (command === "configure") {
      for (const directory of [generationDir, buttonsDir]) {
        await mkdir(directory, { recursive: true, mode: 0o700 });
        await chmod(directory, 0o700);
      }
      const binding = selected(runtime.env, bindingKeys);
      await replaceEnvFile(paths.generation, envText({ ...binding, ...selected(runtime.env, modelKeys) }));
      await replaceEnvFile(paths.buttons, envText(binding));
      await replaceEnvFile(paths.bot, envText(botEnv));
      const cursorName = "review-buttons-sns-records-offset.json";
      const previousCursor = join(root, cursorName), currentCursor = join(buttonsDir, cursorName);
      if (await Bun.file(previousCursor).exists() && !(await Bun.file(currentCursor).exists())) {
        await copyFile(previousCursor, currentCursor, constants.COPYFILE_EXCL);
        await chmod(currentCursor, 0o600);
      }
      if (enable) {
        await replaceEnvFile(paths.marker, "");
        enabled = true;
      }
    }
    return { code: 0, value: { status: command === "plan" ? "planned" : "configured",
      botUsername: telegram.expectedBotUsername.replace(/^@/, ""), route: { chatId: telegram.chatId, threadId: telegram.threadId },
      enabled, paths } };
  } catch (error) {
    const reason = error instanceof SetupError || error instanceof ApprovedPublishError ||
      error instanceof PersonaConfigError || error instanceof ReviewCliError ? error.reason : "operation_failed";
    return { code: 1, value: { status: "error", reason } };
  }
}

if (import.meta.main) {
  const result = await runReviewSetup(Bun.argv.slice(2));
  console.log(JSON.stringify(result.value));
  process.exitCode = result.code;
}
