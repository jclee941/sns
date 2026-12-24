import { readFile } from "node:fs/promises";
import { writeFileAtomic } from "../config/atomic-file";
import { join } from "node:path";
import type { BrowserLoginConfig } from "./browser-login-config";

export class BrowserLoginStateError extends Error {
  readonly name = "BrowserLoginStateError";
  constructor() { super("Browser login attempt state unavailable"); }
}
type Attempt = {
  readonly version: 1;
  readonly accountId: string;
  readonly username: string;
  readonly webId: string;
  readonly revision: number;
  readonly outcome: "reserved" | "verified";
};
/** Separate from social-effect history. The caller holds the existing reciprocity account lock. */
export function loginAttemptStore(dataDir: string, config: BrowserLoginConfig) {
  const path = join(dataDir, `browser-login-${config.accountId}.json`);
  const read = async (): Promise<Attempt | null> => {
    try {
      const value: unknown = JSON.parse(await readFile(path, "utf8"));
      // Historical handles may change; both stable account namespaces still bind the replay guard.
      if (typeof value !== "object" || value === null || !("version" in value) || value.version !== 1 ||
        !("accountId" in value) || value.accountId !== config.accountId ||
        !("username" in value) || typeof value.username !== "string" || !/^[a-z0-9._]{1,30}$/.test(value.username) ||
        !("webId" in value) || value.webId !== config.webId ||
        !("revision" in value) || typeof value.revision !== "number" || !Number.isSafeInteger(value.revision) || value.revision < 1) {
        throw new BrowserLoginStateError();
      }
      const outcome = "outcome" in value ? value.outcome : "reserved";
      if (outcome !== "reserved" && outcome !== "verified") throw new BrowserLoginStateError();
      return { version: 1, accountId: value.accountId, username: value.username, webId: value.webId, revision: value.revision, outcome };
    } catch (error) {
      if (error instanceof Error && "code" in error && error.code === "ENOENT") return null;
      throw new BrowserLoginStateError();
    }
  };
  const write = async (outcome: Attempt["outcome"]): Promise<void> => {
    const attempt: Attempt = { version: 1, accountId: config.accountId, username: config.username, webId: config.webId, revision: config.revision, outcome };
    await writeFileAtomic(path, JSON.stringify(attempt) + "\n", { sync: "file+dir", syncDirectory: dataDir });
  };
  return {
    async permitted(): Promise<boolean> {
      const attempt = await read();
      return attempt === null || config.revision > attempt.revision ||
        config.revision === attempt.revision && attempt.outcome === "verified";
    },
    reserve: () => write("reserved"),
    /** Call only after fresh matching identity under executing ensure and the account lock. */
    async confirm(): Promise<void> {
      const attempt = await read();
      if (attempt?.revision === config.revision && attempt.outcome === "reserved") await write("verified");
    },
  };
}
