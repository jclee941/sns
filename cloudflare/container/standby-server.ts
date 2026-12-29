// Minimal standby HTTP server used before cutover (never touches Threads, Slack, or schedulers).
import { parseHealthProbeBody } from "./proxy-bridge";
import { effectiveFilesOf, loadR2Config, R2Client } from "./r2-state";

const port = Number(process.env["SNS_AUTH_PORT"] ?? "8790");
const host = process.env["SNS_AUTH_HOST"] ?? "0.0.0.0";

Bun.serve({
  hostname: host,
  port,
  async fetch(request) {
    const url = new URL(request.url);
    if (url.pathname === "/" || url.pathname === "/health") {
      return new Response("ok (standby)", { headers: { "cache-control": "no-store" } });
    }
    if (url.pathname === "/_internal/standby-check") {
      const checks: Record<string, unknown> = { mode: "standby", at: Date.now() };
      try {
        const res = await fetch("http://127.0.0.1:8119/health?fresh=1", { signal: AbortSignal.timeout(15_000) });
        checks["proxy"] = { httpStatus: res.status, body: await res.json() };
      } catch (err) {
        checks["proxy"] = { ok: false, error: err instanceof Error ? err.name : "failed" };
      }
      try {
        const res = await fetch("https://cloudflare.com/cdn-cgi/trace", {
          proxy: "http://127.0.0.1:8118",
          signal: AbortSignal.timeout(15_000),
        });
        let parsed = null;
        if (res.ok) {
          parsed = parseHealthProbeBody(await res.text(), res.headers.get("content-type") ?? "");
        } else {
          await res.body?.cancel().catch(() => {});
        }
        checks["bunFetchProxy"] = {
          httpStatus: res.status,
          country: parsed?.country ?? null,
          colo: parsed?.colo ?? null,
        };
      } catch (err) {
        checks["bunFetchProxy"] = { ok: false, error: err instanceof Error ? err.name : "failed" };
      }
      try {
        const r2Config = loadR2Config();
        const client = new R2Client(r2Config);
        const manifest = await client.readManifest();
        checks["r2"] = {
          ok: true,
          bucket: r2Config.bucket,
          manifestPresent: manifest !== null,
          fileCount: manifest ? Object.keys(effectiveFilesOf(manifest)).length : 0,
        };
      } catch (err) {
        checks["r2"] = { ok: false, error: err instanceof Error ? err.message.slice(0, 120) : "failed" };
      }
      const llmBase = (process.env["SNS_DEFAULT_LLM_BASE_URL"] || process.env["SNS_LLM_BASE_URL"] || "").replace(/\/+$/u, "");
      if (!llmBase) {
        checks["llm"] = { reachable: false, skipped: true };
      } else {
        try {
          const res = await fetch(`${llmBase}/models`, { signal: AbortSignal.timeout(8_000) });
          await res.body?.cancel().catch(() => {});
          checks["llm"] = { reachable: true, httpStatus: res.status };
        } catch (err) {
          checks["llm"] = { reachable: false, error: err instanceof Error ? err.name : "failed" };
        }
      }
      return Response.json(checks, { headers: { "cache-control": "no-store" } });
    }
    return new Response("standby mode active", { status: 503, headers: { "cache-control": "no-store" } });
  },
});

console.log(JSON.stringify({ event: "standby_server_started", host, port }));
