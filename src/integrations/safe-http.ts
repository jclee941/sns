import { lookup } from "node:dns/promises";
import { Agent, request } from "node:https";
import { BlockList, connect, isIP } from "node:net";
import { connect as tlsConnect } from "node:tls";

/** Private, loopback, link-local, documentation, multicast, and reserved IPv4 ranges blocked for outbound fetches. */
const PRIVATE_IPV4 = new BlockList();
for (const [address, prefix] of [
  ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8],
  ["169.254.0.0", 16], ["172.16.0.0", 12], ["192.0.0.0", 24], ["192.0.2.0", 24],
  ["192.168.0.0", 16], ["198.18.0.0", 15], ["198.51.100.0", 24], ["203.0.113.0", 24],
  ["224.0.0.0", 4], ["240.0.0.0", 4],
] as const) {
  PRIVATE_IPV4.addSubnet(address, prefix);
}

export function isPrivateIpv4(address: string): boolean {
  return PRIVATE_IPV4.check(address);
}

function isDisallowedProxyTargetHost(hostname: string): boolean {
  const bare = hostname.startsWith("[") && hostname.endsWith("]") ? hostname.slice(1, -1) : hostname;
  const lower = bare.toLowerCase().replace(/\.+$/, "");
  if (!lower || lower === "localhost" || lower.endsWith(".localhost") || lower.endsWith(".local") || lower.endsWith(".internal")) {
    return true;
  }
  const family = isIP(lower);
  if (family === 4) return isPrivateIpv4(lower);
  if (family === 6) return true;
  return false;
}

function parseLoopbackProxyUrl(raw: string): { readonly host: "127.0.0.1"; readonly port: number } | null {
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    return null;
  }
  if (parsed.protocol !== "http:" || parsed.hostname !== "127.0.0.1" || parsed.username || parsed.password) {
    return null;
  }
  const port = Number(parsed.port);
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
  if ((parsed.pathname !== "" && parsed.pathname !== "/") || parsed.search || parsed.hash) return null;
  return { host: "127.0.0.1", port };
}

function openProxyTlsTunnel(
  proxy: { readonly host: "127.0.0.1"; readonly port: number },
  target: URL,
  signal: AbortSignal | undefined,
  cancelError: string,
): Promise<ReturnType<typeof tlsConnect>> {
  const port = target.port ? Number(target.port) : 443;
  const authority = `${target.hostname}:${port}`;
  return new Promise((resolve, reject) => {
    let settled = false;
    let rawBuffer: Buffer = Buffer.alloc(0);
    let tcp: ReturnType<typeof connect> | null = null;
    let tlsSocket: ReturnType<typeof tlsConnect> | null = null;

    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener("abort", onAbort);
      tlsSocket?.destroy();
      tcp?.destroy();
      reject(err);
    };
    const onAbort = () => fail(new Error(cancelError));
    if (signal?.aborted) {
      fail(new Error(cancelError));
      return;
    }
    signal?.addEventListener("abort", onAbort, { once: true });

    tcp = connect({ host: proxy.host, port: proxy.port });
    tcp.once("error", err => fail(err));
    tcp.once("connect", () => {
      tcp?.write(`CONNECT ${authority} HTTP/1.1\r\nHost: ${authority}\r\n\r\n`);
    });

    const headerEnd = Buffer.from("\r\n\r\n");
    const onData = (chunk: Buffer) => {
      rawBuffer = rawBuffer.length === 0 ? chunk : Buffer.concat([rawBuffer, chunk]);
      if (rawBuffer.length > 16_384) {
        tcp?.off("data", onData);
        fail(new Error("proxy_header_too_large"));
        return;
      }
      const idx = rawBuffer.indexOf(headerEnd);
      if (idx < 0) return;
      tcp?.off("data", onData);
      const head = rawBuffer.subarray(0, idx).toString("latin1");
      const leftover = rawBuffer.subarray(idx + headerEnd.length);
      const statusLine = head.split("\r\n", 1)[0] ?? "";
      const code = Number(/^HTTP\/1\.[01]\s+(\d{3})/.exec(statusLine)?.[1] ?? "0");
      if (code < 200 || code >= 300) {
        fail(new Error(`proxy_connect_failed:${code}`));
        return;
      }
      try {
        if (leftover.length > 0) tcp?.unshift(leftover);
        const tlsOpts = isIP(target.hostname) !== 0
          ? { socket: tcp!, host: target.hostname }
          : { socket: tcp!, servername: target.hostname };
        tlsSocket = tlsConnect(tlsOpts);
        tlsSocket.once("error", err => fail(err));
        tlsSocket.once("secureConnect", () => {
          if (settled) return;
          settled = true;
          signal?.removeEventListener("abort", onAbort);
          resolve(tlsSocket!);
        });
      } catch (err) {
        fail(err instanceof Error ? err : new Error("tls_connect_failed"));
      }
    };
    tcp.on("data", onData);
    tcp.once("close", () => {
      if (!settled) fail(new Error("proxy_closed_early"));
    });
  });
}

function buildResponse(response: import("node:http").IncomingMessage, options: PinnedHttpsGetOptions): Response {
  const status = response.statusCode ?? 502;
  if (status !== 200) {
    const headers = new Headers();
    if (options.keepLocationHeader && typeof response.headers.location === "string") {
      headers.set("location", response.headers.location);
    }
    response.destroy();
    return new Response(null, { status: status >= 200 && status <= 599 ? status : 502, headers });
  }
  const headers = new Headers();
  if (typeof response.headers["content-type"] === "string") headers.set("content-type", response.headers["content-type"]);
  if (typeof response.headers["content-length"] === "string") headers.set("content-length", response.headers["content-length"]);
  const iterator = response[Symbol.asyncIterator]();
  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const chunk = await iterator.next();
        if (chunk.done) controller.close();
        else if (chunk.value instanceof Uint8Array) controller.enqueue(chunk.value);
        else {
          response.destroy();
          controller.error(new TypeError(options.bodyTypeError ?? "https_body_type"));
        }
      } catch (error) { controller.error(error); }
    },
    async cancel() {
      response.destroy();
      await iterator.return?.();
    },
  });
  return new Response(body, { status, headers });
}

export interface PinnedHttpsGetOptions {
  readonly headers: Readonly<Record<string, string>>;
  readonly signal?: AbortSignal;
  /** Preserve `Location` header on non-200 responses so callers can perform explicit same-origin redirect validation. */
  readonly keepLocationHeader?: boolean;
  readonly cancelError?: string;
  readonly unsafeAddressError?: string;
  readonly bodyTypeError?: string;
}

/** Resolve hostname once to public IPv4 addresses only, pin the first address, and open a direct HTTPS GET
 * while keeping TLS hostname verification intact. When `SNS_SAFE_HTTP_PROXY` is set to a loopback HTTP proxy
 * (`http://127.0.0.1:<port>`), tunnel over CONNECT instead of performing local DNS or direct egress. */
export async function pinnedHttpsGet(target: URL, options: PinnedHttpsGetOptions): Promise<Response> {
  const signal = options.signal;
  signal?.throwIfAborted();
  const proxyRaw = process.env["SNS_SAFE_HTTP_PROXY"]?.trim();
  if (proxyRaw) {
    const proxy = parseLoopbackProxyUrl(proxyRaw);
    if (!proxy || target.protocol !== "https:" || isDisallowedProxyTargetHost(target.hostname)) {
      throw new Error(options.unsafeAddressError ?? "https_unsafe_address");
    }
    const tlsSocket = await openProxyTlsTunnel(proxy, target, signal, options.cancelError ?? "https_get_cancelled");
    const agent = new Agent({ keepAlive: false });
    (agent as unknown as { createConnection: () => ReturnType<typeof tlsConnect> }).createConnection = () => tlsSocket;
    return await new Promise<Response>((resolve, reject) => {
      const req = request(target, {
        method: "GET",
        agent,
        headers: options.headers,
        signal,
      }, response => {
        response.once("close", () => agent.destroy());
        resolve(buildResponse(response, options));
      });
      req.once("error", err => {
        agent.destroy();
        tlsSocket.destroy();
        reject(err);
      });
      req.end();
    });
  }

  let cancel: (() => void) | undefined;
  const aborted = new Promise<never>((_, reject) => {
    cancel = () => reject(new Error(options.cancelError ?? "https_get_cancelled"));
    signal?.addEventListener("abort", cancel, { once: true });
  });
  try {
    const addresses = await Promise.race([lookup(target.hostname, { family: 4, all: true }), aborted]);
    const [firstAddress] = addresses;
    if (!firstAddress || addresses.some(item => isPrivateIpv4(item.address))) {
      throw new Error(options.unsafeAddressError ?? "https_unsafe_address");
    }
    const address = firstAddress.address;
    return await new Promise<Response>((resolve, reject) => {
      const req = request(target, {
        method: "GET",
        agent: false,
        family: 4,
        headers: options.headers,
        signal,
        lookup: (_hostname, _options, callback) => callback(null, address, 4),
      }, response => resolve(buildResponse(response, options)));
      req.once("error", reject);
      req.end();
    });
  } finally {
    if (cancel) signal?.removeEventListener("abort", cancel);
  }
}
