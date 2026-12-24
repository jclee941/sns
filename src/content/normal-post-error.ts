export class NormalPostError extends Error {
  constructor(readonly reason: "invalid_draft" | "history_conflict" | "lock_required" | "io" | "invalid_generation" | "invalid_arguments" | "invalid_retry") {
    super(`Normal post failure: ${reason}`);
  }
}
