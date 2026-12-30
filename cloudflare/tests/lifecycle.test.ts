import { describe, expect, test } from "bun:test";
import {
  ContainerLifecycleGate,
  planContainerTransition,
  probeContainerReadiness,
  stopContainerGracefully,
  type StoppableContainer,
} from "../src/lifecycle";

const IMG_V1 = "registry.cloudflare.com/acct/sns-snscontainer-base@sha256:1111";
const IMG_V2 = "registry.cloudflare.com/acct/sns-snscontainer-base@sha256:2222";

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe("planContainerTransition", () => {
  test("starts when container is not running", () => {
    expect(planContainerTransition({
      running: false,
      configuredMode: "active",
      startedMode: undefined,
      targetImage: IMG_V1,
      startedImage: undefined,
    })).toEqual({ action: "start", reason: "not_running" });
  });

  test("recycles when configuredMode switches from standby to active", () => {
    expect(planContainerTransition({
      running: true,
      configuredMode: "active",
      startedMode: "standby",
      targetImage: IMG_V1,
      startedImage: IMG_V1,
    })).toEqual({ action: "recycle", reason: "mode_mismatch" });
  });

  test("recycles when configuredMode switches from active to standby", () => {
    expect(planContainerTransition({
      running: true,
      configuredMode: "standby",
      startedMode: "active",
      targetImage: IMG_V1,
      startedImage: IMG_V1,
    })).toEqual({ action: "recycle", reason: "mode_mismatch" });
  });

  test("recycles when a newer container image digest is deployed", () => {
    expect(planContainerTransition({
      running: true,
      configuredMode: "active",
      startedMode: "active",
      targetImage: IMG_V2,
      startedImage: IMG_V1,
    })).toEqual({ action: "recycle", reason: "image_mismatch" });
  });

  test("recycles once when upgrading from legacy storage without startedImage", () => {
    expect(planContainerTransition({
      running: true,
      configuredMode: "active",
      startedMode: "active",
      targetImage: IMG_V2,
      startedImage: undefined,
    })).toEqual({ action: "recycle", reason: "image_mismatch" });
  });

  test("prioritizes mode_mismatch when both mode and image changed", () => {
    expect(planContainerTransition({
      running: true,
      configuredMode: "active",
      startedMode: "standby",
      targetImage: IMG_V2,
      startedImage: IMG_V1,
    })).toEqual({ action: "recycle", reason: "mode_mismatch" });
  });

  test("is a noop when running mode and image match", () => {
    expect(planContainerTransition({
      running: true,
      configuredMode: "active",
      startedMode: "active",
      targetImage: IMG_V2,
      startedImage: IMG_V2,
    })).toEqual({ action: "noop" });
  });
});

describe("stopContainerGracefully", () => {
  test("exits cleanly on SIGTERM without calling destroy", async () => {
    let running = true;
    let signaled: number[] = [];
    let destroyed = 0;
    const exit = deferred();
    const container: StoppableContainer = {
      get running() { return running; },
      signal(signo) {
        signaled.push(signo);
        running = false;
        exit.resolve();
      },
      monitor() { return exit.promise; },
      async destroy() { destroyed++; running = false; },
    };

    await stopContainerGracefully(container, { drainTimeoutMs: 50, postDestroyWaitMs: 0 });
    expect(signaled).toEqual([15]);
    expect(destroyed).toBe(0);
    expect(container.running).toBe(false);
  });

  test("falls back to destroy when monitor rejects while container is still running", async () => {
    let running = true;
    let destroyed = 0;
    const container: StoppableContainer = {
      get running() { return running; },
      signal() {},
      monitor() { return Promise.reject(new Error("monitor_ipc_error")); },
      async destroy() { destroyed++; running = false; },
    };

    await stopContainerGracefully(container, { drainTimeoutMs: 50, postDestroyWaitMs: 0 });
    expect(destroyed).toBe(1);
    expect(container.running).toBe(false);
  });

  test("falls back to destroy immediately without waiting drainTimeoutMs when signal throws", async () => {
    let running = true;
    let destroyed = 0;
    let monitored = 0;
    const container: StoppableContainer = {
      get running() { return running; },
      signal() { throw new Error("signal_unavailable"); },
      monitor() { monitored++; return new Promise(() => {}); },
      async destroy() { destroyed++; running = false; },
    };

    const started = Date.now();
    await stopContainerGracefully(container, { drainTimeoutMs: 5_000, postDestroyWaitMs: 0 });
    expect(Date.now() - started).toBeLessThan(1_000);
    expect(monitored).toBe(0);
    expect(destroyed).toBe(1);
  });

  test("falls back to destroy on drain timeout and logs destroy error without throwing", async () => {
    let running = true;
    let destroyErrors = 0;
    const container: StoppableContainer = {
      get running() { return running; },
      signal() {},
      monitor() { return new Promise(() => {}); },
      async destroy() { throw new Error("destroy_failed"); },
    };

    await stopContainerGracefully(container, {
      drainTimeoutMs: 10,
      postDestroyWaitMs: 0,
      onDestroyError: () => { destroyErrors++; },
    });
    expect(destroyErrors).toBe(1);
    expect(container.running).toBe(true);
  });
});

describe("ContainerLifecycleGate", () => {
  test("coalesces concurrent ensure calls into one execution", async () => {
    const gate = new ContainerLifecycleGate();
    const hold = deferred();
    let calls = 0;

    const p1 = gate.runEnsure(async () => { calls++; await hold.promise; });
    const p2 = gate.runEnsure(async () => { calls++; });
    hold.resolve();
    await Promise.all([p1, p2]);
    expect(calls).toBe(1);
  });

  test("serializes ensure and restart without overlap across microtask wakeups", async () => {
    const gate = new ContainerLifecycleGate();
    const events: string[] = [];
    const r1Gate = deferred();
    const e1Gate = deferred();
    let active = 0;
    let maxActive = 0;

    const track = async (label: string, blocker?: Promise<void>) => {
      active++;
      maxActive = Math.max(maxActive, active);
      events.push(`${label}:start`);
      if (blocker) await blocker;
      events.push(`${label}:end`);
      active--;
    };

    const r1 = gate.runRestart(() => track("r1", r1Gate.promise));
    const r2 = gate.runRestart(() => track("r2"));
    const e1 = gate.runEnsure(() => track("e1", e1Gate.promise));

    r1Gate.resolve();
    const [res1, res2] = await Promise.all([r1, r2]);
    e1Gate.resolve();
    await e1;

    expect(res1).toEqual({ joined: false });
    expect(res2).toEqual({ joined: true });
    expect(maxActive).toBe(1);
    expect(events).toEqual(["r1:start", "r1:end", "e1:start", "e1:end"]);
  });

  test("releases gate cleanly after failure so subsequent calls proceed", async () => {
    const gate = new ContainerLifecycleGate();
    await expect(gate.runEnsure(async () => { throw new Error("boom"); })).rejects.toThrow("boom");
    let ran = false;
    await gate.runEnsure(async () => { ran = true; });
    expect(ran).toBe(true);
  });
});

describe("probeContainerReadiness", () => {
  test("active mode requires both web HTTP readiness and R2 restored marker", async () => {
    expect(await probeContainerReadiness({
      running: false, startedMode: "active",
      probeWeb: async () => true, probeRestored: async () => true,
    })).toBe(false);
    expect(await probeContainerReadiness({
      running: true, startedMode: "active",
      probeWeb: async () => true, probeRestored: async () => false,
    })).toBe(false);
    expect(await probeContainerReadiness({
      running: true, startedMode: "active",
      probeWeb: async () => false, probeRestored: async () => true,
    })).toBe(false);
    expect(await probeContainerReadiness({
      running: true, startedMode: "active",
      probeWeb: async () => true, probeRestored: async () => true,
    })).toBe(true);
  });

  test("standby mode requires only web readiness without probing active R2 restore marker", async () => {
    let restoredCalled = 0;
    expect(await probeContainerReadiness({
      running: true, startedMode: "standby",
      probeWeb: async () => true,
      probeRestored: async () => { restoredCalled++; return false; },
    })).toBe(true);
    expect(restoredCalled).toBe(0);
    expect(await probeContainerReadiness({
      running: true, startedMode: "standby",
      probeWeb: async () => { throw new Error("booting"); },
      probeRestored: async () => true,
    })).toBe(false);
  });
});
