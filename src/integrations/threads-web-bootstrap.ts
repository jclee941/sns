import { isRecord as object } from "../config/record";

export type WebBootstrap = {
  readonly user: string;
  readonly actor: string;
  readonly dtsg: string;
  readonly lsd: string;
  readonly csrf: string;
  readonly numericPrefix: string;
  readonly context: Readonly<Record<string, string>>;
};

/** CSRF values belong only to this authenticated HTTP exchange. They are never read via CDP, returned or persisted. */
export function readWebBootstrap(html: string): WebBootstrap | null {
  let user: string | null = null, dtsg: string | null = null, lsd: string | null = null;
  let actor: string | null = null, numericPrefix: string | null = null;
  let csrf: string | null = null;
  const actors = new Set<string>(), users = new Set<string>();
  let site: Readonly<Record<string, unknown>> = {};
  let connectionClass: string | null = null;
  const visit = (value: unknown, depth: number): void => {
    if (depth > 80 || value === null || typeof value !== "object") return;
    if (Array.isArray(value)) {
      if (object(value[2])) {
        if (value[0] === "CurrentUserInitialData" && typeof value[2].USER_ID === "string") {
          user = value[2].USER_ID;
          users.add(user);
        }
        if (value[0] === "RelayAPIConfigDefaults" && typeof value[2].actorID === "string") {
          actor = value[2].actorID;
          actors.add(actor);
        }
        if (value[0] === "DTSGInitialData" && typeof value[2].token === "string") dtsg = value[2].token;
        if (value[0] === "LSD" && typeof value[2].token === "string") lsd = value[2].token;
        if (value[0] === "InstagramSecurityConfig" && typeof value[2].csrf_token === "string") csrf = value[2].csrf_token;
        if (value[0] === "SiteData") site = value[2];
        if (value[0] === "WebConnectionClassServerGuess" && typeof value[2].connectionClass === "string") {
          connectionClass = value[2].connectionClass;
        }
        if (value[0] === "SprinkleConfig" && value[2].param_name === "jazoest" &&
          typeof value[2].should_randomize === "boolean" &&
          (typeof value[2].version === "string" || typeof value[2].version === "number")) {
          numericPrefix = value[2].should_randomize ? "" : String(value[2].version);
        }
      }
      for (const item of value) visit(item, depth + 1);
    } else if (object(value)) {
      for (const item of Object.values(value)) visit(item, depth + 1);
    }
  };
  for (const script of html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)) {
    if (script[1] === undefined || script[2] === undefined || !/\btype=["']application\/json["']/i.test(script[1])) continue;
    try { visit(JSON.parse(script[2]), 0); } catch (error) { if (!(error instanceof SyntaxError)) throw error; }
  }
  const context: Record<string, string> = { __req: "1" };
  // StaticSiteData is shipped JavaScript, not an inline bootstrap record.
  for (const [key, field] of [["__hs", "haste_session"], ["dpr", "pr"],
    ["__hsi", "hsi"], ["__comet_req", "comet_env"]] as const) {
    if (typeof site[field] === "string" || typeof site[field] === "number") {
      context[key] = String(site[field]);
    }
  }
  if (typeof site.client_revision === "number") context.__rev = String(site.client_revision);
  if (connectionClass !== null) context.__ccg = connectionClass;
  for (const field of ["__spin_r", "__spin_b", "__spin_t"] as const) {
    if (typeof site[field] === "number" || typeof site[field] === "string") context[field] = String(site[field]);
  }
  return users.size === 1 && actors.size === 1 && user !== null && actor !== null &&
    dtsg !== null && lsd !== null && csrf !== null && numericPrefix !== null
    ? { user, actor, dtsg, lsd, csrf, numericPrefix, context } : null;
}
