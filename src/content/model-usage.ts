import { isRecord as object } from "../config/record";

export interface ModelTokenUsage {
  readonly promptTokens: number | null;
  readonly completionTokens: number | null;
  readonly totalTokens: number | null;
  readonly cachedTokens: number | null;
  readonly cache: "hit" | "no_hit" | "unavailable";
}

const tokens = (value: unknown): number | null =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null;

/** The observed CPA Chat Completions contract omits zero or absent upstream cache counts. */
export function modelTokenUsage(response: unknown): ModelTokenUsage {
  const usage = object(response) && object(response["usage"]) ? response["usage"] : {};
  const details = object(usage["prompt_tokens_details"]) ? usage["prompt_tokens_details"] : {};
  const cachedTokens = tokens(details["cached_tokens"]);
  return {
    promptTokens: tokens(usage["prompt_tokens"]),
    completionTokens: tokens(usage["completion_tokens"]),
    totalTokens: tokens(usage["total_tokens"]),
    cachedTokens,
    cache: cachedTokens === null ? "unavailable" : cachedTokens === 0 ? "no_hit" : "hit",
  };
}
