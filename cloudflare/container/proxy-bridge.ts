// Authenticated upstream proxy bridge with strict fail-closed behavior.
// - SOCKS5 (no-auth, localhost only) -> upstream RFC1929 SOCKS5 (preserves ATYP=0x03 domains for remote DNS)
// - HTTP/HTTPS CONNECT (no-auth, localhost only) -> upstream authenticated HTTP proxy
// - Health endpoint on 127.0.0.1:8119/health verifying exit country === "KR" via ipinfo.io (60s cache)
import { BlockList, connect, createServer, isIP, type Socket } from "node:net";

const PRIVATE_IPV4 = new BlockList();
for (const [address, prefix] of [
  ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8],
  ["169.254.0.0", 16], ["172.16.0.0", 12], ["192.0.0.0", 24], ["192.0.2.0", 24],
  ["192.168.0.0", 16], ["198.18.0.0", 15], ["198.51.100.0", 24], ["203.0.113.0", 24],
  ["224.0.0.0", 4], ["240.0.0.0", 4],
] as const) {
  PRIVATE_IPV4.addSubnet(address, prefix);
}

const PRIVATE_IPV6 = new BlockList();
for (const [address, prefix] of [
  ["::", 128], ["::1", 128], ["fc00::", 7], ["fe80::", 10], ["ff00::", 8], ["::ffff:0:0", 96],
] as const) {
  PRIVATE_IPV6.addSubnet(address, prefix, "ipv6");
}

export function isDisallowedConnectTarget(target: string): boolean {
  const lastColon = target.lastIndexOf(":");
  if (lastColon <= 0) return true;
  let host = target.slice(0, lastColon);
  if (host.startsWith("[") && host.endsWith("]")) host = host.slice(1, -1);
  // Normalize IPv4 shorthand forms (127.1, 0x7f000001, 2130706433) via WHATWG URL parser.
  let normalized = host;
  try {
    const parsed = new URL(`http://${host.includes(":") ? `[${host}]` : host}`);
    normalized = parsed.hostname;
  } catch {
    return true;
  }
  if (normalized.startsWith("[") && normalized.endsWith("]")) normalized = normalized.slice(1, -1);
  const lower = normalized.toLowerCase().replace(/\.+$/, "");
  if (!lower || lower === "localhost" || lower.endsWith(".localhost") || lower.endsWith(".local") || lower.endsWith(".internal")) {
    return true;
  }
  const family = isIP(lower);
  if (family === 4) return PRIVATE_IPV4.check(lower, "ipv4");
  if (family === 6) return PRIVATE_IPV6.check(lower, "ipv6");
  return false;
}

function isDisallowedHostOrIp(host: string): boolean {
  return isDisallowedConnectTarget(`${host.includes(":") && !host.startsWith("[") ? `[${host}]` : host}:443`);
}

function healthProbeAuthority(healthUrl: string): { readonly host: string; readonly port: string } | null {
  try {
    const parsed = new URL(healthUrl);
    const port = parsed.port || (parsed.protocol === "https:" ? "443" : "80");
    return { host: parsed.hostname.toLowerCase(), port };
  } catch {
    return null;
  }
}

export interface ProxyBridgeConfig {
  readonly listenHost: string;
  readonly socksPort: number;
  readonly httpPort: number;
  readonly healthPort: number;
  readonly upstreamHost: string;
  readonly upstreamSocksPort: number;
  readonly upstreamHttpPort: number;
  readonly upstreamUser: string;
  readonly upstreamPass: string;
  readonly requiredCountry: string;
  readonly healthUrl: string;
  readonly healthCacheOkMs: number;
  readonly healthCacheFailMs: number;
  readonly connectTimeoutMs: number;
}

export interface HealthSnapshot {
  readonly ok: boolean;
  readonly country?: string;
  readonly region?: string;
  readonly city?: string;
  readonly org?: string;
  readonly timezone?: string;
  readonly reason?: string;
  readonly checkedAt: number;
}

export function loadProxyConfig(env: Readonly<Record<string, string | undefined>> = process.env): ProxyBridgeConfig {
  const num = (key: string, fallback: number, allowZero = false): number => {
    const raw = env[key];
    if (raw === undefined || raw.trim() === "") return fallback;
    const parsed = Number(raw);
    const min = allowZero ? 0 : 1;
    return Number.isInteger(parsed) && parsed >= min && parsed <= 65535 ? parsed : -1;
  };
  return {
    listenHost: env["SNS_PROXY_LISTEN_HOST"] || "127.0.0.1",
    socksPort: num("SNS_PROXY_SOCKS_PORT", 1080, true),
    httpPort: num("SNS_PROXY_HTTP_PORT", 8118, true),
    healthPort: num("SNS_PROXY_HEALTH_PORT", 8119, true),
    upstreamHost: (env["SNS_UPSTREAM_PROXY_HOST"] ?? "").trim(),
    upstreamSocksPort: num("SNS_UPSTREAM_PROXY_SOCKS_PORT", 12324),
    upstreamHttpPort: num("SNS_UPSTREAM_PROXY_HTTP_PORT", 12323),
    upstreamUser: env["SNS_UPSTREAM_PROXY_USER"] ?? "",
    upstreamPass: env["SNS_UPSTREAM_PROXY_PASS"] ?? "",
    requiredCountry: (env["SNS_PROXY_REQUIRED_COUNTRY"] ?? "KR").trim().toUpperCase(),
    healthUrl: env["SNS_PROXY_HEALTH_URL"] || "https://ipinfo.io/json",
    healthCacheOkMs: 60_000,
    healthCacheFailMs: 10_000,
    connectTimeoutMs: 15_000,
  };
}

export function isUpstreamConfigured(config: ProxyBridgeConfig): boolean {
  return (
    config.upstreamHost.length > 0 &&
    !config.upstreamHost.includes("/") &&
    config.upstreamSocksPort > 0 &&
    config.upstreamHttpPort > 0 &&
    config.upstreamUser.length > 0 &&
    config.upstreamPass.length > 0 &&
    Buffer.byteLength(config.upstreamUser, "utf8") <= 255 &&
    Buffer.byteLength(config.upstreamPass, "utf8") <= 255
  );
}

/** Deterministic single-listener buffered reader for node:net sockets (avoids socket.unshift quirks). */
class SocketReader {
  private buf: Buffer = Buffer.alloc(0);
  private ended = false;
  private failure: Error | null = null;
  private waiter: (() => void) | null = null;
  private readonly onData = (chunk: Buffer) => {
    this.buf = this.buf.length === 0 ? chunk : Buffer.concat([this.buf, chunk]);
    this.wake();
  };
  private readonly onError = (err: Error) => {
    this.failure = err;
    this.ended = true;
    this.wake();
  };
  private readonly onEnd = () => {
    this.ended = true;
    this.wake();
  };

  constructor(private readonly socket: Socket) {
    socket.on("data", this.onData);
    socket.once("error", this.onError);
    socket.once("end", this.onEnd);
    socket.once("close", this.onEnd);
  }

  private wake(): void {
    const fn = this.waiter;
    this.waiter = null;
    fn?.();
  }

  private wait(timeoutMs: number): Promise<void> {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.waiter === onWake) this.waiter = null;
        reject(new Error("read_timeout"));
      }, timeoutMs);
      const onWake = () => {
        clearTimeout(timer);
        resolve();
      };
      this.waiter = onWake;
    });
  }

  async readExact(length: number, timeoutMs: number): Promise<Buffer> {
    const deadline = Date.now() + timeoutMs;
    while (this.buf.length < length) {
      if (this.failure) throw this.failure;
      if (this.ended) throw new Error("socket_closed_early");
      const remaining = deadline - Date.now();
      if (remaining <= 0) throw new Error("read_timeout");
      await this.wait(remaining);
    }
    const result = this.buf.subarray(0, length);
    this.buf = this.buf.subarray(length);
    return result;
  }

  async readUntil(marker: Buffer, maxBytes: number, timeoutMs: number): Promise<Buffer> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const idx = this.buf.indexOf(marker);
      if (idx >= 0) {
        const result = this.buf.subarray(0, idx);
        this.buf = this.buf.subarray(idx + marker.length);
        return result;
      }
      if (this.buf.length > maxBytes) throw new Error("header_too_large");
      if (this.failure) throw this.failure;
      if (this.ended) throw new Error("socket_closed_early");
      const remaining = deadline - Date.now();
      if (remaining <= 0) throw new Error("header_timeout");
      await this.wait(remaining);
    }
  }

  detach(): Buffer {
    this.socket.off("data", this.onData);
    this.socket.off("error", this.onError);
    this.socket.off("end", this.onEnd);
    this.socket.off("close", this.onEnd);
    const rest = this.buf;
    this.buf = Buffer.alloc(0);
    return rest;
  }
}

const HEADER_END = Buffer.from("\r\n\r\n");

function connectTcp(host: string, port: number, timeoutMs: number): Promise<Socket> {
  return new Promise((resolve, reject) => {
    const socket = connect({ host, port });
    const timer = setTimeout(() => {
      socket.destroy();
      reject(new Error("upstream_connect_timeout"));
    }, timeoutMs);
    socket.once("connect", () => {
      clearTimeout(timer);
      resolve(socket);
    });
    socket.once("error", err => {
      clearTimeout(timer);
      socket.destroy();
      reject(err);
    });
  });
}

function pipeBidirectional(a: Socket, b: Socket): void {
  const closeBoth = () => {
    if (!a.destroyed) a.destroy();
    if (!b.destroyed) b.destroy();
  };
  a.on("error", closeBoth);
  b.on("error", closeBoth);
  a.pipe(b);
  b.pipe(a);
}

function encodeSocks5Reply(rep: number): Buffer {
  return Buffer.from([0x05, rep, 0x00, 0x01, 0, 0, 0, 0, 0, 0]);
}

function encodeSocks5Target(atyp: number, addr: Buffer, portBuf: Buffer): Buffer {
  if (atyp === 0x03) {
    return Buffer.concat([Buffer.from([0x05, 0x01, 0x00, 0x03, addr.length]), addr, portBuf]);
  }
  return Buffer.concat([Buffer.from([0x05, 0x01, 0x00, atyp]), addr, portBuf]);
}

export function rewriteHttpProxyRequest(headText: string, authHeader: string): string {
  const lines = headText.split("\r\n");
  const requestLine = lines[0] ?? "";
  const filtered: string[] = [requestLine];
  for (let i = 1; i < lines.length; i++) {
    const line = lines[i]!;
    const lower = line.toLowerCase();
    if (lower.startsWith("proxy-authorization:") || lower.startsWith("proxy-connection:") || lower.startsWith("connection:")) continue;
    filtered.push(line);
  }
  filtered.push(`Proxy-Authorization: ${authHeader}`);
  filtered.push("Proxy-Connection: close");
  filtered.push("Connection: close");
  return filtered.join("\r\n") + "\r\n\r\n";
}

export interface RunningProxyBridge {
  readonly socksPort: number;
  readonly httpPort: number;
  readonly healthPort: number;
  readonly close: (graceMs?: number) => Promise<void>;
}

export function startProxyBridge(config: ProxyBridgeConfig): RunningProxyBridge {
  const configured = isUpstreamConfigured(config);
  const authHeader = `Basic ${Buffer.from(`${config.upstreamUser}:${config.upstreamPass}`, "utf8").toString("base64")}`;
  const probeAuth = healthProbeAuthority(config.healthUrl);
  const stats = {
    socksConnections: 0,
    httpConnections: 0,
    failedUpstream: 0,
  };
  const openSockets = new Set<Socket>();
  const track = (socket: Socket) => {
    openSockets.add(socket);
    socket.once("close", () => openSockets.delete(socket));
  };
  let cachedHealth: HealthSnapshot | null = null;
  let inFlightHealth: Promise<HealthSnapshot> | null = null;
  let countryMismatchLatched = false;
  const isCountryMismatchBlocked = () => countryMismatchLatched;

  const socksServer = createServer({ allowHalfOpen: false }, client => {
    stats.socksConnections++;
    track(client);
    const clientReader = new SocketReader(client);
    let upstream: Socket | null = null;
    client.on("error", () => {
      if (upstream && !upstream.destroyed) upstream.destroy();
    });
    void (async () => {
      const greeting = await clientReader.readExact(2, config.connectTimeoutMs);
      if (greeting[0] !== 0x05) {
        clientReader.detach();
        client.destroy();
        return;
      }
      await clientReader.readExact(greeting[1]!, config.connectTimeoutMs);
      client.write(Buffer.from([0x05, 0x00]));

      if (!configured || isCountryMismatchBlocked()) {
        await clientReader.readExact(4, config.connectTimeoutMs).catch(() => null);
        clientReader.detach();
        client.end(encodeSocks5Reply(0x02));
        stats.failedUpstream++;
        return;
      }

      const reqHead = await clientReader.readExact(4, config.connectTimeoutMs);
      if (reqHead[0] !== 0x05 || reqHead[1] !== 0x01) {
        clientReader.detach();
        client.end(encodeSocks5Reply(0x07));
        return;
      }
      const atyp = reqHead[3]!;
      let addrBytes: Buffer;
      if (atyp === 0x01) {
        addrBytes = await clientReader.readExact(4, config.connectTimeoutMs);
      } else if (atyp === 0x03) {
        const lenBuf = await clientReader.readExact(1, config.connectTimeoutMs);
        addrBytes = await clientReader.readExact(lenBuf[0]!, config.connectTimeoutMs);
      } else if (atyp === 0x04) {
        addrBytes = await clientReader.readExact(16, config.connectTimeoutMs);
      } else {
        clientReader.detach();
        client.end(encodeSocks5Reply(0x08));
        return;
      }
      const portBuf = await clientReader.readExact(2, config.connectTimeoutMs);
      if (atyp === 0x01) {
        const ip = `${addrBytes[0]}.${addrBytes[1]}.${addrBytes[2]}.${addrBytes[3]}`;
        if (isDisallowedHostOrIp(ip)) {
          clientReader.detach();
          client.end(encodeSocks5Reply(0x02));
          stats.failedUpstream++;
          return;
        }
      } else if (atyp === 0x03) {
        const domain = addrBytes.toString("utf8");
        if (isDisallowedHostOrIp(domain)) {
          clientReader.detach();
          client.end(encodeSocks5Reply(0x02));
          stats.failedUpstream++;
          return;
        }
      } else if (atyp === 0x04) {
        const parts: string[] = [];
        for (let i = 0; i < 16; i += 2) parts.push(addrBytes.readUInt16BE(i).toString(16));
        if (isDisallowedHostOrIp(parts.join(":"))) {
          clientReader.detach();
          client.end(encodeSocks5Reply(0x02));
          stats.failedUpstream++;
          return;
        }
      }

      upstream = await connectTcp(config.upstreamHost, config.upstreamSocksPort, config.connectTimeoutMs);
      track(upstream);
      const upReader = new SocketReader(upstream);

      upstream.write(Buffer.from([0x05, 0x01, 0x02]));
      const methodResp = await upReader.readExact(2, config.connectTimeoutMs);
      if (methodResp[0] !== 0x05 || methodResp[1] !== 0x02) {
        throw new Error("upstream_socks_auth_method_rejected");
      }
      const userBuf = Buffer.from(config.upstreamUser, "utf8");
      const passBuf = Buffer.from(config.upstreamPass, "utf8");
      upstream.write(Buffer.concat([Buffer.from([0x01, userBuf.length]), userBuf, Buffer.from([passBuf.length]), passBuf]));
      const authResp = await upReader.readExact(2, config.connectTimeoutMs);
      if (authResp[1] !== 0x00) {
        throw new Error("upstream_socks_auth_failed");
      }

      upstream.write(encodeSocks5Target(atyp, addrBytes, portBuf));
      const repHead = await upReader.readExact(4, config.connectTimeoutMs);
      if (repHead[0] !== 0x05 || repHead[1] !== 0x00) {
        upReader.detach();
        clientReader.detach();
        client.end(encodeSocks5Reply(repHead[1] || 0x05));
        upstream.destroy();
        stats.failedUpstream++;
        return;
      }
      const repAtyp = repHead[3]!;
      let bindAddrLen = 0;
      if (repAtyp === 0x01) bindAddrLen = 4;
      else if (repAtyp === 0x04) bindAddrLen = 16;
      else if (repAtyp === 0x03) bindAddrLen = (await upReader.readExact(1, config.connectTimeoutMs))[0]!;
      else throw new Error("upstream_socks_invalid_atyp");
      await upReader.readExact(bindAddrLen + 2, config.connectTimeoutMs);

      const clientRest = clientReader.detach();
      const upRest = upReader.detach();
      client.write(encodeSocks5Reply(0x00));
      if (clientRest.length > 0) upstream.write(clientRest);
      if (upRest.length > 0) client.write(upRest);
      pipeBidirectional(client, upstream);
    })().catch(() => {
      stats.failedUpstream++;
      clientReader.detach();
      if (upstream && !upstream.destroyed) upstream.destroy();
      if (!client.destroyed) {
        try {
          client.end(encodeSocks5Reply(0x05));
        } catch {
          client.destroy();
        }
      }
    });
  });

  const httpServer = createServer({ allowHalfOpen: false }, client => {
    stats.httpConnections++;
    track(client);
    const clientReader = new SocketReader(client);
    let upstream: Socket | null = null;
    client.on("error", () => {
      if (upstream && !upstream.destroyed) upstream.destroy();
    });
    void (async () => {
      const head = await clientReader.readUntil(HEADER_END, 65_536, config.connectTimeoutMs);
      const headText = head.toString("latin1");
      const firstLine = headText.split("\r\n", 1)[0] ?? "";
      const match = /^([A-Z]+)\s+(\S+)\s+HTTP\/1\.[01]$/.exec(firstLine);
      if (!match) {
        clientReader.detach();
        client.end("HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n");
        return;
      }
      if (!configured) {
        stats.failedUpstream++;
        clientReader.detach();
        client.end("HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\nContent-Type: text/plain\r\n\r\nupstream_proxy_not_configured\n");
        return;
      }
      const method = match[1]!;
      const target = match[2]!;
      // Allow health probe to hit upstream even during mismatch recovery; block other clients on mismatch.
      const isHealthProbeTarget = (() => {
        if (!probeAuth) return false;
        if (method === "CONNECT") {
          const lastColon = target.lastIndexOf(":");
          if (lastColon <= 0) return false;
          const h = target.slice(0, lastColon).replace(/^\[|\]$/g, "").toLowerCase();
          const p = target.slice(lastColon + 1);
          return h === probeAuth.host && p === probeAuth.port;
        }
        try {
          const u = new URL(target);
          const p = u.port || (u.protocol === "https:" ? "443" : "80");
          return u.hostname.toLowerCase() === probeAuth.host && p === probeAuth.port;
        } catch {
          return false;
        }
      })();
      if (isCountryMismatchBlocked() && !isHealthProbeTarget) {
        stats.failedUpstream++;
        clientReader.detach();
        client.end("HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\nContent-Type: text/plain\r\n\r\ncountry_mismatch\n");
        return;
      }
      if (method === "CONNECT") {
        if (!/^[\[\]A-Za-z0-9._:-]+:\d{1,5}$/.test(target)) {
          clientReader.detach();
          client.end("HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n");
          return;
        }
        if (isDisallowedConnectTarget(target)) {
          stats.failedUpstream++;
          clientReader.detach();
          client.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Type: text/plain\r\n\r\nforbidden_target\n");
          return;
        }
      } else {
        try {
          const u = new URL(target);
          if (!isHealthProbeTarget && isDisallowedHostOrIp(u.hostname)) {
            stats.failedUpstream++;
            clientReader.detach();
            client.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Type: text/plain\r\n\r\nforbidden_target\n");
            return;
          }
        } catch {
          clientReader.detach();
          client.end("HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n");
          return;
        }
      }
      upstream = await connectTcp(config.upstreamHost, config.upstreamHttpPort, config.connectTimeoutMs);
      track(upstream);

      if (method === "CONNECT") {
        const upReader = new SocketReader(upstream);
        upstream.write(`CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\nProxy-Authorization: ${authHeader}\r\nProxy-Connection: keep-alive\r\n\r\n`);
        const respHead = await upReader.readUntil(HEADER_END, 16_384, config.connectTimeoutMs);
        const statusLine = respHead.toString("latin1").split("\r\n", 1)[0] ?? "";
        const statusCode = Number(/^HTTP\/1\.[01]\s+(\d{3})/.exec(statusLine)?.[1] ?? "0");
        if (statusCode < 200 || statusCode >= 300) {
          stats.failedUpstream++;
          upReader.detach();
          clientReader.detach();
          upstream.destroy();
          client.end("HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\nContent-Type: text/plain\r\n\r\nupstream_connect_failed\n");
          return;
        }
        const clientRest = clientReader.detach();
        const upRest = upReader.detach();
        client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
        if (clientRest.length > 0) upstream.write(clientRest);
        if (upRest.length > 0) client.write(upRest);
        pipeBidirectional(client, upstream);
        return;
      }

      const clientRest = clientReader.detach();
      upstream.write(rewriteHttpProxyRequest(headText, authHeader));
      if (clientRest.length > 0) upstream.write(clientRest);
      pipeBidirectional(client, upstream);
    })().catch(() => {
      stats.failedUpstream++;
      clientReader.detach();
      if (upstream && !upstream.destroyed) upstream.destroy();
      if (!client.destroyed) {
        try {
          client.end("HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\nContent-Type: text/plain\r\n\r\nupstream_proxy_failed\n");
        } catch {
          client.destroy();
        }
      }
    });
  });

  socksServer.listen(config.socksPort, config.listenHost);
  httpServer.listen(config.httpPort, config.listenHost);

  const actualHttpPort = () => {
    const addr = httpServer.address();
    return typeof addr === "object" && addr !== null ? addr.port : config.httpPort;
  };
  const actualSocksPort = () => {
    const addr = socksServer.address();
    return typeof addr === "object" && addr !== null ? addr.port : config.socksPort;
  };

  async function probeHealth(force = false): Promise<HealthSnapshot> {
    const now = Date.now();
    if (!force && cachedHealth !== null) {
      const ttl = cachedHealth.ok ? config.healthCacheOkMs : config.healthCacheFailMs;
      if (now - cachedHealth.checkedAt < ttl) return cachedHealth;
    }
    if (inFlightHealth !== null) return inFlightHealth;
    inFlightHealth = (async () => {
      if (!configured) {
        return (cachedHealth = { ok: false, reason: "upstream_proxy_not_configured", checkedAt: Date.now() });
      }
      try {
        const proxyUrl = `http://${config.listenHost}:${actualHttpPort()}`;
        const response = await fetch(config.healthUrl, {
          proxy: proxyUrl,
          signal: AbortSignal.timeout(12_000),
          headers: { accept: "application/json" },
        });
        if (!response.ok) {
          return (cachedHealth = { ok: false, reason: `ipinfo_http_${response.status}`, checkedAt: Date.now() });
        }
        const data = (await response.json()) as Record<string, unknown>;
        const country = typeof data["country"] === "string" ? data["country"].toUpperCase() : "";
        const mismatch = config.requiredCountry !== "" && country !== config.requiredCountry;
        if (mismatch) countryMismatchLatched = true;
        else countryMismatchLatched = false;
        const snapshot: HealthSnapshot = {
          ok: !mismatch,
          country,
          ...(typeof data["region"] === "string" ? { region: data["region"] } : {}),
          ...(typeof data["city"] === "string" ? { city: data["city"] } : {}),
          ...(typeof data["org"] === "string" ? { org: data["org"] } : {}),
          ...(typeof data["timezone"] === "string" ? { timezone: data["timezone"] } : {}),
          ...(mismatch ? { reason: `country_mismatch:${country}` } : {}),
          checkedAt: Date.now(),
        };
        cachedHealth = snapshot;
        return snapshot;
      } catch (err) {
        const reason = err instanceof Error ? err.name : "probe_failed";
        return (cachedHealth = { ok: false, reason, checkedAt: Date.now() });
      } finally {
        inFlightHealth = null;
      }
    })();
    return inFlightHealth;
  }

  const healthServer = Bun.serve({
    hostname: config.listenHost,
    port: config.healthPort,
    async fetch(request) {
      const url = new URL(request.url);
      if (url.pathname === "/health") {
        const force = url.searchParams.get("fresh") === "1";
        const snap = await probeHealth(force);
        return Response.json(snap, { status: snap.ok ? 200 : 503, headers: { "cache-control": "no-store" } });
      }
      if (url.pathname === "/status") {
        return Response.json({
          upstreamConfigured: configured,
          upstreamHostIsIp: isIP(config.upstreamHost) !== 0,
          upstreamSocksPort: config.upstreamSocksPort,
          upstreamHttpPort: config.upstreamHttpPort,
          requiredCountry: config.requiredCountry,
          socksPort: actualSocksPort(),
          httpPort: actualHttpPort(),
          ...stats,
          lastHealth: cachedHealth,
        }, { headers: { "cache-control": "no-store" } });
      }
      return new Response("Not Found", { status: 404 });
    },
  });

  const healthTimer = configured
    ? setInterval(() => void probeHealth(true), 60_000)
    : null;
  healthTimer?.unref();

  return {
    get socksPort() { return actualSocksPort(); },
    get httpPort() { return actualHttpPort(); },
    get healthPort() { return healthServer.port ?? config.healthPort; },
    async close(graceMs = 0) {
      if (healthTimer) clearInterval(healthTimer);
      await healthServer.stop(true);
      const socksClosed = new Promise<void>(resolve => socksServer.close(() => resolve()));
      const httpClosed = new Promise<void>(resolve => httpServer.close(() => resolve()));
      if (graceMs > 0 && openSockets.size > 0) {
        const deadline = Date.now() + graceMs;
        while (openSockets.size > 0 && Date.now() < deadline) {
          await new Promise(resolve => setTimeout(resolve, 100));
        }
      }
      for (const s of openSockets) s.destroy();
      openSockets.clear();
      await Promise.all([socksClosed, httpClosed]);
    },
  };
}

if (import.meta.main) {
  const config = loadProxyConfig();
  const bridge = startProxyBridge(config);
  console.log(JSON.stringify({
    event: "proxy_bridge_started",
    upstreamConfigured: isUpstreamConfigured(config),
    socksPort: bridge.socksPort,
    httpPort: bridge.httpPort,
    healthPort: bridge.healthPort,
    requiredCountry: config.requiredCountry,
  }));
  const shutdown = () => {
    void bridge.close(8_000).then(() => process.exit(0));
  };
  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);
}
