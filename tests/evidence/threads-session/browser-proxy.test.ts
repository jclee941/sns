import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { createTempDir, removeTempDir } from "../shared/temp-dir";

let root: string, address: string, stop: () => Promise<void>, envPath: string;
let requested: string[], forwardedCookies: (string | null)[], forwardedAuthorization: (string | null)[];
// Sibling suite files pull in lib.dom, whose WebSocket constructor lacks Bun's options bag.
// The runtime is Bun's, so restore its constructor signature.
type BunWebSocketConstructor = new (url: string | URL, options?: Bun.WebSocketOptions) => WebSocket;
const BunWebSocket = WebSocket as unknown as BunWebSocketConstructor;
const authorization = `Basic ${Buffer.from("desktop:synthetic-password").toString("base64")}`;

beforeEach(async () => {
  root = await createTempDir("browser-proxy-");
  await mkdir(join(root, "media"));
  requested = []; forwardedCookies = []; forwardedAuthorization = [];
  const upstream = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    fetch(request, server) {
      const url = new URL(request.url);
      requested.push(url.pathname); forwardedCookies.push(request.headers.get("cookie"));
      forwardedAuthorization.push(request.headers.get("authorization"));
      if (url.pathname === "/websockify") {
        if (server.upgrade(request, { headers: { "Sec-WebSocket-Protocol": "binary" } })) return undefined;
        return new Response(null, { status: 400 });
      }
      return new Response(url.pathname, { headers: { "content-type": "text/plain" } });
    },
    websocket: {
      open(peer) { peer.send(new Uint8Array([82, 70, 66])); },
      message(peer, data) { peer.send(data); },
    },
  });
  envPath = join(root, "runtime.env");
  const hash = await Bun.password.hash("synthetic-password");
  await writeFile(envPath, `SNS_SESSION_DESKTOP_USERNAME=desktop\nSNS_SESSION_DESKTOP_PASSWORD_HASH=${hash}\n`, { mode: 0o600 });
  const child = Bun.spawn([process.execPath, resolve(import.meta.dir, "../../../src/integrations/threads-auth.ts")], {
    env: { ...process.env, SNS_ENV_PATH: envPath, SNS_AUTH_HOST: "127.0.0.1", SNS_AUTH_PORT: "0",
      SNS_DATA_DIR: root, SNS_SESSION_DESKTOP_URL: upstream.url.href },
    stdin: "ignore", stdout: "pipe", stderr: "pipe",
  });
  stop = async () => {
    const deadline = setTimeout(() => child.kill("SIGKILL"), 5000);
    try {
      if (child.exitCode === null) child.kill("SIGTERM");
      await child.exited;
    } finally { clearTimeout(deadline); await upstream.stop(true); }
  };
  const output = child.stdout.getReader(), decoder = new TextDecoder();
  const deadline = setTimeout(() => child.kill("SIGKILL"), 5000);
  let message = "";
  try {
    for (;;) {
      const chunk = await output.read();
      if (chunk.done) throw new Error(`Auth server ended before listening: ${await new Response(child.stderr).text()}`);
      message += decoder.decode(chunk.value, { stream: true });
      const url = message.match(/http:\/\/127\.0\.0\.1:\d+\//)?.[0];
      if (url !== undefined) { address = url; break; }
    }
  } finally { clearTimeout(deadline); output.releaseLock(); }
});
afterEach(async () => { await stop(); await removeTempDir(root); });

test("the public browser path proxies noVNC assets without forwarding site credentials", async () => {
  const landing = await fetch(new URL("browser/", address), { redirect: "manual", headers: { authorization } });
  expect(landing.status).toBe(302);
  expect(landing.headers.get("location")).toBe("/browser/vnc.html?autoconnect=1&resize=scale&path=browser/websockify");
  const asset = await fetch(new URL("browser/core/rfb.js", address), { headers: { cookie: "session=private", authorization } });
  expect(await asset.text()).toBe("/core/rfb.js");
  expect(asset.headers.get("cache-control")).toBe("no-store");
  expect(requested).toEqual(["/core/rfb.js"]);
  expect(forwardedCookies).toEqual([null]);
  expect(forwardedAuthorization).toEqual([null]);
  expect(await (await fetch(address)).text()).toBe("ok");
  expect((await fetch(new URL("__unrelated", address))).status).toBe(404);
});

test.each(["none", "binary"] as const)("the public browser websocket relays binary desktop frames with %s subprotocol", async protocol => {
  const target = new URL("browser/websockify", address); target.protocol = "ws:";
  const socket = new BunWebSocket(target, { headers: { authorization }, ...(protocol === "binary" ? { protocols: ["binary"] } : {}) });
  const closed = new Promise<void>(resolve => socket.addEventListener("close", () => resolve(), { once: true }));
  socket.binaryType = "arraybuffer";
  try {
    const received = await new Promise<number[][]>((resolve, reject) => {
      const rows: number[][] = [], timer = setTimeout(() => reject(new Error("Desktop relay timeout")), 5000);
      socket.onerror = () => { clearTimeout(timer); reject(new Error("Desktop relay failed")); };
      socket.onmessage = event => {
        const message: unknown = event.data;
        if (!(message instanceof ArrayBuffer)) { clearTimeout(timer); reject(new Error("Expected binary frame")); return; }
        rows.push([...new Uint8Array(message)]);
        if (rows.length === 1) socket.send(new Uint8Array([1, 2, 3, 4]));
        else { clearTimeout(timer); resolve(rows); }
      };
    });
    expect(received).toEqual([[82, 70, 66], [1, 2, 3, 4]]);
    expect(socket.protocol).toBe(protocol === "none" ? "" : "binary");
    expect(requested).toEqual(["/websockify"]);
    expect(forwardedAuthorization).toEqual([null]);
  } finally {
    socket.close(); await closed;
  }
});

test("cross-origin desktop upgrades and non-desktop paths do not reach the upstream", async () => {
  const response = await fetch(new URL("browser/websockify", address), {
    headers: { authorization, upgrade: "websocket", connection: "Upgrade", origin: "https://unrelated.invalid",
      "sec-websocket-key": ["dGhlIHNhbXBsZSBub25jZQ", "=="].join(""), "sec-websocket-version": "13" },
  });
  expect(response.status).toBe(403);
  expect(requested).toEqual([]);
  expect((await fetch(new URL("browser/vnc.html", address), { method: "POST", headers: { authorization } })).status).toBe(405);
});

test("missing, wrong and malformed credentials cannot reach any browser path or upgrade", async () => {
  const wrong = `Basic ${Buffer.from("desktop:wrong").toString("base64")}`;
  const wrongUser = `Basic ${Buffer.from("other:synthetic-password").toString("base64")}`;
  for (const path of ["browser", "browser/", "browser/vnc.html", "browser/websockify"]) {
    for (const value of [undefined, wrong, wrongUser, "Basic !!!", "Basic Zm9v", "Bearer token"]) {
      const headers = new Headers();
      if (value !== undefined) headers.set("authorization", value);
      if (path.endsWith("websockify")) {
        headers.set("upgrade", "websocket"); headers.set("connection", "Upgrade");
        headers.set("sec-websocket-key", ["dGhlIHNhbXBsZSBub25jZQ", "=="].join("")); headers.set("sec-websocket-version", "13");
      }
      const response = await fetch(new URL(path, address), { headers, redirect: "manual" });
      expect(response.status).toBe(401);
      expect(response.headers.get("www-authenticate")).toContain("Basic");
      expect(response.headers.get("cache-control")).toBe("no-store");
    }
  }
  expect(requested).toEqual([]);
});

test("missing or unreadable runtime credentials fail closed", async () => {
  await writeFile(envPath, "SNS_SESSION_DESKTOP_USERNAME=desktop\n");
  expect((await fetch(new URL("browser/vnc.html", address), { headers: { authorization } })).status).toBe(503);
  await rm(envPath);
  const response = await fetch(new URL("browser/", address), { headers: { authorization }, redirect: "manual" });
  expect(response.status).toBe(503);
  expect(response.headers.get("cache-control")).toBe("no-store");
  expect(requested).toEqual([]);
});
