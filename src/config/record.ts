/** Plain JSON-style object guard: non-null object that is not an array. */
export const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** Canonical numeric Threads/Meta resource ID guard (1..64 ASCII digits). */
export function threadsId(value: unknown): value is string {
  return typeof value === "string" && /^\d{1,64}$/.test(value);
}

/** Shared validation error for configuration bounds across config, engagement, and growth modules. */
export class EngagementConfigError extends Error {
  constructor(readonly field: string) {
    super(`Invalid engagement configuration: ${field}`);
  }
}
