// Input/SDK/IO seams for the bounded continuation; none performs a public effect.
import { mkdir, open } from "node:fs/promises";
import { dirname } from "node:path";
import { inspect } from "../../../src/engagement/browser-dom";
import type { BrowserCandidate, Sdk } from "../../../src/engagement/browser";
import type { Request } from "./continue-repost";

export function parseArgs(argv: readonly string[]): Request | null {
  let persona: string | undefined, postId: string | undefined, execute = false;
  for (let index = 0; index < argv.length; index++) {
    switch (argv[index]) {
      case "--persona": persona = argv[++index]; break;
      case "--post": postId = argv[++index]; break;
      case "--execute": execute = true; break;
      default: return null;
    }
  }
  return persona && postId ? { persona, postId, execute } : null;
}

export type OriginalTarget = {
  /** Logged-in viewer username the page must report. */
  readonly viewer: string;
  readonly author: string;
  readonly postId: string;
  readonly permalink: string;
};
export type OriginalRead =
  | { readonly status: "ok"; readonly candidate: BrowserCandidate }
  | { readonly status: "blocked"; readonly reason: "identity_mismatch" | "missing_data" | "browser_error"; readonly detail: string };
const blocked = (reason: "identity_mismatch" | "missing_data" | "browser_error", detail: string): OriginalRead => ({ status: "blocked", reason, detail });

/** Reads the exact canonical original afresh in a tab this call owns, and removes only that tab. */
export async function readCanonicalOriginal(
  options: { readonly cdpUrl: string; readonly loaderPath: string }, target: OriginalTarget,
): Promise<OriginalRead> {
  const loader: { readonly loadOmowright: () => Promise<{ readonly omowright: Sdk }> } = await import(options.loaderPath);
  const { omowright } = await loader.loadOmowright();
  const connection = await omowright.connect(options.cdpUrl), tabs = omowright.createAgentTabs(connection);
  let owned: Awaited<ReturnType<typeof tabs.create>>;
  try { owned = await tabs.create("about:blank"); }
  catch (error) { try { await tabs.dispose({ closeOwned: false }); } finally { await connection.cdp.close(); } throw error; }
  try {
    await owned.page.goto(target.permalink);
    await owned.page.locator('a[href*="/post/"]').first().waitFor({ state: "attached", timeout: 15_000 });
    const seen = await owned.page.evaluate(inspect, { owner: target.viewer, permalink: target.permalink, action: null, dispatch: false, candidateId: "" });
    if (seen.owner !== target.viewer) return blocked("identity_mismatch", seen.owner ?? "navigation_profile_unavailable");
    if (seen.candidate === null) return blocked("missing_data", seen.original === false ? "non_original_post" : "matching_original_post_fbid");
    const { candidate } = seen;
    if (seen.original !== true || candidate.id !== target.postId || candidate.username !== target.author || candidate.permalink !== target.permalink) {
      return blocked("missing_data", "post_association");
    }
    return { status: "ok", candidate };
  } catch (error) {
    if (!(error instanceof Error)) throw error;
    return blocked("browser_error", error.name);
  } finally {
    try { await tabs.close(owned.targetId); }
    finally { try { await tabs.dispose({ closeOwned: false }); } finally { await connection.cdp.close(); } }
  }
}

async function syncDirectory(path: string): Promise<void> {
  const directory = await open(path, "r");
  try { await directory.sync(); } finally { await directory.close(); }
}

/** Immutable exclusive marker: mkdir 0700, create "wx" 0600, fsync file and directories. An existing marker is never touched. */
export async function reserveMarker(path: string, body: string): Promise<"reserved" | "exists"> {
  const directory = dirname(path);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  let file: Awaited<ReturnType<typeof open>>;
  try { file = await open(path, "wx", 0o600); }
  catch (error) {
    if (error instanceof Error && "code" in error && error.code === "EEXIST") return "exists";
    throw error;
  }
  try { await file.writeFile(body); await file.sync(); } finally { await file.close(); }
  await syncDirectory(directory);
  await syncDirectory(dirname(directory));
  return "reserved";
}
