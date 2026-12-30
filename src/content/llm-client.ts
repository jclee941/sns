import { readEnv } from "../config/env";
import { KST_OFFSET_MS } from "../config/kst";
import { DEFAULT_CARD_LLM_MODEL, DEFAULT_COMMENT_MODEL, DEFAULT_MODEL_CHAIN, DEFAULT_POST_LLM_MODEL } from "../config/models";
import { DEFAULT_LLM_BASE_URL, providerRouteUnavailable, servedModels } from "../config/served-models";
import { parseRetryAfterMs } from "../integrations/http-utils";
import { InvalidChatOutput, parseChatOutput, strictResponseFormat, type ChatSchema, type ChatValue } from "./chat-schema";
import { modelTokenUsage } from "./model-usage";
import type { PostImageContext } from "./post-images";
export { DEFAULT_CARD_LLM_MODEL, DEFAULT_MODEL_CHAIN, DEFAULT_POST_LLM_MODEL } from "../config/models";

/** gemini-app-4-carbon-high measured 29-160 s per call on 2026-11-17; 120 s aborted its slow replies. */
export const LLM_CALL_TIMEOUT_MS = 300_000;
export const CAPTION_CALL_TIMEOUT_MS = 120_000;
/** One request's share of that budget. 2026-11-22 neon: answers came in 28-174 s, yet some requests never finished after
 *  6 minutes; a stalled request is sent once more instead of holding the whole budget. Raised from 120 s the same night
 *  (owner "타임아웃증설"): answers were arriving at 120.5 s, just past the old limit, so every reply failed. The whole budget stays 300 s, so
 *  a retry gets whatever is left of it and every job deadline that reserves this budget is unchanged. */
export const LLM_ATTEMPT_TIMEOUT_MS = 180_000;
/** Owner 2026-11-26 ("cpa 모델들 체크해서 체이닝 구조"), extending 2026-11-23 "neon 폴백 gemini-hydrogen": the configured model
 *  stays first and a request that stalls or that the provider refuses as unavailable (unknown model, rate limit, server
 *  error) moves to the next model of this chain, never the same model again. Owner 2026-11-27 ("모델폴백 클로드 x",
 *  "호출실측해서 CPA 적합한모델로"): no Claude model. The live probe that day (strict JSON, comment-sized ~6k-token prompt, five
 *  calls each): gpt-6.2-sol 5/5 at 3.1 s, gemini-3.6-flash 5/5 at 4.4 s and gpt-6-sol 5/5 at 2.8 s, while gemini-4-hydrogen
 *  and gemini-4-neon broke the schema on every call, the gemini-hydrogen family answered 429, other Gemini models took
 *  8-25 s and Grok 22 s or timed out. Owner later that day ("llm체인에서sol잇으면빼조"): no sol model either, which leaves
 *  hydrogen and flash. Owner 2026-11-30 ("플래시 ㄴㄴ", then "ais활용해 글쓰기"): no flash; the AI Studio aliases take its place. The
 *  live probe that day from the generator pod (strict JSON, a ~6k-token daily-life prompt, five calls each):
 *  gemini-ais-4-hydrogen 5/5, three in 6-7 s and two in 41-59 s; gemini-ais-4-neon 5/5 in 11-32 s; gemini-ais-4-carbon 5/5 in
 *  13-31 s. `SNS_LLM_FALLBACK_MODELS` (comma list) replaces it.
 *  2026-12-12: CPA retired unversioned `gemini-hydrogen` / `gemini-neon` aliases (`model_not_found`), so defaults use `gemini-4-*`.
 *  2026-12-26: After migrating to LiteLLM, fallback AI Studio aliases are served as `ais-4-*` (not `gemini-ais-4-*`). */
export function modelChain(primary: string, env: Readonly<Record<string, string | undefined>>): readonly string[] {
  const configured = (env.SNS_LLM_FALLBACK_MODELS ?? "").split(",").map(model => model.trim()).filter(model => model !== "");
  return [...new Set([primary, ...(configured.length > 0 ? configured : DEFAULT_MODEL_CHAIN)])];
}

/** Owner 2026-11-27 "cpa에 등록된 모델들 보고 체이닝": the configured model is always sent first; only when the request moves
 *  along the chain does it read the gateway's served list (once per base URL for ten minutes) and skip unserved fallbacks.
 *  An unreadable list, or one listing none of the remaining fallbacks, keeps them all. */
const SERVED_TTL_MS = 10 * 60_000;
const served = new Map<string, { readonly at: number; readonly models: Promise<readonly string[] | null> }>();
async function servedFallbacks(rest: readonly string[], env: Record<string, string>,
  fetcher: ((url: string, init: RequestInit) => Promise<Response>) | undefined, purpose: string): Promise<readonly string[]> {
  const base = env.SNS_LLM_BASE_URL || DEFAULT_LLM_BASE_URL, now = Date.now();
  let entry = served.get(base);
  if (entry === undefined || now - entry.at >= SERVED_TTL_MS) {
    entry = { at: now, models: servedModels(base, env.CLIPROXY_API_KEY ?? "", fetcher) };
    served.set(base, entry);
  }
  const listed = await entry.models;
  const kept = listed === null ? rest : rest.filter(model => listed.includes(model));
  if (kept.length === 0) return rest;
  if (kept.length < rest.length) {
    console.error(JSON.stringify({ event: "model_chain_unserved", purpose, dropped: rest.filter(model => !kept.includes(model)) }));
  }
  return kept;
}

export class ModelProviderError extends Error {
  constructor(readonly status: number, message: string, readonly retryAfterMs: number | null = null) {
    super(`글쓰기 모델 호출 실패 (${status}): ${message}`);
  }
  get unavailable(): boolean {
    return providerRouteUnavailable(this.status, this.message);
  }
}

const WEEKDAYS = "일월화수목금토";

/** The model never knows the date, so every generation receives the real KST day, weekday and clock time. */
export function kstToday(now: number): { readonly date: string; readonly weekday: string; readonly timeKst: string } {
  const kst = new Date(now + KST_OFFSET_MS), iso = kst.toISOString();
  return { date: iso.slice(0, 10), weekday: `${WEEKDAYS[kst.getUTCDay()]}요일`, timeKst: iso.slice(11, 16) };
}

/** Public copy never carries commas: digit grouping is joined, any other comma becomes a plain space or vanishes at a line edge. */
export function plainCopy(text: string): string {
  return text
    .replace(/(?<=\d),(?=\d{3}(?!\d))/g, "")
    .replace(/[ \t]*[,，]+[ \t]*/g, (match, offset: number, whole: string) => {
      const before = whole[offset - 1];
      const after = whole[offset + match.length];
      return before === undefined || before === "\n" || after === undefined || after === "\n" || after === "\r" ? "" : " ";
    });
}

/** Hydrogen can append source markers to an otherwise valid picture comment. */
export function plainComment(raw: string): string {
  return plainCopy(raw.replace(/(?:\s*\[cite:\s*\d+(?:\s*,\s*\d+)*\])+\s*$/iu, "")).trim();
}

export type MessagePart = { readonly type: "text"; readonly text: string } |
  { readonly type: "image_url"; readonly image_url: { readonly url: string } };
export type Message = { role: "system" | "user" | "assistant"; content: string | readonly MessagePart[] };

/** Contexts have already passed the canonical/account and pixel validator at the consumer boundary. */
export function imageUserMessage(content: string, contexts: readonly PostImageContext[]): Message {
  const parts: MessagePart[] = [{ type: "text", text: content }];
  for (const context of contexts) if (context.status === "ready") {
    parts.push({ type: "text", text: JSON.stringify({ imageSource: {
      permalink: context.permalink, observedAt: context.observedAt, authorUsername: context.authorUsername,
      images: context.images.map(({ sha256 }) => ({ sha256 })),
    } }) }, ...context.images.map(image => ({
      type: "image_url" as const, image_url: { url: image.dataUrl },
    })));
  }
  return { role: "user", content: parts.length === 1 ? content : parts };
}

export type ChatOptions<S extends ChatSchema> = {
  readonly schema: S;
  readonly signal?: AbortSignal; readonly purpose?: "post" | "card";
  /** False keeps the request on its configured model: a vision route must not move to models chosen for text. */
  readonly fallback?: boolean;
  readonly logPurpose?: "daily-life-caption" | "photo-caption" | "deal-caption-tail";
  readonly redirect?: RequestRedirect;
  readonly environment?: Readonly<Record<string, string>>;
  readonly fetch?: (url: string, init: RequestInit) => Promise<Response>;
};
export type ChatCompletion<S extends ChatSchema> = (messages: Message[], options: ChatOptions<S>) => Promise<ChatValue<S["schema"]>>;

export async function complete<S extends ChatSchema>(messages: Message[], options: ChatOptions<S>): Promise<ChatValue<S["schema"]>> {
  const env = options.environment ?? await readEnv();
  const interaction = options.purpose === undefined;
  const model = options.purpose === "card" ? env.SNS_CARD_LLM_MODEL || DEFAULT_CARD_LLM_MODEL :
    options.purpose === "post" ? env.SNS_POST_LLM_MODEL || DEFAULT_POST_LLM_MODEL :
    env.SNS_LLM_MODEL || DEFAULT_COMMENT_MODEL;
  // Card generation already owns one monotonic deadline across articles, copy, images and rendering: its one request
  // carries exactly that signal, with no per-request limit or retry of its own.
  const purpose = options.logPurpose ?? options.purpose ?? "interaction";
  let chain = interaction || options.fallback === false ? [model] : modelChain(model, env);
  // Card generation's one request per model carries exactly the card's own deadline signal, with no per-request limit, so
  // only a provider refusal moves it along the chain there.
  const card = options.purpose === "card" && options.signal !== undefined;
  const budget = card ? options.signal! : options.signal === undefined ? AbortSignal.timeout(LLM_CALL_TIMEOUT_MS)
    : AbortSignal.any([options.signal, AbortSignal.timeout(LLM_CALL_TIMEOUT_MS)]);
  for (let index = 0; ; index++) {
    const current = chain[index]!;
    try {
      return await completeOnce(messages, options, env, current, card ? budget : AbortSignal.any([budget, AbortSignal.timeout(LLM_ATTEMPT_TIMEOUT_MS)]));
    } catch (error) {
      // This request's own stall, the provider refusing this model, or the model ignoring the strict schema moves on; the
      // caller's deadline or cancellation ends the call. 2026-11-27: behind a 429 hydrogen, gemini-4-hydrogen answered every
      // comment as bare text while the next models returned the strict object.
      const stalled = !card && error instanceof Error && error.name === "TimeoutError";
      const refused = error instanceof ModelProviderError && error.unavailable;
      const malformed = error instanceof InvalidChatOutput;
      if (chain[index + 1] === undefined || budget.aborted || !(stalled || refused || malformed)) throw error;
      if (index === 0) chain = [current, ...await servedFallbacks(chain.slice(1), env, options.fetch, purpose)];
      const next = chain[index + 1]!;
      console.error(JSON.stringify({ event: "model_fallback", purpose, from: current, to: next,
        reason: stalled ? "stalled" : refused ? "provider_unavailable" : "invalid_output", ...(error instanceof ModelProviderError ? { status: error.status } : {}) }));
    }
  }
}

async function completeOnce<S extends ChatSchema>(messages: Message[], options: ChatOptions<S>, env: Record<string, string>,
  model: string, signal: AbortSignal): Promise<ChatValue<S["schema"]>> {
  const res = await (options.fetch ?? fetch)(`${env.SNS_LLM_BASE_URL || DEFAULT_LLM_BASE_URL}/chat/completions`, {
    method: "POST",
    headers: { Authorization: `Bearer ${env.CLIPROXY_API_KEY ?? ""}`, "Content-Type": "application/json" },
    body: JSON.stringify({ model, messages, response_format: strictResponseFormat(options.schema) }),
    ...(options.redirect === undefined ? {} : { redirect: options.redirect }),
    signal,
  });
  type ChatCompletionResponse = { choices?: { message?: { content?: unknown } }[]; error?: { message?: string } };
  let json: ChatCompletionResponse | null = null;
  if (!res.ok) {
    try { json = await res.json() as ChatCompletionResponse | null; } catch { json = null; }
    const rawRetry = parseRetryAfterMs(res.headers.get("retry-after"), Date.now());
    const retryAfterMs = rawRetry !== null && rawRetry >= 0 ? Math.ceil(rawRetry) : null;
    throw new ModelProviderError(res.status, json?.error?.message ?? "빈 응답", retryAfterMs);
  }
  try { json = await res.json() as ChatCompletionResponse | null; }
  catch (error) {
    if (error instanceof SyntaxError) throw new InvalidChatOutput("invalid_json");
    throw error;
  }
  console.error(JSON.stringify({ event: "model_usage", purpose: options.logPurpose ?? options.purpose ?? "interaction", ...modelTokenUsage(json) }));
  return parseChatOutput<S["schema"]>(options.schema, json?.choices?.[0]?.message?.content);
}
