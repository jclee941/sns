import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { DEFAULT_OMOWRIGHT_LOADER } from "../../../src/config/runtime-paths";

/** Resolve the real browser SDK loader from explicit override, env, container path, or local home fallback. */
export function resolveBrowserTestLoader(override?: string): string {
  if (override) return override;
  if (process.env["SNS_OMOWRIGHT_LOADER"]) return process.env["SNS_OMOWRIGHT_LOADER"];
  if (existsSync(DEFAULT_OMOWRIGHT_LOADER)) return DEFAULT_OMOWRIGHT_LOADER;
  return join(homedir(), "node_modules/omo-ai/plugin/skills/browser/scripts/omowright.mjs");
}
