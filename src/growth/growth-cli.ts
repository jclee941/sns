import { recordDealTrialObservations } from "./deal-trial-observations";
import { recordDealPriorityObservations } from "./deal-priority-observations";
import { recordDealFormatObservations } from "./deal-format-observations";
import { DEFAULT_DATA_DIR, readEnv } from "../config/env";
import { readStoredDrafts } from "../content/draft-storage";
import { collectGrowth, graphLinkClicks, GrowthDataError } from "./growth";
import { createApi, EngagementConfigError } from "../engagement/api";
import { createGrowthStore, GrowthStateError } from "./growth-state";
import { computeTrend, readJournalActivity } from "./growth-trend";
import { recordCardPerformance } from "./card-performance";

function unreachable(value: never): never {
  throw new TypeError(`Unexpected growth outcome: ${typeof value}`);
}

export interface GrowthCliPorts {
  readonly env?: () => Promise<Record<string, string>>;
  readonly now?: () => number;
}

/** One operation only. The Kubernetes caller supplies the exclusive flock. */
export async function runGrowth(
  args: readonly string[] = [],
  ports: GrowthCliPorts = {},
): Promise<{ readonly code: 0 | 1; readonly value: unknown }> {
  const now = ports.now ?? Date.now;
  try {
    const command = args[0] ?? "status";
    const journalPath = command === "trend" && args[1] === "--journal" ? args[2] : undefined;
    if (command === "trend" ? args.length > 1 && (args.length !== 3 || journalPath === undefined) : args.length > 1 || (command !== "status" && command !== "collect")) {
      return { code: 1, value: { status: "error", reason: "usage" } };
    }
    const env = await (ports.env ?? readEnv)();
    const accountId = env["THREADS_USER_ID"] ?? "";
    const dataDir = process.env["SNS_DATA_DIR"] ?? DEFAULT_DATA_DIR;
    const store = createGrowthStore(dataDir, accountId);
    const state = await store.read();
    if (command === "status") {
      return { code: 0, value: { status: "status", state } };
    }
    if (command === "trend") {
      const activity = journalPath === undefined ? undefined : await readJournalActivity(journalPath).catch(() => null);
      if (activity === null) {
        return { code: 1, value: { status: "error", reason: "journal" } };
      }
      return { code: 0, value: computeTrend(state, now(), activity) };
    }
    if (state.retryAt !== null && state.retryAt > now()) {
      return { code: 0, value: { status: "wait", reason: "cooldown", retryAt: state.retryAt } };
    }
    const result = await collectGrowth({
      account: { id: accountId, token: env["THREADS_ACCESS_TOKEN"] ?? "" }, dataDir,
    });
    switch (result.status) {
      case "collected": {
        const recorded = await store.record(result.snapshot);
        const drafts = await readStoredDrafts(dataDir);
        await recordCardPerformance(result.snapshot, dataDir, drafts);
        await recordDealPriorityObservations(result.snapshot, dataDir, drafts);
        await recordDealFormatObservations(result.snapshot, dataDir, drafts);
        const api = createApi({ token: env["THREADS_ACCESS_TOKEN"] ?? "", fetch, timeoutMs: 10_000, now });
        let clicksAvailable = result.snapshot.linkClicks !== undefined;
        await recordDealTrialObservations(result.snapshot, dataDir, async window => {
          if (!clicksAvailable) return undefined;
          const links = await graphLinkClicks(api, accountId, window, "day");
          clicksAvailable = links !== undefined;
          return links;
        }, drafts);
        return { code: 0, value: { status: "collected", state: recorded } };
      }
      case "wait":
        await store.cooldown(result.retryAt);
        return { code: 0, value: result };
      case "missing_permissions":
      case "api_error":
      case "invalid_response":
      case "account_mismatch":
      case "account_restricted":
      case "uncertain":
        return { code: 1, value: result };
      default:
        return unreachable(result);
    }
  } catch (error) {
    // Boundary output deliberately excludes raw errors, provider payloads, paths and tokens.
    const reason = error instanceof GrowthStateError || error instanceof GrowthDataError ? error.reason
      : error instanceof EngagementConfigError ? "configuration" : "operation_failed";
    return { code: 1, value: { status: "error", reason } };
  }
}

export async function runGrowthCli(
  args: readonly string[] = Bun.argv.slice(2),
  ports: GrowthCliPorts = {},
): Promise<number> {
  const result = await runGrowth(args, ports);
  console.log(JSON.stringify(result.value));
  return result.code;
}

if (import.meta.main) process.exitCode = await runGrowthCli();
