import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { readEnv } from "../../../../src/config/env";
import { createReciprocityStore } from "../../../../src/engagement/reciprocity-journal";
import { REVIEW_RUNTIME_PATHS } from "../../../../src/review/review-publish";
import { createThreadsAccountRuntime } from "../../../../src/integrations/threads-account-runtime";
import { createThreadsMcpRuntime } from "../../../../src/integrations/threads-mcp-runtime";
import { runThreadsMcpStdio } from "../../../../src/integrations/threads-mcp-stdio";

// Test-only process composition: only synthetic temp state and deterministic fetch enter production ports.
const root = process.argv[2], mode = process.argv[3] ?? "normal";
if (!root || !root.startsWith("/tmp/threads-sdk-")) throw new Error("Expected test-owned temporary directory");
const now = Date.UTC(2026, 10, 9, 8), token = "SDK_SYNTHETIC_TOKEN_NEVER_RETURN";
const dataDir = join(root, "data"), envPath = join(root, "runtime.env"), lockPath = join(root, "publish.lock");
await mkdir(dataDir);
const env = { SNS_PERSONA: "eunji", SNS_ACCOUNT_NAMESPACE: "app", THREADS_USERNAME: "demo_acct",
  THREADS_USER_ID: "7001", THREADS_APP_ID: "9001", SNS_BROWSER_ACCOUNT_ID: "8001", THREADS_ACCESS_TOKEN: token,
  THREADS_TOKEN_EXPIRES_AT: new Date(now + 86_400_000).toISOString(), SNS_REVIEW_OWNER_ID: "555", SNS_REVIEW_CHAT_ID: "-123" };
await writeFile(envPath, Object.entries(env).map(([key, value]) => `${key}=${value}\n`).join(""), { mode: 0o600 });
const store = createReciprocityStore(dataDir, "7001", { accountNamespace: "app" });
if (!await store.lock()) throw new Error("Synthetic journal locked");
try { await store.save({ version: 1, accountId: "7001", updatedAt: 0, entries: [] }); }
finally { await store.unlock(); }
const emit = (event: string, detail: unknown = {}) => { process.stderr.write(JSON.stringify({ event, detail }) + "\n"); };
const post = { id: "101", username: "demo_acct", timestamp: new Date(now - 1000).toISOString(),
  text: "Independent process actual Graph parser body", media_type: "TEXT", is_reply: false };
const paths: string[] = [];
const account = createThreadsAccountRuntime({
  environment: readEnv, now: () => now,
  processEnv: { SNS_ENV_PATH: envPath, SNS_DATA_DIR: dataDir },
  paths: { ...REVIEW_RUNTIME_PATHS, eunji: { envPath, dataDir, lockPath, cdpUrl: "http://unused.invalid", deployment: "sdk-test" } },
  fetch: async request => {
    const url = new URL(request.url);
    if (request.method !== "GET" || url.origin !== "https://graph.threads.com" || request.redirect !== "error" ||
      request.headers.get("authorization") !== `Bearer ${token}`) throw new Error("Unexpected provider request");
    paths.push(url.pathname); emit("fetch", { path: url.pathname, method: request.method });
    if (mode === "blocked") {
      emit("fetch-blocked");
      await new Promise<void>(resolve => {
        if (request.signal.aborted) resolve();
        else request.signal.addEventListener("abort", () => resolve(), { once: true });
      });
      emit("fetch-aborted"); throw new DOMException("synthetic abort", "AbortError");
    }
    const json = (body: unknown) => new Response(JSON.stringify(body), { headers: { "content-type": "application/json" } });
    switch (url.pathname) {
      case "/v1.0/me": return json({ id: "7001", username: "demo_acct" });
      case "/v1.0/debug_token": return json({ data: { is_valid: true, user_id: "7001",
        scopes: ["threads_basic", "threads_read_replies"] } });
      case "/v1.0/7001/threads": return json({ data: [post] });
      case "/v1.0/101": return json(post);
      case "/v1.0/101/replies": return json({ data: [{ ...post, id: "102", username: "other_author",
        timestamp: new Date(now).toISOString(), text: "Independent direct reply", is_reply: true,
        replied_to: { id: "101" }, root_post: { id: "101" } }] });
      default: throw new Error("Unexpected fixed route");
    }
  },
});
const runtime = createThreadsMcpRuntime(account);
try {
  await runThreadsMcpStdio({
    call: async (request, context) => {
      const value = await runtime.call(request, context);
      emit("cleanup", { tool: request.tool, status: value.status, paths });
      return value;
    },
    close: () => runtime.close(),
  }, process.stdin, process.stdout, () => now);
  emit("closed", { paths });
} finally { await runtime.close(); }
