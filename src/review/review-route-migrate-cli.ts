import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { writeFileAtomic } from "../config/atomic-file";
import { readEnv } from "../config/env";
import { PersonaConfigError } from "../config/personas";
import { ReciprocityStateError } from "../engagement/reciprocity-journal";
import { NormalPostError } from "../content/normal-posts";
import { isRecord as object } from "../config/record";
import { cardRequestPath, lockWithin } from "./card-news-requests";
import { ApprovedPublishError, resolveReviewRuntime, REVIEW_RUNTIME_PATHS, storeOf } from "./review-publish";
import type { PublishPorts } from "./review-publish";
import { reviewRouteFor } from "./review-delivery";
import { isSlackChannelId } from "./slack-format";

export interface RouteMigratePorts extends Pick<PublishPorts, "environment" | "processEnv" | "paths" | "publishTransport"> {
  readonly sleep?: (milliseconds: number) => Promise<void>;
}

export type RouteMigrateFileResult = {
  readonly file: string;
  readonly action: "unchanged" | "migrated" | "missing";
  readonly preservedRequests: number;
  readonly backupPath?: string;
};

export type RouteMigrateValue =
  | { readonly status: "planned" | "migrated"; readonly chatId: string; readonly cardChatId: string; readonly files: readonly RouteMigrateFileResult[] }
  | { readonly status: "busy" }
  | { readonly status: "error"; readonly reason: string };

const defaults: RouteMigratePorts = {
  publishTransport: "web-api",
  environment: readEnv,
  processEnv: process.env,
  paths: REVIEW_RUNTIME_PATHS,
};

function backupPathFor(path: string): string {
  return path.endsWith(".json") ? `${path.slice(0, -5)}.pre-slack.bak.json` : `${path}.pre-slack.bak.json`;
}

async function readJson(path: string): Promise<string | null> {
  try { return await readFile(path, "utf8"); }
  catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return null;
    throw error;
  }
}

function accountMatchesCard(parsed: Record<string, unknown>, accountId: string): boolean {
  if (typeof parsed["binding"] !== "string") return false;
  try {
    const binding: unknown = JSON.parse(parsed["binding"]);
    return object(binding) && object(binding["account"]) && binding["account"]["id"] === accountId;
  } catch { return false; }
}

function accountMatchesDeal(parsed: Record<string, unknown>, accountId: string): boolean {
  if (typeof parsed["binding"] !== "string") return false;
  try {
    const binding: unknown = JSON.parse(parsed["binding"]);
    return Array.isArray(binding) && object(binding[0]) && binding[0]["id"] === accountId;
  } catch { return false; }
}

export async function runReviewRouteMigrate(
  args: readonly string[],
  ports: RouteMigratePorts = defaults,
): Promise<{ readonly code: 0 | 1 | 75; readonly value: RouteMigrateValue }> {
  try {
    const { positionals } = parseArgs({ args: [...args], strict: true, allowPositionals: true, options: {} });
    const command = positionals[0];
    if (positionals.length !== 1 || (command !== "plan" && command !== "execute")) {
      return { code: 1, value: { status: "error", reason: "invalid_arguments" } };
    }
    const runtime = await resolveReviewRuntime(ports);
    const cardRoute = reviewRouteFor(runtime.review, true);
    if (!isSlackChannelId(runtime.review.chatId) || cardRoute === null || !isSlackChannelId(cardRoute.chatId)) {
      return { code: 1, value: { status: "error", reason: "slack_route_required" } };
    }
    const store = storeOf(runtime);
    if (command === "execute" && !(await lockWithin(store, ports.sleep))) {
      return { code: 75, value: { status: "busy" } };
    }
    try {
      const { namespace, id, browserUserId } = runtime.review.account;
      const newCardBinding = JSON.stringify({
        account: { namespace, id, browserUserId },
        chatId: cardRoute.chatId,
        owners: runtime.review.ownerUserIds,
      });
      const newDealBinding = JSON.stringify([runtime.review.account, cardRoute.chatId, null, runtime.review.ownerUserIds]);

      const files: RouteMigrateFileResult[] = [];
      const cardPath = cardRequestPath(runtime.paths.dataDir, runtime.review.account.id);
      const cardRaw = await readJson(cardPath);
      if (cardRaw === null) {
        files.push({ file: cardPath, action: "missing", preservedRequests: 0 });
      } else {
        let parsed: unknown;
        try { parsed = JSON.parse(cardRaw); }
        catch { return { code: 1, value: { status: "error", reason: "invalid_card_requests" } }; }
        if (!object(parsed) || parsed["version"] !== 1 || !Array.isArray(parsed["requests"]) || !accountMatchesCard(parsed, id)) {
          return { code: 1, value: { status: "error", reason: "invalid_card_requests" } };
        }
        const already = parsed["binding"] === newCardBinding;
        if (already) {
          files.push({ file: cardPath, action: "unchanged", preservedRequests: parsed["requests"].length });
        } else {
          const backupPath = backupPathFor(cardPath);
          if (command === "execute") {
            if (!existsSync(backupPath)) await writeFileAtomic(backupPath, cardRaw, { sync: "file+dir" });
            const next = { ...parsed, binding: newCardBinding, control: null };
            await writeFileAtomic(cardPath, JSON.stringify(next) + "\n", { sync: "file+dir" });
          }
          files.push({ file: cardPath, action: "migrated", preservedRequests: parsed["requests"].length, backupPath });
        }
      }

      const dealPath = join(runtime.paths.dataDir, `deal-requests-${id}.json`);
      const dealRaw = await readJson(dealPath);
      if (dealRaw === null) {
        files.push({ file: dealPath, action: "missing", preservedRequests: 0 });
      } else {
        let parsed: unknown;
        try { parsed = JSON.parse(dealRaw); }
        catch { return { code: 1, value: { status: "error", reason: "invalid_deal_requests" } }; }
        if (!object(parsed) || parsed["version"] !== 1 || !Array.isArray(parsed["requests"]) || !accountMatchesDeal(parsed, id)) {
          return { code: 1, value: { status: "error", reason: "invalid_deal_requests" } };
        }
        const already = parsed["binding"] === newDealBinding;
        if (already) {
          files.push({ file: dealPath, action: "unchanged", preservedRequests: parsed["requests"].length });
        } else {
          const backupPath = backupPathFor(dealPath);
          if (command === "execute") {
            if (!existsSync(backupPath)) await writeFileAtomic(backupPath, dealRaw, { sync: "file+dir" });
            const next = { ...parsed, binding: newDealBinding };
            await writeFileAtomic(dealPath, JSON.stringify(next) + "\n", { sync: "file+dir" });
          }
          files.push({ file: dealPath, action: "migrated", preservedRequests: parsed["requests"].length, backupPath });
        }
      }

      return {
        code: 0,
        value: { status: command === "plan" ? "planned" : "migrated", chatId: runtime.review.chatId, cardChatId: cardRoute.chatId, files },
      };
    } finally {
      if (command === "execute") await store.unlock();
    }
  } catch (error) {
    const reason = error instanceof ApprovedPublishError || error instanceof NormalPostError ||
      error instanceof PersonaConfigError || error instanceof ReciprocityStateError ? error.reason :
      error instanceof TypeError && "code" in error && String(error.code).startsWith("ERR_PARSE_ARGS") ? "invalid_arguments" : "operation_failed";
    return { code: 1, value: { status: "error", reason } };
  }
}

if (import.meta.main) {
  const result = await runReviewRouteMigrate(Bun.argv.slice(2));
  console.log(JSON.stringify(result.value));
  process.exitCode = result.code;
}
