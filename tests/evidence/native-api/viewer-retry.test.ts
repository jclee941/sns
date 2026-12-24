import { describe, expect, test } from "bun:test";
import { createNativeApiReader } from "../../../src/engagement/native-api-read";
import type { NativeApiContext } from "../../../src/engagement/native-api-types";
import { account, now } from "./read-fixture";

const viewerMiss = { status: "blocked", reason: "missing_data", detail: "native_read_viewer_unavailable", scope: "instance" } as const;
const rateLimit = { status: "blocked", reason: "rate_limit", detail: "native_read_rate_limit", scope: "instance", retryAt: now + 1_000 } as const;
const empty = { status: "ok", value: { person: null, rows: [], more: false, after: null } };

function setup(results: readonly unknown[]) {
  const navigations: string[] = [];
  let evaluations = 0;
  const context = {
    account, now: () => now, uncertain: new Set<string>(),
    run: async <T>(work: () => Promise<T>) => work(),
    navigate: async (path: string) => { navigations.push(path); },
    onRateLimit: async () => undefined,
    page: { goto: async () => null, evaluate: async () => results[Math.min(evaluations++, results.length - 1)] },
  } as unknown as NativeApiContext;
  return { reader: createNativeApiReader(context, undefined, async () => undefined), navigations, evaluations: () => evaluations };
}
const target = { id: "200", username: "actor" };

describe("native read viewer miss retry", () => {
  test("one viewer miss then success re-navigates once and the run continues", async () => {
    const f = setup([viewerMiss, empty, empty]);
    expect(await f.reader.profile(target)).toMatchObject({ detail: "native_read_profile" });
    expect(f.navigations).toEqual(["/@actor", "/@actor"]);
    expect(await f.reader.profile(target)).toMatchObject({ detail: "native_read_profile" });
    expect(f.navigations).toHaveLength(3);
    expect(f.evaluations()).toBe(3);
  });

  test("two viewer misses keep the process-wide stop", async () => {
    const f = setup([viewerMiss]);
    expect(await f.reader.profile(target)).toMatchObject({ status: "blocked", detail: "native_read_viewer_unavailable" });
    expect(f.navigations).toHaveLength(2);
    expect(await f.reader.profile(target)).toMatchObject({ detail: "native_read_viewer_unavailable" });
    expect(f.navigations).toHaveLength(2);
    expect(f.evaluations()).toBe(2);
  });

  test("a rate limit is not retried", async () => {
    const f = setup([rateLimit, empty]);
    expect(await f.reader.profile(target)).toMatchObject({ status: "blocked", reason: "rate_limit" });
    expect(f.navigations).toHaveLength(1);
    expect(f.evaluations()).toBe(1);
  });
});
