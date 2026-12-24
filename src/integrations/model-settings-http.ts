import { EnvStateError } from "../config/env";
import {
  applyModelSettings,
  MODEL_ROLE_LIST,
  MODEL_SETTING_NAME,
  readModelSettings,
  readServedModelsFromState,
  type ModelRole,
} from "../config/model-settings";
import { desktopAuthorization, type DesktopCredentials } from "./browser-proxy";

const json = (status: number, body: unknown) => Response.json(body, { status, headers: { "cache-control": "no-store" } });

/** GET shows every role's current value and CPA's served models; POST {model, roles?} sets the model for the given roles
 *  (all by default) after CPA lists it. LAN only: a request that arrived through the Cloudflare tunnel is not found. */
export function createModelSettingsHandler(stateDir: string, loadCredentials: DesktopCredentials, fetcher: typeof fetch = fetch) {
  return async (request: Request): Promise<Response> => {
    if (request.headers.has("cf-connecting-ip") || request.headers.has("cf-ray")) return new Response("Not Found", { status: 404 });
    const denied = await desktopAuthorization(request, loadCredentials);
    if (denied !== null) return denied;
    if (request.method === "GET") {
      return json(200, { roles: await readModelSettings(stateDir), served: await readServedModelsFromState(stateDir, fetcher) });
    }
    if (request.method !== "POST") return new Response("Method Not Allowed", { status: 405, headers: { allow: "GET, POST" } });

    let body: unknown;
    try { body = await request.json(); }
    catch (error) {
      if (error instanceof SyntaxError) return json(400, { error: "invalid_json" });
      throw error;
    }
    const { model, roles = MODEL_ROLE_LIST } = (typeof body === "object" && body !== null ? body : {}) as { model?: unknown; roles?: unknown };
    if (typeof model !== "string" || !MODEL_SETTING_NAME.test(model)) return json(400, { error: "invalid_model" });
    if (!Array.isArray(roles) || roles.length === 0 || !roles.every((role): role is ModelRole => MODEL_ROLE_LIST.includes(role as ModelRole))) {
      return json(400, { error: "invalid_roles", allowed: MODEL_ROLE_LIST });
    }
    const served = await readServedModelsFromState(stateDir, fetcher);
    if (served === null) return json(502, { error: "model_list_unavailable" });
    if (!served.includes(model)) return json(422, { error: "model_not_served", served });

    const before = await readModelSettings(stateDir);
    try {
      await applyModelSettings(stateDir, model, roles);
    } catch (error) {
      if (error instanceof EnvStateError) return json(409, { error: `env_${error.reason}`, roles: await readModelSettings(stateDir) });
      throw error;
    }
    const after = await readModelSettings(stateDir);
    console.log(JSON.stringify({ event: "model_settings_changed", model, roles: [...new Set(roles)] }));
    return json(200, { model, before, roles: after });
  };
}
