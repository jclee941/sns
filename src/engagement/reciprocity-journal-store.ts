import { mkdir, readdir, readFile, stat, unlink } from "node:fs/promises";
import { basename, join } from "node:path";
import { writeFileAtomic } from "../config/atomic-file";
import { acquireAccountLock, type AccountLockPurpose } from "../config/file-lock";
import { coreAuthoritySelectsSqlite } from "../storage/core-authority-selection";
import { readCoreJournal, saveCoreJournal } from "../storage/core-storage";
import { createQualityCache } from "./account-quality";
import { parseDiscoverySkips, readDiscoverySkipFile, writeDiscoverySkipFile } from "./discovery-skip-memory";
import { parseFollowRecovery, readFollowRecoveryFile, writeFollowRecoveryFile } from "./follow-return-recovery-state";
import { createFollowerSnapshotFile } from "./follower-snapshot";
import { createFollowerScanPacingFile, parseFollowerScanPacing } from "./follower-scan-pacing";
import { NativeHistoryError } from "./native-history";
import { parseOwedSkips, readOwedSkipFile, writeOwedSkipFile } from "./owed-skips";
import {
  numericId,
  parseJournal,
  parseRecoverySkips,
  readRecoverySkipFile,
  writeRecoverySkipFile,
} from "./reciprocity-journal-parse";
import { preserve } from "./reciprocity-journal-transitions";
import type { ReciprocityJournal, ReciprocityStore } from "./reciprocity-journal-types";
import { ReciprocityStateError } from "./reciprocity-state-error";
import { invalid } from "./reciprocity-unresolved";
import { parseUnfollowSkips, readUnfollowSkipFile, writeUnfollowSkipFile } from "./unfollow-skips";

const ORPHAN_TMP_MIN_AGE_MS = 3_600_000;

function errno(error: unknown, code: string): boolean {
  return error instanceof Error && "code" in error && error.code === code;
}

/** Save failures retain the kernel lease for the rest of this process's life.
 * Supply observed receipts explicitly; never infer success, absence, or safe retries from elapsed time.
 */
export function createReciprocityStore(
  dataDir: string, accountId: string, options: { readonly accountNamespace?: "app" | "browser"; readonly now?: () => number;
    readonly lockPurpose?: AccountLockPurpose } = {},
): ReciprocityStore {
  const namespace = options.accountNamespace ?? "app";
  const now = options.now ?? Date.now;
  const path = journalFile(dataDir, accountId, namespace);
  const journalBase = basename(path);
  const orphanTempPattern = new RegExp(`^${journalBase.replaceAll(".", "\\.")}\\.[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\\.tmp$`);
  const skipPath = path.replace(/\.json$/, "-discovery-skips.json");
  const unfollowSkipPath = path.replace(/\.json$/, "-unfollow-skips.json");
  const owedSkipPath = path.replace(/\.json$/, "-owed-skips.json");
  const orderPath = path.replace(/\.json$/, "-discovery-order.json");
  const recoveryPath = path.replace(/\.json$/, "-follow-recovery.json");
  const recoverySkipPath = path.replace(/\.json$/, "-recovery-skips.json");
  const followerSnapshot = createFollowerSnapshotFile(path.replace(/\.json$/, "-follower-snapshot.json"), accountId);
  const followerScanPacing = createFollowerScanPacingFile(path.replace(/\.json$/, "-follower-scan-pacing.json"), accountId);
  let held: (() => Promise<void>) | null = null, writing = false, healthy = true;
  const read = async (): Promise<ReciprocityJournal> =>
    await readJournalFile(dataDir, accountId, namespace) ?? { version: 1, accountId, updatedAt: 0, entries: [] };

  /** Single lock/write-reentrancy/health guard for every account-lock-bound sidecar store. */
  async function guardedSidecarWrite(write: () => Promise<void>): Promise<void> {
    if (!held) throw new ReciprocityStateError("lock_required");
    if (writing) throw new ReciprocityStateError("busy");
    if (!healthy) throw new ReciprocityStateError("io");
    writing = true;
    try { await write(); }
    catch (error) {
      healthy = false;
      if (!(error instanceof Error)) throw error;
      throw new ReciprocityStateError("io");
    } finally { writing = false; }
  }

  function validatedSidecar<T>(
    readFn: () => Promise<readonly T[]>,
    parseFn: (value: unknown, id: string) => readonly T[] | null,
    writeFn: (entries: readonly T[]) => Promise<void>,
  ) {
    return {
      read: readFn,
      async save(entries: readonly T[]) {
        if (!held) throw new ReciprocityStateError("lock_required");
        if (writing) throw new ReciprocityStateError("busy");
        if (!healthy) throw new ReciprocityStateError("io");
        const parsed = parseFn({ version: 1, accountId, entries }, accountId);
        if (parsed === null) throw new ReciprocityStateError("invalid_input");
        await guardedSidecarWrite(() => writeFn(parsed));
      },
    };
  }

  return {
    read,
    followerSnapshot: {
      read: followerSnapshot.read,
      save: snapshot => guardedSidecarWrite(() => followerSnapshot.save(snapshot)),
    },
    followerScanPacing: {
      read: followerScanPacing.read,
      async save(pacing) {
        if (!held) throw new ReciprocityStateError("lock_required");
        if (writing) throw new ReciprocityStateError("busy");
        if (!healthy) throw new ReciprocityStateError("io");
        const parsed = parseFollowerScanPacing({ version: 1, accountId, pacing }, accountId);
        if (parsed === undefined) throw new ReciprocityStateError("invalid_input");
        await guardedSidecarWrite(() => followerScanPacing.save(parsed));
      },
    },
    accountQuality: createQualityCache(path.replace(/\.json$/, "-account-quality.json"), accountId),
    followReturnRecovery: validatedSidecar(
      () => readFollowRecoveryFile(recoveryPath, accountId),
      parseFollowRecovery,
      entries => writeFollowRecoveryFile(recoveryPath, accountId, entries),
    ),
    recoverySkips: validatedSidecar(
      () => readRecoverySkipFile(recoverySkipPath, accountId),
      parseRecoverySkips,
      entries => writeRecoverySkipFile(recoverySkipPath, accountId, entries),
    ),
    async advanceDiscoveryOrder() {
      if (!healthy) throw new ReciprocityStateError("io");
      let alternate = false;
      try { alternate = await readFile(orderPath, "utf8") === "1\n"; }
      catch (error) {
        if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
      }
      await mkdir(dataDir, { recursive: true, mode: 0o700 });
      await writeFileAtomic(orderPath, alternate ? "0\n" : "1\n", { sync: "file+dir" });
      return alternate;
    },
    discoverySkips: validatedSidecar(
      () => readDiscoverySkipFile(skipPath, accountId),
      parseDiscoverySkips,
      entries => writeDiscoverySkipFile(skipPath, accountId, entries),
    ),
    unfollowSkips: validatedSidecar(
      () => readUnfollowSkipFile(unfollowSkipPath, accountId),
      parseUnfollowSkips,
      entries => writeUnfollowSkipFile(unfollowSkipPath, accountId, entries),
    ),
    owedSkips: validatedSidecar(
      () => readOwedSkipFile(owedSkipPath, accountId),
      parseOwedSkips,
      entries => writeOwedSkipFile(owedSkipPath, accountId, entries),
    ),
    async save(journal, policy = {}) {
      if (!held) throw new ReciprocityStateError("lock_required");
      if (writing) throw new ReciprocityStateError("busy");
      if (!healthy) throw new ReciprocityStateError("io");
      writing = true;
      try {
        const next = parseJournal(journal, accountId);
        if (coreAuthoritySelectsSqlite(dataDir, ReciprocityStateError)) {
          let validationError: unknown;
          try {
            saveCoreJournal(dataDir, { namespace, accountId, raw: new TextEncoder().encode(JSON.stringify(next) + "\n") }, raw => {
              try {
                const current = raw === null ? { version: 1 as const, accountId, updatedAt: 0, entries: [] } :
                  parseJournalBytes(Buffer.from(raw).toString("utf8"), accountId, namespace);
                preserve(current, next, policy);
              } catch (error) { validationError = error; throw error; }
            });
          } catch (error) {
            if (error === validationError) throw error;
            healthy = false;
            if (!(error instanceof Error)) throw error;
            throw new ReciprocityStateError("io");
          }
          return;
        }
        preserve(await read(), next, policy);
        try {
          await writeFileAtomic(path, JSON.stringify(next) + "\n", { sync: "file+dir", syncDirectory: dataDir });
        } catch (error) {
          healthy = false;
          if (!(error instanceof Error)) throw error;
          throw new ReciprocityStateError("io");
        }
      } finally { writing = false; }
    },
    async lock() {
      if (held || writing) return false;
      if ((await read()).nativeExchange?.claims.some(row => row.status === "active")) return false;
      try {
        await mkdir(dataDir, { recursive: true });
        const release = await acquireAccountLock(dataDir, accountId, options.lockPurpose ?? `reciprocity-${namespace}`, now);
        if (!release) return false;
        // A prior writer could have committed a claim between the initial read and its exit.
        // Recheck under our own lease before handing any caller write authority.
        let claimed: boolean;
        try { claimed = (await read()).nativeExchange?.claims.some(row => row.status === "active") === true; }
        catch (error) { await release(); throw error; }
        if (claimed) { await release(); return false; }
        held = release;
      } catch (error) {
        if (error instanceof ReciprocityStateError || error instanceof NativeHistoryError) throw error;
        if (!(error instanceof Error)) throw error;
        throw new ReciprocityStateError("io");
      }
      try {
        const live = await stat(path);
        const current = now();
        for (const name of await readdir(dataDir)) {
          if (!orphanTempPattern.test(name)) continue;
          try {
            const candidate = join(dataDir, name), info = await stat(candidate);
            if (info.isFile() && info.mtimeMs < live.mtimeMs && current - info.mtimeMs >= ORPHAN_TMP_MIN_AGE_MS)
              await unlink(candidate);
          } catch {}
        }
      } catch {}
      return true;
    },
    async unlock() {
      if (!held) throw new ReciprocityStateError("lock_required");
      if (writing) throw new ReciprocityStateError("busy");
      if (!healthy) throw new ReciprocityStateError("io");
      const release = held;
      held = null;
      try { await release(); } catch (error) {
        if (!(error instanceof Error)) throw error;
        throw new ReciprocityStateError("io");
      }
    },
  };
}

function journalFile(dataDir: string, accountId: string, namespace: "app" | "browser"): string {
  if (!numericId(accountId) || (namespace !== "app" && namespace !== "browser"))
    throw new ReciprocityStateError("invalid_input");
  return join(dataDir, `reciprocity-${namespace === "browser" ? "browser-" : ""}${accountId}.json`);
}

async function readJournalFile(
  dataDir: string, accountId: string, namespace: "app" | "browser",
): Promise<ReciprocityJournal | null> {
  try {
    if (coreAuthoritySelectsSqlite(dataDir, ReciprocityStateError)) {
      const raw = readCoreJournal(dataDir, { namespace, accountId });
      return raw === null ? null : parseJournalBytes(Buffer.from(raw).toString("utf8"), accountId, namespace);
    }
    let raw: string;
    try { raw = await readFile(journalFile(dataDir, accountId, namespace), "utf8"); } catch (error) {
      if (errno(error, "ENOENT")) return null;
      throw error;
    }
    return parseJournalBytes(raw, accountId, namespace);
  } catch (error) {
    if (error instanceof SyntaxError) return invalid();
    if (error instanceof ReciprocityStateError || error instanceof NativeHistoryError || !(error instanceof Error)) throw error;
    throw new ReciprocityStateError("io");
  }
}

function parseJournalBytes(raw: string, accountId: string, namespace: "app" | "browser"): ReciprocityJournal {
  let value: unknown;
  try { value = JSON.parse(raw); } catch (error) {
    if (error instanceof SyntaxError) return invalid();
    throw error;
  }
  const journal = parseJournal(value, accountId);
  if (journal.nativeExchange !== undefined && journal.nativeExchange.binding.accountNamespace !== namespace)
    throw new NativeHistoryError("native_history_binding");
  return journal;
}

/** Distinguishes an existing valid account journal from the legacy empty-on-absence read. */
export async function hasReciprocityJournal(
  dataDir: string, accountId: string, options: { readonly accountNamespace?: "app" | "browser" } = {},
): Promise<boolean> {
  const namespace = options.accountNamespace ?? "app";
  journalFile(dataDir, accountId, namespace);
  return await readJournalFile(dataDir, accountId, namespace) !== null;
}
