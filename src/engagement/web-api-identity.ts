import type { ApiFailure, ApiIdentity, ApiOutcome, BrowserApiOptions, IdentityReader } from "./browser-api";
import { loadThreadsSession } from "../integrations/threads-session";
import { createThreadsWebHttp } from "../integrations/threads-web-http";
import type { WebHttpFailure } from "../integrations/threads-web-http";

function identityFailure(failure: WebHttpFailure): ApiFailure {
  switch (failure.status) {
    case "auth_required": return { status: "auth_required" };
    case "identity_mismatch": return { status: "identity_mismatch", reason: "viewer" };
    case "invalid_response": return { status: "unavailable", reason: "malformed_response" };
    case "network": case "provider_error": case "uncertain": case "rate_limited":
      return { status: "provider_error", reason: "request_failed" };
    default: { const impossible: never = failure; return impossible; }
  }
}

/** Fresh server-rendered viewer proof: the single BarcelonaSharedData viewer of a new page read, never the profile owner, a
 * bootstrap echo of the requested name or an official app ID. The GraphQL viewer query is persistently rate-limited and
 * unused (owner-approved switch, 2026-11-03). */
export async function createThreadsHttpIdentity(options: BrowserApiOptions, settings: {
  readonly sessionPath: string;
  readonly fetch?: (request: Request) => Promise<Response>;
}): Promise<IdentityReader> {
  const now = options.now ?? Date.now, webId = options.expectedBrowserId, username = options.expectedUsername.toLowerCase();
  if (webId === null || !/^[1-9]\d{0,63}$/.test(webId) || !/^[a-z0-9._]{1,30}$/.test(username)) {
    throw new TypeError("Invalid HTTP identity binding");
  }
  const session = await loadThreadsSession(settings.sessionPath, { webId, username }, now());
  const http = createThreadsWebHttp(session, { now, ...(settings.fetch ? { fetch: settings.fetch } : {}) });
  let closed = false, busy = false;
  return {
    async status(): Promise<ApiOutcome<ApiIdentity>> {
      if (closed) return { status: "unavailable", reason: "closed" };
      if (busy) return { status: "busy" };
      busy = true;
      try {
        const profile = await http.read(`/@${username}`);
        if (profile.status !== "ok") return identityFailure(profile);
        // read() already required its single server-rendered viewer to be this account; the GraphQL viewer query is unused.
        if (profile.value.viewer?.webId !== webId) return { status: "identity_mismatch", reason: "viewer" };
        return { status: "ok", value: { source: "threads-web-http", browserUserId: webId, username, capturedAt: now() } };
      } finally { busy = false; }
    },
    async close() {
      if (busy) throw new TypeError("Cannot close an active HTTP identity read");
      closed = true;
    },
  };
}
