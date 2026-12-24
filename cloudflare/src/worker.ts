import { DurableObject } from "cloudflare:workers";

interface Env {
  SNS_CONTAINER: DurableObjectNamespace<SnsContainer>;
  SNS_CF_MODE?: string;
  SNS_CF_ADMIN_TOKEN?: string;
  R2_ACCOUNT_ID?: string;
  R2_BUCKET?: string;
  R2_PREFIX?: string;
  R2_ACCESS_KEY_ID?: string;
  R2_SECRET_ACCESS_KEY?: string;
  SNS_UPSTREAM_PROXY_HOST?: string;
  SNS_UPSTREAM_PROXY_SOCKS_PORT?: string;
  SNS_UPSTREAM_PROXY_HTTP_PORT?: string;
  SNS_UPSTREAM_PROXY_USER?: string;
  SNS_UPSTREAM_PROXY_PASS?: string;
  COUPANG_PARTNERS_ACCESS_KEY?: string;
  COUPANG_PARTNERS_SECRET_KEY?: string;
  DATA_GO_KR_SERVICE_KEY?: string;
  SNS_DEAL_CHANNEL_ID?: string;
  SNS_PUBLIC_BASE_URL?: string;
  SNS_DEFAULT_LLM_BASE_URL?: string;
  SNS_NO_PROXY_EXTRA?: string;
}

interface StoredSnapshot {
  readonly id: string;
  readonly size: number;
  readonly name?: string;
  readonly createdAt: number;
}

const SINGLETON_NAME = "sns-eunji-primary";
const WEB_PORT = 8790;
const INACTIVITY_TIMEOUT_MS = 6 * 3_600_000;
const ALARM_INTERVAL_MS = 2 * 60_000;
const INSTANCE_SPEC = { vcpu: 2, memoryMib: 3072, diskMb: 12000 } as const;
const MAX_EXEC_OUTPUT_BYTES = 1_048_576;
const NO_STORE_HEADERS = { "cache-control": "no-store" } as const;

function jsonNoStore(data: unknown, status = 200): Response {
  return Response.json(data, { status, headers: NO_STORE_HEADERS });
}

async function authorizeAdmin(request: Request, env: Env): Promise<Response | null> {
  const expected = env.SNS_CF_ADMIN_TOKEN;
  if (!expected) {
    return jsonNoStore({ error: "admin_token_not_configured" }, 503);
  }
  const auth = request.headers.get("authorization") ?? "";
  const match = /^Bearer\s+(\S+)$/i.exec(auth);
  if (!match) {
    return jsonNoStore({ error: "unauthorized" }, 401);
  }
  const enc = new TextEncoder();
  const [givenHash, expectedHash] = await Promise.all([
    crypto.subtle.digest("SHA-256", enc.encode(match[1]!)),
    crypto.subtle.digest("SHA-256", enc.encode(expected)),
  ]);
  const subtle = crypto.subtle as SubtleCrypto & { timingSafeEqual(a: ArrayBufferView | ArrayBuffer, b: ArrayBufferView | ArrayBuffer): boolean };
  if (!subtle.timingSafeEqual(givenHash, expectedHash)) {
    return jsonNoStore({ error: "unauthorized" }, 401);
  }
  return null;
}

function decodeBounded(bytes: Uint8Array): { readonly text: string; readonly truncated: boolean } {
  const decoder = new TextDecoder();
  if (bytes.byteLength <= MAX_EXEC_OUTPUT_BYTES) {
    return { text: decoder.decode(bytes), truncated: false };
  }
  return { text: decoder.decode(bytes.subarray(0, MAX_EXEC_OUTPUT_BYTES)), truncated: true };
}

export class SnsContainer extends DurableObject<Env> {
  private startPromise: Promise<void> | undefined;
  private restartPromise: Promise<void> | undefined;
  private monitoring: Promise<void> | undefined;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    if (ctx.container?.running) {
      this.observeExit();
    }
  }

  private configuredMode(): "active" | "standby" {
    return this.env.SNS_CF_MODE === "active" ? "active" : "standby";
  }

  private containerEnv(): Record<string, string> {
    const out: Record<string, string> = {
      SNS_CF_MODE: this.configuredMode(),
      TZ: "Asia/Seoul",
      SNS_AUTH_HOST: "0.0.0.0",
      SNS_AUTH_PORT: String(WEB_PORT),
    };
    const keys = [
      "R2_ACCOUNT_ID",
      "R2_BUCKET",
      "R2_PREFIX",
      "R2_ACCESS_KEY_ID",
      "R2_SECRET_ACCESS_KEY",
      "SNS_UPSTREAM_PROXY_HOST",
      "SNS_UPSTREAM_PROXY_SOCKS_PORT",
      "SNS_UPSTREAM_PROXY_HTTP_PORT",
      "SNS_UPSTREAM_PROXY_USER",
      "SNS_UPSTREAM_PROXY_PASS",
      "COUPANG_PARTNERS_ACCESS_KEY",
      "COUPANG_PARTNERS_SECRET_KEY",
      "DATA_GO_KR_SERVICE_KEY",
      "SNS_DEAL_CHANNEL_ID",
      "SNS_PUBLIC_BASE_URL",
      "SNS_DEFAULT_LLM_BASE_URL",
      "SNS_NO_PROXY_EXTRA",
    ] as const;
    for (const key of keys) {
      const value = this.env[key];
      if (value !== undefined && value !== "") out[key] = value;
    }
    return out;
  }

  private observeExit(): void {
    const container = this.ctx.container;
    if (!container || this.monitoring) return;
    this.monitoring = container
      .monitor()
      .then(() => console.log(JSON.stringify({ event: "sns_container_exited", code: 0 })))
      .catch(err => console.error(JSON.stringify({ event: "sns_container_failed", message: err instanceof Error ? err.message.slice(0, 200) : "unknown" })))
      .finally(() => {
        this.monitoring = undefined;
      });
    this.ctx.waitUntil(this.monitoring);
  }

  private async ensureAlarm(): Promise<void> {
    const existing = await this.ctx.storage.getAlarm();
    const target = Date.now() + ALARM_INTERVAL_MS;
    if (existing === null || existing < Date.now() || existing > target + 60_000) {
      await this.ctx.storage.setAlarm(target);
    }
  }

  private async ensureStarted(): Promise<void> {
    if (this.restartPromise) await this.restartPromise.catch(() => {});
    if (this.startPromise) return this.startPromise;
    this.startPromise = (async () => {
      const container = this.ctx.container;
      if (!container) throw new Error("container_binding_missing");
      if (!container.running) {
        const images = container.images as unknown as Record<string, string>;
        const imageRef = images["base"];
        if (!imageRef) throw new Error("container_image_missing");
        const mode = this.configuredMode();
        container.start({
          image: imageRef,
          instance: INSTANCE_SPEC,
          enableInternet: true,
          env: this.containerEnv(),
        });
        await this.ctx.storage.put("lastStartedAt", Date.now());
        await this.ctx.storage.put("startedMode", mode);
      }
      this.observeExit();
      await container.setInactivityTimeout(INACTIVITY_TIMEOUT_MS).catch(() => {});
      await this.ensureAlarm();
    })().finally(() => {
      this.startPromise = undefined;
    });
    return this.startPromise;
  }

  private async waitReady(maxSeconds: number): Promise<boolean> {
    const container = this.ctx.container;
    if (!container) return false;
    const port = container.getTcpPort(WEB_PORT);
    for (let attempt = 0; attempt < maxSeconds; attempt++) {
      if (!container.running) return false;
      try {
        const res = await port.fetch("http://container/", { signal: AbortSignal.timeout(2_000) });
        await res.body?.cancel();
        if (res.ok) return true;
      } catch {
        // Still booting
      }
      await new Promise(resolve => setTimeout(resolve, 1_000));
    }
    return false;
  }

  private async execCommand(
    argv: readonly string[],
    options: { readonly env?: Record<string, string>; readonly timeoutMs?: number } = {},
  ): Promise<{
    readonly exitCode: number;
    readonly stdout: string;
    readonly stderr: string;
    readonly truncated: boolean;
  }> {
    const container = this.ctx.container;
    if (!container || !container.running) throw new Error("container_not_running");
    const proc = await container.exec([...argv], {
      signal: AbortSignal.timeout(options.timeoutMs ?? 45_000),
      ...(options.env ? { env: options.env } : {}),
    });
    const out = await proc.output();
    const stdout = decodeBounded(new Uint8Array(out.stdout));
    const stderr = decodeBounded(new Uint8Array(out.stderr));
    return {
      exitCode: out.exitCode,
      stdout: stdout.text,
      stderr: stderr.text,
      truncated: stdout.truncated || stderr.truncated,
    };
  }

  private async takeSnapshot(name?: string): Promise<StoredSnapshot> {
    const container = this.ctx.container;
    if (!container || !container.running) throw new Error("container_not_running");
    const snap = await container.snapshotContainer({ name: name ?? `sns-${new Date().toISOString().slice(0, 16).replace(/[:T]/g, "-")}` });
    const record: StoredSnapshot = {
      id: snap.id,
      size: snap.size,
      ...(snap.name ? { name: snap.name } : {}),
      createdAt: Date.now(),
    };
    await this.ctx.storage.put("latestSnapshot", record);
    return record;
  }

  async ensureAlive(): Promise<{ readonly running: boolean; readonly mode: string }> {
    await this.ensureStarted();
    return {
      running: Boolean(this.ctx.container?.running),
      mode: this.configuredMode(),
    };
  }

  async alarm(): Promise<void> {
    await this.ctx.storage.setAlarm(Date.now() + ALARM_INTERVAL_MS);
    try {
      await this.ensureStarted();
    } catch (err) {
      console.error(JSON.stringify({ event: "sns_alarm_error", message: err instanceof Error ? err.message.slice(0, 200) : "unknown" }));
    }
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === "/_internal" || url.pathname.startsWith("/_internal/")) {
      return new Response("Not Found", { status: 404, headers: NO_STORE_HEADERS });
    }

    if (url.pathname.startsWith("/_cf/")) {
      const denied = await authorizeAdmin(request, this.env);
      if (denied !== null) return denied;

      if (url.pathname === "/_cf/status" && request.method === "GET") {
        await this.ensureStarted();
        const configuredMode = this.configuredMode();
        const lastStartedAt = await this.ctx.storage.get<number>("lastStartedAt");
        const startedMode = (await this.ctx.storage.get<string>("startedMode")) ?? configuredMode;
        const latestSnapshot = await this.ctx.storage.get<StoredSnapshot>("latestSnapshot");
        const result: Record<string, unknown> = {
          running: Boolean(this.ctx.container?.running),
          configuredMode,
          startedMode,
          modeMismatch: configuredMode !== startedMode,
          lastStartedAt: lastStartedAt ?? null,
          latestSnapshot: latestSnapshot ?? null,
        };
        if (startedMode === "standby") {
          try {
            const res = await this.ctx.container!.getTcpPort(WEB_PORT).fetch("http://container/_internal/standby-check", {
              signal: AbortSignal.timeout(30_000),
            });
            result["standby"] = await res.json();
          } catch (err) {
            result["standbyError"] = err instanceof Error ? err.message.slice(0, 120) : "failed";
          }
        } else {
          const deep = url.searchParams.get("deep") === "1";
          const script = deep
            ? [
                "echo '===SUPERVISOR==='",
                "supervisorctl -c /etc/supervisor/sns-active.conf status 2>&1 || true",
                "echo '===WEB_PROBE==='",
                "curl -sS --max-time 3 http://127.0.0.1:8790/ 2>&1 || true; echo",
                "echo '===PROXY==='",
                "curl -sS --max-time 12 http://127.0.0.1:8119/health || true; echo",
                "echo '===R2==='",
                "cat /run/sns-r2-status.json 2>/dev/null || echo '{}'",
                "echo -n 'base_id='; cat /run/sns-r2-base-id 2>/dev/null || echo 'missing'",
                "echo -n 'restored='; cat /run/sns-r2-restored 2>/dev/null || echo 'missing'",
                "echo '===DIRS==='",
                "stat -c '%F %u %a %n' /data /state /profile /run/sns-seal /run/config/sns /run/secrets/sns /data/media /data/persona-private /data/scheduler-outcomes 2>&1 || true",
                "ls -la /locks/deal-generate.enabled /state/locks/review-posts.enabled 2>&1 || true",
                "flock -n /locks/deal-generation.lock true && echo 'deal_lock_ok' || echo 'deal_lock_busy_or_err'",
                "echo '===CDP==='",
                "curl -sS --max-time 5 http://127.0.0.1:9222/json/version || true; echo",
                "echo '===VIEWER==='",
                "cd /app && SNS_DATA_DIR=/data SNS_ENV_PATH=/state/runtime.env SNS_CDP_URL=http://127.0.0.1:9222 SNS_OMOWRIGHT_LOADER=/opt/sns-browser/scripts/omowright.mjs bun src/growth/threads-browser-api-cli.ts status 2>&1 || true",
                "echo '===COOKIES==='",
                "cd /app && SNS_DATA_DIR=/data SNS_ENV_PATH=/state/runtime.env SNS_SESSION_BROWSER_PROFILE=/profile bun src/integrations/web-session-refresh-cli.ts run 2>&1 || true",
                "echo '===RECIPROCITY==='",
                "cd /app && SNS_DATA_DIR=/data SNS_ENV_PATH=/state/runtime.env bun src/engagement/reciprocity-cli.ts status 2>&1 | head -c 1000 || true",
              ].join("\n")
            : [
                "echo '===SUPERVISOR==='",
                "supervisorctl -c /etc/supervisor/sns-active.conf status 2>&1 || true",
                "echo '===WEB_PROBE==='",
                "curl -sS --max-time 3 http://127.0.0.1:8790/ 2>&1 || true; echo",
                "echo '===PROXY==='",
                "curl -sS --max-time 12 http://127.0.0.1:8119/health || true; echo",
                "echo '===R2==='",
                "cat /run/sns-r2-status.json 2>/dev/null || echo '{}'",
              ].join("\n");
          try {
            result["diagnostics"] = await this.execCommand(["/bin/sh", "-c", script]);
          } catch (err) {
            result["diagnosticsError"] = err instanceof Error ? err.message.slice(0, 160) : "exec_failed";
          }
        }
        return jsonNoStore(result);
      }

      if (url.pathname === "/_cf/snapshot" && request.method === "POST") {
        await this.ensureStarted();
        const snap = await this.takeSnapshot();
        return jsonNoStore({ ok: true, snapshot: snap });
      }

      if (url.pathname === "/_cf/flush" && request.method === "POST") {
        await this.ensureStarted();
        const startedMode = await this.ctx.storage.get<string>("startedMode");
        if (startedMode !== "active") {
          return jsonNoStore({ error: "flush_refused_not_active", startedMode: startedMode ?? null }, 409);
        }
        const r = await this.execCommand([
          "/usr/local/bin/sns-cf-run",
          "--env-file",
          "/run/sns-cf-secrets/r2.env",
          "direct",
          "/usr/local/bin/bun",
          "/opt/sns-cf/r2-state.ts",
          "flush",
          "@container",
        ], { timeoutMs: 120_000 });
        return jsonNoStore({ ok: r.exitCode === 0, ...r }, r.exitCode === 0 ? 200 : 500);
      }

      if (url.pathname === "/_cf/restart" && request.method === "POST") {
        if (this.restartPromise) {
          await this.restartPromise.catch(() => {});
          return jsonNoStore({ ok: true, restarting: true, joined: true, mode: this.configuredMode() });
        }
        const doRestart = (async () => {
          if (this.startPromise) await this.startPromise.catch(() => {});
          const container = this.ctx.container;
          if (container?.running) {
            try {
              container.signal(15);
            } catch {
              // Fall through to destroy
            }
            const exitWait = container.monitor().then(() => "exited").catch(() => "exited");
            const timeoutWait = new Promise<string>(resolve => setTimeout(() => resolve("timeout"), 65_000));
            const outcome = await Promise.race([exitWait, timeoutWait]);
            if (outcome === "timeout" && container.running) {
              await container.destroy().catch(() => {});
              await new Promise(resolve => setTimeout(resolve, 2_000));
            }
          }
          // Inline start without awaiting restartPromise to avoid self-deadlock.
          if (container && !container.running) {
            const images = container.images as unknown as Record<string, string>;
            const imageRef = images["base"];
            if (!imageRef) throw new Error("container_image_missing");
            const mode = this.configuredMode();
            container.start({
              image: imageRef,
              instance: INSTANCE_SPEC,
              enableInternet: true,
              env: this.containerEnv(),
            });
            await this.ctx.storage.put("lastStartedAt", Date.now());
            await this.ctx.storage.put("startedMode", mode);
          }
          this.observeExit();
          await container?.setInactivityTimeout(INACTIVITY_TIMEOUT_MS).catch(() => {});
          await this.ensureAlarm();
        })();
        this.restartPromise = doRestart;
        try {
          await doRestart;
        } finally {
          this.restartPromise = undefined;
        }
        return jsonNoStore({
          ok: true,
          restarting: true,
          mode: this.configuredMode(),
        });
      }

      if (url.pathname === "/_cf/exec" && request.method === "POST") {
        await this.ensureStarted();
        let body: { readonly argv?: readonly string[] };
        try {
          body = (await request.json()) as { readonly argv?: readonly string[] };
        } catch {
          return jsonNoStore({ error: "invalid_json" }, 400);
        }
        if (!Array.isArray(body.argv) || body.argv.length === 0 || !body.argv.every(x => typeof x === "string")) {
          return jsonNoStore({ error: "invalid_argv" }, 400);
        }
        const r = await this.execCommand(body.argv);
        return jsonNoStore(r);
      }

      return jsonNoStore({ error: "not_found" }, 404);
    }

    await this.ensureStarted();
    const ready = await this.waitReady(25);
    if (!ready) {
      return new Response("Service starting", {
        status: 503,
        headers: { "retry-after": "5", "cache-control": "no-store" },
      });
    }
    // Preserve the public Host header so browser-proxy.ts WebSocket Origin checks match the custom domain.
    const forwardedUrl = new URL(request.url);
    forwardedUrl.protocol = "http:";
    forwardedUrl.port = "";
    const headers = new Headers(request.headers);
    headers.set("host", url.host);
    const forwarded = new Request(forwardedUrl.toString(), {
      method: request.method,
      headers,
      body: request.method === "GET" || request.method === "HEAD" ? undefined : request.body,
      redirect: "manual",
    });
    return this.ctx.container!.getTcpPort(WEB_PORT).fetch(forwarded);
  }
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const pathname = new URL(request.url).pathname;
    if (pathname === "/_internal" || pathname.startsWith("/_internal/")) {
      return new Response("Not Found", { status: 404, headers: NO_STORE_HEADERS });
    }
    const stub = env.SNS_CONTAINER.getByName(SINGLETON_NAME);
    return stub.fetch(request);
  },
  async scheduled(_controller: ScheduledController, env: Env, ctx: ExecutionContext): Promise<void> {
    const stub = env.SNS_CONTAINER.getByName(SINGLETON_NAME);
    ctx.waitUntil(stub.ensureAlive());
  },
} satisfies ExportedHandler<Env>;
