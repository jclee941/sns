import { describe, expect, test } from "bun:test";
import { createNativeApiReader } from "../../../src/engagement/native-api-read";
import { createNativeApiEffects } from "../../../src/engagement/native-api-mutations";
import type { NativeApiContext } from "../../../src/engagement/native-api-types";
import { account, now } from "./read-fixture";
import { effectFixture } from "./mutation-fixture";

const timeout = { status: "blocked", reason: "missing_data", detail: "native_read_query_timeout", scope: "instance" } as const;
const rejected = { status: "blocked", reason: "missing_data", detail: "native_read_provider_rejected", scope: "instance" } as const;
const empty = { status: "ok", value: { person: null, rows: [], more: false, after: null } };

function setup(results: readonly unknown[]) {
  const navigations: string[] = [], delays: number[] = [];
  let evaluations = 0;
  const context = {
    account, now: () => now, uncertain: new Set<string>(),
    run: async <T>(work: () => Promise<T>) => work(),
    navigate: async (path: string) => { navigations.push(path); },
    onRateLimit: async () => undefined,
    page: { goto: async () => null, evaluate: async () => results[Math.min(evaluations++, results.length - 1)] },
  } as unknown as NativeApiContext;
  const reader = createNativeApiReader(context, undefined, async ms => { delays.push(ms); });
  return { reader, navigations, delays, evaluations: () => evaluations };
}

describe("native read query timeout retry", () => {
  test("timeout then success returns ok after one backoff", async () => {
    const f = setup([timeout, empty]);
    // The retried read succeeded; the later absent-profile verdict comes from the successful page value, not the timeout.
    expect(await f.reader.profile({ id: "200", username: "actor" })).toMatchObject({ detail: "native_read_profile" });
    expect(f.evaluations()).toBe(2);
    expect(f.delays).toEqual([500]);
    expect(f.navigations.length).toBe(2);
  });

  test("three timeouts return the original blocked result after two backoffs", async () => {
    const f = setup([timeout]);
    const result = await f.reader.profile({ id: "200", username: "actor" });
    expect(result).toMatchObject({ status: "blocked", reason: "missing_data", detail: "native_read_query_timeout" });
    expect(f.evaluations()).toBe(3);
    expect(f.delays).toEqual([500, 1_500]);
  });

  test("other failures are not retried", async () => {
    const f = setup([rejected, empty]);
    expect(await f.reader.profile({ id: "200", username: "actor" })).toMatchObject({ detail: "native_read_provider_rejected" });
    // One rejected read plus the single fresh identity read that isolates the target; never a retry.
    expect(f.evaluations()).toBe(2);
    expect(f.delays).toEqual([]);
  });

  test("mutations are never retried", async () => {
    const f = effectFixture();
    f.page.sequence(observer => observer.error(new Error("query_timeout")));
    const api = createNativeApiEffects(f.context, f.reader);
    expect((await api.like(f.page.root.candidate)).status).not.toBe("ok");
    expect(f.page.counts.executeCount).toBe(1);
    expect(f.page.counts.subscribeCount).toBe(1);
  });
});
