import { lstat, readFile, readdir, realpath, stat } from "node:fs/promises";
import { ExchangeDeadline } from "./exchange-budget";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { parseArgs } from "node:util";
import { parseEnv, upsertEnv } from "../config/env";
import { resolveBrowserAccount, type PersonaId } from "../config/personas";
import { ensurePersonaEvidencePrivateRoot, openPersonaEvidenceStore, personaEvidencePrivateRootPath,
  PersonaEvidenceError, type PersonaEvidenceBinding } from "../content/persona-evidence";
import { createNormalPostStore } from "../content/normal-posts";
import { REVIEW_RUNTIME_PATHS, resolveOmowrightLoader, type RuntimePaths } from "../config/runtime-paths";
import { createThreadsNativeReadApi } from "./native-api";
import { assertNativeAvailable, assertNativeBinding, nativeProviderHolds } from "./native-history";
import { createReciprocityStore } from "./reciprocity-journal";
import { providerHolds, webHoldUpdates } from "./provider-holds";
import { postReference } from "./web-api-contracts";
import { collectPersonaEvidence, generatedPersonaReceipts, PERSONA_COLLECTION_GAPS } from "./persona-evidence-collector";
import { nativePostsWait } from "./native-posts-wait";
import type { RecentOwnPosts } from "./recent-own-posts";

type Env = Readonly<Record<string, string | undefined>>;
export type PersonaCollectionRuntime = {
  readonly account: PersonaEvidenceBinding & { readonly browserAccountId: string };
  readonly paths: RuntimePaths;
  readonly env: Readonly<Record<string, string>>;
};
export interface PersonaCollectCliPorts {
  readonly processEnv: Env;
  readonly paths: Readonly<Record<PersonaId, RuntimePaths>>;
  /** Trusted deployment policy; never read from the runtime or ambient environment. */
  readonly authority?: { readonly directoryUid: number; readonly runtimeUid: number };
  readonly excludedRoots: readonly string[];
  readonly now: () => number;
  readonly reader: typeof createThreadsNativeReadApi;
  readonly assertLease: (path: string) => Promise<void>;
  readonly output: (value: object) => void;
  readonly signal?: AbortSignal;
  /** Scheduled generation only. Keep its first page in-process, never in CLI output. */
  readonly scheduledHead?: (posts: RecentOwnPosts) => void;
}
const fail = (reason: "binding" | "unsafe_path" | "invalid" | "corrupt"): never => { throw new PersonaEvidenceError(reason); };
const RUNTIME_AUTHORITY = { directoryUid: 1026, runtimeUid: 0 } as const;
const within = (path: string, root: string) => {
  const part = relative(root, path);
  return part === "" || (!part.startsWith("..") && !isAbsolute(part));
};
const ALLOWED = [
  "SNS_PERSONA", "SNS_ACCOUNT_NAMESPACE", "THREADS_USER_ID", "THREADS_USERNAME", "SNS_BROWSER_ACCOUNT_ID",
  "SNS_JIEUN_THREADS_USERNAME", "SNS_ENGAGEMENT_RETRY_AT", "SNS_WEB_RETRY_AT", "SNS_GRAPH_RETRY_AT", "SNS_FOLLOW_RETRY_AT",
  "SNS_WRITES_PAUSED", "SNS_WRITES_PAUSED_REASON",
] as const;

const EUNJI_ALLOWED_CDP_URLS = new Set(["http://127.0.0.1:9222", "http://sns-session-browser:9223"]);

/** Local private-data authority only. No publishing authorization, token, Telegram or provider call. */
export async function resolvePersonaCollectionRuntime(ports: Pick<PersonaCollectCliPorts,
  "processEnv" | "paths" | "authority" | "excludedRoots">): Promise<PersonaCollectionRuntime> {
  const proc = ports.processEnv;
  const persona = (["eunji", "jieun"] as const).find(id => ports.paths[id].envPath === proc["SNS_ENV_PATH"]);
  if (!persona) return fail("binding");
  // Eunji's native workers use either the cluster-internal session-browser Service or the legacy loopback relay;
  // arbitrary ambient URLs cannot select a different browser endpoint.
  const envCdp = proc["SNS_CDP_URL"];
  const eunjiCdp = envCdp !== undefined && EUNJI_ALLOWED_CDP_URLS.has(envCdp) ? envCdp : "http://127.0.0.1:9222";
  const paths = { ...ports.paths[persona],
    cdpUrl: persona === "eunji" ? eunjiCdp : ports.paths[persona].cdpUrl };
  if (proc["SNS_DATA_DIR"] !== paths.dataDir || !isAbsolute(paths.envPath) || !isAbsolute(paths.dataDir) ||
    (envCdp !== undefined && envCdp !== paths.cdpUrl)) return fail("binding");
  const policy = ports.authority ?? RUNTIME_AUTHORITY, uid = policy.runtimeUid;
  if (process.getuid!() !== uid || !Number.isSafeInteger(uid) || uid < 0 ||
    !Number.isSafeInteger(policy.directoryUid) || policy.directoryUid < 0) return fail("unsafe_path");
  const authorityDirectory = dirname(paths.envPath), authority = await lstat(authorityDirectory);
  if (!authority.isDirectory() || authority.isSymbolicLink() || authority.uid !== policy.directoryUid ||
    (authority.mode & 0o777) !== 0o700 || await realpath(authorityDirectory) !== authorityDirectory) return fail("unsafe_path");
  for (const [path, directory] of [[paths.envPath, false], [paths.dataDir, true]] as const) {
    const info = await lstat(path);
    if (info.isSymbolicLink() || info.uid !== uid || (directory ? !info.isDirectory() : !info.isFile()) ||
      (!directory && (info.mode & 0o777) !== 0o600) || await realpath(path) !== path) return fail("unsafe_path");
  }
  for (const root of [resolve(import.meta.dir, "../.."), ...ports.excludedRoots]) {
    if (!isAbsolute(root) || within(paths.dataDir, await realpath(root))) return fail("unsafe_path");
  }
  const raw = parseEnv(await readFile(paths.envPath, "utf8"));
  const env = Object.fromEntries(ALLOWED.flatMap(key => raw[key] === undefined ? [] : [[key, raw[key]!]]));
  if (env["SNS_PERSONA"] !== persona) return fail("binding");
  for (const key of ["SNS_PERSONA", "SNS_ACCOUNT_NAMESPACE", "THREADS_USER_ID", "THREADS_USERNAME", "SNS_BROWSER_ACCOUNT_ID"]) {
    if (proc[key] !== undefined && proc[key] !== env[key]) return fail("binding");
  }
  const binding = resolveBrowserAccount(env), browserAccountId = env["SNS_BROWSER_ACCOUNT_ID"];
  if (!browserAccountId || !/^[1-9]\d{0,63}$/.test(browserAccountId)) return fail("binding");
  return { account: { ...binding, browserAccountId }, paths, env };
}

/** Same inherited exclusive flock proof used by native operators; this neither acquires nor retires a lease. */
export async function assertPersonaCollectionLease(path: string): Promise<void> {
  const expected = await stat(path);
  for (const fd of await readdir("/proc/self/fd")) {
    try {
      const actual = await stat(`/proc/self/fd/${fd}`);
      if (expected.isFile() && actual.isFile() && expected.dev === actual.dev && expected.ino === actual.ino &&
        /^lock:\s+\d+: FLOCK\s+ADVISORY\s+WRITE\s+/m.test(await readFile(`/proc/self/fdinfo/${fd}`, "utf8"))) return;
    } catch (error) {
      if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
    }
  }
  throw new Error("persona_collection_lease");
}

/** Metadata-only read deliberately avoids opening the store, whose opener creates private directories. */
async function status(runtime: PersonaCollectionRuntime) {
  const root = personaEvidencePrivateRootPath(runtime.paths.dataDir);
  const directory = join(root, "persona-evidence",
    `${runtime.account.persona}-${runtime.account.accountNamespace}-${runtime.account.accountId}`);
  const path = join(directory, "manifest.json");
  try {
    for (const [item, isDirectory] of [[root, true], [join(root, "persona-evidence"), true], [directory, true], [path, false]] as const) {
      const info = await lstat(item);
      if (info.isSymbolicLink() || info.uid !== process.getuid!() ||
        (isDirectory ? !info.isDirectory() : !info.isFile()) || (info.mode & 0o777) !== (isDirectory ? 0o700 : 0o600) ||
        await realpath(item) !== item) return fail("unsafe_path");
    }
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return { revision: 0, sources: 0, coverage: [] };
    throw error;
  }
  let value: unknown;
  try { value = JSON.parse(await readFile(path, "utf8")); } catch { return fail("corrupt"); }
  if (typeof value !== "object" || value === null || !("binding" in value) || !("revision" in value) ||
    !("sources" in value) || !("checkpoints" in value) || typeof value.binding !== "object" || value.binding === null ||
    JSON.stringify(Object.entries(value.binding).sort()) !== JSON.stringify(Object.entries(runtime.account).sort()) ||
    !Number.isSafeInteger(value.revision) || !Array.isArray(value.sources) || !Array.isArray(value.checkpoints)) return fail("corrupt");
  return { revision: value.revision, sources: value.sources.length,
    coverage: value.checkpoints.map(page => {
      if (!page || typeof page !== "object" || typeof page.scope !== "string" ||
        !["partial", "unavailable", "endpoint-exhausted"].includes(page.status) || !Number.isSafeInteger(page.pages)) return fail("corrupt");
      return { source: page.source, scope: page.scope, status: page.status, pages: page.pages };
    }) };
}

const defaults: PersonaCollectCliPorts = {
  processEnv: process.env, paths: REVIEW_RUNTIME_PATHS, excludedRoots: [resolve(import.meta.dir, "../..")],
  authority: RUNTIME_AUTHORITY,
  now: Date.now, reader: createThreadsNativeReadApi, assertLease: assertPersonaCollectionLease,
  output: value => console.log(JSON.stringify(value)),
};

/** status and plan do no writes and open no provider. Explicit execute reads only private own data. */
export async function runPersonaCollectCli(args: readonly string[] = Bun.argv.slice(2),
  ports: PersonaCollectCliPorts = defaults): Promise<number> {
  try {
    const { values, positionals } = parseArgs({ args: [...args], strict: true, allowPositionals: true, options: {
      execute: { type: "boolean", default: false }, refresh: { type: "boolean", default: false },
      "owner-profile-head-only": { type: "boolean", default: false },
      "max-pages": { type: "string", default: "5" }, "max-ms": { type: "string", default: "15000" },
      root: { type: "string", multiple: true },
    } });
    const command = positionals[0] ?? "status";
    const maxPages = Number(values["max-pages"]), maxMillis = Number(values["max-ms"]);
    if (positionals.length > 1 || !["status", "plan", "collect"].includes(command) ||
      (command !== "collect" && (values.execute || values.refresh || values["owner-profile-head-only"] || values.root !== undefined)) ||
      !/^[1-9]\d*$/.test(values["max-pages"]!) || !/^[1-9]\d*$/.test(values["max-ms"]!) ||
      !Number.isSafeInteger(maxPages) || !Number.isSafeInteger(maxMillis) ||
      values.root?.some(permalink => !postReference(permalink))) return fail("invalid");
    const runtime = await resolvePersonaCollectionRuntime(ports);
    if (command === "status" || command === "plan" || !values.execute) {
      ports.output({ status: command === "status" ? "status" : "planned", ...await status(runtime),
        gaps: PERSONA_COLLECTION_GAPS, providerIdentity: "unchecked" });
      return 0;
    }
    if (runtime.account.persona !== "eunji") {
      ports.output({ status: "unavailable", reason: "persona_disabled" }); return 1;
    }
    if (ports.signal?.aborted) { ports.output({ status: "partial", reason: "cancelled" }); return 0; }
    const journalStore = createReciprocityStore(runtime.paths.dataDir, runtime.account.accountId,
      { accountNamespace: runtime.account.accountNamespace });
    const beforeRead = async () => {
      if (ports.signal?.aborted) return { reason: "cancelled" };
      const fresh = await resolvePersonaCollectionRuntime(ports);
      if (JSON.stringify(fresh.account) !== JSON.stringify(runtime.account)) return fail("binding");
      await ports.assertLease(runtime.paths.lockPath);
      const journal = await journalStore.read();
      assertNativeBinding(journal, { ...runtime.account, webId: runtime.account.browserAccountId });
      assertNativeAvailable(journal, ports.now(), "web");
      const holds = nativeProviderHolds(journal, providerHolds(fresh.env));
      if (holds.web > ports.now()) return { reason: "provider_wait", retryAt: holds.web };
      if (fresh.env["SNS_WRITES_PAUSED"] === "true" || ports.processEnv["SNS_WRITES_PAUSED"] === "true" ||
        (fresh.env["SNS_WRITES_PAUSED_REASON"] && fresh.env["SNS_WRITES_PAUSED_REASON"] !== "meta_api_access_blocked_200")) {
        return { reason: "provider_or_operator_hold" };
      }
      return null;
    };
    const held = await beforeRead();
    if (held) { ports.output({ status: "unavailable", ...held }); return 0; }
    const dataDir = await ensurePersonaEvidencePrivateRoot({ sharedDataDir: runtime.paths.dataDir,
      excludedRoots: ports.excludedRoots });
    const store = await openPersonaEvidenceStore({ dataDir,
      trustedBinding: runtime.account, excludedRoots: ports.excludedRoots });
    if (values["owner-profile-head-only"] && ports.scheduledHead) {
      const state = await store.read(), now = ports.now();
      const webId = runtime.account.browserAccountId;
      const waiting = await nativePostsWait({ dataDir: runtime.paths.dataDir, now: ports.now,
        account: { webId, username: runtime.account.username } }).active();
      const fresh = state.checkpoints.some(page => page.source === "threads-native-api" &&
        page.scope === `owner-profile:${webId}:head` && page.status !== "unavailable" &&
        page.observedAt <= now && now - page.observedAt < 3 * 60 * 60_000);
      if (waiting ? state.sources.length > 0 : fresh) {
        ports.output({ status: "reused" });
        return 0;
      }
    }
    const drafts = (await createNormalPostStore(runtime.paths.dataDir, runtime.account.accountId).read()).drafts;
    const generatedReceipts = generatedPersonaReceipts(runtime.account, drafts, await journalStore.read());
    const reader = await ports.reader({
      expectedUsername: runtime.account.username, expectedBrowserId: runtime.account.browserAccountId, dataDir: runtime.paths.dataDir,
      cdpUrl: runtime.paths.cdpUrl, loaderPath: resolveOmowrightLoader(ports.processEnv),
      now: ports.now, signal: ports.signal, onRateLimit: retryAt => upsertEnv(env => webHoldUpdates(env, retryAt), runtime.paths.envPath),
    });
    try {
      const outcome = await collectPersonaEvidence({ account: runtime.account, store, reader, beforeRead,
        maxPages, maxMillis,
        now: ports.now, signal: ports.signal, refresh: values.refresh,
        ownerProfileHeadOnly: values["owner-profile-head-only"], onOwnerHead: ports.scheduledHead, generatedReceipts,
        knownRoots: [...values.root ?? [], ...drafts.filter(draft => draft.status === "published" &&
          (draft.persona ?? "eunji") === runtime.account.persona && draft.mainPermalink !== undefined).map(draft => draft.mainPermalink!)] });
      ports.output(outcome);
      return 0;
    } finally { await reader.close(); }
  } catch (error) {
    if (error instanceof ExchangeDeadline) throw error;
    ports.output({ status: "refused", reason: error instanceof PersonaEvidenceError ? error.reason : "collection_unavailable" });
    return 1;
  }
}

if (import.meta.main) {
  const controller = new AbortController();
  const cancel = () => controller.abort();
  process.once("SIGINT", cancel); process.once("SIGTERM", cancel);
  try { process.exitCode = await runPersonaCollectCli(Bun.argv.slice(2), { ...defaults, signal: controller.signal }); }
  finally { process.off("SIGINT", cancel); process.off("SIGTERM", cancel); }
}
