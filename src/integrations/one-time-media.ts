import { createHash, randomBytes } from "node:crypto";
import { mkdir, readFile, rm } from "node:fs/promises";
import { writeFileAtomic } from "../config/atomic-file";
import { join } from "node:path";

/** Directory under the shared data root: only the approved Graph publisher writes it and only the web route reads it. */
export const GRAPH_STAGE = "graph-stage";
/** One-time capability route; a sub-path, so the static `/media/*` directory keeps serving its single-segment files. */
export const ONCE_ROUTE = "/media/once/:name";
export const MAX_TTL_MS = 15 * 60_000;
const TTL_MS = 10 * 60_000;
/** 32 random bytes in base64url (256 bits) and the image extension; nothing else is ever looked up. */
const NAME = /^([A-Za-z0-9_-]{43})\.(jpg|png)$/;
const EXTENSION = { "image/jpeg": "jpg", "image/png": "png" } as const;
export type OnceMimeType = keyof typeof EXTENSION;
export interface OnceMedia { readonly bytes: Uint8Array; readonly sha256: string; readonly mimeType: OnceMimeType }
export interface StagedOnce { readonly path: string; readonly expiresAt: number }
interface Manifest { readonly sha256: string; readonly mimeType: OnceMimeType; readonly expiresAt: number }

const sha256 = (bytes: Uint8Array): string => createHash("sha256").update(bytes).digest("hex");
const notFound = (): Response => new Response("Not Found", { status: 404, headers: { "Cache-Control": "no-store" } });
const safeTime = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value > 0;

function manifest(value: unknown): Manifest | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const { version, sha256: hash, mimeType, stagedAt, expiresAt } = Object.fromEntries(Object.entries(value));
  return version === 1 && typeof hash === "string" && /^[0-9a-f]{64}$/.test(hash) &&
    (mimeType === "image/jpeg" || mimeType === "image/png") && safeTime(stagedAt) && safeTime(expiresAt) &&
    expiresAt > stagedAt && expiresAt - stagedAt <= MAX_TTL_MS ? { sha256: hash, mimeType, expiresAt } : null;
}
/** Removes every staged entry; the route then answers 404 for all of them. */
export async function clearStage(dir: string): Promise<void> {
  await rm(dir, { recursive: true, force: true });
}

/** Replaces any leftover entry with one unguessable name: the bytes first, then the manifest that makes them servable. */
export async function stageOnce(dir: string, media: OnceMedia, now: number): Promise<StagedOnce> {
  return (await stageManyOnce(dir, [media], now))[0]!;
}

/** A carousel's capability entries share one cleanup boundary and TTL. Never clear an earlier slide while adding the next. */
export async function stageManyOnce(dir: string, media: readonly OnceMedia[], now: number): Promise<readonly StagedOnce[]> {
  if (media.length < 1 || media.length > 7 || media.some(item => sha256(item.bytes) !== item.sha256)) throw new Error("invalid_stage");
  await clearStage(dir);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const staged: StagedOnce[] = [];
  for (const item of media) {
    const token = randomBytes(32).toString("base64url"), name = `${token}.${EXTENSION[item.mimeType]}`, expiresAt = now + TTL_MS;
    await writeFileAtomic(join(dir, name), item.bytes);
    await writeFileAtomic(join(dir, `${token}.json`), JSON.stringify({ version: 1, sha256: item.sha256, mimeType: item.mimeType, stagedAt: now, expiresAt }));
    staged.push({ path: ONCE_ROUTE.replace(":name", name), expiresAt });
  }
  return staged;
}

/** Exactly one staged, unexpired JPEG or PNG whose bytes still hash to the recorded value; everything else is a no-store 404. */
export async function serveOnce(dir: string, name: string, now: number): Promise<Response> {
  const match = NAME.exec(name);
  if (match === null) return notFound();
  try {
    const entry = manifest(JSON.parse(await readFile(join(dir, `${match[1]}.json`), "utf8")));
    if (entry === null || EXTENSION[entry.mimeType] !== match[2] || now >= entry.expiresAt) return notFound();
    const bytes = await readFile(join(dir, name));
    if (sha256(bytes) !== entry.sha256) return notFound();
    return new Response(bytes, { headers: { "Content-Type": entry.mimeType, "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" } });
  } catch (error) {
    // A missing, half-removed or unreadable entry is simply not servable.
    if (error instanceof SyntaxError || (error instanceof Error && "code" in error)) return notFound();
    throw error;
  }
}
