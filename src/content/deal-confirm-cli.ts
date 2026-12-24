// `run`: checks today's due deal drafts against Coupang's own current prices (Goldbox, then the Partners search) and records
// one verdict per draft for the publisher. Read-only toward Threads and the draft store; the caller holds /state/deal-confirm.lock.
import { isAbsolute, join } from "node:path";
import { DEFAULT_DATA_DIR, readEnv } from "../config/env";
import { resolveBrowserAccount } from "../config/personas";
import { createCoupangPartnersApi, partnersCredentials } from "../integrations/coupang-partners-api";
import type { CoupangPartnersApi } from "../integrations/coupang-partners-api";
import { checkDealCoupangPrices, dealDraftsToCheck, readDealCoupangCheck } from "./deal-coupang-check";
import { finalPriceRequest } from "./deal-price-signal";
import { createNormalPostStore } from "./normal-posts";

/** Its own budget and cache file: the collector writes `coupang-partners-api.json` under the publish lock. */
export const PARTNERS_CONFIRM_STATE_FILE = "coupang-partners-confirm-api.json";

export interface DealConfirmPorts {
  readonly environment: () => Promise<Record<string, string>>;
  readonly dataDir: string;
  readonly now: () => number;
  readonly partners: () => CoupangPartnersApi | null;
}
const defaultDataDir = process.env["SNS_DATA_DIR"] ?? DEFAULT_DATA_DIR;
const defaults: DealConfirmPorts = {
  environment: readEnv, dataDir: defaultDataDir, now: Date.now,
  partners: () => {
    const credentials = partnersCredentials(process.env);
    return credentials && createCoupangPartnersApi({ credentials, fetch: request => fetch(request), now: Date.now,
      statePath: join(defaultDataDir, PARTNERS_CONFIRM_STATE_FILE) });
  },
};

export type DealConfirmResult =
  | { readonly status: "checked"; readonly checks: readonly { readonly draftId: string; readonly result: string; readonly reasons: readonly string[]; readonly sources: readonly string[] }[] }
  | { readonly status: "no_action"; readonly reason: "nothing_due" | "deal_source_unconfigured" }
  | { readonly status: "blocked"; readonly reason: "invalid_arguments" | "partners_credentials_missing" };

export async function runDealConfirm(args: readonly string[], ports: DealConfirmPorts = defaults): Promise<DealConfirmResult> {
  if (args.length !== 1 || args[0] !== "run") return { status: "blocked", reason: "invalid_arguments" };
  const env = await ports.environment(), binding = resolveBrowserAccount(env);
  if (binding.persona !== "eunji" || env["SNS_DEAL_ENABLED"] !== "true" || !isAbsolute(ports.dataDir))
    return { status: "no_action", reason: "deal_source_unconfigured" };
  const now = ports.now();
  const { drafts } = await createNormalPostStore(ports.dataDir, binding.accountId).read();
  const final = await finalPriceRequest(ports.dataDir, binding.accountId, drafts, now);
  const due = [...await dealDraftsToCheck(drafts, ports.dataDir, now, env)];
  if (final) {
    const last = await readDealCoupangCheck(ports.dataDir, final.draft.id);
    if (last?.result === "passed" && last.contentHash === final.draft.ownerReview?.contentHash &&
      last.finalRequest !== final.nonce) due.unshift(final.draft);
  }
  if (due.length === 0) return { status: "no_action", reason: "nothing_due" };
  const api = ports.partners();
  if (api === null) return { status: "blocked", reason: "partners_credentials_missing" };
  const checks = [];
  for (const draft of due) {
    const check = await checkDealCoupangPrices(draft, ports.dataDir, api, ports.now(),
      draft === final?.draft ? final.nonce : undefined);
    checks.push({ draftId: check.draftId, result: check.result, reasons: check.reasons, sources: check.sources ?? [] });
  }
  return { status: "checked", checks };
}

if (import.meta.main) {
  const result = await runDealConfirm(Bun.argv.slice(2));
  console.log(JSON.stringify(result));
  process.exitCode = result.status === "blocked" ? 1 : 0;
}
