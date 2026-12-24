import { AsyncLocalStorage } from "node:async_hooks";

/** Only the FIFO native exchange enters this scope. Nested reads/retries spend the same
 * allowance; other holders (including standalone comments and invitations) have their own policies. */
export const EXCHANGE = {
  hold: 600_000, release: 30_000, cleanupStep: 5_000,
  read: 45_000, command: 45_000, navigation: 15_000, dispatch: 25_000,
  effect: 60_000, plan: 45_000, select: 60_000, generation: 90_000, minGeneration: 30_000, local: 5_000,
} as const;
export const settlement = (effects: number) => EXCHANGE.plan + effects * EXCHANGE.effect + EXCHANGE.local;
export const invitationTarget = EXCHANGE.plan + EXCHANGE.minGeneration + settlement(4);
export const invitationScan = EXCHANGE.read + EXCHANGE.select + invitationTarget;
export class ExchangeDeadline extends Error {}
type Window = { readonly now: () => number; readonly until: number };
const windows = new AsyncLocalStorage<Window>();
export const exchangeActive = () => windows.getStore() !== undefined;
export function exchangeRemaining(): number {
  const w = windows.getStore();
  return w ? w.until - w.now() : Infinity;
}
export function requireExchange(ms: number): void {
  if (exchangeRemaining() < ms) throw new ExchangeDeadline();
}
export function inExchange<T>(now: () => number, workDeadline: number, work: () => T): T {
  const wall = now(), mono = performance.now();
  // A wall-clock correction must not buy new lock time. Keep the journal's wall clock unchanged.
  return windows.run({ now: () => Math.max(now(), wall + performance.now() - mono), until: workDeadline }, work);
}
/** No controller/effect race. Sub-windows are enforced at the leaves and before durable reservation. */
export function exchangeStage<T>(ms: number, work: () => T): T {
  const w = windows.getStore();
  if (!w) return work();
  requireExchange(1);
  return inExchange(w.now, Math.min(w.until, w.now() + ms), work);
}
/** Observe one SDK/reader leaf, never an orchestration that can resume and initiate an effect.
 * No cancellation signal, target close, or retry is issued by this timer. */
export async function observeWithin<T>(ms: number, leaf: () => Promise<T>): Promise<T> {
  if (ms <= 0) throw new ExchangeDeadline();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([leaf(), new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new ExchangeDeadline()), Math.ceil(ms));
    })]);
  } finally { clearTimeout(timer); }
}
export function exchangeRead<T>(leaf: () => Promise<T>, cap: number = EXCHANGE.command): Promise<T> {
  return exchangeActive() ? observeWithin(Math.min(exchangeRemaining(), cap), leaf) : leaf();
}
/** Cleanup must still run with a spent work window. Each SDK disposal has its own slot. */
export function exchangeCleanup<T>(leaf: () => Promise<T>): Promise<T> {
  return exchangeActive() ? observeWithin(EXCHANGE.cleanupStep, leaf).catch(error => {
    // Cleanup failure is an operational fault, not neutral admission deferral.
    if (error instanceof ExchangeDeadline) throw new Error("native_cleanup_timeout");
    throw error;
  }) : leaf();
}
