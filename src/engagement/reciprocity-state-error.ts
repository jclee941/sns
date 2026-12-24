export class ReciprocityStateError extends Error {
  constructor(readonly reason: "invalid_input" | "invalid_journal" | "account_mismatch" | "clock_rollback" | "history_conflict" | "lock_required" | "busy" | "io") {
    super(`Reciprocity state failure: ${reason}`);
  }
}
