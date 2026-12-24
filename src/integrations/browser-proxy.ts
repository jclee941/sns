import type { Server, WebSocketHandler } from "bun";

interface DesktopConnection {
  readonly url: string;
  upstream: WebSocket | null;
  readonly pending: (string | Uint8Array)[];
  pendingBytes: number;
}

export type DesktopCredentials = () => Promise<{ readonly username: string | undefined; readonly passwordHash: string | undefined }>;

/** The desktop's Basic credentials: null when the request is authorized, otherwise the refusal to return. */
export async function desktopAuthorization(request: Request, loadCredentials: DesktopCredentials): Promise<Response | null> {
  let credentials: Awaited<ReturnType<typeof loadCredentials>>;
  try { credentials = await loadCredentials(); }
  catch (error) {
    if (!(error instanceof Error)) throw error;
    return new Response("Desktop authentication unavailable", { status: 503, headers: { "cache-control": "no-store" } });
  }
  if (!credentials.username || !credentials.passwordHash) {
    return new Response("Desktop authentication unavailable", { status: 503, headers: { "cache-control": "no-store" } });
  }
  const challenge = () => new Response("Unauthorized", { status: 401, headers: {
    "www-authenticate": 'Basic realm="SNS browser", charset="UTF-8"',
    "cache-control": "no-store",
  } });
  const authorization = request.headers.get("authorization");
  const encoded = authorization?.match(/^Basic ([A-Za-z0-9+/]+={0,2})$/i)?.[1];
  if (encoded === undefined || encoded.length % 4 !== 0) return challenge();
  let decoded: string;
  try {
    const bytes = Buffer.from(encoded, "base64");
    if (bytes.toString("base64") !== encoded) return challenge();
    decoded = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch (error) {
    if (!(error instanceof TypeError)) throw error;
    return challenge();
  }
  const separator = decoded.indexOf(":");
  if (separator < 0) return challenge();
  let valid: boolean;
  try { valid = await Bun.password.verify(decoded.slice(separator + 1), credentials.passwordHash); }
  catch (error) {
    if (!(error instanceof Error)) throw error;
    return new Response("Desktop authentication unavailable", { status: 503, headers: { "cache-control": "no-store" } });
  }
  return decoded.slice(0, separator) !== credentials.username || !valid ? challenge() : null;
}

export function createBrowserProxy(upstream: string | undefined, loadCredentials: DesktopCredentials) {
  const base = upstream === undefined ? null : new URL(upstream);
  const websocket: WebSocketHandler<DesktopConnection> = {
    idleTimeout: 960,
    maxPayloadLength: 1_048_576,
    open(peer) {
      const socket = new WebSocket(peer.data.url, ["binary"]);
      peer.data.upstream = socket;
      socket.binaryType = "arraybuffer";
      const timeout = setTimeout(() => { socket.close(); peer.close(1011, "Desktop unavailable"); }, 10_000);
      socket.onopen = () => {
        clearTimeout(timeout);
        for (const message of peer.data.pending) socket.send(message);
        peer.data.pending.length = 0;
        peer.data.pendingBytes = 0;
      };
      socket.onmessage = event => {
        const message: unknown = event.data;
        if (typeof message === "string" || message instanceof ArrayBuffer) peer.send(message);
      };
      socket.onerror = () => { clearTimeout(timeout); peer.close(1011, "Desktop unavailable"); };
      socket.onclose = () => { clearTimeout(timeout); peer.close(1000); };
    },
    message(peer, message) {
      const socket = peer.data.upstream;
      if (socket?.readyState === WebSocket.OPEN) socket.send(message);
      else if (socket?.readyState === WebSocket.CONNECTING) {
        peer.data.pendingBytes += typeof message === "string" ? Buffer.byteLength(message) : message.byteLength;
        if (peer.data.pendingBytes > 65_536) { socket.close(); peer.close(1009); }
        else peer.data.pending.push(message);
      }
    },
    close(peer) {
      peer.data.upstream?.close();
      peer.data.pending.length = 0;
    },
  };
  return {
    websocket,
    async fetch(request: Request, server: Server<DesktopConnection>): Promise<Response | undefined> {
      const url = new URL(request.url);
      if (url.pathname !== "/browser" && !url.pathname.startsWith("/browser/")) {
        return new Response("Not Found", { status: 404 });
      }
      const denied = await desktopAuthorization(request, loadCredentials);
      if (denied !== null) return denied;
      if (base === null) return new Response("Not Found", { status: 404 });
      if (request.method !== "GET" && request.method !== "HEAD") return new Response("Method Not Allowed", { status: 405 });
      if (url.pathname === "/browser" || url.pathname === "/browser/") {
        return new Response(null, { status: 302, headers: {
          location: "/browser/vnc.html?autoconnect=1&resize=scale&path=browser/websockify",
          "cache-control": "no-store",
        } });
      }
      const target = new URL(base);
      target.pathname = "/" + url.pathname.slice("/browser/".length);
      target.search = url.search;
      if (request.headers.get("upgrade")?.toLowerCase() === "websocket") {
        if (url.pathname !== "/browser/websockify") return new Response("Not Found", { status: 404 });
        const origin = request.headers.get("origin");
        if (origin !== null && (!URL.canParse(origin) || new URL(origin).host !== url.host)) {
          return new Response("Forbidden", { status: 403 });
        }
        target.protocol = target.protocol === "https:" ? "wss:" : "ws:";
        const binary = request.headers.get("sec-websocket-protocol")?.split(",").some(value => value.trim() === "binary") === true;
        return server.upgrade(request, { data: { url: target.href, upstream: null, pending: [], pendingBytes: 0 },
          ...(binary ? { headers: { "Sec-WebSocket-Protocol": "binary" } } : {}) })
          ? undefined : new Response("Upgrade failed", { status: 400 });
      }
      try {
        const response = await fetch(target, { method: request.method, signal: AbortSignal.timeout(10_000), redirect: "manual" });
        const headers = new Headers(response.headers);
        headers.delete("set-cookie");
        headers.delete("content-encoding");
        headers.delete("content-length");
        headers.set("cache-control", "no-store");
        return new Response(response.body, { status: response.status, headers });
      } catch (error) {
        if (!(error instanceof Error)) throw error;
        return new Response("Desktop unavailable", { status: 502 });
      }
    },
  };
}
