import { onTestFinished } from "bun:test";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { readEnv } from "../../../src/config/env";
import type { PersonaCliPorts } from "../../../src/review/persona-cli";
import { personaEvidencePrivateRootPath } from "../../../src/content/persona-evidence";
import { createNormalPostStore } from "../../../src/content/normal-posts";
import { beginReviewDelivery, createReviewCandidate, settleReviewDelivery } from "../../../src/review/review";
import type { ButtonCliPorts } from "../../../src/review/review-buttons-cli";
import { callbackData } from "../../../src/review/review-callback";
import { openPersonaInputStore, resolvePersonaInputAuthority } from "../../../src/review/persona-input";
import { REVIEW_RUNTIME_PATHS } from "../../../src/review/review-publish";
import { createTempDir, removeTempDir } from "../shared/temp-dir";

export const NOW = Date.parse("2026-11-06T12:00:00Z"), BOT = "fixture_persona_bot";
export async function inputFixture() {
  const root = await createTempDir("persona-input-");
  onTestFinished(() => removeTempDir(root));
  const dataDir = join(root, "data"), stateDir = join(root, "state");
  await mkdir(dataDir, { mode: 0o700 }); await mkdir(stateDir, { mode: 0o700 });
  const envPath = join(stateDir, "runtime.env"), offsetPath = join(stateDir, "buttons.json");
  const env = { SNS_PERSONA: "eunji", THREADS_USERNAME: "demo_acct", THREADS_USER_ID: "111", SNS_BROWSER_ACCOUNT_ID: "222",
    SNS_REVIEW_OWNER_ID: "1001,1002", SNS_REVIEW_CHAT_ID: "-1005555555", SNS_REVIEW_THREAD_ID: "5" };
  await writeFile(envPath, Object.entries(env).map(([key, value]) => `${key}=${value}`).join("\n"), { mode: 0o600 });
  const paths = { ...REVIEW_RUNTIME_PATHS, eunji: { ...REVIEW_RUNTIME_PATHS.eunji, envPath, dataDir, cdpUrl: "http://fixture:9223" } };
  const processEnv = { SNS_ENV_PATH: envPath, SNS_DATA_DIR: dataDir, SNS_CDP_URL: paths.eunji.cdpUrl };
  const output: unknown[] = [], errors: unknown[] = [];
  let stdin = "", stdinReads = 0, botId = 9999;
  const cli: PersonaCliPorts = { paths, processEnv, environment: readEnv, now: () => NOW,
    excludedRoots: [resolve(import.meta.dir, "../../..")], stdin: async () => { stdinReads++; return stdin; },
    output: value => output.push(value), error: value => errors.push(value) };
  const file = { SNS_TELEGRAM_BOT_TOKEN: `1234567:${"t".repeat(32)}`, SNS_TELEGRAM_BOT_USERNAME: BOT,
    SNS_REVIEW_CHAT_ID: env.SNS_REVIEW_CHAT_ID, SNS_REVIEW_THREAD_ID: "5", SNS_REVIEW_BOT_DEDICATED: "true" };
  const incoming: Record<string, unknown>[] = [], calls: { method: string; payload: Record<string, unknown> }[] = [];
  const buttons: ButtonCliPorts = { paths, processEnv, environment: readEnv, telegramEnvironment: async () => file,
    now: () => NOW, stdin: async () => stdin, offsetPath,
    transport: { timeoutMs: 1_000, fetch: async (url, init) => {
      const method = new URL(url).pathname.split("/").pop()!;
      const payload = JSON.parse(String(init.body)) as Record<string, unknown>;
      calls.push({ method, payload });
      if (!["getMe", "getUpdates", "answerCallbackQuery", "editMessageReplyMarkup"].includes(method)) throw new Error("unexpected send");
      const result = method === "getMe" ? { id: botId, is_bot: true, username: BOT }
        : method === "getUpdates" ? incoming.filter(row => row.update_id === undefined || Number(row.update_id) >= Number(payload.offset)) : true;
      return Response.json({ ok: true, result });
    } },
  };
  const authority = await resolvePersonaInputAuthority(cli), store = await openPersonaInputStore(authority);
  const privateRoot = personaEvidencePrivateRootPath(dataDir);
  const directory = join(privateRoot, "persona-evidence/eunji-app-111"), manifestPath = join(directory, "manifest.json");
  const textOf = async (row: { blobSha256: string | null }) => row.blobSha256 === null ? null : readFile(join(directory, "blobs", row.blobSha256), "utf8");
  return { root, dataDir, stateDir, envPath, offsetPath, env, paths, cli, buttons, authority, store, file, incoming, calls,
    privateRoot, directory, manifestPath, output, errors, textOf, setStdin: (value: string) => { stdin = value; },
    stdinReads: () => stdinReads, setBotId: (value: number) => { botId = value; } };
}
export function personaUpdate(updateId = 100, text = "/persona occupation coffee fan") {
  return { update_id: updateId, message: { message_id: 31, date: Math.floor(NOW / 1000), from: { id: 1001, is_bot: false },
    chat: { id: -1005555555, type: "supergroup", is_forum: true }, message_thread_id: 5, is_topic_message: true, text } };
}
export async function offeredCandidate(f: Awaited<ReturnType<typeof inputFixture>>) {
  const account = { namespace: "app", id: "111", username: "demo_acct", browserUserId: "222" } as const;
  const candidate = createReviewCandidate({ persona: "eunji", main: "fixture original", account, media: null,
    createdAt: new Date(NOW - 60_000).toISOString(), publicMediaRoot: join(f.dataDir, "media") });
  const sending = beginReviewDelivery(candidate, { attemptId: "fixture-delivery", chatId: f.env.SNS_REVIEW_CHAT_ID,
    threadId: 5, at: new Date(NOW - 50_000).toISOString() });
  const sent = settleReviewDelivery(sending, { state: "sent", at: new Date(NOW - 49_000).toISOString(), messageId: 91 });
  const store = createNormalPostStore(f.dataDir, "111");
  if (!await store.lock()) throw new Error("fixture busy");
  try { await store.save(candidate); await store.save(sending, candidate); await store.save(sent, sending); }
  finally { await store.unlock(); }
  const update = { update_id: 200, callback_query: { id: "input-callback", from: { id: 1001 },
    message: { message_id: 91, message_thread_id: 5, chat: { id: -1005555555 } },
    data: callbackData("approve", sent.id, sent.ownerReview!.contentHash) } };
  return { sent, store, update };
}
