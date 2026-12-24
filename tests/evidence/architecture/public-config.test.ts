import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadPersonas } from "../../../src/config/personas";

test("wrangler.jsonc names the sns Worker and keeps custom-domain routes out of git", () => {
  const raw = readFileSync("cloudflare/wrangler.jsonc", "utf8");
  const withoutComments = raw.replace(/^\s*\/\/.*$/gmu, "");
  const config = JSON.parse(withoutComments) as Record<string, unknown>;
  expect(config["name"]).toBe("sns");
  expect(config["workers_dev"]).toBe(false);
  expect(config["routes"]).toBeUndefined();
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
    { env, stdout: "pipe", stderr: "pipe" },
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
