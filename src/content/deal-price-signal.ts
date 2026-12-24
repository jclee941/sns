import { existsSync, watch } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { isRecord } from "../config/record";
import { writeFileAtomic } from "../config/atomic-file";
import type { NormalDraft } from "./normal-posts";

// One publisher owns publish.lock. Only the existing confirm worker needs Partners access.
const REQUEST = "deal-final-price-request.json";
export const FINAL_PRICE_TIMEOUT_MS = 45_000;
export const FINAL_PRICE_MAX_AGE_MS = 30_000;

export function watchPriceRequests(dataDir: string, wake: () => void) {
  return watch(dataDir, { persistent: false }, (_event, file) => {
    if (file === REQUEST && existsSync(join(dataDir, REQUEST))) wake();
  });
}

export async function signalFinalPrice(draft: NormalDraft, dataDir: string, nonce: string, at: number) {
  await writeFileAtomic(join(dataDir, REQUEST), JSON.stringify({ version: 1, nonce, at, draftId: draft.id,
    contentHash: draft.ownerReview?.contentHash, accountId: draft.ownerReview?.account.id,
    containerId: draft.graphDispatch?.containerId }) + "\n", { sync: "file+dir" });
}

/** The signal is a lookup key only. The exact prepared draft supplies the option, price and account. */
export async function finalPriceRequest(dataDir: string, accountId: string, drafts: readonly NormalDraft[], now: number) {
  let request: unknown;
  try { request = JSON.parse(await readFile(join(dataDir, REQUEST), "utf8")); }
  catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return null;
    throw error;
  }
  if (!isRecord(request) || request.version !== 1 || request.accountId !== accountId ||
    typeof request.nonce !== "string" || !/^[0-9a-f]{32}$/u.test(request.nonce) ||
    typeof request.at !== "number" || !Number.isSafeInteger(request.at) || request.at > now ||
    now - request.at >= FINAL_PRICE_TIMEOUT_MS || typeof request.containerId !== "string" ||
    !/^[1-9]\d{0,63}$/u.test(request.containerId)) return null;
  const draft = drafts.find(d => d.id === request.draftId);
  if (draft?.normalTheme !== "coupang-deal" || draft.persona !== "eunji" || draft.status !== "publishing" ||
    draft.publishChannel !== "graph" || !draft.dealCandidate || !draft.ownerReview || draft.ownerReview.rejection ||
    draft.ownerReview.account.namespace !== "app" || draft.ownerReview.account.id !== accountId ||
    draft.ownerReview.contentHash !== request.contentHash || draft.graphDispatch?.appUserId !== accountId ||
    draft.graphDispatch.containerId !== request.containerId || draft.graphDispatch.mediaId !== undefined ||
    draft.graphDispatch.refusal !== undefined || draft.graphDispatch.attemptedAt > request.at) return null;
  return { draft, nonce: request.nonce };
}
