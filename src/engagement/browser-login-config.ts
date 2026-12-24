import { constants } from "node:fs";
import { lstat, open, realpath } from "node:fs/promises";
import { dirname, isAbsolute, resolve } from "node:path";
import { ENV_PATH, parseEnv } from "../config/env";
import { resolveBrowserAccount } from "../config/personas";

export class BrowserLoginConfigError extends Error {
  readonly name = "BrowserLoginConfigError";
  constructor(readonly reason: "eunji_only" | "binding" | "revision" | "secret_file" | "credentials" | "config_changed") {
    super(`Browser login configuration: ${reason}`);
  }
}
export type BrowserLoginConfig = {
  readonly accountId: string;
  readonly username: string;
  readonly webId: string;
  readonly revision: number;
  readonly envPath: string;
};
export function autoLoginEnabled(file: Readonly<Record<string, string>>): boolean {
  return file["SNS_PERSONA"] === "eunji" && file["SNS_EUNJI_AUTO_LOGIN_ENABLED"] === "true" &&
    (process.env["SNS_EUNJI_AUTO_LOGIN_ENABLED"] === undefined || process.env["SNS_EUNJI_AUTO_LOGIN_ENABLED"] === "true");
}
/** Explicit runtime-file web binding; neither the observed viewer nor the app ID is a fallback. */
export function browserLoginConfig(file: Readonly<Record<string, string>>, envPath = ENV_PATH): BrowserLoginConfig {
  if (file["SNS_PERSONA"] !== "eunji") throw new BrowserLoginConfigError("eunji_only");
  const binding = resolveBrowserAccount(file), webId = file["SNS_BROWSER_ACCOUNT_ID"];
  if (!webId || !/^[1-9]\d{0,63}$/.test(webId) || file["THREADS_USERNAME"] !== binding.username) {
    throw new BrowserLoginConfigError("binding");
  }
  const revision = Number(file["SNS_EUNJI_LOGIN_INPUT_REVISION"]);
  if (!Number.isSafeInteger(revision) || revision < 1) throw new BrowserLoginConfigError("revision");
  if (!isAbsolute(envPath) || resolve(envPath) !== envPath) throw new BrowserLoginConfigError("secret_file");
  return { accountId: binding.accountId, username: binding.username, webId, revision, envPath };
}
export type LoginCredentials = { readonly username: string; readonly password: string };
/** Read selected fields only at the confirmed direct-form boundary. Never return the containing environment. */
export async function readLoginCredentials(config: BrowserLoginConfig): Promise<LoginCredentials> {
  try {
    // Reject aliases, writable ancestors, symlinks and nonregular files before reading any bytes.
    if (await realpath(config.envPath) !== config.envPath) throw new BrowserLoginConfigError("secret_file");
    for (let parent = dirname(config.envPath); ; parent = dirname(parent)) {
      const stat = await lstat(parent);
      if ((stat.uid !== 0 && stat.uid !== process.getuid?.()) || (stat.mode & 0o022) !== 0 && (stat.mode & 0o1000) === 0) {
        throw new BrowserLoginConfigError("secret_file");
      }
      if (parent === dirname(parent)) break;
    }
    const handle = await open(config.envPath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const stat = await handle.stat();
      if (!stat.isFile() || stat.nlink !== 1 || (stat.mode & 0o077) !== 0 || stat.size > 65_536 ||
        (stat.uid !== 0 && stat.uid !== process.getuid?.())) throw new BrowserLoginConfigError("secret_file");
      const file = parseEnv(await handle.readFile("utf8")), current = browserLoginConfig(file, config.envPath);
      if (current.accountId !== config.accountId || current.username !== config.username || current.webId !== config.webId ||
        current.revision !== config.revision) throw new BrowserLoginConfigError("config_changed");
      const username = file["SNS_EUNJI_LOGIN_USERNAME"], password = file["SNS_EUNJI_LOGIN_PASSWORD"];
      if (!username || !password || username.length > 320 || password.length > 1024 ||
        /[\0\r\n]/.test(username + password)) throw new BrowserLoginConfigError("credentials");
      return { username, password };
    } finally { await handle.close(); }
  } catch (error) {
    if (error instanceof BrowserLoginConfigError) throw error;
    // This is the secret-provider boundary: filesystem errors never escape with arbitrary input.
    throw new BrowserLoginConfigError("secret_file");
  }
}
