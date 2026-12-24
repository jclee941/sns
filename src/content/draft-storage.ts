import { link, mkdir, open, readdir, readFile, unlink } from "node:fs/promises";
import { writeFileAtomic } from "../config/atomic-file";
import { join } from "node:path";
import type { PersonaId } from "../config/personas";
import { createReciprocityStore } from "../engagement/reciprocity-journal";
import { coreAuthoritySelectsSqlite, runCoreStorage } from "../storage/core-authority-selection";
import { readCoreDrafts, saveCoreDraft } from "../storage/core-storage";
import { NormalPostError } from "./normal-post-error";
import type { NormalDraft } from "./normal-posts";

export type StoredDraft = { readonly filename: string; readonly value: unknown };
/** The legacy CLI mutates its loaded view; missing optional fields stay missing. */
export type LegacyDraft = {
  id: string;
  createdAt: string;
  topic?: string;
  note?: string;
  productId?: string;
  kind?: "ad" | "normal";
  persona?: PersonaId;
  normalStyle?: string;
  normalTheme?: string;
  ownerReview?: unknown;
  links: string[];
  images: string[];
  topicTag?: string;
  main: string;
  reply: string;
  status: NormalDraft["status"];
  mainId?: string;
  mainPermalink?: string;
  mainAttemptedAt?: string;
  mainPublishedAt?: string;
  replyId?: string;
  publishedAt?: string;
};
export interface LegacyDraftReader { read(): Promise<LegacyDraft[]> }
export interface LegacyDraftStore extends LegacyDraftReader {
  lock(): Promise<boolean>;
  save(draft: LegacyDraft, previous?: LegacyDraft): Promise<void>;
  unlock(): Promise<void>;
}
function errno(error: unknown, code: string): boolean {
  return error instanceof Error && "code" in error && error.code === code;
}
/** Sorted shared collection, without account credentials or domain-specific projection. */
export async function readStoredDrafts(dataDir: string): Promise<readonly StoredDraft[]> {
  if (coreAuthoritySelectsSqlite(dataDir, NormalPostError)) {
    const rows = runCoreStorage(NormalPostError, () => readCoreDrafts(dataDir));
    return rows.map(row => ({
      filename: row.filename, value: JSON.parse(Buffer.from(row.raw).toString("utf8")),
    }));
  }
  const directory = join(dataDir, "drafts");
  let names: string[];
  try { names = await readdir(directory); }
  catch (error) { if (errno(error, "ENOENT")) return []; throw error; }
  const rows: StoredDraft[] = [];
  for (const filename of names.filter(name => name.endsWith(".json")).sort()) {
    const value: unknown = JSON.parse(await readFile(join(directory, filename), "utf8"));
    rows.push({ filename, value });
  }
  return rows;
}
/** One byte persistence owner for normal and legacy views, using the existing account lock. */
export function createDraftStorage(dataDir: string, accountId: string, lockPurpose: "normal-drafts" | "legacy-drafts" = "normal-drafts") {
  const directory = join(dataDir, "drafts"), account = createReciprocityStore(dataDir, accountId, { lockPurpose });
  let held = false, healthy = true;
  return {
    async lock(): Promise<boolean> {
      if (held || !healthy) return false;
      if (!await account.lock()) return false;
      held = true;
      return true;
    },
    async save(draft: { readonly id: string }, previous: { readonly id: string } | undefined, validate: () => void): Promise<void> {
      if (!held) throw new NormalPostError("lock_required");
      if (!healthy) throw new NormalPostError("io");
      validate();
      const path = join(directory, `${draft.id}.json`);
      try {
        if (coreAuthoritySelectsSqlite(dataDir, NormalPostError)) {
          saveCoreDraft(dataDir, { filename: `${draft.id}.json`, id: draft.id,
            raw: new TextEncoder().encode(JSON.stringify(draft, null, 2) + "\n") }, current => {
            if (previous) {
              if (current === null) throw new NormalPostError("io");
              if (previous.id !== draft.id ||
                JSON.stringify(JSON.parse(Buffer.from(current).toString("utf8"))) !== JSON.stringify(previous))
                throw new NormalPostError("history_conflict");
            } else if (current !== null) throw new NormalPostError("io");
          });
          return;
        }
        if (previous && (previous.id !== draft.id ||
          JSON.stringify(JSON.parse(await readFile(path, "utf8"))) !== JSON.stringify(previous))) {
          throw new NormalPostError("history_conflict");
        }
        await mkdir(directory, { recursive: true });
        await writeFileAtomic(path, JSON.stringify(draft, null, 2) + "\n", {
          sync: "file",
          // New drafts must not replace an existing name, even if a competing writer bypassed the lock.
          move: previous ? undefined : async (temporary, destination) => {
            await link(temporary, destination);
            await unlink(temporary);
          },
        });
        for (const parent of [directory, dataDir]) {
          const handle = await open(parent, "r");
          try { await handle.sync(); } finally { await handle.close(); }
        }
      } catch (error) {
        healthy = false;
        if (error instanceof NormalPostError || !(error instanceof Error)) throw error;
        throw new NormalPostError("io");
      }
    },
    async unlock(): Promise<void> {
      if (!held) throw new NormalPostError("lock_required");
      if (!healthy) throw new NormalPostError("io");
      await account.unlock();
      held = false;
    },
  };
}
