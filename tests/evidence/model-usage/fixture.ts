import { expect } from "bun:test";

/** Fixed wire fixtures omit usage; every stderr line must be the exact safe diagnostic. */
export function expectUnavailableUsage(stderr: string, count: number, purpose?: string): void {
  const rows: unknown[] = stderr.trim() === "" ? [] : stderr.trim().split("\n").map(line => JSON.parse(line));
  expect(rows).toHaveLength(count);
  for (const row of rows) {
    expect(row).toEqual({
      event: "model_usage",
      purpose: purpose ?? expect.stringMatching(/^(post|interaction|photo-caption)$/),
      promptTokens: null,
      completionTokens: null,
      totalTokens: null,
      cachedTokens: null,
      cache: "unavailable",
    });
  }
}
