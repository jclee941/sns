import { parseArgs } from "node:util";
import { DEFAULT_DATA_DIR, readEnv } from "../config/env";
import { resolveOmowrightLoader } from "../config/runtime-paths";
import { isRecord as object, threadsId } from "../config/record";
import type { BrowserBlocked } from "../engagement/browser";
import { createThreadsTextPublisher } from "../engagement/browser-publish";
import { ReciprocityStateError } from "../engagement/reciprocity-journal";
import { operationMode } from "../review/review-policy";
import { assertPersonaAccount, getPersona, personaUsername, PersonaConfigError } from "../config/personas";
import type { PersonaId } from "../config/personas";
import { createNormalPostStore, duplicatesPublishedText, NormalPostError, planNormalPost } from "./normal-posts";
import type { NormalDraft, NormalKind, NormalPlan } from "./normal-posts";
import { NORMAL_STYLE, ReciprocityInvitationError, writeFillerPost, writeReciprocityInvitation } from "./writer";
import { dailyPostGate } from "./invitation-photo";

type WrittenNormal = Awaited<ReturnType<typeof writeFillerPost>>;
type WriteInput = { readonly persona: PersonaId; readonly previousMains: readonly string[] };
export interface NormalWorkerPorts {
  readonly dataDir: string;
  readonly environment: typeof readEnv;
  readonly now: () => number;
  readonly write: (kind: NormalKind, input: WriteInput) => Promise<WrittenNormal>;
  /** The browser result is parsed at this boundary before resolving durable intent. */
  readonly publisher: (options: Parameters<typeof createThreadsTextPublisher>[0]) =>
    Promise<{ publish(text: string): Promise<unknown>; close(): Promise<void> }>;
}
type NormalValue =
  | { readonly status: "status"; readonly persona: PersonaId; readonly username: string; readonly hold: string | null;
      readonly retryAt: number; readonly published: number; readonly plan: NormalPlan; readonly browserIdentity: "unchecked" }
  | { readonly status: "planned"; readonly kind: NormalKind; readonly draftId: string | null; readonly generate: boolean }
  | { readonly status: "published"; readonly kind: NormalKind; readonly draftId: string; readonly id: string; readonly permalink: string }
  | { readonly status: "unresolved" | "uncertain"; readonly draftId: string }
  | { readonly status: "no_action"; readonly reason: "daily_cap_reached" }
  | { readonly status: "paused" | "error"; readonly reason: string }
  | { readonly status: "wait"; readonly retryAt: number }
  | { readonly status: "busy" }
  | (BrowserBlocked & { readonly draftId: string });
export type NormalRunResult = { readonly code: 0 | 1; readonly value: NormalValue };
/** An unreadable runtime file cannot opt into legacy publication. */
async function reviewRequired(read: typeof readEnv): Promise<boolean> {
  let file: Readonly<Record<string, string>> = {};
  try { file = await read(); } catch (error) { if (!(error instanceof Error)) throw error; }
  return operationMode(file, process.env) === "review";
}
function configuration(env: Readonly<Record<string, string>>, now: number) {
  const persona = getPersona(env["SNS_PERSONA"]), username = personaUsername(persona.id, env);
  if (!username) throw new PersonaConfigError("unbound_account");
  if (!env["THREADS_USERNAME"]) throw new PersonaConfigError("invalid_binding");
  assertPersonaAccount(persona.id, env, env["THREADS_USERNAME"]);
  const accountId = env["THREADS_USER_ID"];
  if (!accountId || !/^[1-9]\d{0,63}$/.test(accountId)) throw new PersonaConfigError("invalid_binding");
  const retryValues = [env["SNS_ENGAGEMENT_RETRY_AT"] ?? "0", process.env["SNS_ENGAGEMENT_RETRY_AT"] ?? "0"];
  if (retryValues.some(value => !/^\d+$/.test(value) || !Number.isSafeInteger(Number(value)))) throw new NormalPostError("invalid_retry");
  const retryAt = Math.max(...retryValues.map(Number));
  const reason = [env["SNS_WRITES_PAUSED_REASON"], process.env["SNS_WRITES_PAUSED_REASON"]]
    .find(value => value && value !== "meta_api_access_blocked_200");
  const hold = [env["SNS_WRITES_PAUSED"], process.env["SNS_WRITES_PAUSED"]].includes("true") ? "SNS_WRITES_PAUSED" : reason ?? null;
  const stopped: NormalRunResult | null = hold ? { code: 1, value: { status: "paused", reason: hold } } :
    retryAt > now ? { code: 1, value: { status: "wait", retryAt } } : null;
  return { persona, username, accountId, hold, retryAt, stopped,
    autonomousDaily: env["SNS_EUNJI_AUTO_POSTS_ENABLED"] === "true" };
}
const defaults: NormalWorkerPorts = {
  dataDir: process.env["SNS_DATA_DIR"] ?? DEFAULT_DATA_DIR, environment: readEnv, now: Date.now,
  publisher: createThreadsTextPublisher,
  async write(kind, input) {
    switch (kind) {
      case "normal": return writeFillerPost([...input.previousMains], [], { persona: input.persona });
      case "community": return writeReciprocityInvitation(input);
      default: {
        const unexpected: never = kind;
        throw new TypeError(`Unknown post kind: ${unexpected}`);
      }
    }
  },
};

/** One invocation plans or publishes one normal draft; it never starts a refill batch. */
export async function runNormalBrowser(args: readonly string[], ports: NormalWorkerPorts = defaults): Promise<NormalRunResult> {
  try {
    const { values, positionals, tokens } = parseArgs({ args: [...args], strict: true, allowPositionals: true, tokens: true, options: {
      execute: { type: "boolean", default: false }, kind: { type: "string" },
    } });
    const command = positionals[0] ?? "run", flags = tokens.filter(token => token.kind === "option").map(token => token.name);
    if (positionals.length > 1 || (command !== "status" && command !== "run") || new Set(flags).size !== flags.length ||
      (command === "status" && flags.length > 0) || (values.kind !== undefined &&
        (!values.execute || (values.kind !== "normal" && values.kind !== "community")))) throw new NormalPostError("invalid_arguments");
    // Owner review precedes the binding, store, lock, model and browser ports.
    if (command === "run" && values.execute && await reviewRequired(ports.environment)) {
      return { code: 0, value: { status: "paused", reason: "owner_review_required" } };
    }
    const binding = configuration(await ports.environment(), ports.now()), store = createNormalPostStore(ports.dataDir, binding.accountId);
    if (command === "status") {
      const snapshot = await store.read(), drafts = snapshot.drafts;
      return { code: 0, value: { status: "status", persona: binding.persona.id, username: binding.username,
        hold: binding.hold, retryAt: binding.retryAt, browserIdentity: "unchecked",
        published: drafts.filter(draft => draft.status === "published" && (draft.persona ?? "eunji") === binding.persona.id).length,
        plan: planNormalPost(snapshot, binding.persona.id) } };
    }
    if (binding.stopped) return binding.stopped;
    const kind = values.kind;
    if (kind !== undefined && kind !== "normal" && kind !== "community") throw new NormalPostError("invalid_arguments");
    if (!values.execute) {
      const snapshot = await store.read(), plan = planNormalPost(snapshot, binding.persona.id);
      switch (plan.status) {
        case "unresolved": return { code: 1, value: plan };
        case "planned":
          if (binding.persona.id === "eunji" && binding.autonomousDaily && dailyPostGate(snapshot, ports.now()))
            return { code: 0, value: { status: "no_action", reason: "daily_cap_reached" } };
          return { code: 0, value: { status: "planned", kind: plan.kind, draftId: plan.draft?.id ?? null, generate: plan.draft === null } };
        default: {
          const unexpected: never = plan;
          throw new TypeError(`Unknown normal plan: ${unexpected}`);
        }
      }
    }
    if (!(await store.lock())) return { code: 1, value: { status: "busy" } };
    try {
      const recheck = async (): Promise<NormalRunResult | null> => {
        const current = configuration(await ports.environment(), ports.now());
        if (current.persona.id !== binding.persona.id || current.username !== binding.username || current.accountId !== binding.accountId) {
          throw new PersonaConfigError("account_mismatch");
        }
        if (current.stopped) return current.stopped;
        if (current.persona.id === "eunji" && current.autonomousDaily) {
          const snapshot = await store.read(), pending = planNormalPost(snapshot, current.persona.id, kind);
          if (pending.status === "unresolved") return { code: 1, value: pending };
          if (dailyPostGate(snapshot, ports.now()))
            return { code: 0, value: { status: "no_action", reason: "daily_cap_reached" } };
        }
        return null;
      };
      const stopped = await recheck();
      if (stopped) return stopped;
      const snapshot = await store.read(), drafts = snapshot.drafts, plan = planNormalPost(snapshot, binding.persona.id, kind);
      switch (plan.status) {
        case "unresolved": return { code: 1, value: plan };
        case "planned": break;
        default: {
          const unexpected: never = plan;
          throw new TypeError(`Unknown normal plan: ${unexpected}`);
        }
      }
      let draft: NormalDraft | null = plan.draft;
      if (draft === null) {
        const written = await ports.write(plan.kind, { persona: binding.persona.id,
          previousMains: [...new Set([...snapshot.protectedMains, ...drafts.filter(item => (item.persona ?? "eunji") === binding.persona.id).map(item => item.main)])] });
        if (written.persona !== binding.persona.id || !written.main.trim() || [...written.main].length > binding.persona.maxNormalChars ||
          duplicatesPublishedText(written.main, snapshot.protectedMains) ||
          !written.topicTag.trim() || (plan.kind === "community" ? written.theme !== "reciprocity-invite" :
            !binding.persona.themes.some(theme => theme.id === written.theme))) throw new NormalPostError("invalid_generation");
        draft = { id: `normal-${crypto.randomUUID()}`, createdAt: new Date(ports.now()).toISOString(),
          topic: `[${plan.kind === "community" ? "교류" : "일상"}] ${written.main.replace(/\s+/g, " ").slice(0, 16)}`,
          kind: "normal", persona: written.persona, normalStyle: NORMAL_STYLE, normalTheme: written.theme,
          main: written.main.trim(), topicTag: written.topicTag, reply: "", links: [], images: [], status: "draft" };
        await store.save(draft);
      }
      const beforeBrowser = await recheck();
      if (beforeBrowser) return beforeBrowser;
      const publisher = await ports.publisher({
        cdpUrl: process.env["SNS_CDP_URL"] ?? "http://127.0.0.1:9222",
        loaderPath: resolveOmowrightLoader(),
        expectedUsername: binding.username,
      });
      try {
        const stopped = await recheck();
        if (stopped) return stopped;
        const intent: NormalDraft = { ...draft, status: "publishing", publishChannel: "browser", mainAttemptedAt: new Date(ports.now()).toISOString() };
        await store.save(intent, draft);
        const uncertain: NormalRunResult = { code: 1, value: { status: "uncertain", draftId: draft.id } };
        let result: unknown;
        try { result = await publisher.publish(draft.main); }
        catch (error) { if (!(error instanceof Error)) throw error; return uncertain; }
        if (!object(result)) return uncertain;
        switch (result.status) {
          case "published": {
            if (!threadsId(result.id) || typeof result.permalink !== "string" ||
              !new RegExp(`^https://www\\.threads\\.com/@${binding.username.replaceAll(".", "\\.")}/post/[\\w-]+$`).test(result.permalink)) return uncertain;
            const publishedAt = new Date(Math.max(ports.now(), Date.parse(intent.mainAttemptedAt ?? ""))).toISOString();
            await store.save({ ...intent, status: "published", mainId: result.id, mainPermalink: result.permalink,
              mainPublishedAt: publishedAt, publishedAt }, intent);
            return { code: 0, value: { status: "published", kind: plan.kind, draftId: draft.id, id: result.id, permalink: result.permalink } };
          }
          case "blocked": {
            const reason = result.reason;
            if (typeof result.detail !== "string" || (reason !== "identity_mismatch" && reason !== "missing_data" &&
              reason !== "invalid_input" && reason !== "browser_error" && reason !== "closed")) return uncertain;
            // Only this adapter's guaranteed pre-dispatch rejection can undo this invocation's intent.
            await store.save(draft, intent);
            return { code: 1, value: { status: "blocked", reason, detail: result.detail, draftId: draft.id } };
          }
          default: return uncertain;
        }
      } finally { await publisher.close(); }
    } finally { await store.unlock(); }
  } catch (error) {
    const reason = error instanceof NormalPostError || error instanceof PersonaConfigError ||
      error instanceof ReciprocityStateError || error instanceof ReciprocityInvitationError ? error.reason :
      error instanceof TypeError && "code" in error && String(error.code).startsWith("ERR_PARSE_ARGS") ? "invalid_arguments" : "operation_failed";
    return { code: 1, value: { status: "error", reason } };
  }
}

export async function runNormalBrowserCli(args: readonly string[] = Bun.argv.slice(2)): Promise<number> {
  const result = await runNormalBrowser(args);
  console.log(JSON.stringify(result.value));
  return result.code;
}
if (import.meta.main) process.exitCode = await runNormalBrowserCli();
