import { mkdir, readFile } from "node:fs/promises";
import { writeFileAtomic } from "../config/atomic-file";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { isRecord as object } from "../config/record";
import type { ReviewAccount } from "./review-types";

const pathOf = (dataDir: string, accountId: string): string => join(dataDir, `card-auto-preview-${accountId}.json`);
/** Non-authorizing policy projection: the generator learns preview wording without mounting publisher credentials. */
export async function writeAutomaticCardPreviewPolicy(dataDir: string, account: ReviewAccount, enabled: boolean,
  dealsEnabled = false, dailyEnabled = false, webtoonEnabled = false, storyEnabled = false): Promise<void> {
  const path = pathOf(dataDir, account.id), text = JSON.stringify({ version: 1, account, enabled, dealsEnabled, dailyEnabled, webtoonEnabled, storyEnabled }) + "\n";
  try { if (await readFile(path, "utf8") === text) return; }
  catch (error) { if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error; }
  await mkdir(dataDir, { recursive: true });
  await writeFileAtomic(path, text);
}
export type PreviewGrants = Readonly<Record<"card" | "deal" | "daily" | "webtoon" | "story", boolean>>;

/** Read the projection once. Delivery decisions require the whole account binding. Health checks only know its id. */
async function readProjection(dataDir: string, account: ReviewAccount | string): Promise<PreviewGrants | null> {
  const id = typeof account === "string" ? account : account.id;
  let text: string;
  try { text = await readFile(pathOf(dataDir, id), "utf8"); }
  catch (error) { if (error instanceof Error && "code" in error && error.code === "ENOENT") return null; throw error; }
  const value: unknown = JSON.parse(text);
  if (!object(value) || value.version !== 1 || !object(value.account) || value.account.id !== id ||
    typeof account !== "string" && !isDeepStrictEqual(value.account, account)) return null;
  return { card: value.enabled === true, deal: value.dealsEnabled === true, daily: value.dailyEnabled === true,
    webtoon: value.webtoonEnabled === true, story: value.storyEnabled === true };
}

export const scheduledPreviewGrants = (dataDir: string, account: ReviewAccount) => readProjection(dataDir, account);

export async function automaticCardPreviewEnabled(dataDir: string, account: ReviewAccount,
  kind: keyof PreviewGrants = "card"): Promise<boolean> {
  return (await scheduledPreviewGrants(dataDir, account))?.[kind] === true;
}

/** Read-only reporting hint. Never use an id-only match to decide whether to send content. */
export async function readAutomaticCardPreviewGrants(dataDir: string, accountId: string): Promise<PreviewGrants | null> {
  try { return await readProjection(dataDir, accountId); }
  catch { return null; }
}
