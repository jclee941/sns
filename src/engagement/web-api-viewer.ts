import { isRecord as object } from "../config/record";
import type { BrowserResult } from "./browser";
import { webBlocked, webFailure } from "./web-api-contracts";
import type { createThreadsWebHttp } from "../integrations/threads-web-http";
import type { WebAccount } from "../integrations/threads-session";

/** One HTTP instance owns this proof; callers cannot transfer or persist it. */
export function createWebApiViewer(
  http: Pick<ReturnType<typeof createThreadsWebHttp>, "read" | "identityVersion">,
  account: WebAccount,
) {
  let verifiedVersion: number | null = null;
  async function identity(fresh = false): Promise<BrowserResult<string>> {
    if (!fresh && verifiedVersion !== null && verifiedVersion === http.identityVersion()) return { status: "ok", value: account.username };
    verifiedVersion = null;
    const document = await http.read(`/@${account.username}`);
    if (document.status !== "ok") return webFailure(document, "identity");
    if (document.value.viewer?.webId !== account.webId || document.value.viewer.username !== account.username) {
      return webBlocked("identity_mismatch", "web_document_viewer");
    }
    // This read's single server-rendered BarcelonaSharedData viewer is the proof. The GraphQL viewer query is not used:
    // it is persistently rate-limited (owner-approved switch, 2026-11-03).
    const version = http.identityVersion();
    if (version === null) return webBlocked("missing_data", "web_identity_session_changed");
    verifiedVersion = version;
    return { status: "ok", value: account.username };
  }
  function viewerMatches(raw: unknown): boolean {
    const matches = object(raw) && object(raw.viewer) && object(raw.viewer.user) && raw.viewer.user.id === account.webId;
    if (!matches) verifiedVersion = null;
    return matches;
  }
  return { identity: () => identity(), freshIdentity: () => identity(true), viewerMatches };
}
