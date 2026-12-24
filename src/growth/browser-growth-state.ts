import { mkdir, readFile, rename, rmdir } from "node:fs/promises";
import { writeFileAtomic } from "../config/atomic-file";
import { join } from "node:path";
import { isRecord as object, threadsId } from "../config/record";
import type { BrowserGrowthReading } from "../engagement/browser-growth";
import { kstDay } from "../config/kst";

export type BrowserGrowthAccount = { readonly accountId: string; readonly username: string; readonly accountNamespace?: "browser" };
export type BrowserGrowthPoint = {
  readonly capturedAt: number;
  readonly day: string;
  readonly followers: number;
  readonly insights: null;
  readonly period: null;
};
export type BrowserGrowthAttempt = BrowserGrowthReading & { readonly capturedAt: number };
export type BrowserGrowthState = BrowserGrowthAccount & {
  readonly version: 1;
  readonly source: "browser-ui";
  readonly capturedAt: number | null;
  readonly current: BrowserGrowthAttempt | null;
  readonly baseline: BrowserGrowthPoint | null;
  readonly latest: BrowserGrowthPoint | null;
  readonly daily: readonly BrowserGrowthPoint[];
  readonly netFollowers: number | null;
  readonly netFollowerPercent: number | null;
};
export class BrowserGrowthStateError extends Error {
  readonly name = "BrowserGrowthStateError";
  constructor(readonly reason: "invalid_state" | "account_mismatch" | "clock_rollback" | "lock_required" | "busy" | "io") {
    super(`Browser growth state failure: ${reason}`);
  }
}
const day = kstDay;
function invalid(): never { throw new BrowserGrowthStateError("invalid_state"); }
function count(value: unknown): number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : invalid();
}
function timestamp(value: unknown): number {
  const time = count(value);
  return time <= 8.64e15 - 86_400_000 ? time : invalid();
}
function errno(error: unknown, code: string): boolean {
  return error instanceof Error && "code" in error && error.code === code;
}
function attempt(value: unknown): BrowserGrowthAttempt {
  if (!object(value)) return invalid();
  const capturedAt = timestamp(value["capturedAt"]);
  switch (value["status"]) {
    case "available": return { status: "available", capturedAt, followers: count(value["followers"]) };
    case "unavailable": {
      const reason = value["reason"];
      switch (reason) {
        case "identity_mismatch": case "missing_counter": case "invalid_counter": case "loading": case "page_error":
        case "navigation_error": case "inspection_error": case "browser_error":
          return { status: "unavailable", capturedAt, reason };
        default: return invalid();
      }
    }
    default: return invalid();
  }
}
function point(value: unknown): BrowserGrowthPoint {
  if (!object(value) || value["insights"] !== null || value["period"] !== null) return invalid();
  const capturedAt = timestamp(value["capturedAt"]);
  if (value["day"] !== day(capturedAt)) return invalid();
  return { capturedAt, day: day(capturedAt), followers: count(value["followers"]), insights: null, period: null };
}
function parse(value: unknown, account: BrowserGrowthAccount): BrowserGrowthState {
  if (!object(value) || value["version"] !== 1 || value["source"] !== "browser-ui" || !Array.isArray(value["daily"])) return invalid();
  if (value["accountId"] !== account.accountId || value["username"] !== account.username ||
    value["accountNamespace"] !== account.accountNamespace) throw new BrowserGrowthStateError("account_mismatch");
  const current = value["current"] === null ? null : attempt(value["current"]);
  const baseline = value["baseline"] === null ? null : point(value["baseline"]);
  const latest = value["latest"] === null ? null : point(value["latest"]);
  const daily = Array.from<unknown, BrowserGrowthPoint>(value["daily"], point);
  const netFollowers = baseline && latest ? latest.followers - baseline.followers : null;
  const netFollowerPercent = baseline && baseline.followers > 0 && netFollowers !== null ? netFollowers / baseline.followers * 100 : null;
  if (value["capturedAt"] !== (current?.capturedAt ?? null) || value["netFollowers"] !== netFollowers ||
    value["netFollowerPercent"] !== netFollowerPercent || daily.length > 30) return invalid();
  if (baseline && latest && current) {
    if (baseline.capturedAt > latest.capturedAt || latest.capturedAt > current.capturedAt ||
      JSON.stringify(daily.at(-1)) !== JSON.stringify(latest) ||
      daily.some((p, index) => p.capturedAt < baseline.capturedAt || p.capturedAt > latest.capturedAt ||
        (index > 0 && p.day <= (daily[index - 1]?.day ?? "")))) return invalid();
  } else if (baseline || latest || daily.length) return invalid();
  if (current) switch (current.status) {
    case "available":
      if (!latest || latest.followers !== current.followers || latest.capturedAt !== current.capturedAt) return invalid();
      break;
    case "unavailable": break;
    default: { const impossible: never = current; return impossible; }
  }
  return { version: 1, source: "browser-ui", ...account, capturedAt: current?.capturedAt ?? null,
    current, baseline, latest, daily, netFollowers, netFollowerPercent };
}

/** Exclusive directory lock, immutable first observation, atomic synced replacement.
 * A failed write retains unhealthy ownership for inspection; no lock is reclaimed by age.
 */
export function createBrowserGrowthStore(dataDir: string, account: BrowserGrowthAccount, io: { readonly rename: typeof rename } = { rename }) {
  if (!threadsId(account.accountId) || !/^[a-z0-9._]{1,30}$/.test(account.username) ||
    (account.accountNamespace !== undefined && account.accountNamespace !== "browser")) return invalid();
  const path = join(dataDir, `browser-growth-${account.accountNamespace === "browser" ? "browser-" : ""}${account.accountId}.json`), lockPath = `${path}.lock`;
  let held = false, writing = false, healthy = true;
  const empty = (): BrowserGrowthState => ({ version: 1, source: "browser-ui", ...account, capturedAt: null,
    current: null, baseline: null, latest: null, daily: [], netFollowers: null, netFollowerPercent: null });
  /** Same account id and namespace stored under another username: a previous browser identity, never this account's history. */
  const foreignUsername = (value: unknown): string | null => object(value) && value["accountId"] === account.accountId &&
    value["accountNamespace"] === account.accountNamespace && typeof value["username"] === "string" &&
    /^[a-z0-9._]{1,30}$/.test(value["username"]) && value["username"] !== account.username ? value["username"] : null;
  const load = async (): Promise<{ readonly state: BrowserGrowthState; readonly foreign: string | null }> => {
    try {
      const value: unknown = JSON.parse(await readFile(path, "utf8"));
      const foreign = foreignUsername(value);
      return foreign === null ? { state: parse(value, account), foreign } : { state: empty(), foreign };
    } catch (error) {
      if (errno(error, "ENOENT")) return { state: empty(), foreign: null };
      if (error instanceof SyntaxError) return invalid();
      throw error;
    }
  };
  const read = async (): Promise<BrowserGrowthState> => (await load()).state;
  return {
    read,
    async lock(): Promise<boolean> {
      if (held || writing) return false;
      try { await mkdir(dataDir, { recursive: true }); await mkdir(lockPath, { mode: 0o700 }); held = true; return true; }
      catch (error) { if (errno(error, "EEXIST")) return false; throw error; }
    },
    async unlock(): Promise<void> {
      if (!held) throw new BrowserGrowthStateError("lock_required");
      if (writing) throw new BrowserGrowthStateError("busy");
      if (!healthy) throw new BrowserGrowthStateError("io");
      await rmdir(lockPath);
      held = false;
    },
    async record(input: unknown): Promise<BrowserGrowthState> {
      if (!held) throw new BrowserGrowthStateError("lock_required");
      if (writing) throw new BrowserGrowthStateError("busy");
      if (!healthy) throw new BrowserGrowthStateError("io");
      if (!object(input) || input["source"] !== "browser-ui") return invalid();
      if (input["accountId"] !== account.accountId || input["username"] !== account.username ||
        input["accountNamespace"] !== account.accountNamespace) {
        throw new BrowserGrowthStateError("account_mismatch");
      }
      const current = attempt(input);
      writing = true;
      try {
        const { state: previous, foreign } = await load();
        // Refuse to merge another username's measurements: keep that file for inspection and start this account's own history.
        if (foreign !== null) await io.rename(path, `${path}.username-${foreign}`);
        if (current.capturedAt < (previous.capturedAt ?? 0)) throw new BrowserGrowthStateError("clock_rollback");
        let next: BrowserGrowthState;
        switch (current.status) {
          case "unavailable": next = { ...previous, capturedAt: current.capturedAt, current }; break;
          case "available": {
            const latest: BrowserGrowthPoint = { capturedAt: current.capturedAt, day: day(current.capturedAt),
              followers: current.followers, insights: null, period: null };
            const baseline = previous.baseline ?? latest, netFollowers = latest.followers - baseline.followers;
            next = { ...previous, capturedAt: current.capturedAt, current, baseline, latest,
              daily: [...previous.daily.filter(p => p.day !== latest.day), latest].slice(-30),
              netFollowers, netFollowerPercent: baseline.followers === 0 ? null : netFollowers / baseline.followers * 100 };
            break;
          }
          default: { const impossible: never = current; return impossible; }
        }
        try {
          await writeFileAtomic(path, JSON.stringify(next) + "\n", {
            sync: "file+dir", syncDirectory: dataDir, move: (source, target) => io.rename(source, target),
          });
        } catch (error) {
          healthy = false;
          if (!(error instanceof Error)) throw error;
          throw new BrowserGrowthStateError("io");
        }
        return next;
      } finally { writing = false; }
    },
  };
}
