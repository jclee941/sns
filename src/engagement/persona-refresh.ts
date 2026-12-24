import { resolve } from "node:path";
import { REVIEW_RUNTIME_PATHS } from "../config/runtime-paths";
import type { PersonaCollectionResult } from "./persona-evidence-collector";
import type { RecentOwnPosts } from "./recent-own-posts";

export type GenerationCollector = (onHead: (posts: RecentOwnPosts) => void) => Promise<PersonaCollectionResult>;

export class PersonaRefreshStopped extends Error {
  constructor(readonly reason: unknown) { super("persona_collection_stopped"); }
}

/** Run the private collector only in a configured deployment; never expose its page in CLI output. */
export async function scheduledPersonaHead(onHead: Parameters<GenerationCollector>[0], signal?: AbortSignal) {
  if (!Object.values(REVIEW_RUNTIME_PATHS).some(row =>
    row.envPath === process.env["SNS_ENV_PATH"] && row.dataDir === process.env["SNS_DATA_DIR"])) return;
  const { runPersonaCollectCli, assertPersonaCollectionLease } = await import("./persona-collect-cli");
  const { createThreadsNativeReadApi } = await import("./native-api");
  let result: object | undefined;
  const code = await runPersonaCollectCli(["collect", "--execute", "--refresh", "--owner-profile-head-only",
    "--max-pages", "1", "--max-ms", "1000"], {
    processEnv: process.env, paths: REVIEW_RUNTIME_PATHS, excludedRoots: [resolve(import.meta.dir, "../..")],
    now: Date.now, reader: createThreadsNativeReadApi, assertLease: assertPersonaCollectionLease, signal,
    scheduledHead: onHead, output: value => { result = value; },
  });
  const reason = result && "reason" in result ? result.reason : undefined;
  if (code === 0 && result) {
    if ("status" in result && result.status === "reused") return;
    if ("revision" in result && "pages" in result && "gaps" in result) return { reason };
  }
  throw new PersonaRefreshStopped(reason);
}
