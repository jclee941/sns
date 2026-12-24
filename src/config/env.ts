import { lstat, rename } from "node:fs/promises";
import { resolve } from "node:path";
import { writeFileAtomic } from "./atomic-file";
import { acquireFileLock } from "./file-lock";

export const DEFAULT_DATA_DIR = resolve(import.meta.dir, "../..");
export const ENV_PATH = process.env.SNS_ENV_PATH ?? `${process.env.HOME}/.env`;

const ENV_KEY = /^[A-Za-z_][A-Za-z0-9_]*$/;

export function parseEnv(text: string): Record<string, string> {
  const env: Record<string, string> = {};
  for (const rawLine of text.split("\n")) {
    const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
    const m = line.match(/^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/);
    if (m && m[1] !== undefined && m[2] !== undefined) env[m[1]] = m[2];
  }
  return env;
}

export async function readEnv(path: string = ENV_PATH): Promise<Record<string, string>> {
  return parseEnv(await Bun.file(path).text());
}

export function applyEnvUpdates(text: string, updates: Record<string, string>): string {
  let next = text.replace(/\r\n?/g, "\n");
  for (const [key, value] of Object.entries(updates)) {
    if (!ENV_KEY.test(key)) throw new RangeError(`Invalid env key: ${key}`);
    if (/[\r\n]/.test(value)) throw new RangeError(`Invalid env value for ${key}`);
    const line = `${key}=${value}`;
    const lines = next.split("\n");
    const trailingNewline = next.endsWith("\n");
    if (trailingNewline) lines.pop();
    const prefix = `${key}=`;
    let replaced = false;
    const filtered: string[] = [];
    for (const current of lines) {
      if (current.startsWith(prefix)) {
        if (!replaced) {
          filtered.push(line);
          replaced = true;
        }
        continue;
      }
      filtered.push(current);
    }
    if (!replaced) filtered.push(line);
    next = filtered.join("\n") + "\n";
  }
  return next;
}

export async function readEnvText(path: string): Promise<string | null> {
  const file = Bun.file(path);
  return (await file.exists()) ? file.text() : null;
}

export class EnvStateError extends Error {
  constructor(readonly reason: "busy" | "changed") { super(`Environment update failed: ${reason}`); }
}

/** Every writer shares the stable flock inode; legacy fences require separate authorized recovery. */
async function locked<T>(path: string, work: () => Promise<T>): Promise<T> {
  const refuseLegacyFence = async () => {
    try { await lstat(path + ".lock"); }
    catch (error) {
      if (error instanceof Error && "code" in error && error.code === "ENOENT") return;
      throw error;
    }
    throw new EnvStateError("busy");
  };
  await refuseLegacyFence();
  const lock = await acquireFileLock(path + ".flock", { wait: false });
  if (lock === null) throw new EnvStateError("busy");
  try {
    await refuseLegacyFence();
    return await work();
  } finally { await lock.close(); }
}

type ReplaceOptions = { readonly move?: typeof rename; readonly expectedText?: string | null };
async function replace(path: string, text: string, move: typeof rename): Promise<void> {
  await writeFileAtomic(path, text, { sync: "file+dir", move });
}

/** Compare the last validated snapshot under lock, then atomically replace without losing newer holds. */
export async function replaceEnvFile(path: string, text: string, options: ReplaceOptions = {}): Promise<void> {
  await locked(path, async () => {
    if (options.expectedText !== undefined && await readEnvText(path) !== options.expectedText) throw new EnvStateError("changed");
    await replace(path, text, options.move ?? rename);
  });
}

/** Compute dependent updates from the fresh file while holding the same lock as credential writers. */
export async function upsertEnv(updates: Record<string, string> | ((env: Readonly<Record<string, string>>) =>
  Record<string, string> | Promise<Record<string, string>>), path: string = ENV_PATH): Promise<void> {
  await locked(path, async () => {
    const text = await Bun.file(path).text(), env = parseEnv(text);
    const changed = { ...(typeof updates === "function" ? await updates(env) : updates) };
    // Legacy shared-only writers have unknown provider provenance, even below a longer web wait.
    const shared = changed["SNS_ENGAGEMENT_RETRY_AT"];
    if (typeof updates !== "function" && shared !== undefined && changed["SNS_WEB_RETRY_AT"] === undefined &&
      Number(shared) > Number(changed["SNS_GRAPH_RETRY_AT"] ?? "0")) changed["SNS_GRAPH_RETRY_AT"] = shared;
    // Static Graph/legacy writers may have computed their deadlines before acquiring this lock.
    for (const key of ["SNS_ENGAGEMENT_RETRY_AT", "SNS_WEB_RETRY_AT", "SNS_GRAPH_RETRY_AT", "SNS_FOLLOW_RETRY_AT"]) {
      if (changed[key] !== undefined && env[key] !== undefined && Number(env[key]) > Number(changed[key])) changed[key] = env[key];
    }
    if (Object.keys(changed).length > 0) await replace(path, applyEnvUpdates(text, changed), rename);
  });
}
