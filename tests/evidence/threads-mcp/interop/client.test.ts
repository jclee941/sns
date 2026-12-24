import { expect, onTestFinished, test } from "bun:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { createReciprocityStore } from "../../../../src/engagement/reciprocity-journal";
import { acquireFileLock } from "../../../../src/config/file-lock";

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
function object(value: unknown): Record<string, unknown> {
  if (!isObject(value)) throw new Error("Expected object");
  return value;
}
async function connect(mode = "normal", executable = false) {
  const root = await mkdtemp("/tmp/threads-sdk-");
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [executable ? join(import.meta.dir, "../../../../src/integrations/threads-mcp.ts") :
      join(import.meta.dir, "server-driver.ts"), ...(executable ? [] : [root, mode])],
    env: { ...Object.fromEntries(Object.entries(process.env).filter((pair): pair is [string, string] => pair[1] !== undefined)),
      SNS_ENV_PATH: join(root, "missing-runtime.env"), SNS_DATA_DIR: join(root, "absent-data") },
    stderr: "pipe",
  });
  const events: Record<string, unknown>[] = [], waiters = new Map<string, (() => void)[]>();
  let stderr = "", partial = "";
  transport.stderr?.on("data", (chunk: Buffer) => {
    const text = chunk.toString(); stderr += text; partial += text;
    for (;;) {
      const end = partial.indexOf("\n"); if (end < 0) break;
      const line = partial.slice(0, end); partial = partial.slice(end + 1);
      if (!executable) {
        const event = object(JSON.parse(line)); events.push(event);
        if (typeof event.event === "string") {
          for (const resolve of waiters.get(event.event) ?? []) resolve();
          waiters.delete(event.event);
        }
      }
    }
  });
  const event = (name: string) => events.some(event => event.event === name) ? Promise.resolve() :
    new Promise<void>(resolve => { waiters.set(name, [...(waiters.get(name) ?? []), resolve]); });
  const client = new Client({ name: "independent-official-sdk-test", version: "1" }, { capabilities: {} });
  onTestFinished(async () => { await client.close(); await rm(root, { recursive: true, force: true }); });
  await client.connect(transport);
  const pid = transport.pid;
  if (pid === null) throw new Error("SDK did not launch a real process");
  return { root, client, transport, pid, events, event, stderr: () => stderr,
    close: async () => {
      await client.close();
      expect(() => process.kill(pid, 0)).toThrow();
    } };
}
function result(value: unknown) {
  const response = object(value), content = response.content;
  if (!Array.isArray(content) || content.length !== 1) throw new Error("Expected one content block");
  const text = object(content[0]).text;
  if (typeof text !== "string") throw new Error("Expected text content");
  expect(JSON.parse(text)).toEqual(response.structuredContent);
  return { response, body: object(response.structuredContent) };
}
async function locksAvailable(root: string) {
  const store = createReciprocityStore(join(root, "data"), "7001", { accountNamespace: "app" });
  expect(await store.lock()).toBe(true); await store.unlock();
  const lease = await acquireFileLock(join(root, "publish.lock"), { wait: false });
  expect(lease).not.toBeNull(); await lease?.close();
}

test("official SDK subprocess initializes, validates declared output schemas and calls all four actual handlers", async () => {
  const s = await connect();
  expect(s.client.getServerVersion()).toEqual({ name: "sns-threads", version: "1.0.0" });
  expect(s.client.getServerCapabilities()).toEqual({ tools: {} });
  const tools = await s.client.listTools();
  expect(tools.tools.map(tool => tool.name)).toEqual(["whoami", "get_posts", "get_post", "get_replies"]);
  expect(tools.tools.every(tool => tool.outputSchema?.type === "object" && tool.inputSchema.additionalProperties === false)).toBe(true);
  const before = await readFile(join(s.root, "data", "reciprocity-7001.json"), "utf8");
  const actual: Record<string, Record<string, unknown>> = {};
  for (const name of ["whoami", "get_posts", "get_post", "get_replies"]) {
    const { response, body } = result(await s.client.callTool({
      name, arguments: name === "get_post" || name === "get_replies" ? { post_id: "101" } : {},
    }));
    expect(response.isError).toBe(false);
    expect(body).toMatchObject({ status: "ok", tool: name, source: "threads_graph",
      account: { id: "7001", username: "demo_acct", namespace: "app" } });
    actual[name] = body;
  }
  expect(object(actual.whoami.data).identity).toEqual({ id: "7001", username: "demo_acct" });
  expect(object(actual.whoami.data).permissions).toEqual({ ownPosts: true, ownPost: true, directReplies: true });
  expect(object(actual.get_posts.data).posts).toMatchObject([{ id: "101", text: "Independent process actual Graph parser body" }]);
  expect(object(actual.get_post.data).post).toMatchObject({ id: "101", text: "Independent process actual Graph parser body" });
  expect(object(actual.get_replies.data).replies).toMatchObject([{ id: "102", username: "other_author",
    text: "Independent direct reply", replied_to: { id: "101" }, root_post: { id: "101" } }]);
  expect(actual.whoami.coverage).toEqual({ kind: "identity" });
  expect(actual.get_post.coverage).toEqual({ kind: "canonical_resource" });
  for (const name of ["get_posts", "get_replies"]) expect(actual[name].coverage).toEqual({ kind: "page", exhaustive: false, limit: 1 });
  const fetches = s.events.filter(event => event.event === "fetch").map(event => object(event.detail));
  expect(fetches.map(row => row.path)).toEqual([
    "/v1.0/me", "/v1.0/debug_token", "/v1.0/me", "/v1.0/debug_token", "/v1.0/7001/threads",
    "/v1.0/me", "/v1.0/debug_token", "/v1.0/101", "/v1.0/me", "/v1.0/debug_token", "/v1.0/101", "/v1.0/101/replies",
  ]);
  expect(fetches.every(row => row.method === "GET")).toBe(true);
  expect(JSON.stringify(actual) + s.stderr()).not.toContain("SDK_SYNTHETIC_TOKEN_NEVER_RETURN");
  expect(await readFile(join(s.root, "data", "reciprocity-7001.json"), "utf8")).toBe(before);
  await locksAvailable(s.root); await s.close();
  console.log("SDK_ACTUAL_CALLS whoami get_posts get_post get_replies; 12 fixed GETs; actual bodies and bounded coverage verified");
});

test("official SDK cancellation aborts the real fetch, releases owned locks and never dispatches a later HTTP request", async () => {
  const s = await connect("blocked"), abort = new AbortController();
  const pending = s.client.callTool({ name: "get_posts", arguments: {} }, undefined, { signal: abort.signal });
  const rejected = pending.then(() => undefined, (error: unknown) => error);
  await s.event("fetch-blocked");
  const store = createReciprocityStore(join(s.root, "data"), "7001", { accountNamespace: "app" });
  expect(await store.lock()).toBe(false);
  abort.abort(); expect(await rejected).toBeInstanceOf(Error);
  await s.event("fetch-aborted"); await s.event("cleanup");
  await locksAvailable(s.root);
  expect(await s.client.ping()).toEqual({});
  await s.close();
  expect(s.events.filter(event => event.event === "fetch")).toHaveLength(1);
  expect(s.events.filter(event => event.event === "cleanup")).toHaveLength(1);
  console.log("SDK_ABORT actual fetch aborted; account mkdir and publish flock reacquired; 1 GET only; process reaped");
});

test("production executable accepts SDK handshake and lazily returns structured missing-configuration refusal", async () => {
  const s = await connect("normal", true);
  expect((await s.client.listTools()).tools).toHaveLength(4);
  const { response, body } = result(await s.client.callTool({ name: "whoami", arguments: {} }));
  expect(response.isError).toBe(true);
  expect(body).toEqual({ status: "blocked", tool: "whoami", reason: "configuration" });
  expect(s.stderr()).toBe(""); await s.close();
});

test.each(["EOF", "TERM"])("SDK subprocess %s shutdown aborts active HTTP and exits with owned locks released", async mode => {
  const s = await connect("blocked");
  const pending = s.client.callTool({ name: "get_posts", arguments: {} }).then(
    () => undefined, (error: unknown) => error);
  await s.event("fetch-blocked");
  if (mode === "TERM") { process.kill(s.pid, "SIGTERM"); await s.event("closed"); }
  await s.close();
  expect(await pending).toBeInstanceOf(Error);
  expect(s.events.some(event => event.event === "fetch-aborted")).toBe(true);
  expect(s.events.some(event => event.event === "cleanup")).toBe(true);
  expect(s.events.filter(event => event.event === "fetch")).toHaveLength(1);
  await locksAvailable(s.root);
});
