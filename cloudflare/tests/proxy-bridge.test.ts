import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { createServer, connect, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  isDisallowedConnectTarget,
  isUpstreamConfigured,
  loadProxyConfig,
  parseHealthProbeBody,
  rewriteHttpProxyRequest,
  startProxyBridge,
  type RunningProxyBridge,
} from "../container/proxy-bridge";

const closers: (() => Promise<void>)[] = [];
afterEach(async () => {
  while (closers.length > 0) await closers.pop()!();
});

function createTestReader(socket: Socket) {
  let buf = Buffer.alloc(0);
  let waiter: (() => void) | null = null;
  socket.on("data", chunk => {
    buf = buf.length === 0 ? chunk : Buffer.concat([buf, chunk]);
    const w = waiter;
    waiter = null;
    w?.();
  });
  return {
    async readExact(len: number): Promise<Buffer> {
      while (buf.length < len) {
        await new Promise<void>(resolve => { waiter = resolve; });
      }
      const head = buf.subarray(0, len);
      buf = buf.subarray(len);
      return head;
    },
  };
}

describe("proxy-bridge", () => {
  test("reports unconfigured upstream and fails closed without direct connect", async () => {
    const target = createServer(socket => socket.end("LEAKED_DIRECT"));
    await new Promise<void>(resolve => target.listen(0, "127.0.0.1", resolve));
    const targetPort = (target.address() as { port: number }).port;
    closers.push(() => new Promise<void>(r => target.close(() => r())));

    const cfg = loadProxyConfig({
      SNS_PROXY_SOCKS_PORT: "0",
      SNS_PROXY_HTTP_PORT: "0",
      SNS_PROXY_HEALTH_PORT: "0",
    });
    expect(isUpstreamConfigured(cfg)).toBe(false);
    const bridge: RunningProxyBridge = startProxyBridge(cfg);
    closers.push(() => bridge.close());

    // HTTP proxy must return 502 instead of connecting directly
    const httpResp = await new Promise<string>((resolve, reject) => {
      const s = connect({ host: "127.0.0.1", port: bridge.httpPort }, () => {
        s.write(`CONNECT 127.0.0.1:${targetPort} HTTP/1.1\r\nHost: 127.0.0.1:${targetPort}\r\n\r\n`);
      });
      let data = "";
      s.on("data", chunk => { data += chunk.toString("latin1"); });
      s.once("end", () => resolve(data));
      s.once("error", reject);
    });
    expect(httpResp).toContain("502 Bad Gateway");
    expect(httpResp).not.toContain("LEAKED_DIRECT");

    // SOCKS5 must refuse with non-zero reply
    const socksRep = await new Promise<Buffer>((resolve, reject) => {
      const s = connect({ host: "127.0.0.1", port: bridge.socksPort }, async () => {
        const reader = createTestReader(s);
        try {
          s.write(Buffer.from([0x05, 0x01, 0x00]));
          await reader.readExact(2);
          const portBuf = Buffer.alloc(2);
          portBuf.writeUInt16BE(targetPort);
          s.write(Buffer.concat([Buffer.from([0x05, 0x01, 0x00, 0x01, 127, 0, 0, 1]), portBuf]));
          resolve(await reader.readExact(10));
          s.destroy();
        } catch (err) { reject(err); }
      });
      s.once("error", reject);
    });
    expect(socksRep[0]).toBe(0x05);
    expect(socksRep[1]).not.toBe(0x00);

    // Health endpoint must fail closed with 503
    const h = await fetch(`http://127.0.0.1:${bridge.healthPort}/health`);
    expect(h.status).toBe(503);
  });

  test("relays authenticated SOCKS5 preserving domain ATYP=0x03 for remote DNS", async () => {
    let observedAuth = "";
    let observedAtyp = 0;
    let observedHost = "";
    const fakeUpstream = createServer(socket => {
      const reader = createTestReader(socket);
      void (async () => {
        await reader.readExact(3); // greeting
        socket.write(Buffer.from([0x05, 0x02]));
        const uHdr = await reader.readExact(2);
        const u = (await reader.readExact(uHdr[1]!)).toString("utf8");
        const pLen = (await reader.readExact(1))[0]!;
        const p = (await reader.readExact(pLen)).toString("utf8");
        observedAuth = `${u}:${p}`;
        socket.write(Buffer.from([0x01, 0x00]));
        const req = await reader.readExact(4);
        observedAtyp = req[3]!;
        const hostLen = (await reader.readExact(1))[0]!;
        observedHost = (await reader.readExact(hostLen)).toString("utf8");
        await reader.readExact(2);
        socket.write(Buffer.from([0x05, 0x00, 0x00, 0x01, 0, 0, 0, 0, 0, 0]));
        const msg = await reader.readExact(4);
        socket.write(Buffer.from(`ECHO:${msg.toString()}`));
      })();
    });
    await new Promise<void>(resolve => fakeUpstream.listen(0, "127.0.0.1", resolve));
    const upPort = (fakeUpstream.address() as { port: number }).port;
    closers.push(() => new Promise<void>(r => fakeUpstream.close(() => r())));

    const bridge = startProxyBridge(loadProxyConfig({
      SNS_PROXY_SOCKS_PORT: "0",
      SNS_PROXY_HTTP_PORT: "0",
      SNS_PROXY_HEALTH_PORT: "0",
      SNS_UPSTREAM_PROXY_HOST: "127.0.0.1",
      SNS_UPSTREAM_PROXY_SOCKS_PORT: String(upPort),
      SNS_UPSTREAM_PROXY_HTTP_PORT: String(upPort),
      SNS_UPSTREAM_PROXY_USER: "alice",
      SNS_UPSTREAM_PROXY_PASS: "s3cr3t",
    }));
    closers.push(() => bridge.close());

    const reply = await new Promise<string>((resolve, reject) => {
      const s = connect({ host: "127.0.0.1", port: bridge.socksPort }, async () => {
        const reader = createTestReader(s);
        try {
          s.write(Buffer.from([0x05, 0x01, 0x00]));
          expect(Array.from(await reader.readExact(2))).toEqual([0x05, 0x00]);
          const host = Buffer.from("example.kr");
          s.write(Buffer.concat([Buffer.from([0x05, 0x01, 0x00, 0x03, host.length]), host, Buffer.from([0x01, 0xbb])]));
          expect((await reader.readExact(10))[1]).toBe(0x00);
          s.write("ping");
          resolve((await reader.readExact(9)).toString());
          s.destroy();
        } catch (err) { reject(err); }
      });
      s.once("error", reject);
    });
    expect(observedAuth).toBe("alice:s3cr3t");
    expect(observedAtyp).toBe(0x03);
    expect(observedHost).toBe("example.kr");
    expect(reply).toBe("ECHO:ping");
  });

  test("relays authenticated HTTP CONNECT with Proxy-Authorization header", async () => {
    let seenAuth = "";
    const fakeHttpProxy = createServer(socket => {
      let buf = Buffer.alloc(0);
      socket.once("data", chunk => {
        buf = Buffer.concat([buf, chunk]);
        const head = buf.toString("latin1");
        seenAuth = /^Proxy-Authorization:\s*(.+)$/im.exec(head)?.[1]?.trim() ?? "";
        socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
        socket.on("data", d => socket.write(Buffer.from(`TUN:${d.toString()}`)));
      });
    });
    await new Promise<void>(resolve => fakeHttpProxy.listen(0, "127.0.0.1", resolve));
    const upPort = (fakeHttpProxy.address() as { port: number }).port;
    closers.push(() => new Promise<void>(r => fakeHttpProxy.close(() => r())));

    const bridge = startProxyBridge(loadProxyConfig({
      SNS_PROXY_SOCKS_PORT: "0",
      SNS_PROXY_HTTP_PORT: "0",
      SNS_PROXY_HEALTH_PORT: "0",
      SNS_UPSTREAM_PROXY_HOST: "127.0.0.1",
      SNS_UPSTREAM_PROXY_SOCKS_PORT: String(upPort),
      SNS_UPSTREAM_PROXY_HTTP_PORT: String(upPort),
      SNS_UPSTREAM_PROXY_USER: "bob",
      SNS_UPSTREAM_PROXY_PASS: "pw123",
    }));
    closers.push(() => bridge.close());

    const got = await new Promise<string>((resolve, reject) => {
      const s = connect({ host: "127.0.0.1", port: bridge.httpPort }, () => {
        s.write("CONNECT example.kr:443 HTTP/1.1\r\nHost: example.kr:443\r\n\r\n");
      });
      let state = 0;
      s.on("data", chunk => {
        const text = chunk.toString("latin1");
        if (state === 0 && text.includes("200 Connection Established")) {
          state = 1;
          s.write("hello");
        } else if (state === 1) {
          resolve(text);
          s.destroy();
        }
      });
      s.once("error", reject);
    });
    expect(seenAuth).toBe(`Basic ${Buffer.from("bob:pw123").toString("base64")}`);
    expect(got).toBe("TUN:hello");
  });

  test("enforces Connection: close rewrite and rejects private/loopback CONNECT targets with 403", async () => {
    const rewritten = rewriteHttpProxyRequest(
      "GET http://example.kr/ HTTP/1.1\r\nHost: example.kr\r\nConnection: keep-alive\r\nProxy-Connection: keep-alive\r\nProxy-Authorization: Basic old",
      "Basic new",
    );
    expect(rewritten).toContain("Proxy-Authorization: Basic new\r\n");
    expect(rewritten).toContain("Proxy-Connection: close\r\n");
    expect(rewritten).toContain("Connection: close\r\n");
    expect(rewritten.toLowerCase()).not.toContain("keep-alive");

    const bridge = startProxyBridge(loadProxyConfig({
      SNS_PROXY_SOCKS_PORT: "0",
      SNS_PROXY_HTTP_PORT: "0",
      SNS_PROXY_HEALTH_PORT: "0",
      SNS_UPSTREAM_PROXY_HOST: "127.0.0.1",
      SNS_UPSTREAM_PROXY_SOCKS_PORT: "12324",
      SNS_UPSTREAM_PROXY_HTTP_PORT: "12323",
      SNS_UPSTREAM_PROXY_USER: "u",
      SNS_UPSTREAM_PROXY_PASS: "p",
    }));
    closers.push(() => bridge.close());

    for (const target of ["127.0.0.1:8790", "127.1:443", "0x7f000001:443", "2130706433:443", "169.254.169.254:80", "localhost:443", "foo.internal:443"]) {
      expect(isDisallowedConnectTarget(target)).toBe(true);
      const resp = await new Promise<string>((resolve, reject) => {
        const s = connect({ host: "127.0.0.1", port: bridge.httpPort }, () => {
          s.write(`CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\n\r\n`);
        });
        let data = "";
        s.on("data", chunk => { data += chunk.toString("latin1"); });
        s.once("end", () => resolve(data));
        s.once("error", reject);
      });
      expect(resp).toContain("403 Forbidden");
    }
  });

  test("latches country_mismatch across transient 429 probes until KR recovers", async () => {
    let phase = 0;
    const fakeHealth = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch() {
        phase++;
        if (phase === 1) return Response.json({ country: "US", org: "BadNet" });
        if (phase === 2) return new Response("rate limited", { status: 429 });
        return Response.json({ country: "KR", org: "AS4637 Telstra Global" });
      },
    });
    closers.push(async () => { await fakeHealth.stop(true); });

    // Local fake HTTP proxy that forwards requests to fakeHealth so probeHealth goes through the bridge.
    const fakeUpstream = createServer(socket => {
      socket.once("data", chunk => {
        const head = chunk.toString("latin1");
        const firstLine = head.split("\r\n", 1)[0] ?? "";
        const m = /^GET\s+(http:\/\/[^ ]+)\s+HTTP\/1\.[01]$/.exec(firstLine);
        if (!m) { socket.end("HTTP/1.1 400 Bad Request\r\n\r\n"); return; }
        const u = new URL(m[1]!);
        const up = connect({ host: u.hostname, port: Number(u.port || 80) }, () => {
          up.write(`GET ${u.pathname}${u.search} HTTP/1.1\r\nHost: ${u.host}\r\nConnection: close\r\n\r\n`);
          up.pipe(socket);
        });
      });
    });
    await new Promise<void>(resolve => fakeUpstream.listen(0, "127.0.0.1", resolve));
    const upPort = (fakeUpstream.address() as { port: number }).port;
    closers.push(() => new Promise<void>(r => fakeUpstream.close(() => r())));

    const bridge = startProxyBridge(loadProxyConfig({
      SNS_PROXY_SOCKS_PORT: "0",
      SNS_PROXY_HTTP_PORT: "0",
      SNS_PROXY_HEALTH_PORT: "0",
      SNS_UPSTREAM_PROXY_HOST: "127.0.0.1",
      SNS_UPSTREAM_PROXY_SOCKS_PORT: String(upPort),
      SNS_UPSTREAM_PROXY_HTTP_PORT: String(upPort),
      SNS_UPSTREAM_PROXY_USER: "u",
      SNS_UPSTREAM_PROXY_PASS: "p",
      SNS_PROXY_HEALTH_URL: `http://127.0.0.1:${fakeHealth.port}/json`,
    }));
    closers.push(() => bridge.close());

    const h1 = await fetch(`http://127.0.0.1:${bridge.healthPort}/health?fresh=1`);
    expect(h1.status).toBe(503);
    expect(((await h1.json()) as { reason?: string }).reason).toBe("country_mismatch:US");

    // Transient 429 must NOT unlatch country_mismatch blocking on external CONNECT.
    const h2 = await fetch(`http://127.0.0.1:${bridge.healthPort}/health?fresh=1`);
    expect(h2.status).toBe(503);
    expect(((await h2.json()) as { reason?: string }).reason).toBe("probe_http_429");
    const blocked = await new Promise<string>((resolve, reject) => {
      const s = connect({ host: "127.0.0.1", port: bridge.httpPort }, () => {
        s.write("CONNECT example.kr:443 HTTP/1.1\r\nHost: example.kr:443\r\n\r\n");
      });
      let data = "";
      s.on("data", chunk => { data += chunk.toString("latin1"); });
      s.once("end", () => resolve(data));
      s.once("error", reject);
    });
    expect(blocked).toContain("503 Service Unavailable");

    // Recovery to KR unlatches.
    const h3 = await fetch(`http://127.0.0.1:${bridge.healthPort}/health?fresh=1`);
    expect(h3.status).toBe(200);
    expect(((await h3.json()) as { country?: string }).country).toBe("KR");
  });

  test("parses Cloudflare cdn-cgi/trace and JSON health bodies and uses trace-first fallback defaults", () => {
    const cfg = loadProxyConfig({});
    expect(cfg.healthUrls).toEqual([
      "https://cloudflare.com/cdn-cgi/trace",
      "https://ipinfo.io/json",
    ]);
    expect(cfg.healthCacheOkMs).toBe(300_000);
    expect(cfg.healthPollIntervalMs).toBe(300_000);

    const explicit = loadProxyConfig({ SNS_PROXY_HEALTH_URL: "http://127.0.0.1:9999/trace" });
    expect(explicit.healthUrls).toEqual(["http://127.0.0.1:9999/trace"]);

    expect(parseHealthProbeBody("fl=123\nh=cloudflare.com\ncolo=HKG\nloc=kr\nwarp=off\n", "text/plain")).toEqual({
      country: "KR",
      colo: "HKG",
    });
    expect(parseHealthProbeBody('{"country":"kr","region":"Seoul","city":"Seoul","org":"AS4766"}', "application/json")).toEqual({
      country: "KR",
      region: "Seoul",
      city: "Seoul",
      org: "AS4766",
    });
    expect(parseHealthProbeBody("rate limit exceeded", "text/plain")).toBeNull();
    expect(parseHealthProbeBody("colo=HKG\nloc=XX\nwarp=off\n", "text/plain")).toBeNull();
    expect(parseHealthProbeBody("colo=HKG\nloc=T1\nwarp=off\n", "text/plain")).toBeNull();
    expect(parseHealthProbeBody('{"country":"XX"}', "application/json")).toBeNull();
    expect(parseHealthProbeBody('{"country":"INVALID"}', "application/json")).toBeNull();
  });

  test("falls back to secondary health probe on 429 or loc=XX but never bypasses an authoritative country_mismatch", async () => {
    let primaryMode: "429" | "XX" | "US" | "KR" = "429";
    let secondaryHits = 0;
    const primary = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch() {
        if (primaryMode === "429") return new Response("rate limited", { status: 429 });
        return new Response(`colo=HKG\nloc=${primaryMode}\nwarp=off\n`, {
          status: 200,
          headers: { "content-type": "text/plain" },
        });
      },
    });
    const secondary = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch() {
        secondaryHits++;
        return Response.json({ country: "KR", org: "FallbackNet" });
      },
    });
    closers.push(async () => { await primary.stop(true); });
    closers.push(async () => { await secondary.stop(true); });

    const fakeUpstream = createServer(socket => {
      socket.once("data", chunk => {
        const head = chunk.toString("latin1");
        const firstLine = head.split("\r\n", 1)[0] ?? "";
        const m = /^GET\s+(http:\/\/[^ ]+)\s+HTTP\/1\.[01]$/.exec(firstLine);
        if (!m) { socket.end("HTTP/1.1 400 Bad Request\r\n\r\n"); return; }
        const u = new URL(m[1]!);
        const up = connect({ host: u.hostname, port: Number(u.port || 80) }, () => {
          up.write(`GET ${u.pathname}${u.search} HTTP/1.1\r\nHost: ${u.host}\r\nConnection: close\r\n\r\n`);
          up.pipe(socket);
        });
      });
    });
    await new Promise<void>(resolve => fakeUpstream.listen(0, "127.0.0.1", resolve));
    const upPort = (fakeUpstream.address() as { port: number }).port;
    closers.push(() => new Promise<void>(r => fakeUpstream.close(() => r())));

    const baseCfg = loadProxyConfig({
      SNS_PROXY_SOCKS_PORT: "0",
      SNS_PROXY_HTTP_PORT: "0",
      SNS_PROXY_HEALTH_PORT: "0",
      SNS_UPSTREAM_PROXY_HOST: "127.0.0.1",
      SNS_UPSTREAM_PROXY_SOCKS_PORT: String(upPort),
      SNS_UPSTREAM_PROXY_HTTP_PORT: String(upPort),
      SNS_UPSTREAM_PROXY_USER: "u",
      SNS_UPSTREAM_PROXY_PASS: "p",
    });
    const bridge = startProxyBridge({
      ...baseCfg,
      healthUrl: `http://127.0.0.1:${primary.port}/cdn-cgi/trace`,
      healthUrls: [
        `http://127.0.0.1:${primary.port}/cdn-cgi/trace`,
        `http://127.0.0.1:${secondary.port}/json`,
      ],
    });
    closers.push(() => bridge.close());

    // Primary 429 falls back cleanly to secondary KR probe.
    const h1 = await fetch(`http://127.0.0.1:${bridge.healthPort}/health?fresh=1`);
    expect(h1.status).toBe(200);
    expect(((await h1.json()) as { country?: string }).country).toBe("KR");
    expect(secondaryHits).toBe(1);

    // Primary returning Cloudflare unknown sentinel loc=XX falls back to secondary instead of latching mismatch.
    primaryMode = "XX";
    const hXx = await fetch(`http://127.0.0.1:${bridge.healthPort}/health?fresh=1`);
    expect(hXx.status).toBe(200);
    expect(((await hXx.json()) as { country?: string }).country).toBe("KR");
    expect(secondaryHits).toBe(2);

    // Primary returning non-KR country_mismatch must NOT fall back to secondary.
    primaryMode = "US";
    const h2 = await fetch(`http://127.0.0.1:${bridge.healthPort}/health?fresh=1`);
    expect(h2.status).toBe(503);
    expect(((await h2.json()) as { reason?: string }).reason).toBe("country_mismatch:US");
    expect(secondaryHits).toBe(2);

    // Primary recovering to KR unlatches without touching secondary.
    primaryMode = "KR";
    const h3 = await fetch(`http://127.0.0.1:${bridge.healthPort}/health?fresh=1`);
    expect(h3.status).toBe(200);
    const body3 = (await h3.json()) as { country?: string; colo?: string };
    expect(body3.country).toBe("KR");
    expect(body3.colo).toBe("HKG");
    expect(secondaryHits).toBe(2);
  });

  test("atomically persists latest health snapshot when statusFilePath is configured", async () => {
    const dir = mkdtempSync(join(tmpdir(), "sns-proxy-status-"));
    closers.push(async () => { rmSync(dir, { recursive: true, force: true }); });
    const statusFilePath = join(dir, "sns-proxy-status.json");

    const baseCfg = loadProxyConfig({
      SNS_PROXY_SOCKS_PORT: "0",
      SNS_PROXY_HTTP_PORT: "0",
      SNS_PROXY_HEALTH_PORT: "0",
      SNS_PROXY_STATUS_PATH: statusFilePath,
    });
    expect(baseCfg.statusFilePath).toBe(statusFilePath);
    const bridge = startProxyBridge(baseCfg);
    const res = await fetch(`http://127.0.0.1:${bridge.healthPort}/health`);
    expect(res.status).toBe(503);
    await bridge.close();

    const persisted = JSON.parse(readFileSync(statusFilePath, "utf8")) as { ok?: boolean; reason?: string; checkedAt?: number };
    expect(persisted.ok).toBe(false);
    expect(persisted.reason).toBe("upstream_proxy_not_configured");
    expect(typeof persisted.checkedAt).toBe("number");
    expect(statSync(statusFilePath).mode & 0o777).toBe(0o600);
    expect(readdirSync(dir)).toEqual(["sns-proxy-status.json"]);
  });

  test("cleans up temp file on rename failure and never overwrites status with false error during close()", async () => {
    const dir = mkdtempSync(join(tmpdir(), "sns-proxy-status-edge-"));
    closers.push(async () => { rmSync(dir, { recursive: true, force: true }); });

    // 1. Target path is a directory so rename fails: no orphan .tmp files remain.
    const dirTarget = join(dir, "occupied-target");
    mkdirSync(dirTarget);
    const failCfg = loadProxyConfig({
      SNS_PROXY_SOCKS_PORT: "0",
      SNS_PROXY_HTTP_PORT: "0",
      SNS_PROXY_HEALTH_PORT: "0",
      SNS_PROXY_STATUS_PATH: dirTarget,
    });
    const failBridge = startProxyBridge(failCfg);
    await fetch(`http://127.0.0.1:${failBridge.healthPort}/health`);
    await failBridge.close();
    expect(readdirSync(dir)).toEqual(["occupied-target"]);

    // 2. Closing while an in-flight health probe is hanging preserves prior ok:true snapshot.
    const statusFilePath = join(dir, "live-status.json");
    let hangNext = false;
    let hangStarted!: () => void;
    const hung = new Promise<void>(resolve => { hangStarted = resolve; });
    let releaseHang!: () => void;
    const unblockHang = new Promise<void>(resolve => { releaseHang = resolve; });
    const probeServer = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch() {
        if (!hangNext) return new Response("loc=KR\ncolo=HKG\n", { headers: { "content-type": "text/plain" } });
        hangStarted();
        await unblockHang;
        return new Response("loc=KR\ncolo=HKG\n", { headers: { "content-type": "text/plain" } });
      },
    });
    closers.push(async () => { releaseHang(); await probeServer.stop(true); });

    const fakeUpstream = createServer(socket => {
      socket.once("data", chunk => {
        const firstLine = chunk.toString("latin1").split("\r\n", 1)[0] ?? "";
        const m = /^GET\s+(http:\/\/[^ ]+)\s+HTTP\/1\.[01]$/.exec(firstLine);
        if (!m) { socket.end("HTTP/1.1 400 Bad Request\r\n\r\n"); return; }
        const u = new URL(m[1]!);
        const up = connect({ host: u.hostname, port: Number(u.port || 80) }, () => {
          up.write(`GET ${u.pathname}${u.search} HTTP/1.1\r\nHost: ${u.host}\r\nConnection: close\r\n\r\n`);
          up.pipe(socket);
        });
      });
    });
    await new Promise<void>(resolve => fakeUpstream.listen(0, "127.0.0.1", resolve));
    const upPort = (fakeUpstream.address() as { port: number }).port;
    closers.push(() => new Promise<void>(r => fakeUpstream.close(() => r())));

    const baseCfg = loadProxyConfig({
      SNS_PROXY_SOCKS_PORT: "0",
      SNS_PROXY_HTTP_PORT: "0",
      SNS_PROXY_HEALTH_PORT: "0",
      SNS_UPSTREAM_PROXY_HOST: "127.0.0.1",
      SNS_UPSTREAM_PROXY_SOCKS_PORT: String(upPort),
      SNS_UPSTREAM_PROXY_HTTP_PORT: String(upPort),
      SNS_UPSTREAM_PROXY_USER: "u",
      SNS_UPSTREAM_PROXY_PASS: "p",
      SNS_PROXY_STATUS_PATH: statusFilePath,
    });
    const bridge = startProxyBridge({
      ...baseCfg,
      healthUrl: `http://127.0.0.1:${probeServer.port}/cdn-cgi/trace`,
      healthUrls: [`http://127.0.0.1:${probeServer.port}/cdn-cgi/trace`],
    });

    const okRes = await fetch(`http://127.0.0.1:${bridge.healthPort}/health?fresh=1`);
    expect(okRes.status).toBe(200);
    hangNext = true;
    const inFlightReq = fetch(`http://127.0.0.1:${bridge.healthPort}/health?fresh=1`).catch(() => null);
    await hung;
    await bridge.close();
    releaseHang();
    await inFlightReq;

    const afterClose = JSON.parse(readFileSync(statusFilePath, "utf8")) as { ok?: boolean; country?: string };
    expect(afterClose.ok).toBe(true);
    expect(afterClose.country).toBe("KR");
  });
});
