import { expect, jest, onTestFinished, test } from "bun:test";
import { PassThrough } from "node:stream";
import { acquireFileLock } from "../../../src/config/file-lock";
import { createThreadsMcpRuntime } from "../../../src/integrations/threads-mcp-runtime";
import { runThreadsMcpStdio } from "../../../src/integrations/threads-mcp-stdio";
import { createThreadsMcpServer, MCP_INPUT_BYTES, MCP_OUTPUT_BYTES } from "../../../src/integrations/threads-mcp";
import { ACCOUNT, SECRET, T0, accountWorld, json, post } from "./fixture";
import type { GraphScript } from "./fixture";

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
function object(value: unknown): Record<string, unknown> {
  if (!isObject(value)) throw new Error("Expected object");
  return value;
}
function array(value: unknown): unknown[] {
  if (!Array.isArray(value)) throw new Error("Expected array");
  return value;
}
const rpc = (id: string | number, method: string, params?: unknown) =>
  ({ jsonrpc: "2.0", id, method, ...(params === undefined ? {} : { params }) });
const init = (id: string | number = 1, version = "2025-11-25") => rpc(id, "initialize",
  { protocolVersion: version, capabilities: {}, clientInfo: { name: "protocol-test", version: "1" } });
const call = (id: string | number, name = "whoami", args: unknown = {}) => rpc(id, "tools/call", { name, arguments: args });
const note = (method: string, params?: unknown) => ({ jsonrpc: "2.0", method, ...(params === undefined ? {} : { params }) });
async function session(graph?: GraphScript) {
  const world = await accountWorld({ graph }), input = new PassThrough(), output = new PassThrough();
  const runtime = createThreadsMcpRuntime(world.account);
  const frames: Record<string, unknown>[] = [], sizes: number[] = [];
  const waiters: ((frame: Record<string, unknown>) => void)[] = [];
  const queued: Record<string, unknown>[] = [];
  let pending = "";
  output.on("data", (chunk: Buffer) => {
    pending += chunk.toString("utf8");
    for (;;) {
      const end = pending.indexOf("\n");
      if (end < 0) return;
      const line = pending.slice(0, end); pending = pending.slice(end + 1);
      const frame = object(JSON.parse(line));
      frames.push(frame); sizes.push(Buffer.byteLength(line) + 1);
      const waiter = waiters.shift();
      if (waiter) waiter(frame); else queued.push(frame);
    }
  });
  const completed = Promise.withResolvers<void>();
  const running = runThreadsMcpStdio({
    call: async (request, context) => {
      const result = await runtime.call(request, context); completed.resolve(); return result;
    }, close: () => runtime.close(),
  }, input, output, () => world.clock.now);
  onTestFinished(async () => { input.end(); await running; output.destroy(); });
  const next = () => queued.length ? Promise.resolve(queued.shift()!) :
    new Promise<Record<string, unknown>>(resolve => waiters.push(resolve));
  const send = (message: unknown) => { input.write(JSON.stringify(message) + "\n"); };
  const ready = async () => {
    send(init()); expect(await next()).toMatchObject({ id: 1, result: { protocolVersion: "2025-11-25" } });
    send(note("notifications/initialized")); send(rpc("ready", "ping"));
    expect(await next()).toEqual({ jsonrpc: "2.0", id: "ready", result: {} });
  };
  return { world, input, output, running, next, send, ready, frames, sizes, completed,
    finish: async () => { input.end(); await running; expect(pending).toBe(""); } };
}
function body(frame: Record<string, unknown>) {
  const result = object(frame.result), content = array(result.content), text = object(content[0]).text;
  if (typeof text !== "string") throw new Error("Expected text");
  expect(JSON.parse(text)).toEqual(result.structuredContent);
  return object(result.structuredContent);
}
async function available(world: Awaited<ReturnType<typeof accountWorld>>) {
  expect(await world.store.lock()).toBe(true); await world.store.unlock();
  const lease = await acquireFileLock(world.paths.eunji.lockPath, { wait: false });
  expect(lease).not.toBeNull(); await lease?.close();
}
function blockedFetch() {
  const started = Promise.withResolvers<AbortSignal>(), aborted = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const respond = async (request: Request) => {
    started.resolve(request.signal);
    await new Promise<void>(resolve => {
      if (request.signal.aborted) resolve();
      else request.signal.addEventListener("abort", () => resolve(), { once: true });
    });
    aborted.resolve(); await release.promise;
    throw new DOMException("synthetic abort", "AbortError");
  };
  return { started, aborted, release, graph: { respond } };
}

test("real fragmented UTF8, coalesced frames and all four HTTP reads retain actual data and coverage", async () => {
  const s = await session({ respond: request => {
    if (new URL(request.url).pathname === "/v1.0/101/replies") return json({ data: [{
      ...post("102"), username: "reply_author", text: "Actual reply", is_reply: true,
      timestamp: new Date(T0).toISOString(), replied_to: { id: "101" }, root_post: { id: "101" },
    }] });
    return undefined;
  } });
  const bytes = Buffer.from(JSON.stringify({ ...init("초기화"), params: {
    protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "한국", version: "1" },
  } }) + "\n");
  for (const byte of bytes) s.input.write(Buffer.from([byte]));
  expect(await s.next()).toMatchObject({ id: "초기화", result: { capabilities: { tools: {} } } });
  s.input.write(JSON.stringify(note("notifications/initialized")) + "\n" + JSON.stringify(rpc("list", "tools/list")) + "\n");
  const tools = array(object((await s.next()).result).tools);
  expect(tools.map(tool => object(tool).name)).toEqual(["whoami", "get_posts", "get_post", "get_replies"]);
  for (const tool of tools) expect(object(object(tool).inputSchema).additionalProperties).toBe(false);
  const before = await s.world.snapshot();
  for (const name of ["whoami", "get_posts", "get_post", "get_replies"]) {
    s.send(call(name, name, name === "get_post" || name === "get_replies" ? { post_id: "101" } : {}));
    const frame = await s.next(), actual = body(frame);
    expect(frame.id).toBe(name);
    expect(actual).toMatchObject({ status: "ok", tool: name, source: "threads_graph", observedAt: T0,
      account: { id: ACCOUNT.id, username: ACCOUNT.username, namespace: "app" } });
    const data = object(actual.data);
    if (name === "whoami") expect(data.identity).toEqual({ id: ACCOUNT.id, username: ACCOUNT.username });
    if (name === "get_post") expect(data.post).toMatchObject({ id: "101", text: post().text });
    if (name === "get_posts") expect(data.posts).toEqual([post()]);
    if (name === "get_replies") {
      expect(data.parent).toEqual(post());
      expect(data.replies).toMatchObject([{ id: "102", username: "reply_author", replied_to: { id: "101" } }]);
    }
    expect(actual.coverage).toEqual(name === "whoami" ? { kind: "identity" } : name === "get_post" ?
      { kind: "canonical_resource" } : { kind: "page", exhaustive: false, limit: 1 });
  }
  expect(s.world.graph.calls.map(row => row.path)).toEqual([
    "/v1.0/me", "/v1.0/debug_token",
    "/v1.0/me", "/v1.0/debug_token", "/v1.0/7001/threads",
    "/v1.0/me", "/v1.0/debug_token", "/v1.0/101",
    "/v1.0/me", "/v1.0/debug_token", "/v1.0/101", "/v1.0/101/replies",
  ]);
  expect(await s.world.snapshot()).toBe(before);
  expect(JSON.stringify(s.frames)).not.toContain(SECRET);
  expect(s.world.graph.effects()).toEqual([]);
  await available(s.world); await s.finish();
});

test.each(["tools/list", "tools/call"])("%s requires the initialized notification", async method => {
  const s = await session();
  s.send(rpc(2, method)); expect(await s.next()).toMatchObject({ id: 2, error: { code: -32600 } });
  s.send(init()); await s.next();
  s.send(rpc(3, method)); expect(await s.next()).toMatchObject({ id: 3, error: { code: -32600 } });
  expect(s.world.graph.calls).toHaveLength(0);
});

test.each([
  ["json", "{", -32700], ["utf8", Buffer.from([0xc0, 0xaf]), -32700],
  ["batch", "[]", -32600], ["null", "null", -32600], ["scalar", "4", -32600],
  ["version", JSON.stringify({ ...rpc(3, "ping"), jsonrpc: "1.0" }), -32600],
  ["null ID", JSON.stringify({ ...rpc(3, "ping"), id: null }), -32600],
  ["fraction ID", JSON.stringify(rpc(1.5, "ping")), -32600],
  ["extra envelope", JSON.stringify({ ...rpc(3, "ping"), token: SECRET }), -32600],
] as const)("reject malformed %s without a provider request", async (_name, raw, code) => {
  const s = await session(); s.input.write(raw); s.input.write("\n");
  expect(await s.next()).toMatchObject({ error: { code } });
  expect(s.world.graph.calls).toHaveLength(0);
  s.send(rpc("alive", "ping")); expect(await s.next()).toMatchObject({ id: "alive", result: {} });
});

test("notifications never respond, premature initialized does not advance, unknown methods reject", async () => {
  const s = await session();
  s.send(note("notifications/initialized")); s.send(note("tools/call", { name: "whoami", arguments: {} }));
  s.send(note("anything")); s.send({ jsonrpc: "bad", method: "ping", extra: 1 });
  s.send(rpc("barrier", "ping")); expect(await s.next()).toMatchObject({ id: "barrier" });
  s.send(rpc(8, "tools/list")); expect(await s.next()).toMatchObject({ error: { code: -32600 } });
  s.send(rpc(9, "publish")); expect(await s.next()).toMatchObject({ id: 9, error: { code: -32601 } });
  expect(s.frames).toHaveLength(3); expect(s.world.graph.calls).toHaveLength(0);
});

test("version negotiation selects the pinned wire version and rejects malformed initialization", async () => {
  const s = await session();
  for (const version of [null, 7, "latest"]) {
    s.send(rpc(1, "initialize", { protocolVersion: version, capabilities: {}, clientInfo: { name: "x", version: "1" } }));
    expect(await s.next()).toMatchObject({ error: { code: -32602 } });
  }
  s.send(init("negotiated", "2099-01-01"));
  expect(await s.next()).toMatchObject({ id: "negotiated", result: { protocolVersion: "2025-11-25" } });
  s.send(init(7)); expect(await s.next()).toMatchObject({ id: 7, error: { code: -32600 } });
});

test.each([
  { name: "publish" }, { name: "delete_post", arguments: {} }, { name: "whoami", arguments: [] },
  { name: "whoami", arguments: {}, token: SECRET }, { name: "whoami", arguments: {}, task: {} },
])("unknown mutator or malformed call envelope $name never dispatches", async params => {
  const s = await session(); await s.ready(); s.send(rpc(4, "tools/call", params));
  expect(await s.next()).toMatchObject({ id: 4, error: { code: -32602 } });
  expect(s.world.graph.calls).toHaveLength(0);
});

test.each([
  ["whoami", { token: SECRET }], ["get_posts", { limit: 0 }], ["get_posts", { limit: 21 }],
  ["get_posts", { limit: 1.2 }], ["get_posts", { after: "https://evil.invalid/" }],
  ["get_post", {}], ["get_post", { post_id: "../me" }], ["get_replies", { post_id: "101", host: "evil" }],
] as const)("typed %s argument refusal is a tool error, not success", async (name, args) => {
  const s = await session(); await s.ready(); s.send(call(5, name, args));
  const frame = await s.next();
  expect(object(frame.result).isError).toBe(true);
  expect(body(frame)).toEqual({ status: "blocked", tool: name, reason: "invalid_arguments" });
  expect(s.world.graph.calls).toHaveLength(0);
});

test("duplicate IDs and busy tool calls cannot dispatch, cancel holds busy until actual cleanup", async () => {
  const gate = blockedFetch(), s = await session(gate.graph); await s.ready();
  onTestFinished(() => gate.release.resolve());
  s.send(call("active")); const signal = await gate.started.promise;
  expect(await s.world.store.lock()).toBe(false);
  s.send(call("active")); expect(await s.next()).toMatchObject({ id: "active", error: { code: -32600 } });
  s.send(call("other")); expect(body(await s.next())).toMatchObject({ reason: "busy" });
  s.send(note("notifications/cancelled", { requestId: "unknown" }));
  s.send(note("notifications/cancelled", { requestId: "active", reason: 42 }));
  s.send(rpc("barrier", "ping")); await s.next(); expect(signal.aborted).toBe(false);
  s.send(note("notifications/cancelled", { requestId: "active", reason: SECRET }));
  await gate.aborted.promise; expect(signal.aborted).toBe(true);
  s.send(call("still-busy")); expect(body(await s.next())).toMatchObject({ reason: "busy" });
  expect(await s.world.store.lock()).toBe(false);
  gate.release.resolve(); await s.completed.promise;
  s.send(rpc("after-cleanup", "ping"));
  expect(await s.next()).toMatchObject({ id: "after-cleanup", result: {} });
  await s.finish(); await available(s.world);
  expect(s.frames.filter(frame => frame.id === "active")).toHaveLength(1);
  expect(s.world.graph.calls).toHaveLength(1);
  expect(JSON.stringify(s.frames)).not.toContain(SECRET);
});

test.each(["EOF", "TERM"] as const)("%s aborts the real fetch, suppresses response and releases both owned locks", async mode => {
  const gate = blockedFetch(), s = await session(gate.graph); await s.ready();
  onTestFinished(() => gate.release.resolve());
  s.send(call("closing")); await gate.started.promise;
  if (mode === "EOF") s.input.end(); else process.emit("SIGTERM", "SIGTERM");
  await gate.aborted.promise; gate.release.resolve(); await s.running;
  expect(s.frames.some(frame => frame.id === "closing")).toBe(false);
  expect(s.world.graph.calls).toHaveLength(1); await available(s.world);
});

test("overall deadline propagates abort but returns timeout after real cleanup", async () => {
  const gate = blockedFetch(), s = await session(gate.graph); await s.ready();
  onTestFinished(() => { gate.release.resolve(); jest.useRealTimers(); });
  jest.useFakeTimers();
  s.send(call("deadline")); await gate.started.promise;
  s.world.clock.now += 20_000; jest.advanceTimersByTime(20_000);
  await gate.aborted.promise; gate.release.resolve();
  const frame = await s.next();
  expect(body(frame)).toEqual({ status: "blocked", tool: "whoami", reason: "timeout" });
  expect(object(frame.result).isError).toBe(true);
  jest.useRealTimers(); await available(s.world);
});

test("64 KiB bound closes oversized input before JSON or provider dispatch", async () => {
  const s = await session(); s.input.write(Buffer.alloc(MCP_INPUT_BYTES + 1, 32));
  expect(await s.next()).toMatchObject({ id: null, error: { code: -32600 } });
  await s.running; expect(s.world.graph.calls).toHaveLength(0);
});

test("exactly 64 KiB input is accepted and incomplete EOF is discarded", async () => {
  const s = await session(), ping = JSON.stringify(rpc("boundary", "ping"));
  s.input.write(ping + " ".repeat(MCP_INPUT_BYTES - Buffer.byteLength(ping)) + "\n");
  expect(await s.next()).toMatchObject({ id: "boundary", result: {} });
  s.input.write(JSON.stringify(call("unterminated"))); await s.finish();
  expect(s.frames).toHaveLength(1); expect(s.world.graph.calls).toHaveLength(0);
});

test("complete duplicated output over 1 MiB is a bounded tool failure, never truncated success", async () => {
  const s = await session({ respond: request => new URL(request.url).pathname === "/v1.0/101" ?
    json({ ...post(), text: "x".repeat(600_000) }) : undefined });
  await s.ready(); s.send(call("large", "get_post", { post_id: "101" }));
  const frame = await s.next();
  expect(body(frame)).toEqual({ status: "blocked", tool: "get_post", reason: "invalid_response" });
  expect(object(frame.result).isError).toBe(true);
  expect(s.sizes.every(size => size <= MCP_OUTPUT_BYTES)).toBe(true);
  expect(JSON.stringify(frame).length).toBeLessThan(1000);
  await available(s.world);
});

test("stdout backpressure prevents completed tool results from creating an unbounded dispatch queue", async () => {
  const world = await accountWorld(), runtime = createThreadsMcpRuntime(world.account);
  const exposed = Promise.withResolvers<void>(), release = Promise.withResolvers<void>(), second = Promise.withResolvers<void>();
  const server = createThreadsMcpServer(runtime, async frame => {
    const id = object(JSON.parse(frame)).id;
    if (id === "first") { exposed.resolve(); await release.promise; }
    if (id === "second") second.resolve();
  }, () => world.clock.now);
  onTestFinished(async () => { release.resolve(); await server.close(); });
  const send = (message: unknown) => server.receive(Buffer.from(JSON.stringify(message)));
  await send(init()); await send(note("notifications/initialized"));
  await send(call("first")); await exposed.promise; await available(world);
  const waiting = send(call("second"));
  expect(world.graph.calls).toHaveLength(2);
  release.resolve(); await waiting; await second.promise;
  expect(world.graph.calls).toHaveLength(4);
  await server.close();
});
