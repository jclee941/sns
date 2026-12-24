import { lstat, realpath } from "node:fs/promises";
import { dirname, isAbsolute, resolve } from "node:path";
import { resolveBrowserAccount } from "../config/personas";
import type { PersonaId } from "../config/personas";
import { ensurePersonaEvidencePrivateRoot, openPersonaEvidenceStore } from "../content/persona-evidence";
import type { PersonaDeclaration, PersonaEvidenceBinding, PersonaEvidenceSource } from "../content/persona-evidence";
import type { RuntimePaths } from "./review-publish";
import { sameReviewAccount, type ReviewRuntime } from "./review-types";
import { isSlackChannelId, isSlackUserId } from "./slack-format";
import { isRecord as object } from "../config/record";

export class PersonaInputError extends Error {
  constructor(readonly reason: "invalid_input" | "runtime_mismatch" | "unsafe_authority" | "invalid_route") {
    super(`Persona input: ${reason}`);
  }
}
const fail = (reason: PersonaInputError["reason"]): never => { throw new PersonaInputError(reason); };
const integer = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
export const personaInputHash = (value: string) => new Bun.CryptoHasher("sha256").update(value).digest("hex");
const fields = ["background", "occupation", "commute", "preferences", "voice-preference", "background-note"] as const;
const secret = /(?:\b\d{5,15}:[A-Za-z0-9_-]{20,}\b|\b(?:sk-|ghp_)[a-z0-9_-]{16,}|authorization\s*[:=]|bearer\s+\S+|(?:cookie|set-cookie|password|passwd|access[_-]?token|refresh[_-]?token|api[_-]?key|client[_-]?secret)\s*["']?\s*(?::|=|\bis\b)|(?:sessionid|csrftoken)\s*=|-----BEGIN .*PRIVATE KEY-----|\beyJ[a-z0-9_-]+\.[a-z0-9_-]+\.[a-z0-9_-]+)/i;
function safeText(value: unknown): value is string {
  return typeof value === "string" && value.isWellFormed() && Buffer.byteLength(value) <= 65_536 &&
    value.trim().length > 0 && !/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(value) && !secret.test(value);
}
function allow(value: Record<string, unknown>, keys: readonly string[]): void {
  if (Object.keys(value).some(key => !keys.includes(key))) fail("invalid_input");
}
export type PersonaInput = { text: string; declarations: PersonaDeclaration[]; control: boolean };
export async function readPersonaStdin(stream: ReadableStream<Uint8Array> = Bun.stdin.stream()): Promise<string> {
  const reader = stream.getReader(), chunks: Uint8Array[] = [];
  let length = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      length += value.byteLength;
      if (length > 65_536) { await reader.cancel(); return fail("invalid_input"); }
      chunks.push(value);
    }
  } finally { reader.releaseLock(); }
  try { return new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks)); }
  catch { return fail("invalid_input"); }
}
/** Explicit notes stay quoted context. Only allowlisted structured fields can set fictional background. */
export function parsePersonaInput(body: string, format: "text" | "json" = "text"): PersonaInput {
  if (!safeText(body)) return fail("invalid_input");
  let text = body, declarations: PersonaDeclaration[] = [];
  if (format === "json") {
    let value: unknown;
    try { value = JSON.parse(body); } catch { return fail("invalid_input"); }
    if (!object(value)) return fail("invalid_input");
    allow(value, ["version", "text", "declarations"]);
    if (value.version !== 1 || !safeText(value.text) ||
      (value.declarations !== undefined && (!Array.isArray(value.declarations) || value.declarations.length > 32))) return fail("invalid_input");
    text = value.text;
    declarations = (value.declarations as unknown[] | undefined ?? []).map(row => {
      if (!object(row)) return fail("invalid_input");
      allow(row, ["field", "value", "intent", "speech", "span", "effectiveFrom", "effectiveUntil"]);
      if (!fields.includes(row.field as PersonaDeclaration["field"]) || !safeText(row.value) || !text.includes(row.value) ||
        (row.intent !== undefined && !["set", "correct", "note"].includes(String(row.intent))) ||
        (row.speech !== undefined && !["assertion", "negation", "quote", "joke", "uncertain"].includes(String(row.speech))) ||
        (row.field === "background-note" && row.intent !== undefined && row.intent !== "note") ||
        (row.field !== "background-note" && row.intent === "note") ||
        (row.effectiveFrom !== undefined && !integer(row.effectiveFrom)) ||
        (row.effectiveUntil !== undefined && !integer(row.effectiveUntil)) ||
        (typeof row.effectiveFrom === "number" && typeof row.effectiveUntil === "number" && row.effectiveFrom >= row.effectiveUntil)) return fail("invalid_input");
      const points = [...text], first = text.indexOf(row.value);
      let span: PersonaDeclaration["span"];
      if (row.span !== undefined) {
        if (!object(row.span)) return fail("invalid_input");
        allow(row.span, ["start", "end"]);
        if (!integer(row.span.start) || !integer(row.span.end) || row.span.start >= row.span.end ||
          row.span.end > points.length || points.slice(row.span.start, row.span.end).join("") !== row.value) return fail("invalid_input");
        span = { start: row.span.start, end: row.span.end };
      } else {
        if (text.indexOf(row.value, first + 1) >= 0) return fail("invalid_input");
        const start = [...text.slice(0, first)].length;
        span = { start, end: start + [...row.value].length };
      }
      return { field: row.field as PersonaDeclaration["field"], value: row.value,
        intent: row.intent as PersonaDeclaration["intent"] | undefined ?? (row.field === "background-note" ? "note" : "set"),
        speech: row.speech as PersonaDeclaration["speech"] | undefined ?? "assertion", span,
        validFrom: row.effectiveFrom as number | undefined ?? null, validUntil: row.effectiveUntil as number | undefined ?? null };
    });
    if (new Set(declarations.map(row => row.field)).size !== declarations.length) return fail("invalid_input");
  }
  const control = /^\s*(?:\/\S+|SNS_[A-Z_]+\s*=|(?:model|approve|reject|publish|schedule|execute|enable|disable)\b|(?:모델|승인|거절|게시|발행|실행|배포)(?:\s|[=:]))/i.test(text);
  if (control && declarations.length > 0) return fail("invalid_input");
  if (!control && declarations.length === 0) declarations = [{
    field: "background-note", value: text, intent: "note", speech: "uncertain", validFrom: null, validUntil: null,
  }];
  return { text, declarations, control };
}

export interface PersonaInputAuthority {
  account: PersonaEvidenceBinding;
  dataDir: string;
  excludedRoots: readonly string[];
}
export interface PersonaInputPorts {
  environment: (path: string) => Promise<Readonly<Record<string, string>>>;
  processEnv: Readonly<Record<string, string | undefined>>;
  paths: Readonly<Record<PersonaId, RuntimePaths>>;
  excludedRoots?: readonly string[];
}
/** Local filesystem authority only: no provider readiness, review approval, Telegram identity or public lock. */
export async function resolvePersonaInputAuthority(ports: PersonaInputPorts, selected?: string): Promise<PersonaInputAuthority> {
  const proc = ports.processEnv;
  const persona = (["eunji", "jieun"] as const).find(id => ports.paths[id].envPath === proc["SNS_ENV_PATH"]);
  if (!persona || (selected !== undefined && selected !== persona)) return fail("runtime_mismatch");
  const paths = ports.paths[persona];
  if (proc["SNS_DATA_DIR"] !== paths.dataDir || !isAbsolute(paths.envPath) || !isAbsolute(paths.dataDir)) return fail("runtime_mismatch");
  const uid = process.getuid!();
  for (const [path, directory] of [[paths.envPath, false], [dirname(paths.envPath), true]] as const) {
    const info = await lstat(path);
    // The root container reads a root-owned runtime file inside the operator's private mount.
    // Only the known directory owner (uid 1026, gid 100) is allowed in addition to the executing principal/root.
    const trustedOwner = info.uid === uid || info.uid === 0 ||
      (directory && uid === 0 && info.uid === 1026 && info.gid === 100);
    if (info.isSymbolicLink() || (directory ? !info.isDirectory() : !info.isFile()) ||
      !trustedOwner || (directory ? (info.mode & 0o022) !== 0 : (info.mode & 0o777) !== 0o600) ||
      await realpath(path) !== path) return fail("unsafe_authority");
  }
  const env = await ports.environment(paths.envPath);
  if (env["SNS_PERSONA"] !== persona || (proc["SNS_PERSONA"] !== undefined && proc["SNS_PERSONA"] !== persona) ||
    (env["SNS_DATA_DIR"] !== undefined && env["SNS_DATA_DIR"] !== paths.dataDir)) return fail("runtime_mismatch");
  // Ambient account values never replace or contradict the protected file.
  for (const key of ["THREADS_USER_ID", "THREADS_USERNAME", "SNS_BROWSER_ACCOUNT_ID", "SNS_ACCOUNT_NAMESPACE", "SNS_JIEUN_THREADS_USERNAME"]) {
    if (proc[key] !== undefined && proc[key] !== env[key]) return fail("runtime_mismatch");
  }
  const account = resolveBrowserAccount(env), browserAccountId = env["SNS_BROWSER_ACCOUNT_ID"];
  if (!browserAccountId || !/^[1-9]\d{0,63}$/.test(browserAccountId)) return fail("runtime_mismatch");
  return { account: { ...account, browserAccountId }, dataDir: paths.dataDir,
    excludedRoots: ports.excludedRoots ?? [resolve(import.meta.dir, "../..")] };
}
export const openPersonaInputStore = async (authority: PersonaInputAuthority) => openPersonaEvidenceStore({
  dataDir: await ensurePersonaEvidencePrivateRoot({ sharedDataDir: authority.dataDir, excludedRoots: authority.excludedRoots }),
  trustedBinding: authority.account, excludedRoots: authority.excludedRoots,
});
export type PersonaInputStore = Awaited<ReturnType<typeof openPersonaInputStore>>;

function rows(input: PersonaInput, source: PersonaEvidenceSource["source"], id: string, revisionId: string,
  authorId: string, authoredAt: number | null, observedAt: number): PersonaEvidenceSource[] {
  if (input.control) return [{ source, id: `${id}:0`, revisionId, authorId, kind: "operator-control",
    origin: "explicit-owner-input", classification: "control", text: input.text, authoredAt, observedAt }];
  return input.declarations.map((declaration, index) => ({ source, id: `${id}:${index}`, revisionId, authorId,
    kind: "owner-declaration", origin: "explicit-owner-input", classification: "declaration",
    text: input.text, authoredAt, observedAt, declaration }));
}
const receipt = (source: PersonaEvidenceSource["source"], id: string, authorId: string, observedAt: number,
  metadata: Record<string, unknown>): PersonaEvidenceSource => ({
  source, id, revisionId: "1", authorId, kind: "operator-control", origin: "unknown", classification: "control",
  text: JSON.stringify(metadata), authoredAt: null, observedAt,
});
export async function recordCliPersonaInput(store: PersonaInputStore, authority: PersonaInputAuthority, body: string,
  options: { format?: "text" | "json"; importId?: string; now: number }) {
  const input = parsePersonaInput(body, options.format);
  const importId = options.importId ?? crypto.randomUUID();
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/.test(importId)) return fail("invalid_input");
  const id = `cli:${importId}`, authorId = `uid:${process.getuid!()}`;
  const metadata = { version: 1, transport: "stdin", importId, suppliedImportId: options.importId !== undefined,
    uid: process.getuid!(), gid: process.getgid!(), bindingFingerprint: personaInputHash(JSON.stringify(authority.account)),
    acceptedSha256: personaInputHash(JSON.stringify(input)), acceptedTextSha256: personaInputHash(input.text), declaredAuthoredAt: null };
  const result = await store.commit({ account: authority.account, sources: [
    receipt("owner-cli", `${id}:receipt`, authorId, options.now, metadata),
    ...rows(input, "owner-cli", id, "1", authorId, null, options.now),
  ] });
  return { ...result, importId, sourceId: `${id}:0` };
}

export type VerifiedPersonaBot = { id: string; username: string };
/** Only a verified poll response enters this adapter; callback-relay stdin must never call it. */
export async function recordTelegramPersonaInput(raw: unknown, context: {
  bot: VerifiedPersonaBot; runtime: ReviewRuntime; authority: PersonaInputAuthority; store: PersonaInputStore; now: number;
}) {
  if (!object(raw) || !integer(raw.update_id)) return fail("invalid_input");
  const { bot, runtime, authority, store, now } = context;
  const updateId = raw.update_id, message = raw.edited_message ?? raw.message;
  const account = authority.account;
  if (account.browserAccountId === undefined ||
    !sameReviewAccount(runtime.account, { namespace: account.accountNamespace, id: account.accountId, browserUserId: account.browserAccountId })) return fail("runtime_mismatch");
  if (runtime.threadId === undefined || !/^-100[1-9]\d*$/.test(runtime.chatId)) return fail("invalid_route");
  const source = "telegram-owner-persona", updateKey = `tg:${bot.id}:update:${updateId}`;
  let reason = "irrelevant";
  let accepted: PersonaInput | null = null, body: string | null = null;
  let messageKey: string | null = null, authorId = bot.id, authoredAt: number | null = null;
  const metadata: Record<string, unknown> = { version: 1, botId: bot.id, botUsername: bot.username, updateId,
    bindingFingerprint: personaInputHash(JSON.stringify(account)), history: "received-updates-only", attachments: "not-collected" };
  if (object(message)) {
    const from = message.from, chat = message.chat, thread = message.message_thread_id;
    const threadId = thread === undefined && runtime.threadId === 1 ? 1 : thread;
    if (!object(from) || !integer(from.id) || from.id === 0 || from.is_bot !== false || message.sender_chat !== undefined) reason = "sender";
    else if (!runtime.ownerUserIds.includes(String(from.id))) reason = "owner";
    else if (!object(chat) || typeof chat.id !== "number" || !Number.isSafeInteger(chat.id) ||
      String(chat.id) !== runtime.chatId || chat.type !== "supergroup" || chat.is_forum !== true) reason = "chat";
    else if (threadId !== runtime.threadId || (runtime.threadId !== 1 && message.is_topic_message !== true)) reason = "topic";
    else if (!integer(message.message_id) || message.message_id === 0 || !integer(message.date) || message.date === 0 ||
      !Number.isSafeInteger(message.date * 1000) || (raw.message !== undefined && raw.edited_message !== undefined) ||
      (raw.edited_message !== undefined && (!integer(message.edit_date) || message.edit_date < message.date ||
        !Number.isSafeInteger(message.edit_date * 1000)))) reason = "message";
    else if (["forward_origin", "forward_from", "forward_from_chat", "forward_sender_name", "forward_date", "is_automatic_forward", "via_bot",
      "photo", "document", "video", "animation", "audio", "voice", "sticker", "caption", "contact", "location", "poll"].some(key => message[key] !== undefined)) reason = "content";
    else {
      authorId = String(from.id); authoredAt = message.date * 1000;
      messageKey = `tg:${bot.id}:${runtime.chatId}:${message.message_id}`;
      Object.assign(metadata, { messageId: message.message_id, senderId: authorId, chatId: runtime.chatId, threadId,
        messageDate: message.date, editDate: message.edit_date ?? null, edited: raw.edited_message !== undefined });
      const text = message.text;
      const match = typeof text === "string" ? /^\/persona(?:@([A-Za-z][A-Za-z0-9_]{4,31}))?(?:\s+([\s\S]+))$/.exec(text) : null;
      if (match && (match[1] === undefined || match[1].toLowerCase() === bot.username)) {
        body = match[2]!;
        try {
          accepted = parsePersonaInput(body, body.trimStart().startsWith("{") ? "json" : "text");
          metadata.acceptedSha256 = personaInputHash(JSON.stringify(accepted));
          metadata.commandSha256 = personaInputHash(text as string);
          metadata.bodySha256 = personaInputHash(body);
          reason = accepted.control ? "control" : "accepted";
        } catch (error) {
          if (!(error instanceof PersonaInputError)) throw error;
          reason = "invalid_input";
        }
      }
      // Edits that remove a previously accepted command invalidate only that exact message's active rows.
      if (!accepted && raw.edited_message !== undefined) reason = reason === "invalid_input" ? reason : "command_removed";
    }
  }
  metadata.disposition = reason;
  const sources: PersonaEvidenceSource[] = [receipt(source, updateKey, authorId, now, metadata)];
  if (accepted && messageKey) sources.push(...rows(accepted, source, messageKey, `update:${updateId}`, authorId, authoredAt, now));
  if (messageKey && raw.edited_message !== undefined) {
    const previous = (await store.read()).sources.filter(row => row.source === source && row.id.startsWith(messageKey + ":"));
    const existingIds = new Set(sources.map(row => row.id));
    for (const row of previous) {
      if (existingIds.has(row.id)) continue;
      existingIds.add(row.id);
      sources.push({ source, id: row.id, revisionId: `update:${updateId}`, authorId, kind: "operator-control", origin: "unknown",
        classification: "control", text: null, authoredAt, observedAt: now });
    }
  }
  const result = await store.commit({ account, sources });
  return { ...result, updateId, disposition: reason };
}

export async function recordSlackPersonaInput(
  input: {
    readonly eventId: string;
    readonly userId: string;
    readonly channelId: string;
    readonly ts: string;
    readonly text: string;
    readonly eventTimeMs: number;
    readonly isSlashCommand?: boolean;
  },
  context: {
    readonly bot: VerifiedPersonaBot;
    readonly runtime: ReviewRuntime;
    readonly authority: PersonaInputAuthority;
    readonly store: PersonaInputStore;
    readonly now: number;
  },
) {
  const { bot, runtime, authority, store, now } = context;
  const account = authority.account;
  if (account.browserAccountId === undefined ||
    !sameReviewAccount(runtime.account, { namespace: account.accountNamespace, id: account.accountId, browserUserId: account.browserAccountId })) return fail("runtime_mismatch");
  if (!isSlackChannelId(runtime.chatId) || runtime.threadId !== undefined) return fail("invalid_route");
  if (!/^[A-Za-z0-9._-]{1,128}$/.test(input.eventId)) return fail("invalid_input");
  const source = "slack-owner-persona", updateKey = `slack:${bot.id}:event:${input.eventId}`;
  let reason = "irrelevant";
  let accepted: PersonaInput | null = null;
  let messageKey: string | null = null;
  let authorId = bot.id;
  let authoredAt: number | null = null;
  const metadata: Record<string, unknown> = {
    version: 1,
    botId: bot.id,
    botUsername: bot.username,
    eventId: input.eventId,
    bindingFingerprint: personaInputHash(JSON.stringify(account)),
    history: "received-updates-only",
    attachments: "not-collected",
  };
  if (!isSlackUserId(input.userId)) reason = "sender";
  else if (!runtime.ownerUserIds.includes(input.userId)) reason = "owner";
  else if (input.channelId !== runtime.chatId) reason = "chat";
  else {
    authorId = input.userId;
    authoredAt = input.eventTimeMs;
    messageKey = `slack:${bot.id}:${runtime.chatId}:${input.ts}`;
    Object.assign(metadata, { ts: input.ts, senderId: authorId, channelId: runtime.chatId });
    let body: string | null = null;
    if (input.isSlashCommand === true) {
      body = input.text.trim() === "" ? null : input.text;
    } else {
      const match = /^\/persona(?:\s+([\s\S]+))$/.exec(input.text);
      if (match) body = match[1]!;
    }
    if (body !== null) {
      try {
        accepted = parsePersonaInput(body, body.trimStart().startsWith("{") ? "json" : "text");
        metadata.acceptedSha256 = personaInputHash(JSON.stringify(accepted));
        metadata.commandSha256 = personaInputHash(input.text);
        metadata.bodySha256 = personaInputHash(body);
        reason = accepted.control ? "control" : "accepted";
      } catch (error) {
        if (!(error instanceof PersonaInputError)) throw error;
        reason = "invalid_input";
      }
    }
  }
  metadata.disposition = reason;
  const sources: PersonaEvidenceSource[] = [receipt(source, updateKey, authorId, now, metadata)];
  if (accepted && messageKey) sources.push(...rows(accepted, source, messageKey, `event:${input.eventId}`, authorId, authoredAt, now));
  const result = await store.commit({ account, sources });
  return { ...result, eventId: input.eventId, disposition: reason };
}
