import { dirname, join } from "node:path";
import { DEFAULT_DATA_DIR, ENV_PATH, readEnv } from "../config/env";
import { GRAPH_STAGE, ONCE_ROUTE, serveOnce } from "./one-time-media";
import { createOAuthHandlers, systemOAuthDeps } from "./threads-oauth";
import { createBrowserProxy } from "./browser-proxy";
import { createModelSettingsHandler } from "./model-settings-http";
import { createThreadsWebhookInbox } from "./threads-webhook-inbox";
import { createThreadsWebhookHandler } from "./threads-webhook";

export function createAuthServer(
  port: number,
  hostname: string,
  options: { readonly envPath?: string; readonly dataDir?: string } = {},
) {
  const envPath = options.envPath ?? ENV_PATH;
  const dataDir = options.dataDir ?? process.env.SNS_DATA_DIR ?? DEFAULT_DATA_DIR;
  /** Fixed account files: the OAuth callback never accepts a path from the request. */
  const oauth = createOAuthHandlers(
    { primary: envPath, jieunBrowser: "/state/jieun.env", jieunApi: "/state/jieun-api.env" },
    systemOAuthDeps(),
  );
  const webhook = createThreadsWebhookHandler({ environment: () => readEnv(envPath), inbox: createThreadsWebhookInbox(dataDir) });
  const desktopCredentials = async () => {
    const env = await readEnv(envPath);
    return { username: env.SNS_SESSION_DESKTOP_USERNAME, passwordHash: env.SNS_SESSION_DESKTOP_PASSWORD_HASH };
  };
  const desktop = createBrowserProxy(process.env.SNS_SESSION_DESKTOP_URL, desktopCredentials);
  const models = createModelSettingsHandler(dirname(envPath), desktopCredentials);
  return Bun.serve({
    hostname,
    port,
    routes: {
      "/": new Response("ok"),
      "/threads/login": oauth.login,
      "/threads/callback": oauth.callback,
      "/webhook": webhook,
      "/models": models,
      "/media/*": { dir: `${dataDir}/media` },
      [ONCE_ROUTE]: { GET: request => serveOnce(join(dataDir, GRAPH_STAGE), request.params.name, Date.now()) },
    },
    fetch: desktop.fetch,
    websocket: desktop.websocket,
  });
}

if (import.meta.main) {
  const server = createAuthServer(Number(process.env.SNS_AUTH_PORT ?? 8790), process.env.SNS_AUTH_HOST ?? "127.0.0.1");
  console.log(`threads-auth listening on ${server.url}`);
  const shutdown = () => {
    void server.stop().then(() => {
      process.off("SIGTERM", shutdown);
      process.off("SIGINT", shutdown);
    });
  };
  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);
}
