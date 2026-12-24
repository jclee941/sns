import { parseArgs } from "node:util";
import { DEFAULT_DATA_DIR, readEnv } from "../config/env";
import { PersonaConfigError, resolveBrowserAccount } from "../config/personas";
import { createReciprocityStore, DAY_MS, evaluateFollowReturnQuarantine, ReciprocityStateError } from "./reciprocity-journal";

/** Explicit local policy only. No provider connection, effect reconciliation, or approval grant. */
export async function runFollowReturnQuarantineCli(args: readonly string[] = Bun.argv.slice(2),
  options: { readonly envPath?: string; readonly dataDir?: string; readonly now?: () => number } = {}): Promise<number> {
  try {
    const { values, tokens } = parseArgs({ args: [...args], tokens: true, options: {
      expect: { type: "string" }, "attempted-at": { type: "string" }, execute: { type: "boolean", default: false },
    } });
    if (new Set(tokens.map(token => token.kind === "option" ? token.name : "")).size !== tokens.length ||
      !values.expect || !/^[1-9]\d{0,63}$/.test(values.expect) ||
      !values["attempted-at"] || !/^(0|[1-9]\d*)$/.test(values["attempted-at"])) throw new ReciprocityStateError("invalid_input");
    const attemptedAt = Number(values["attempted-at"]);
    if (!Number.isSafeInteger(attemptedAt) || attemptedAt > Number.MAX_SAFE_INTEGER - DAY_MS)
      throw new ReciprocityStateError("invalid_input");
    const env = await readEnv(options.envPath), binding = resolveBrowserAccount(env);
    if (binding.persona !== "eunji") throw new PersonaConfigError("account_mismatch");
    const store = createReciprocityStore(options.dataDir ?? process.env["SNS_DATA_DIR"] ?? DEFAULT_DATA_DIR, binding.accountId,
      { accountNamespace: binding.accountNamespace });
    const snapshot = await store.read();
    const expected = snapshot.followReturns?.find(entry => entry.targetId === values.expect && entry.attemptedAt === attemptedAt);
    if (expected?.status !== "uncertain") throw new ReciprocityStateError("invalid_input");
    const held = values.execute ? await store.lock() : false;
    if (values.execute && !held) { console.log(JSON.stringify({ status: "busy" })); return 1; }
    try {
      const current = values.execute ? await store.read() : snapshot;
      const plan = evaluateFollowReturnQuarantine(current, { accountId: binding.accountId, expected, now: (options.now ?? Date.now)() });
      if (plan.status === "clock_rollback") throw new ReciprocityStateError("clock_rollback");
      if (values.execute && plan.status === "planned") await store.save(plan.journal);
      console.log(JSON.stringify({ status: plan.status === "recorded" || values.execute ? "quarantine_recorded" : "quarantine_planned",
        accountNamespace: binding.accountNamespace, quarantine: plan.quarantine, entry: plan.entry }));
      return 0;
    } finally { if (held) await store.unlock(); }
  } catch (error) {
    console.log(JSON.stringify({ status: "error", reason: error instanceof ReciprocityStateError || error instanceof PersonaConfigError
      ? error.reason : error instanceof Error ? error.name : "unknown" }));
    return 1;
  }
}

if (import.meta.main) process.exitCode = await runFollowReturnQuarantineCli();
