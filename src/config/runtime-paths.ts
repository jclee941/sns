import type { PersonaId } from "./personas";

export interface RuntimePaths {
  readonly envPath: string;
  readonly dataDir: string;
  readonly cdpUrl: string;
  readonly lockPath: string;
  readonly deployment: string;
}
/** Fixed per-persona topology; account IDs and usernames come only from the runtime environment file. */
export const REVIEW_RUNTIME_PATHS: Readonly<Record<PersonaId, RuntimePaths>> = {
  eunji: { envPath: "/state/runtime.env", dataDir: "/data", cdpUrl: "http://sns-browser:9223", lockPath: "/state/publish.lock", deployment: "sns-eunji-browser" },
  jieun: { envPath: "/state/jieun.env", dataDir: "/data/jieun", cdpUrl: "http://sns-browser-jieun:9223", lockPath: "/state/publish-jieun.lock", deployment: "sns-jieun-browser" },
};
export const DEFAULT_OMOWRIGHT_LOADER = "/opt/sns-browser/scripts/omowright.mjs";
export const resolveOmowrightLoader = (env: Readonly<Record<string, string | undefined>> = process.env): string =>
  env["SNS_OMOWRIGHT_LOADER"] ?? DEFAULT_OMOWRIGHT_LOADER;
