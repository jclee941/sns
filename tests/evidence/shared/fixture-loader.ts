import type { Sdk } from "../../../src/engagement/browser";

let runtime: Sdk | null = null;
export function setRuntime(value: Sdk | null): void { runtime = value; }
export async function loadOmowright(): Promise<{ readonly omowright: Sdk }> {
  if (!runtime) throw new TypeError("Fixture runtime is not initialized");
  return { omowright: runtime };
}
