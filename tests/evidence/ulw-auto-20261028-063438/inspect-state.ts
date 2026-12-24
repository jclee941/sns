import { readEnv } from "../../../src/config/env";
import { resolveBrowserAccount } from "../../../src/config/personas";
import { REVIEW_RUNTIME_PATHS } from "../../../src/review/review-publish";
import { createReciprocityStore, unresolvedRecord } from "../../../src/engagement/reciprocity-journal";

for (const persona of ["eunji", "jieun"] as const) {
  const paths = REVIEW_RUNTIME_PATHS[persona], environment = await readEnv(paths.envPath);
  const binding = resolveBrowserAccount(environment);
  if (binding.persona !== persona) throw new TypeError("state_persona_mismatch");
  const journal = await createReciprocityStore(paths.dataDir, binding.accountId, { accountNamespace: binding.accountNamespace }).read();
  const entries = journal.entries.map(entry => ({
    source: entry.source, targetUsername: entry.targetUsername, postId: entry.postId, attemptedAt: entry.attemptedAt,
    completedAt: entry.completedAt ?? null, status: entry.status, actions: entry.actions,
    ...(entry.comment === undefined ? {} : { comment: entry.comment }),
    ...(entry.proof === undefined ? {} : { proof: entry.proof }),
    ...(entry.reaction === undefined ? {} : { reaction: entry.reaction }),
  }));
  const completed = entries.filter(entry => entry.status === "succeeded");
  console.log(JSON.stringify({
    status: "state", observedAt: new Date().toISOString(), persona, binding, browserIdentity: "unchecked",
    operationMode: environment["SNS_OPERATION_MODE"] ?? null,
    reactorEnabled: environment["SNS_REACTOR_RETURNS_ENABLED"] === "true",
    writePause: environment["SNS_WRITES_PAUSED"] ?? null, hold: environment["SNS_WRITES_PAUSED_REASON"] ?? null,
    retryAt: Number(environment["SNS_ENGAGEMENT_RETRY_AT"] ?? "0"), browserRolling24hLimit: null,
    completed: completed.length, unresolved: unresolvedRecord(journal) ?? null,
    duplicateCompletedAuthors: completed.length - new Set(completed.map(entry => entry.targetUsername)).size,
    duplicatePostIds: entries.length - new Set(entries.map(entry => entry.postId)).size,
    entries, acknowledgements: journal.acknowledgements ?? [],
    journalSha256: new Bun.CryptoHasher("sha256").update(JSON.stringify(journal)).digest("hex"), publicActions: 0,
  }));
}
