import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { writeFileAtomic } from "../config/atomic-file";
import type { NativeApiContext } from "./native-api-types";

const FALLBACK_WAIT_MS = 60 * 60_000;

/** Production readers share the web viewer's deadline under the scheduler's publish lock. */
export function nativePostsWait({ account, dataDir, now }: Pick<NativeApiContext, "account" | "dataDir" | "now">) {
  const path = dataDir === undefined ? undefined : join(dataDir, `native-posts-wait-${account.webId}.json`);
  let retryAt = 0;
  return {
    async active() {
      if (retryAt > now()) return true;
      if (path === undefined) return false;
      try {
        const state: unknown = JSON.parse(await readFile(path, "utf8"));
        if (typeof state === "object" && state !== null && "webId" in state && state.webId === account.webId &&
          "retryAt" in state && typeof state.retryAt === "number" && Number.isSafeInteger(state.retryAt))
          retryAt = state.retryAt;
      } catch (error) {
        if (!(error instanceof SyntaxError || error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
      }
      return retryAt > now();
    },
    async record(deadline: number | undefined) {
      retryAt = deadline ?? now() + FALLBACK_WAIT_MS;
      if (path !== undefined)
        await writeFileAtomic(path, JSON.stringify({ webId: account.webId, retryAt }) + "\n", { sync: "file+dir" });
    },
  };
}
