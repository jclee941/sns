import { lstat, stat } from "node:fs/promises";
import { writeFileAtomic } from "../config/atomic-file";
import { dirname, join } from "node:path";
import { parseArgs } from "node:util";
import { ENV_PATH, readEnv } from "../config/env";
import { PersonaConfigError, resolveBrowserAccount } from "../config/personas";
import { exportChromeSession } from "./chrome-session";
import { loadThreadsSession, ThreadsSessionError } from "./threads-session";
import type { ThreadsSession, WebAccount } from "./threads-session";

export interface RefreshPorts {
  readonly envPath: string;
  /** The session browser's user-data directory, mounted read-only. */
  readonly profileDir: string;
  readonly now: () => number;
}
export interface RefreshResult { readonly code: 0 | 1; readonly value: Readonly<Record<string, unknown>> }

const COOKIE_DATABASES = ["Default/Network/Cookies", "Default/Cookies"] as const;
const missing = (error: unknown): boolean => error instanceof Error && "code" in error && error.code === "ENOENT";

async function cookieDatabase(profileDir: string): Promise<string | null> {
  for (const relative of COOKIE_DATABASES) {
    const path = join(profileDir, relative);
    try {
      if ((await stat(path)).isFile()) return path;
    } catch (error) {
      if (!missing(error)) throw error;
    }
  }
  return null;
}

async function currentSession(path: string, account: WebAccount, now: number): Promise<ThreadsSession | null> {
  try {
    await lstat(path);
  } catch (error) {
    if (missing(error)) return null;
    throw error;
  }
  try {
    return await loadThreadsSession(path, account, now);
  } catch (error) {
    if (error instanceof ThreadsSessionError && error.reason === "expired") return null;
    throw error;
  }
}

/** `run [--execute]`: copies the always-on session browser's current Eunji login into the protected web session file the HTTP
 * workers load. It never logs in, never prints cookie values and never touches provider holds or any environment key. */
export async function runWebSessionRefresh(args: readonly string[], ports: RefreshPorts): Promise<RefreshResult> {
  const refuse = (reason: string): RefreshResult => ({ code: 1, value: { status: "refused", reason } });
  try {
    const { values, positionals } = parseArgs({ args: [...args], strict: true, allowPositionals: true,
      options: { execute: { type: "boolean", default: false } } });
    if (positionals.length !== 1 || positionals[0] !== "run") return refuse("invalid_arguments");
    const env = await readEnv(ports.envPath);
    const binding = resolveBrowserAccount(env);
    if (binding.persona !== "eunji") return refuse("account");
    const account = { webId: env["SNS_BROWSER_ACCOUNT_ID"] ?? "", username: binding.username };
    const sessionPath = env["SNS_WEB_SESSION_PATH"] ?? "/state/web-session-eunji.json";
    const database = await cookieDatabase(ports.profileDir);
    if (database === null) return refuse("profile_missing");
    const now = ports.now(), session = exportChromeSession(database, account, now);
    const current = await currentSession(sessionPath, account, now);
    const summary = { expiresAt: new Date(session.expiresAt).toISOString() };
    if (current?.cookie === session.cookie && current.expiresAt === session.expiresAt) {
      return { code: 0, value: { status: "unchanged", ...summary } };
    }
    if (!values.execute) return { code: 0, value: { status: "planned", ...summary } };
    await writeFileAtomic(sessionPath, JSON.stringify(session), {
      sync: "file", tempPrefix: join(dirname(sessionPath), ".web-session-"),
    });
    return { code: 0, value: { status: "refreshed", ...summary } };
  } catch (error) {
    if (error instanceof ThreadsSessionError || error instanceof PersonaConfigError) return refuse(error.reason);
    if (error instanceof Error) return refuse("file");
    throw error;
  }
}

if (import.meta.main) {
  const result = await runWebSessionRefresh(Bun.argv.slice(2), {
    envPath: ENV_PATH, profileDir: process.env["SNS_SESSION_BROWSER_PROFILE"] ?? "/browser-profile", now: Date.now });
  console.log(JSON.stringify(result.value));
  process.exitCode = result.code;
}
