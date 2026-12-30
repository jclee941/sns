import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  buildDeployWranglerConfig,
  evaluateDeployStatus,
  validateRoutePattern,
} from "../src/deploy-config";

const WRANGLER_JSONC_PATH = resolve(import.meta.dir, "../wrangler.jsonc");
const SAMPLE_SHA = "48e1b3879c0e1234567890abcdef1234567890ab";

describe("buildDeployWranglerConfig", () => {
  test("injects custom_domain route and container build_vars from tracked wrangler.jsonc", () => {
    const base = readFileSync(WRANGLER_JSONC_PATH, "utf8");
    const deployed = buildDeployWranglerConfig(base, {
      routePattern: "sns.example.invalid",
      gitSha: SAMPLE_SHA,
      builtAt: "2026-12-30T16:15:00Z",
    });

    expect(deployed["name"]).toBe("sns");
    expect(deployed["workers_dev"]).toBe(false);
    expect(deployed["routes"]).toEqual([
      {
        pattern: "sns.example.invalid",
        custom_domain: true,
      },
    ]);
    const containers = deployed["containers"] as Array<{
      class_name: string;
      scheduling_policy: string;
      images: {
        base: {
          dockerfile: string;
          build_context: string;
          build_vars: Record<string, string>;
        };
      };
    }>;
    expect(containers[0]).toEqual({
      class_name: "SnsContainer",
      scheduling_policy: "durable_object",
      images: {
        base: {
          dockerfile: "./container/Dockerfile",
          build_context: "..",
          build_vars: {
            SNS_GIT_SHA: SAMPLE_SHA,
            SNS_BUILT_AT: "2026-12-30T16:15:00Z",
          },
        },
      },
    });
  });

  test("rejects invalid route patterns without echoing secret input", () => {
    const secretLike = "https://secret-host.example.invalid/path";
    let caught: unknown;
    try {
      validateRoutePattern(secretLike);
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(Error);
    expect((caught as Error).message).toBe("invalid_route_pattern");
    expect((caught as Error).message).not.toContain("secret-host");

    for (const bad of ["", "localhost", "*.example.invalid", "bad host.invalid", "sns.example.invalid/*"]) {
      expect(() => validateRoutePattern(bad)).toThrow("invalid_route_pattern");
    }
  });

  test("fails closed on invalid gitSha, invalid builtAt, or base configs that already contain routes", () => {
    const base = readFileSync(WRANGLER_JSONC_PATH, "utf8");
    expect(() =>
      buildDeployWranglerConfig(base, {
        routePattern: "sns.example.invalid",
        gitSha: "not-a-sha",
        builtAt: "2026-12-30T16:15:00Z",
      }),
    ).toThrow("invalid_git_sha");
    expect(() =>
      buildDeployWranglerConfig(base, {
        routePattern: "sns.example.invalid",
        gitSha: SAMPLE_SHA,
        builtAt: "2026/12/30",
      }),
    ).toThrow("invalid_built_at");
    expect(() =>
      buildDeployWranglerConfig('{"name":"sns","routes":[{"pattern":"sns.example.invalid"}]}', {
        routePattern: "sns.example.invalid",
        gitSha: SAMPLE_SHA,
        builtAt: "2026-12-30T16:15:00Z",
      }),
    ).toThrow("base_config_must_not_contain_routes");
  });
});

describe("evaluateDeployStatus", () => {
  test("passes only when running, ready, image and mode match, and deployedCommit matches expected SHA", () => {
    const payload = {
      running: true,
      ready: true,
      configuredMode: "active",
      startedMode: "active",
      modeMismatch: false,
      imageMismatch: false,
      deployedCommit: SAMPLE_SHA,
      builtAt: "2026-12-30T16:15:00Z",
      diagnostics: { stdout: "PRIVATE_RUNTIME_OUTPUT_MUST_NOT_APPEAR" },
    };
    const result = evaluateDeployStatus(payload, SAMPLE_SHA);
    expect(result).toEqual({
      ok: true,
      reason: "verified",
      summary: {
        running: true,
        ready: true,
        configuredMode: "active",
        startedMode: "active",
        modeMismatch: false,
        imageMismatch: false,
        deployedCommit: SAMPLE_SHA,
        builtAt: "2026-12-30T16:15:00Z",
      },
    });
    expect(JSON.stringify(result)).not.toContain("PRIVATE_RUNTIME_OUTPUT_MUST_NOT_APPEAR");
  });

  test("fails closed on non-running, not-ready cold boot, mismatch, null/unknown commit, or malformed payload", () => {
    const base = {
      running: true,
      ready: true,
      configuredMode: "active",
      startedMode: "active",
      modeMismatch: false,
      imageMismatch: false,
      deployedCommit: SAMPLE_SHA,
      builtAt: "2026-12-30T16:15:00Z",
    };
    expect(evaluateDeployStatus({ ...base, running: false }, SAMPLE_SHA)).toMatchObject({ ok: false, reason: "container_not_running" });
    expect(evaluateDeployStatus({ ...base, ready: false }, SAMPLE_SHA)).toMatchObject({ ok: false, reason: "container_not_ready" });
    expect(evaluateDeployStatus({ ...base, ready: undefined }, SAMPLE_SHA)).toMatchObject({ ok: false, reason: "container_not_ready" });
    expect(evaluateDeployStatus({ ...base, imageMismatch: true }, SAMPLE_SHA)).toMatchObject({ ok: false, reason: "image_mismatch" });
    expect(evaluateDeployStatus({ ...base, modeMismatch: true }, SAMPLE_SHA)).toMatchObject({ ok: false, reason: "mode_mismatch" });
    expect(evaluateDeployStatus({ ...base, deployedCommit: "57f9c98f" }, SAMPLE_SHA)).toMatchObject({ ok: false, reason: "commit_mismatch" });
    expect(evaluateDeployStatus({ ...base, deployedCommit: null }, SAMPLE_SHA)).toMatchObject({ ok: false, reason: "commit_mismatch" });
    expect(evaluateDeployStatus({ ...base, deployedCommit: "unknown" }, SAMPLE_SHA)).toMatchObject({ ok: false, reason: "commit_mismatch" });
    expect(evaluateDeployStatus(null, SAMPLE_SHA)).toMatchObject({ ok: false, reason: "invalid_status_payload" });
  });
});
