import { describe, expect, test } from "bun:test";
import { readFailureScope } from "../../../src/engagement/browser";
import { createNativeApiReader, NATIVE_READ_NAVIGATION_RETRY_MS } from "../../../src/engagement/native-api-read";
import type { NativeApiContext } from "../../../src/engagement/native-api-types";
import { account, now } from "./read-fixture";

const navigationMiss = { status: "blocked", reason: "missing_data", detail: "native_read_navigation", scope: "instance" } as const;
const viewerMiss = { status: "blocked", reason: "missing_data", detail: "native_read_viewer_unavailable", scope: "instance" } as const;
const rateLimit = { status: "blocked", reason: "rate_limit", detail: "native_read_rate_limit", scope: "instance", retryAt: now + 1_000 } as const;
const empty = { status: "ok", value: { person: null, rows: [], more: false, after: null } };
const healthy = { status: "ok", value: { username: account.username } };
type Script = (mode: string, call: number) => unknown;

function setup(script: Script) {
  const navigations: string[] = [], modes: string[] = [], waits: string[] = [];
  const context = {
    account, now: () => now, uncertain: new Set<string>(),
    run: async <T>(work: () => Promise<T>) => work(),
    navigate: async (path: string) => { navigations.push(path); },
    onRateLimit: async () => undefined,
    page: { goto: async () => null, evaluate: async (_page: unknown, input: { mode: string }) => {
      modes.push(input.mode);
      return script(input.mode, modes.length);
    } },
  } as unknown as NativeApiContext;
  // Each wait is recorded between navigations so its position, not only its duration, is asserted.
  const delay = async (ms: number) => { waits.push(`${navigations.length}:${ms}`); };
  return { reader: createNativeApiReader(context, undefined, delay), navigations, modes, waits };
}
const target = { id: "200", username: "actor" };
const permalink = "https://www.threads.com/@actor/post/DAbc123_x";

describe("native read navigation miss", () => {
  test("one navigation miss then success continues with exactly two navigations", async () => {
    const f = setup((_mode, call) => call === 1 ? navigationMiss : empty);
    expect(await f.reader.profile(target)).toMatchObject({ detail: "native_read_profile" });
    expect(f.navigations).toEqual(["/@actor", "/@actor"]);
    expect(f.waits).toEqual([`1:${NATIVE_READ_NAVIGATION_RETRY_MS}`]);
    expect(await f.reader.profile(target)).toMatchObject({ detail: "native_read_profile" });
    expect(f.navigations).toHaveLength(3);
    expect(f.waits).toHaveLength(1);
  });

  test("two misses on another user's post with a healthy identity read are target-scoped and the run continues", async () => {
    const f = setup(mode => mode === "identity" ? healthy : mode === "post" ? navigationMiss : empty);
    const failed = await f.reader.post(permalink);
    expect(failed).toMatchObject({ status: "blocked", detail: "native_read_navigation" });
    expect(failed.status === "blocked" && readFailureScope(failed)).toBe("target");
    expect(f.navigations).toEqual(["/@actor/post/DAbc123_x", "/@actor/post/DAbc123_x", "/@owner"]);
    expect(await f.reader.profile(target)).toMatchObject({ detail: "native_read_profile" });
    expect(f.navigations).toHaveLength(4);
  });

  test("two misses with an unhealthy identity read stop globally", async () => {
    const f = setup(mode => mode === "identity" ? viewerMiss : navigationMiss);
    const failed = await f.reader.profile(target);
    expect(failed).toMatchObject({ status: "blocked" });
    expect(failed.status === "blocked" && readFailureScope(failed)).toBe("instance");
    const seen = f.navigations.length;
    expect(await f.reader.profile(target)).toMatchObject({ status: "blocked" });
    expect(f.navigations).toHaveLength(seen);
  });

  test("an own-identity navigation failure still stops after one retry", async () => {
    const f = setup(() => navigationMiss);
    const failed = await f.reader.port.identity();
    expect(failed).toMatchObject({ status: "blocked", detail: "native_read_navigation" });
    expect(failed.status === "blocked" && readFailureScope(failed)).toBe("instance");
    expect(f.navigations).toEqual(["/@owner", "/@owner"]);
    expect(await f.reader.profile(target)).toMatchObject({ status: "blocked" });
    expect(f.navigations).toHaveLength(2);
  });

  test("a rate limit is not retried", async () => {
    const f = setup(() => rateLimit);
    expect(await f.reader.profile(target)).toMatchObject({ status: "blocked", reason: "rate_limit" });
    expect(f.navigations).toHaveLength(1);
  });
});
