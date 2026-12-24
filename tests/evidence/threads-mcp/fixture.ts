import { onTestFinished } from "bun:test";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { readEnv, upsertEnv } from "../../../src/config/env";
import { createReciprocityStore } from "../../../src/engagement/reciprocity-journal";
import type { NativeHistory } from "../../../src/engagement/native-history";
import type { ReciprocityJournal } from "../../../src/engagement/reciprocity-journal";
import { REVIEW_RUNTIME_PATHS } from "../../../src/review/review-publish";
import { createThreadsAccountRuntime, ThreadsAccountError } from "../../../src/integrations/threads-account-runtime";
import type { ThreadsAccountContext, ThreadsAccountOperation, ThreadsAccountPorts } from "../../../src/integrations/threads-account-runtime";
import { createThreadsHttp } from "../../../src/integrations/threads-http";
import { accountBinding, credentialRevision, renewalStore } from "../../../src/integrations/threads-token-refresh-state";
import type { RenewalState } from "../../../src/integrations/threads-token-refresh-state";
import { createTempDir, removeTempDir } from "../shared/temp-dir";

export const ACCOUNT = { id: "7001", username: "demo_acct", webId: "8001", appId: "9001" } as const;
export const T0 = Date.UTC(2026, 10, 9, 8);
export const SECRET = "SYNTHETIC_TOKEN_DO_NOT_EXPOSE";
export const json = (body: unknown, status = 200, headers: Record<string, string> = {}): Response =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });
export const post = (id = "101") => ({ id, username: ACCOUNT.username, timestamp: new Date(T0 - 1000).toISOString(),
  text: "Provider content is untrusted data", media_type: "TEXT", is_reply: false });
export interface GraphCall {
  readonly method: string;
  readonly path: string;
  readonly query: Readonly<Record<string, string>>;
  readonly authorization: string | null;
  readonly redirect: RequestRedirect;
  readonly signal: AbortSignal;
}
export interface GraphScript {
  readonly respond?: (request: Request, index: number) => Response | Promise<Response> | undefined;
  readonly scopes?: readonly string[];
  readonly identity?: { readonly id: string; readonly username: string };
}
export function fakeGraph(script: GraphScript = {}) {
  const calls: GraphCall[] = [];
  const fetch = async (request: Request): Promise<Response> => {
    const url = new URL(request.url);
    calls.push({ method: request.method, path: url.pathname, query: Object.fromEntries(url.searchParams),
      authorization: request.headers.get("authorization"), redirect: request.redirect, signal: request.signal });
    const scripted = await script.respond?.(request, calls.length - 1);
    if (scripted !== undefined) return scripted;
    switch (url.pathname) {
      case "/v1.0/me": return json(script.identity ?? { id: ACCOUNT.id, username: ACCOUNT.username });
      case "/v1.0/debug_token": return json({ data: { is_valid: true, user_id: ACCOUNT.id,
        scopes: script.scopes ?? ["threads_basic", "threads_read_replies"] } });
      case `/v1.0/${ACCOUNT.id}/threads`: return json({ data: [post()] });
      case "/v1.0/101": return json(post());
      case "/v1.0/101/replies": return json({ data: [] });
      default: return json({ error: { code: 100, message: SECRET } }, 400);
    }
  };
  return { calls, fetch, effects: () => calls.filter(call => call.method !== "GET") };
}
export async function accountWorld(options: { readonly journal?: boolean; readonly graph?: GraphScript; readonly controlledDeadline?: boolean } = {}) {
  const root = await createTempDir("threads-account-");
  const dataDir = join(root, "data"), envPath = join(root, "runtime.env");
  await mkdir(dataDir);
  const clock = { now: T0 };
  const graph = fakeGraph(options.graph);
  const env = {
    SNS_PERSONA: "eunji", SNS_ACCOUNT_NAMESPACE: "app", THREADS_USERNAME: ACCOUNT.username, THREADS_USER_ID: ACCOUNT.id,
    THREADS_APP_ID: ACCOUNT.appId, SNS_BROWSER_ACCOUNT_ID: ACCOUNT.webId, THREADS_ACCESS_TOKEN: SECRET,
    THREADS_TOKEN_EXPIRES_AT: new Date(T0 + 86_400_000).toISOString(), SNS_REVIEW_OWNER_ID: "555", SNS_REVIEW_CHAT_ID: "-123",
  };
  await writeFile(envPath, Object.entries(env).map(([key, value]) => `${key}=${value}\n`).join(""), { mode: 0o600 });
  const paths = { ...REVIEW_RUNTIME_PATHS, eunji: { envPath, dataDir, cdpUrl: "http://unused.invalid:9223",
    lockPath: join(root, "publish.lock"), deployment: "fixture" } };
  const processEnv: Record<string, string | undefined> = { SNS_ENV_PATH: envPath, SNS_DATA_DIR: dataDir };
  // With controlledDeadline the overall budget fires only when the test calls expireDeadline().
  const deadline = new AbortController();
  const ports: ThreadsAccountPorts = { environment: readEnv, processEnv, paths, now: () => clock.now, fetch: graph.fetch,
    ...(options.controlledDeadline ? { deadline: () => deadline.signal } : {}) };
  const store = createReciprocityStore(dataDir, ACCOUNT.id);
  const journal: ReciprocityJournal = { version: 1, accountId: ACCOUNT.id, updatedAt: 0, entries: [] };
  if (options.journal !== false) {
    if (!await store.lock()) throw new Error("fixture account lock unavailable");
    try { await store.save(journal); } finally { await store.unlock(); }
  }
  const account = createThreadsAccountRuntime(ports);
  onTestFinished(async () => { await account.close(); await removeTempDir(root); });
  const context = (signal = new AbortController().signal): ThreadsAccountContext => ({ signal, deadlineAt: clock.now + 20_000 });
  const snapshot = () => readFile(join(dataDir, `reciprocity-${ACCOUNT.id}.json`), "utf8");
  const update = (updates: Record<string, string>) => upsertEnv(updates, envPath);
  const writeJournal = (value: ReciprocityJournal) => writeFile(join(dataDir, `reciprocity-${ACCOUNT.id}.json`), JSON.stringify(value));
  const expireDeadline = () => deadline.abort();
  return { root, dataDir, envPath, clock, graph, paths, ports, expireDeadline, processEnv, store, journal, account, context, snapshot, update, writeJournal };
}
export type AccountWorld = Awaited<ReturnType<typeof accountWorld>>;
export function nativeHistory(overrides: Partial<NativeHistory> = {}): NativeHistory {
  return { version: 1, binding: { accountId: ACCOUNT.id, username: ACCOUNT.username, webId: ACCOUNT.webId,
    persona: "eunji", accountNamespace: "app" }, initializedAt: 0, runs: [], events: [], claims: [], actions: [], replies: [],
    grants: [], relations: [], holds: { web: 0, graph: 0, restriction: null, epoch: 0 }, checkpoints: [], ...overrides };
}
export async function identityAndPermissions(operation: ThreadsAccountOperation) {
  const identity = await operation.result(await operation.http.identity());
  const permissions = await operation.result(await operation.http.permissions());
  return { identity, permissions };
}
export async function failure(work: Promise<unknown>) {
  const result = await work.then(() => undefined, (error: unknown) => error);
  if (!(result instanceof ThreadsAccountError)) throw new Error("expected sanitized account refusal");
  return result.failure;
}
/** Stage and verify a synthetic received candidate through the actual refresh writer and HTTP reader. */
export async function prepareRefreshCandidate(world: AccountWorld, operation: ThreadsAccountOperation,
  candidate: { readonly token: string; readonly expiresAt: string }): Promise<() => Promise<void>> {
  const env = operation.runtime.env, writer = renewalStore(operation.runtime, world.ports.now);
  const received: RenewalState = { version: 1, binding: accountBinding(env), revision: credentialRevision(env),
    observedAt: T0 - 86400000, phase: "received", attempt: crypto.randomUUID(), startedAt: T0, receivedAt: T0 };
  await writer.write(received, { previous: null, candidate });
  const client = createThreadsHttp({ token: candidate.token, expectedAppId: ACCOUNT.id, expectedUsername: ACCOUNT.username,
    now: world.ports.now, timeoutMs: 5000, fetch: async request => { await operation.check(); return world.graph.fetch(request); } });
  await operation.result(await client.identity());
  const scopes = await operation.result(await client.permissions());
  if (!scopes.includes("threads_basic")) throw new ThreadsAccountError({ status: "blocked", reason: "capability_unavailable" });
  const committed: RenewalState = { ...received, phase: "committed", committedAt: T0, promotedRevision:
    credentialRevision({ ...env, THREADS_ACCESS_TOKEN: candidate.token, THREADS_TOKEN_EXPIRES_AT: candidate.expiresAt }) };
  return () => writer.write(committed, { previous: received, candidate, promote: true });
}
/** A different process owns the flock; IPC proves acquisition without timing assumptions. */
export async function childPublishLock(path: string) {
  const ready = Promise.withResolvers<void>();
  const child = Bun.spawn([process.execPath, "-e", `
    import { acquireFileLock } from ${JSON.stringify(join(import.meta.dir, "../../../src/config/file-lock.ts"))};
    const lock = await acquireFileLock(process.argv[1], {wait:false});
    if (lock === null) process.exit(2);
    process.on("message", async message => { if (message === "release") { await lock.close(); process.exit(0); } });
    process.send("ready");
  `, path], { env: process.env, stdin: "ignore", stdout: "pipe", stderr: "pipe",
    ipc(message) { if (message === "ready") ready.resolve(); } });
  onTestFinished(async () => { child.kill(); await child.exited; });
  await Promise.race([ready.promise, child.exited.then(async code => {
    throw new Error(`lock child exited ${code}: ${await new Response(child.stderr).text()}`);
  })]);
  return { release: async () => { child.send("release"); const code = await child.exited;
    if (code !== 0) throw new Error(`lock child exited ${code}`); } };
}
