// Explicit local root fixture: run separately with sudo, never against production state.
import { deepStrictEqual, equal, rejects } from "node:assert/strict";
import { chmod, chown, lstat, mkdir, readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { runPersonaCli } from "../../../src/review/persona-cli";
import type { PersonaCliPorts } from "../../../src/review/persona-cli";
import { readEnv } from "../../../src/config/env";
import { openPersonaInputStore, resolvePersonaInputAuthority } from "../../../src/review/persona-input";
import { runReviewButtons } from "../../../src/review/review-buttons-cli";
import { REVIEW_RUNTIME_PATHS } from "../../../src/review/review-publish";
import { createTempDir, removeTempDir } from "../shared/temp-dir";

export async function verifyRuntimeInputLayout(): Promise<void> {
  equal(process.getuid!(), 0, "This explicit fixture must run as root.");
  const root = await createTempDir("persona-runtime-layout-");
  try {
    const dataDir = join(root, "data"), stateDir = join(root, "state");
    await mkdir(dataDir); await chmod(dataDir, 0o777);
    await mkdir(stateDir, { mode: 0o700 }); await chown(stateDir, 1026, 100);
    const envPath = join(stateDir, "runtime.env"), offsetPath = join(stateDir, "buttons.json");
    const env = { SNS_PERSONA: "eunji", THREADS_USERNAME: "demo_acct", THREADS_USER_ID: "111",
      SNS_BROWSER_ACCOUNT_ID: "222", SNS_REVIEW_OWNER_ID: "1001",
      SNS_REVIEW_CHAT_ID: "-1005555555", SNS_REVIEW_THREAD_ID: "5" };
    await writeFile(envPath, Object.entries(env).map(([key, value]) => `${key}=${value}`).join("\n"), { mode: 0o600 });
    const paths = { ...REVIEW_RUNTIME_PATHS, eunji: { ...REVIEW_RUNTIME_PATHS.eunji,
      envPath, dataDir, cdpUrl: "http://fixture:9223" } };
    const processEnv = { SNS_ENV_PATH: envPath, SNS_DATA_DIR: dataDir, SNS_CDP_URL: paths.eunji.cdpUrl };
    const output: unknown[] = [], errors: unknown[] = [], now = Date.parse("2026-11-06T12:00:00Z");
    const cli: PersonaCliPorts = { paths, processEnv, environment: readEnv, now: () => now,
      excludedRoots: [resolve(import.meta.dir, "../../..")], stdin: async () => "coffee designer",
      output: value => output.push(value), error: value => errors.push(value) };
    const permissions = async (path: string) => {
      const info = await lstat(path);
      return { uid: info.uid, gid: info.gid, mode: info.mode & 0o777 };
    };
    const before = await Promise.all([stateDir, envPath, dataDir].map(permissions));
    deepStrictEqual(before, [
      { uid: 1026, gid: 100, mode: 0o700 }, { uid: 0, gid: 0, mode: 0o600 }, { uid: 0, gid: 0, mode: 0o777 },
    ]);
    equal(await runPersonaCli(["set", "--stdin", "--field", "occupation", "--import-id", "persona-cli"], cli), 0);
    const calls: string[] = [];
    const result = await runReviewButtons(["poll"], {
      paths, processEnv, environment: readEnv, now: () => now, offsetPath, stdin: async () => "",
      telegramEnvironment: async () => ({
        SNS_TELEGRAM_BOT_TOKEN: `1234567:${"t".repeat(32)}`, SNS_TELEGRAM_BOT_USERNAME: "fixture_persona_bot",
        SNS_REVIEW_BOT_DEDICATED: "true", SNS_REVIEW_CHAT_ID: env.SNS_REVIEW_CHAT_ID, SNS_REVIEW_THREAD_ID: "5",
      }),
      transport: { timeoutMs: 1000, fetch: async (url) => {
        const method = new URL(url).pathname.split("/").at(-1)!;
        calls.push(method);
        if (method !== "getMe" && method !== "getUpdates") throw new Error("Unexpected Telegram effect");
        return Response.json({ ok: true, result: method === "getMe"
          ? { id: 9999, username: "fixture_persona_bot", is_bot: true }
          : [{ update_id: 7001, message: { message_id: 31, date: now / 1000,
            from: { id: 1001, is_bot: false }, chat: { id: -1005555555, type: "supergroup", is_forum: true },
            message_thread_id: 5, is_topic_message: true, text: "/persona coffee background note" } }] });
      } },
    });
    equal(result.code, 0);
    deepStrictEqual(calls, ["getMe", "getUpdates"]);
    const authority = await resolvePersonaInputAuthority(cli), store = await openPersonaInputStore(authority);
    equal((await store.read()).revision, 2);
    equal(JSON.parse(await readFile(offsetPath, "utf8")).offset, 7002);
    deepStrictEqual(await permissions(join(dataDir, "persona-private")), { uid: 0, gid: 0, mode: 0o700 });
    deepStrictEqual(await Promise.all([stateDir, envPath, dataDir].map(permissions)), before);
    deepStrictEqual(errors, []);

    await chown(stateDir, 1027, 100);
    await rejects(resolvePersonaInputAuthority(cli), { reason: "unsafe_authority" });
    await chown(stateDir, 1026, 101);
    await rejects(resolvePersonaInputAuthority(cli), { reason: "unsafe_authority" });
    await chown(stateDir, 1026, 100);
    await chmod(stateDir, 0o722);
    await rejects(resolvePersonaInputAuthority(cli), { reason: "unsafe_authority" });
    await chmod(stateDir, 0o700);
    await chown(envPath, 1026, 100);
    await rejects(resolvePersonaInputAuthority(cli), { reason: "unsafe_authority" });
    console.log("RUNTIME_INPUT_LAYOUT_PASS");
  } finally { await removeTempDir(root); }
}

if (import.meta.main) await verifyRuntimeInputLayout();
