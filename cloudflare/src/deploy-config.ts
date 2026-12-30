// Pure helpers for generating ephemeral Wrangler deploy configs and verifying `/_cf/status` without leaking secrets.

const ROUTE_HOSTNAME = /^[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?(?:\.[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?)+$/u;
const GIT_SHA = /^[0-9a-f]{7,40}$/iu;
const ISO_TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/u;

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** Strips JSONC line/block comments and trailing commas while preserving string literals verbatim. */
export function parseJsonc(raw: string): unknown {
  let out = "";
  let inString = false;
  let escaped = false;
  let i = 0;
  while (i < raw.length) {
    const ch = raw[i]!;
    const next = raw[i + 1];
    if (inString) {
      out += ch;
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inString = false;
      i++;
      continue;
    }
    if (ch === '"') {
      inString = true;
      out += ch;
      i++;
      continue;
    }
    if (ch === "/" && next === "/") {
      i += 2;
      while (i < raw.length && raw[i] !== "\n") i++;
      continue;
    }
    if (ch === "/" && next === "*") {
      i += 2;
      let closed = false;
      while (i + 1 < raw.length) {
        if (raw[i] === "*" && raw[i + 1] === "/") {
          i += 2;
          closed = true;
          break;
        }
        i++;
      }
      if (!closed) throw new SyntaxError("unterminated_block_comment");
      continue;
    }
    out += ch;
    i++;
  }

  let cleaned = "";
  inString = false;
  escaped = false;
  for (let j = 0; j < out.length; j++) {
    const ch = out[j]!;
    if (inString) {
      cleaned += ch;
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
      cleaned += ch;
      continue;
    }
    if (ch === ",") {
      let k = j + 1;
      while (k < out.length && /\s/.test(out[k]!)) k++;
      if (out[k] === "}" || out[k] === "]") continue;
    }
    cleaned += ch;
  }
  return JSON.parse(cleaned);
}

export interface DeployConfigInput {
  readonly routePattern: string;
  readonly gitSha: string;
  readonly builtAt: string;
}

export function validateRoutePattern(raw: string): string {
  const pattern = raw.trim();
  // Never include the secret hostname in error messages (public repository CI logs).
  if (!ROUTE_HOSTNAME.test(pattern)) {
    throw new Error("invalid_route_pattern");
  }
  return pattern;
}

export function buildDeployWranglerConfig(baseJsonc: string, input: DeployConfigInput): Record<string, unknown> {
  const routePattern = validateRoutePattern(input.routePattern);
  const gitSha = input.gitSha.trim();
  if (!GIT_SHA.test(gitSha)) throw new Error("invalid_git_sha");
  const builtAt = input.builtAt.trim();
  if (!ISO_TIMESTAMP.test(builtAt)) throw new Error("invalid_built_at");

  const parsed = parseJsonc(baseJsonc);
  if (!isRecord(parsed)) throw new Error("invalid_wrangler_config");
  if (parsed["routes"] !== undefined) throw new Error("base_config_must_not_contain_routes");

  const containers = parsed["containers"];
  if (!Array.isArray(containers) || containers.length === 0 || !isRecord(containers[0])) {
    throw new Error("missing_container_config");
  }
  const firstContainer = containers[0];
  const images = firstContainer["images"];
  if (!isRecord(images) || !isRecord(images["base"])) {
    throw new Error("missing_base_image_config");
  }
  const baseImage = images["base"];
  const existingVars = isRecord(baseImage["build_vars"]) ? baseImage["build_vars"] : {};

  return {
    ...parsed,
    routes: [
      {
        pattern: routePattern,
        custom_domain: true,
      },
    ],
    containers: [
      {
        ...firstContainer,
        images: {
          ...images,
          base: {
            ...baseImage,
            build_vars: {
              ...existingVars,
              SNS_GIT_SHA: gitSha,
              SNS_BUILT_AT: builtAt,
            },
          },
        },
      },
      ...containers.slice(1),
    ],
  };
}

export interface SafeDeployStatusSummary {
  readonly running: boolean;
  readonly ready: boolean | null;
  readonly configuredMode: string | null;
  readonly startedMode: string | null;
  readonly modeMismatch: boolean | null;
  readonly imageMismatch: boolean | null;
  readonly deployedCommit: string | null;
  readonly builtAt: string | null;
}

export interface DeployStatusCheck {
  readonly ok: boolean;
  readonly reason: string;
  readonly summary: SafeDeployStatusSummary;
}

/** Validates `/_cf/status` against an expected Git commit while dropping diagnostics/internal output for safe CI logging. */
export function evaluateDeployStatus(payload: unknown, expectedCommit: string): DeployStatusCheck {
  const expected = expectedCommit.trim();
  if (!GIT_SHA.test(expected)) throw new Error("invalid_expected_commit");

  if (!isRecord(payload)) {
    return {
      ok: false,
      reason: "invalid_status_payload",
      summary: {
        running: false,
        ready: null,
        configuredMode: null,
        startedMode: null,
        modeMismatch: null,
        imageMismatch: null,
        deployedCommit: null,
        builtAt: null,
      },
    };
  }

  const summary: SafeDeployStatusSummary = {
    running: payload["running"] === true,
    ready: typeof payload["ready"] === "boolean" ? payload["ready"] : null,
    configuredMode: typeof payload["configuredMode"] === "string" ? payload["configuredMode"] : null,
    startedMode: typeof payload["startedMode"] === "string" ? payload["startedMode"] : null,
    modeMismatch: typeof payload["modeMismatch"] === "boolean" ? payload["modeMismatch"] : null,
    imageMismatch: typeof payload["imageMismatch"] === "boolean" ? payload["imageMismatch"] : null,
    deployedCommit: typeof payload["deployedCommit"] === "string" ? payload["deployedCommit"] : null,
    builtAt: typeof payload["builtAt"] === "string" ? payload["builtAt"] : null,
  };

  if (!summary.running) return { ok: false, reason: "container_not_running", summary };
  if (summary.imageMismatch !== false) return { ok: false, reason: "image_mismatch", summary };
  if (summary.modeMismatch !== false) return { ok: false, reason: "mode_mismatch", summary };
  if (summary.deployedCommit !== expected) return { ok: false, reason: "commit_mismatch", summary };
  if (summary.ready !== true) return { ok: false, reason: "container_not_ready", summary };
  return { ok: true, reason: "verified", summary };
}
