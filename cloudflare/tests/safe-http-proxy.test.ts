import { afterEach, describe, expect, test } from "bun:test";
import { createServer } from "node:net";
import { pinnedHttpsGet } from "../../src/integrations/safe-http";

const originalProxy = process.env["SNS_SAFE_HTTP_PROXY"];
const closers: (() => Promise<void>)[] = [];

afterEach(async () => {
  if (originalProxy === undefined) delete process.env["SNS_SAFE_HTTP_PROXY"];
  else process.env["SNS_SAFE_HTTP_PROXY"] = originalProxy;
  while (closers.length > 0) await closers.pop()!();
});

describe("safe-http SNS_SAFE_HTTP_PROXY mode", () => {
  test("routes CONNECT through loopback proxy without local DNS and blocks private/internal targets", async () => {
    let seenConnect = "";
    const proxy = createServer(socket => {
      socket.once("data", chunk => {
        seenConnect = chunk.toString("latin1").split("\r\n", 1)[0] ?? "";
        socket.end("HTTP/1.1 502 Bad Gateway\r\n\r\n");
      });
    });
    await new Promise<void>(resolve => proxy.listen(0, "127.0.0.1", resolve));
    const port = (proxy.address() as { port: number }).port;
    closers.push(() => new Promise<void>(r => proxy.close(() => r())));

    process.env["SNS_SAFE_HTTP_PROXY"] = `http://127.0.0.1:${port}`;

    for (const blocked of [
      "https://127.0.0.1/secret",
      "https://169.254.169.254/latest/meta-data/",
      "https://10.0.0.1/internal",
      "https://localhost/health",
      "https://cliproxy.internal/v1/models",
      "http://example.com/plain",
    ]) {
      await expect(pinnedHttpsGet(new URL(blocked), { headers: {} })).rejects.toThrow("https_unsafe_address");
    }
    expect(seenConnect).toBe("");

    await expect(pinnedHttpsGet(new URL("https://cdn.example.invalid/photo.jpg"), { headers: {} })).rejects.toThrow("proxy_connect_failed:502");
    expect(seenConnect).toBe("CONNECT cdn.example.invalid:443 HTTP/1.1");

    // Public IPv4 literal must fail gracefully via rejected promise, never crashing via synchronous TLS ServerName throw.
    await expect(pinnedHttpsGet(new URL("https://1.1.1.1/"), { headers: {} })).rejects.toThrow("proxy_connect_failed:502");
  });

  test("completes full HTTP 200 HTTPS GET over CONNECT tunnel with zero local DNS lookup", async () => {
    const safeHttpPath = new URL("../../src/integrations/safe-http.ts", import.meta.url).pathname;
    const script = `
      import { createServer, connect } from "node:net";
      import { createServer as createHttpsServer } from "node:https";
      import { pinnedHttpsGet } from ${JSON.stringify(safeHttpPath)};

      // Generate ephemeral self-signed certificate using openssl inside child process.
      const dirProc = Bun.spawnSync(["mktemp", "-d"]);
      const dir = dirProc.stdout.toString().trim();
      const key = dir + "/k.pem";
      const cert = dir + "/c.pem";
      const gen = Bun.spawnSync(["openssl", "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", key, "-out", cert, "-days", "1", "-subj", "/CN=cdn.example.invalid"]);
      if (gen.exitCode !== 0) throw new Error("openssl_failed");

      const origin = createHttpsServer({
        key: await Bun.file(key).text(),
        cert: await Bun.file(cert).text(),
      }, (req, res) => {
        res.writeHead(200, { "content-type": "text/plain" });
        res.end("TUNNELED_OK:" + req.headers.host);
      });
      await new Promise(r => origin.listen(0, "127.0.0.1", r));
      const originPort = origin.address().port;

      let sawConnect = "";
      const proxy = createServer(client => {
        client.once("data", chunk => {
          sawConnect = chunk.toString("latin1").split("\\r\\n", 1)[0] ?? "";
          const upstream = connect({ host: "127.0.0.1", port: originPort }, () => {
            client.write("HTTP/1.1 200 Connection Established\\r\\n\\r\\n");
            client.pipe(upstream);
            upstream.pipe(client);
          });
        });
      });
      await new Promise(r => proxy.listen(0, "127.0.0.1", r));
      const proxyPort = proxy.address().port;

      process.env["SNS_SAFE_HTTP_PROXY"] = "http://127.0.0.1:" + proxyPort;
      const resp = await pinnedHttpsGet(new URL("https://cdn.example.invalid/photo.jpg"), { headers: { accept: "text/plain" } });
      const text = await resp.text();
      proxy.close();
      origin.close();
      Bun.spawnSync(["rm", "-rf", dir]);
      console.log(JSON.stringify({ status: resp.status, text, sawConnect }));
    `;
    const child = Bun.spawn([process.execPath, "-e", script], {
      stdout: "pipe",
      stderr: "pipe",
      env: { ...process.env, NODE_TLS_REJECT_UNAUTHORIZED: "0" },
    });
    const [code, stdout, stderr] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]);
    if (code !== 0) throw new Error(`child_failed:${code}:${stderr}`);
    const parsed = JSON.parse(stdout.trim()) as { status: number; text: string; sawConnect: string };
    expect(parsed.sawConnect).toBe("CONNECT cdn.example.invalid:443 HTTP/1.1");
    expect(parsed.status).toBe(200);
    expect(parsed.text).toBe("TUNNELED_OK:cdn.example.invalid");
  });

  test("fails closed when SNS_SAFE_HTTP_PROXY is non-loopback", async () => {
    process.env["SNS_SAFE_HTTP_PROXY"] = "http://proxy.example.com:8118";
    await expect(pinnedHttpsGet(new URL("https://cdn.example.com/a.jpg"), { headers: {} })).rejects.toThrow("https_unsafe_address");
  });
});
