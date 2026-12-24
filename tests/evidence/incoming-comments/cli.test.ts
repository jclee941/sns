import { expect, spyOn, test } from "bun:test";
import { join, resolve } from "node:path";
import { runReciprocityCli } from "../../../src/engagement/reciprocity-cli";
import type { ReciprocityCliPorts } from "../../../src/engagement/reciprocity-cli";
import { readEnv } from "../../../src/config/env";
import { createThreadsHttp } from "../../../src/integrations/threads-http";
import { NOW, OWNER, wireFixture } from "../web-api/fixture";
import { graphWire } from "../official-incoming/fixture";
import { createTempDir, removeTempDir } from "../shared/temp-dir";

const cli = resolve(import.meta.dir, "../../../src/engagement/reciprocity-cli.ts");

test.each([
  { extra: ["--all-interactions"] }, { extra: ["--followers-only"] }, { extra: ["--browser-only"] },
  { extra: ["--query", "unrelated"] }, { extra: ["--expect", "123"] },
])("incoming-comment mode rejects incompatible arguments %j before runtime", async ({ extra }) => {
  const root = await createTempDir("sns-comment-cli-");
  try {
    const child = Bun.spawn([process.execPath, cli, "run", "--execute", "--web-api", "--incoming-comments-only", ...extra], {
      env: { ...process.env, SNS_ENV_PATH: join(root, "missing.env"), SNS_DATA_DIR: root, SNS_OPERATION_MODE: "review" },
      stdin: "ignore", stdout: "pipe", stderr: "pipe",
    });
    const [code, output] = await Promise.all([child.exited, new Response(child.stdout).text()]);
    expect(code).toBe(1);
    expect(JSON.parse(output)).toMatchObject({ status: "error" });
  } finally { await removeTempDir(root); }
});

test("ambient configuration cannot grant incoming-comment execution", async () => {
  const root = await createTempDir("sns-comment-cli-grant-");
  try {
    const path = join(root, "runtime.env");
    await Bun.write(path, "SNS_OPERATION_MODE=review\nSNS_REACTOR_RETURNS_ENABLED=false\n");
    const child = Bun.spawn([process.execPath, cli, "run", "--execute", "--web-api", "--incoming-comments-only"], {
      env: { ...process.env, SNS_ENV_PATH: path, SNS_DATA_DIR: root,
        SNS_OPERATION_MODE: "review", SNS_REACTOR_RETURNS_ENABLED: "true" },
      stdin: "ignore", stdout: "pipe", stderr: "pipe",
    });
    const [code, output] = await Promise.all([child.exited, new Response(child.stdout).text()]);
    expect(code).toBe(0);
    expect(JSON.parse(output)).toEqual({ status: "paused", reason: "owner_review_required", transport: "web-api" });
  } finally { await removeTempDir(root); }
});

test.each([true, false])("provider cooldown survives the next CLI process only for execution: execute=%s", async execute => {
  const fixture = await wireFixture(), path = join(fixture.dir, "runtime.env");
  const saved = { ...process.env }, log = spyOn(console, "log").mockImplementation(() => undefined);
  delete process.env["SNS_OPERATION_MODE"];
  delete process.env["SNS_REACTOR_RETURNS_ENABLED"];
  delete process.env["SNS_WRITES_PAUSED"];
  const baseline = { SNS_PERSONA: "eunji", THREADS_USERNAME: "demo_acct", THREADS_USER_ID: "70007",
    SNS_BROWSER_ACCOUNT_ID: "10001", SNS_OPERATION_MODE: "review", SNS_REACTOR_RETURNS_ENABLED: "true",
    SNS_WRITES_PAUSED_REASON: "meta_api_access_blocked_200", SNS_EUNJI_AUTO_POSTS_ENABLED: "false" };
  await Bun.write(path, Object.entries(baseline).map(([key, value]) => `${key}=${value}`).join("\n") + "\n");
  const retryAt = NOW + 900_000;
  let opened = 0;
  const ports: ReciprocityCliPorts = {
    environment: () => readEnv(path), dataDir: fixture.dir, envPath: path, now: () => NOW,
    browser: async () => fixture.api,
    webApi: async options => {
      opened++;
      return { ...fixture.api, identity: async () => {
        await options.onRateLimit?.(retryAt);
        return { status: "blocked" as const, reason: "rate_limit" as const, retryAt, detail: "fixture_rate_limit" };
      } };
    },
  };
  try {
    const args = ["run", "--web-api", "--incoming-comments-only", ...(execute ? ["--execute"] : [])];
    expect(await runReciprocityCli(args, ports)).toBe(0);
    expect(JSON.parse(String(log.mock.calls[log.mock.calls.length - 1]?.[0]))).toMatchObject({ status: "wait", reason: "rate_limit", retryAt });
    const retained = await readEnv(path);
    expect(retained).toEqual({ ...baseline,
      ...(execute ? { SNS_ENGAGEMENT_RETRY_AT: String(retryAt), SNS_WEB_RETRY_AT: String(retryAt) } : {}) });
    if (execute) {
      expect(await runReciprocityCli(args, ports)).toBe(0);
      expect(JSON.parse(String(log.mock.calls[log.mock.calls.length - 1]?.[0]))).toMatchObject({ status: "wait", reason: "cooldown", retryAt });
      expect(opened).toBe(1);
    }
    expect(fixture.effects).toEqual([]);
  } finally { log.mockRestore(); process.env = saved; await fixture.dispose(); }
});

const providerHoldCases: readonly {
  readonly label: string;
  readonly hold: Readonly<Record<string, string>>;
  readonly status: "no_action" | "wait";
  readonly reads: readonly string[];
}[] = [
  { label: "a web-only cooldown leaves official discovery running", hold: { SNS_WEB_RETRY_AT: String(NOW + 900_000) },
    status: "no_action", reads: ["GET me", "GET 70007/threads"] },
  { label: "an unexplained shared cooldown still holds both providers", hold: {}, status: "wait", reads: [] },
  { label: "a recorded Graph access hold and a web deadline leave both write transports held",
    hold: { SNS_WEB_RETRY_AT: String(NOW + 900_000), SNS_WRITES_PAUSED_REASON: "meta_api_access_blocked_200" },
    status: "wait", reads: [] },
];
test.each(providerHoldCases.flatMap(value => [false, true].map(native => ({ ...value, native }))))(
  "provider-specific holds at the CLI: $label native=$native", async ({ hold, status, reads, native }) => {
  const root = await createTempDir("sns-comment-holds-"), saved = { ...process.env };
  const log = spyOn(console, "log").mockImplementation(() => undefined), seen: string[] = [];
  for (const key of ["SNS_OPERATION_MODE", "SNS_REACTOR_RETURNS_ENABLED", "SNS_WRITES_PAUSED"]) delete process.env[key];
  const env = { SNS_PERSONA: "eunji", THREADS_USERNAME: "demo_acct", THREADS_USER_ID: "70007", THREADS_ACCESS_TOKEN: "fixture-token",
    SNS_BROWSER_ACCOUNT_ID: "10001", SNS_OPERATION_MODE: "review", SNS_REACTOR_RETURNS_ENABLED: "true",
    SNS_ENGAGEMENT_RETRY_AT: String(NOW + 900_000), ...hold };
  const fetch = async (request: Request) => {
    const path = new URL(request.url).pathname.replace("/v1.0/", "");
    seen.push(`${request.method} ${path}`);
    if (path === "me") return Response.json({ id: "70007", username: "demo_acct" });
    if (path === "70007/threads") return Response.json({ data: [] });
    throw new Error("unexpected_graph");
  };
  try {
    const code = await runReciprocityCli(["run", "--execute", native ? "--browser-only" : "--web-api", "--incoming-comments-only"], {
      environment: async () => env, dataDir: root, now: () => NOW, browser: async () => { throw new Error("no browser"); },
      webApi: async () => { throw new Error("the web transport stays closed during its own cooldown"); },
      officialHttp: options => createThreadsHttp({ ...options, fetch }),
      writeReply: async () => { throw new Error("no comment exists"); },
    });
    expect(code).toBe(0);
    expect(JSON.parse(String(log.mock.calls[log.mock.calls.length - 1]?.[0]))).toMatchObject({ status,
      ...(status === "wait" ? { reason: "cooldown", retryAt: NOW + 900_000 } : {}) });
    expect(seen).toEqual([...reads]);
  } finally { log.mockRestore(); process.env = saved; await removeTempDir(root); }
});

test.each([
  { apiHeld: false, webHeld: true, status: "recorded", graphWrites: 1, webReplies: 0 },
  { apiHeld: true, webHeld: true, status: "wait", graphWrites: 0, webReplies: 0 },
  { apiHeld: true, webHeld: false, status: "recorded", graphWrites: 0, webReplies: 1 },
])("official writes honor their recorded access hold without stopping permitted web replies: %j", async scenario => {
  const previousOwner = OWNER.username;
  OWNER.username = "demo_acct";
  const fixture = await wireFixture().catch(error => { OWNER.username = previousOwner; throw error; });
  const graph = graphWire(fixture), saved = { ...process.env };
  const path = join(fixture.dir, "runtime.env"), log = spyOn(console, "log").mockImplementation(() => undefined);
  for (const key of ["SNS_OPERATION_MODE", "SNS_REACTOR_RETURNS_ENABLED", "SNS_WRITES_PAUSED"]) delete process.env[key];
  const env = {
    SNS_PERSONA: "eunji", THREADS_USERNAME: "demo_acct", THREADS_USER_ID: "70007", THREADS_ACCESS_TOKEN: "fixture-token",
    SNS_BROWSER_ACCOUNT_ID: "10001", SNS_OPERATION_MODE: "review", SNS_REACTOR_RETURNS_ENABLED: "true",
    ...(scenario.webHeld ? { SNS_ENGAGEMENT_RETRY_AT: String(NOW + 900_000), SNS_WEB_RETRY_AT: String(NOW + 900_000) } : {}),
    ...(scenario.apiHeld ? { SNS_WRITES_PAUSED_REASON: "meta_api_access_blocked_200" } : {}),
  };
  await Bun.write(path, Object.entries(env).map(([key, value]) => `${key}=${value}`).join("\n") + "\n");
  fixture.incoming.caption.text = "반가워";
  try {
    const code = await runReciprocityCli(["run", "--execute", "--web-api", "--incoming-comments-only"], {
      environment: () => readEnv(path), envPath: path, dataDir: fixture.dir, now: () => NOW,
      browser: async () => { throw new Error("no browser"); },
      webApi: async () => {
        if (scenario.webHeld) throw new Error("web hold must remain effective");
        return fixture.api;
      },
      officialHttp: options => createThreadsHttp({ ...options, fetch: graph.fetch }),
      writeReply: async () => ({ text: "댓글 고마워", source: "model" }),
    });
    const value: unknown = JSON.parse(String(log.mock.calls[log.mock.calls.length - 1]?.[0]));
    expect({ code, value }).toMatchObject({ code: 0, value: {
      status: scenario.status, ...(scenario.status === "wait" ? {} : { replied: 1 }),
    } });
    expect(graph.writes).toHaveLength(scenario.graphWrites);
    expect(fixture.effects.filter(effect => effect.kind === "reply")).toHaveLength(scenario.webReplies);
    if (scenario.webHeld) expect(fixture.effects).toEqual([]);
    expect(await readEnv(path)).toEqual(env);
  } finally { log.mockRestore(); process.env = saved; await fixture.dispose(); OWNER.username = previousOwner; }
});

test("the incoming-comment runner owns one fresh identity check instead of repeating the CLI preflight", async () => {
  const fixture = await wireFixture(), saved = { ...process.env };
  const log = spyOn(console, "log").mockImplementation(() => undefined);
  for (const key of ["SNS_OPERATION_MODE", "SNS_REACTOR_RETURNS_ENABLED", "SNS_WRITES_PAUSED"]) delete process.env[key];
  let checked = 0;
  try {
    const code = await runReciprocityCli(["run", "--execute", "--web-api", "--incoming-comments-only"], {
      environment: async () => ({ SNS_PERSONA: "eunji", THREADS_USERNAME: "demo_acct", THREADS_USER_ID: "70007",
        SNS_BROWSER_ACCOUNT_ID: "10001", SNS_OPERATION_MODE: "review", SNS_REACTOR_RETURNS_ENABLED: "true" }),
      dataDir: fixture.dir, now: () => NOW, browser: async () => fixture.api,
      webApi: async () => ({ ...fixture.api, identity: async () => { checked++; return { status: "ok", value: "demo_acct" }; },
        activityCards: async () => ({ status: "ok", value: { cards: 0, ignored: [], items: [] } }) }),
    });
    expect(code).toBe(0);
    expect(checked).toBe(1);
    expect(fixture.effects).toEqual([]);
  } finally { log.mockRestore(); process.env = saved; await fixture.dispose(); }
});
