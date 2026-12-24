import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "bun:test";

const root = join(import.meta.dir, "../../..");
const sourceFiles = [
  "src/integrations/threads-mcp.ts",
  "src/integrations/threads-mcp-server.ts",
  "src/integrations/threads-mcp-stdio.ts",
  "src/integrations/threads-mcp-runtime.ts",
  "src/integrations/threads-account-runtime.ts",
  "src/integrations/threads-http.ts",
];
const digest = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const record = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const images = [
  ["SNS_MCP_API_IMAGE", "API worker"],
  ["SNS_MCP_BROWSER_IMAGE", "browser worker"],
] as const;

function runDocker(args: string[], input?: string) {
  const result = spawnSync("docker", args, {
    cwd: root,
    encoding: "utf8",
    input,
    timeout: 60_000,
    env: process.env,
  });
  if (result.error) throw result.error;
  expect(result.status, result.stderr).toBe(0);
  return result.stdout;
}

function readInventory(output: string): { hashes: Record<string, string>; present: string[] } {
  const value: unknown = JSON.parse(output);
  if (!record(value) || !record(value.hashes) || !Array.isArray(value.present)) {
    throw new Error("Candidate image returned an invalid source inventory");
  }
  const hashes: Record<string, string> = {};
  const present: string[] = [];
  for (const path of value.present) {
    if (typeof path !== "string") throw new Error("Candidate image returned an invalid private-file inventory");
    present.push(path);
  }
  for (const [path, hash] of Object.entries(value.hashes)) {
    if (typeof hash !== "string") throw new Error("Candidate image returned an invalid source hash");
    hashes[path] = hash;
  }
  return { hashes, present };
}

// Opt-in integration check: runs only when at least one candidate image variable is set; a partial or malformed set still fails.
const optedIn = images.some(([variable]) => process.env[variable] !== undefined);
test.skipIf(!optedIn)("candidate worker images contain the reviewed source and run MCP without private mounts (opt-in: set SNS_MCP_API_IMAGE and SNS_MCP_BROWSER_IMAGE)", () => {
  const candidates = images.map(([variable, label]) => {
    const image = process.env[variable];
    if (typeof image !== "string") {
      throw new Error(`${variable} must name an immutable candidate image before the Docker packaging integration test can run`);
    }
    expect(image, `${variable} must name the actual immutable candidate image`).toMatch(/@sha256:[a-f0-9]{64}$/);
    return { image, label };
  });
  const expected = Object.fromEntries(sourceFiles.map(path => [path, digest(readFileSync(join(root, path)))]));
  const inventoryScript = [
    'const fs=require("node:fs"),crypto=require("node:crypto");',
    `const files=${JSON.stringify(sourceFiles)};`,
    'const hashes=Object.fromEntries(files.map(p=>[p,crypto.createHash("sha256").update(fs.readFileSync("/app/"+p)).digest("hex")]));',
    'const forbidden=["/app/node_modules/@modelcontextprotocol/sdk","/app/tests","/app/bun.lock","/state/runtime.env","/profile"];',
    'const present=forbidden.filter(p=>fs.existsSync(p));',
    'process.stdout.write(JSON.stringify({hashes,present}));',
  ].join("");
  const handshake = [
    { jsonrpc: "2.0", id: 1, method: "initialize", params: {
      protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "packaging-proof", version: "1" },
    } },
    { jsonrpc: "2.0", method: "notifications/initialized" },
    { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "whoami", arguments: {} } },
  ].map(frame => JSON.stringify(frame)).join("\n") + "\n";

  for (const { image, label } of candidates) {
    const inventory = readInventory(runDocker([
      "run", "--rm", "--entrypoint", "/usr/local/bin/bun", image, "-e", inventoryScript,
    ]));
    expect(inventory.hashes, `${label} source inventory`).toEqual(expected);
    expect(inventory.present, `${label} must not package SDK, tests, lock or private state`).toEqual([]);

    const output = runDocker([
      "run", "--rm", "-i",
      "-e", "SNS_ENV_PATH=/__mcp_packaging_test_missing__/runtime.env",
      "-e", "SNS_DATA_DIR=/__mcp_packaging_test_missing__/data",
      "--entrypoint", "/usr/local/bin/bun", image, "src/integrations/threads-mcp.ts",
    ], handshake);
    const frames = output.trim().split("\n").map(line => JSON.parse(line));
    expect(frames.map(frame => frame.id)).toEqual([1, 2]);
    expect(frames[0].result.protocolVersion).toBe("2025-11-25");
    expect(frames[1].result.isError).toBe(true);
    expect(frames[1].result.structuredContent).toMatchObject({
      status: "blocked", tool: "whoami", reason: "configuration",
    });
  }
});
