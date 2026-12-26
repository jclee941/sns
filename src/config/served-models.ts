export const DEFAULT_LLM_BASE_URL = (process.env["SNS_DEFAULT_LLM_BASE_URL"] || "https://llm.example.invalid/v1").replace(/\/+$/u, "");

/** Base public origin for OAuth links, media hints, and crawler User-Agent; override via `SNS_PUBLIC_BASE_URL`. */
export const publicBaseUrl = (): string =>
  (process.env["SNS_PUBLIC_BASE_URL"] || "https://sns.example.invalid").replace(/\/+$/u, "");

/** LiteLLM gateway / legacy CLIProxyAPI HTTP 400 text indicating a retired alias or routing gap (never use the `g` flag). */
export const MODEL_UNAVAILABLE_MESSAGE = /unknown provider|model_not_found|invalid model name/iu;

export const modelUnavailable400 = (status: number | null, message: string): boolean =>
  status === 400 && MODEL_UNAVAILABLE_MESSAGE.test(message);

export const providerRouteUnavailable = (status: number | null, message: string): boolean =>
  status !== null && ([408, 425, 429].includes(status) || status >= 500 || modelUnavailable400(status, message));

/** The model ids the LiteLLM gateway currently serves (`GET /models`), or null when the list cannot be read. */
export async function servedModels(baseUrl: string, apiKey: string,
  fetcher: (url: string, init: RequestInit) => Promise<Response> = fetch): Promise<string[] | null> {
  try {
    const response = await fetcher(`${baseUrl}/models`, {
      headers: { authorization: `Bearer ${apiKey}` }, signal: AbortSignal.timeout(10_000),
    });
    if (!response.ok) return null;
    const body = await response.json() as { data?: { id?: unknown }[] } | null;
    return Array.isArray(body?.data) ? body.data.flatMap(entry => typeof entry?.id === "string" ? [entry.id] : []) : null;
  } catch (error) {
    if (error instanceof Error) return null;
    throw error;
  }
}
