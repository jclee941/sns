export class BodySizeLimitError extends Error {
  constructor(readonly limit: number) {
    super(`Response body exceeded ${limit} bytes`);
  }
}

/** Parse a Retry-After header (seconds or HTTP-date) into a millisecond delay relative to `now`, or null if absent/invalid. */
export function parseRetryAfterMs(header: string | null, now: number): number | null {
  if (!header?.trim()) return null;
  const seconds = Number(header);
  const delay = Number.isFinite(seconds) ? seconds * 1000 : Date.parse(header) - now;
  return Number.isFinite(delay) ? delay : null;
}

/** Stream up to `maxBytes` from a Response body, aborting cleanly when `signal` fires or the cap is exceeded. */
export async function readBoundedBytes(
  response: Response,
  maxBytes: number,
  options: { readonly signal?: AbortSignal; readonly onAbort?: () => Error } = {},
): Promise<Uint8Array> {
  const reader = response.body?.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  const signal = options.signal;
  const aborted = signal ? Promise.withResolvers<never>() : null;
  const abort = signal && aborted
    ? () => { aborted.reject(options.onAbort ? options.onAbort() : new DOMException("Aborted", "AbortError")); void reader?.cancel(); }
    : null;
  if (signal && abort) signal.addEventListener("abort", abort, { once: true });
  try {
    if (signal?.aborted) throw options.onAbort ? options.onAbort() : new DOMException("Aborted", "AbortError");
    if (reader) {
      for (;;) {
        const part = aborted ? await Promise.race([reader.read(), aborted.promise]) : await reader.read();
        if (part.done) break;
        size += part.value.byteLength;
        if (size > maxBytes) {
          await reader.cancel();
          throw new BodySizeLimitError(maxBytes);
        }
        chunks.push(part.value);
      }
    }
    return Buffer.concat(chunks);
  } finally {
    if (signal && abort) signal.removeEventListener("abort", abort);
    await reader?.cancel().catch(() => undefined);
    reader?.releaseLock();
  }
}
