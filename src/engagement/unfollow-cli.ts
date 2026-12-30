import { DEFAULT_DATA_DIR, readEnv } from "../config/env";
import { resolveBrowserAccount } from "../config/personas";
import { createReciprocityStore } from "./reciprocity-journal";
import { assertNativeBinding, nativeProviderHolds } from "./native-history";
import { followHold, providerHolds } from "./provider-holds";
import { rankUnfollows, readUnfollowInbox } from "./unfollow-policy";
import { UNFOLLOW_LIMITS } from "./unfollow-planning";
import { BACK_DELETE_OBSERVATION_GAP } from "./back-delete";
import { unfollowEnabled } from "./native-unfollow-contract";
import { indexUnfollowSkips, isRememberedUnfollowSkip } from "./unfollow-skips";

/** Local report only: no browser, lock, snapshot refresh, reservation, effect or inbox acknowledgement. */
export async function runUnfollowPlanCli(args: readonly string[], ports: {
  readonly environment: typeof readEnv; readonly dataDir: string; readonly now: () => number;
}): Promise<number> {
  if (args.length !== 1 || args[0] !== "plan") {
    console.log(JSON.stringify({ status: "error", reason: "unfollow_plan_only" }));
    return 1;
  }
  try {
    const env = await ports.environment(), account = resolveBrowserAccount(env);
    const ownerId = account.accountNamespace === "browser" ? account.accountId : env["SNS_BROWSER_ACCOUNT_ID"];
    if (!ownerId || !/^[1-9]\d{0,63}$/.test(ownerId)) throw new Error("unfollow_owner");
    const store = createReciprocityStore(ports.dataDir, account.accountId, { accountNamespace: account.accountNamespace });
    const journal = await store.read(), now = ports.now();
    const snapshot = await store.followerSnapshot?.read();
    assertNativeBinding(journal, { ...account, webId: ownerId });
    const holds = nativeProviderHolds(journal, providerHolds(env));
    const holdUntil = env["SNS_WRITES_PAUSED_REASON"] || env["SNS_WRITES_PAUSED"] === "true" ||
      process.env["SNS_WRITES_PAUSED"] === "true" ? Infinity : Math.max(holds.web, holds.graph, followHold(env));
    const inbox = await readUnfollowInbox(ports.dataDir, env["THREADS_APP_ID"], account.username, now);
    const skips = indexUnfollowSkips(await store.unfollowSkips?.read() ?? []);
    const candidates = rankUnfollows(journal, { persona: account.persona, ownerId, ownerUsername: account.username, now, holdUntil, snapshot },
      await store.accountQuality?.read() ?? [], inbox);
    const backDelete = candidates.filter(c => c.kind === "back-delete");
    const nonReturner = candidates.filter(c => c.kind === "non-returner");
    console.log(JSON.stringify({
      status: "planned", reportOnly: true, accountId: journal.accountId, ownerId, ownerUsername: account.username,
      enabled: unfollowEnabled(env),
      observedAt: now, snapshotAt: snapshot?.observedAt ?? null,
      holdUntil: Number.isFinite(holdUntil) ? holdUntil : "indefinite",
      limits: { ...UNFOLLOW_LIMITS, confirmationGap: BACK_DELETE_OBSERVATION_GAP },
      summary: {
        backDelete: backDelete.length,
        backDeleteReady: backDelete.filter(c => c.ready).length,
        backDeleteNeedsFirstCheck: backDelete.filter(c => c.reasons.includes("first_relationship_confirmation_required")).length,
        backDeleteWaitingGap: backDelete.filter(c => c.reasons.includes("six_hour_confirmation_gap")).length,
        nonReturner: nonReturner.length,
        nonReturnerReady: nonReturner.filter(c => c.ready).length,
        skippedActive: candidates.filter(c => isRememberedUnfollowSkip(skips, c.target.id, now,
          c.kind === "back-delete" ? ["profile_unavailable", "handle_changed"] : undefined)).length,
      },
      candidates,
    }));
    return 0;
  } catch {
    console.log(JSON.stringify({ status: "error", reason: "unfollow_plan_unavailable" }));
    return 1;
  }
}
if (import.meta.main) process.exitCode = await runUnfollowPlanCli(process.argv.slice(2), {
  environment: readEnv, dataDir: process.env["SNS_DATA_DIR"] ?? DEFAULT_DATA_DIR, now: Date.now,
});
