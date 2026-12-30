export type ContainerMode = "active" | "standby";

export interface ContainerTransitionPlan {
  readonly action: "start" | "recycle" | "noop";
  readonly reason?: "not_running" | "mode_mismatch" | "image_mismatch";
}

export function planContainerTransition(input: {
  readonly running: boolean;
  readonly configuredMode: ContainerMode;
  readonly startedMode: string | undefined;
  readonly targetImage: string;
  readonly startedImage: string | undefined;
}): ContainerTransitionPlan {
  if (!input.running) {
    return { action: "start", reason: "not_running" };
  }
  if (input.startedMode !== input.configuredMode) {
    return { action: "recycle", reason: "mode_mismatch" };
  }
  if (input.startedImage !== input.targetImage) {
    return { action: "recycle", reason: "image_mismatch" };
  }
  return { action: "noop" };
}

export interface StoppableContainer {
  readonly running: boolean;
  signal(signo: number): void;
  monitor(): Promise<void>;
  destroy(error?: unknown): Promise<void>;
}

export async function stopContainerGracefully(
  container: StoppableContainer,
  options: {
    readonly drainTimeoutMs?: number;
    readonly postDestroyWaitMs?: number;
    readonly onDestroyError?: (err: unknown) => void;
  } = {},
): Promise<void> {
  if (!container.running) return;
  const drainTimeoutMs = options.drainTimeoutMs ?? 65_000;
  const postDestroyWaitMs = options.postDestroyWaitMs ?? 2_000;

  let signaled = false;
  try {
    container.signal(15);
    signaled = true;
  } catch {
    // Signal delivery failed; skip waiting on an undelivered SIGTERM and fall through to destroy.
  }

  if (signaled && container.running) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const exitWait = container.monitor().then(() => "exited").catch(() => "monitor_error");
      const timeoutWait = new Promise<string>(resolve => {
        timer = setTimeout(() => resolve("timeout"), drainTimeoutMs);
      });
      await Promise.race([exitWait, timeoutWait]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }

  if (container.running) {
    try {
      await container.destroy("graceful_stop_fallback");
    } catch (err) {
      options.onDestroyError?.(err);
    }
    if (container.running && postDestroyWaitMs > 0) {
      await new Promise(resolve => setTimeout(resolve, postDestroyWaitMs));
    }
  }
}

export const R2_RESTORED_MARKER_PATH = "/run/sns-r2-restored";

export interface ContainerReadinessProbes {
  readonly running: boolean;
  readonly startedMode: string;
  readonly probeWeb: () => Promise<boolean>;
  readonly probeRestored: () => Promise<boolean>;
}

/** Verifies the container has completed cold boot (web HTTP ready, plus R2 restore marker in active mode). */
export async function probeContainerReadiness(probes: ContainerReadinessProbes): Promise<boolean> {
  if (!probes.running) return false;
  const [webReady, restored] = await Promise.all([
    probes.probeWeb().catch(() => false),
    probes.startedMode === "active" ? probes.probeRestored().catch(() => false) : Promise.resolve(true),
  ]);
  return webReady && (probes.startedMode !== "active" || restored);
}

type OpKind = "ensure" | "restart";

export class ContainerLifecycleGate {
  private currentOp: { readonly kind: OpKind; readonly promise: Promise<void> } | undefined;

  async runEnsure(
    fn: () => Promise<void>,
    waitUntil?: (promise: Promise<unknown>) => void,
  ): Promise<void> {
    while (this.currentOp) {
      if (this.currentOp.kind === "ensure") {
        return this.currentOp.promise;
      }
      await this.currentOp.promise.catch(() => {});
    }
    const p = fn().finally(() => {
      if (this.currentOp?.promise === p) {
        this.currentOp = undefined;
      }
    });
    this.currentOp = { kind: "ensure", promise: p };
    waitUntil?.(p.catch(() => {}));
    return p;
  }

  async runRestart(
    fn: () => Promise<void>,
    waitUntil?: (promise: Promise<unknown>) => void,
  ): Promise<{ readonly joined: boolean }> {
    while (this.currentOp) {
      if (this.currentOp.kind === "restart") {
        await this.currentOp.promise;
        return { joined: true };
      }
      await this.currentOp.promise.catch(() => {});
    }
    const p = fn().finally(() => {
      if (this.currentOp?.promise === p) {
        this.currentOp = undefined;
      }
    });
    this.currentOp = { kind: "restart", promise: p };
    waitUntil?.(p.catch(() => {}));
    await p;
    return { joined: false };
  }
}
