import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { loadPersonas } from "../../../src/config/personas";

const REPO_ROOT = resolve(import.meta.dir, "../../..");

/** Strips JSONC line/block comments and trailing commas while preserving string literals verbatim. */
function parseJsonc(raw: string): unknown {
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
  // Remove trailing commas before closing object/array brackets outside string literals.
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

test("wrangler.jsonc names the sns Worker and keeps custom-domain routes out of git", () => {
  const raw = readFileSync(join(REPO_ROOT, "cloudflare/wrangler.jsonc"), "utf8");
  const config = parseJsonc(raw) as Record<string, unknown>;
  expect(config["name"]).toBe("sns");
  expect(config["workers_dev"]).toBe(false);
  expect(config["routes"]).toBeUndefined();

  // Verify JSONC parser preserves URL strings while stripping inline/block comments and trailing commas.
  const sample = parseJsonc('{\n  "url": "https://example.invalid/a//b/*c*/", // inline\n  /* block */\n  "list": [1, 2,],\n}') as Record<string, unknown>;
  expect(sample).toEqual({ url: "https://example.invalid/a//b/*c*/", list: [1, 2] });
  expect(() => parseJsonc('{"a": 1} /* unterminated')).toThrow("unterminated_block_comment");

  const ignore = readFileSync(join(REPO_ROOT, "cloudflare/.gitignore"), "utf8");
  expect(ignore).toContain("wrangler.local.jsonc");
  expect(ignore).toContain("wrangler.deploy.jsonc");
});

test("cloudflare-deploy workflow stays manual-only with fail-closed secret gate, serialized concurrency, and always cleanup", () => {
  const workflow = readFileSync(join(REPO_ROOT, ".github/workflows/cloudflare-deploy.yml"), "utf8");
  const parsed = Bun.YAML.parse(workflow) as { on?: Record<string, unknown> };
  expect(parsed.on?.["workflow_dispatch"]).toBeDefined();
  expect(parsed.on?.["push"]).toBeUndefined();
  expect(workflow).toContain("group: cloudflare-deploy");
  expect(workflow).toContain("cancel-in-progress: false");
  for (const secret of [
    "CLOUDFLARE_API_TOKEN",
    "CLOUDFLARE_ACCOUNT_ID",
    "SNS_CF_ROUTE_PATTERN",
    "SNS_CF_ADMIN_TOKEN",
    "SNS_GHCR_TOKEN",
  ]) {
    expect(workflow).toContain(secret);
  }
  expect(workflow).toContain("GITHUB_STEP_SUMMARY");
  expect(workflow).toContain("if: always()");
  expect(workflow).toContain("rm -f cloudflare/wrangler.deploy.jsonc");
  // Pin Wrangler reproducibly via lockfile (never floating major tags like wrangler@4).
  expect(workflow).not.toMatch(/\bwrangler@4(?:\s|$)/u);
  expect(workflow).toContain("bun install --frozen-lockfile");
  expect(workflow).toContain("/_cf/status?lite=1");
  expect(workflow).toContain("Math.min(fetchTimeoutMs, deadline - Date.now())");
  const verifyTimeoutMatch = /const verifyTimeoutMs = (\d[\d_]*);/u.exec(workflow);
  expect(Number(verifyTimeoutMatch?.[1]?.replaceAll("_", ""))).toBeGreaterThanOrEqual(600_000);
  const cfPkg = JSON.parse(readFileSync(join(REPO_ROOT, "cloudflare/package.json"), "utf8")) as {
    devDependencies?: Record<string, string>;
  };
  expect(cfPkg.devDependencies?.["wrangler"]).toMatch(/^\d+\.\d+\.\d+$/u);
});

test("served-models URLs default to .invalid placeholders when env overrides are unset", () => {
  const env: Record<string, string | undefined> = { ...process.env };
  delete env["SNS_DEFAULT_LLM_BASE_URL"];
  delete env["SNS_PUBLIC_BASE_URL"];
  const proc = Bun.spawnSync(
    [
      process.execPath,
      "-e",
      'import { DEFAULT_LLM_BASE_URL, publicBaseUrl } from "./src/config/served-models.ts"; console.log(JSON.stringify({ llm: DEFAULT_LLM_BASE_URL, pub: publicBaseUrl() }));',
    ],
    { cwd: REPO_ROOT, env, stdout: "pipe", stderr: "pipe" },
  );
  expect(proc.exitCode).toBe(0);
  const parsed = JSON.parse(proc.stdout.toString().trim()) as { llm: string; pub: string };
  expect(new URL(parsed.llm).hostname.endsWith(".invalid")).toBe(true);
  expect(new URL(parsed.pub).hostname.endsWith(".invalid")).toBe(true);
});

test("default personas keep synthetic handle defaults and never bind jieun", () => {
  const dir = mkdtempSync(join(tmpdir(), "sns-public-config-"));
  try {
    const personas = loadPersonas(join(dir, "absent.json"));
    expect(personas.eunji.username).toBe("demo_acct");
    expect(personas.jieun.username).toBeNull();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
