import { afterEach, beforeEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { createCipheriv, createHash, pbkdf2Sync } from "node:crypto";
import { chmod, mkdir, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { runWebSessionRefresh } from "../../../src/integrations/web-session-refresh-cli";
import { loadThreadsSession } from "../../../src/integrations/threads-session";
import type { ThreadsSession } from "../../../src/integrations/threads-session";
import { createTempDir, removeTempDir } from "../shared/temp-dir";

const NOW = 1_793_548_800_000, ACCOUNT = { webId: "10001", username: "demo_acct" }, HOST = ".threads.com";
let root: string, db: Database, output: string, envPath: string, profileDir: string;
const old: ThreadsSession = { version: 1, account: ACCOUNT, capturedAt: NOW - 1000, expiresAt: NOW + 86400_000,
  cookie: "sessionid=previous_session; csrftoken=previous_csrf; ds_user_id=10001" };

function cookie(name: string, value: string, prefix = "v10") {
  const cipher = createCipheriv("aes-128-cbc", pbkdf2Sync("peanuts", "saltysalt", 1, 16, "sha1"), Buffer.alloc(16, 0x20));
  const encrypted = Buffer.concat([Buffer.from(prefix), cipher.update(Buffer.concat([
    createHash("sha256").update(HOST).digest(), Buffer.from(value),
  ])), cipher.final()]);
  const expiry = ((BigInt(NOW + 86400_000) + 11_644_473_600_000n) * 1000n).toString();
  db.query("INSERT OR REPLACE INTO cookies VALUES(?,?,'',?,?, '/')").run(HOST, name, encrypted, expiry);
}
const run = (...args: string[]) => runWebSessionRefresh(["run", ...args], { envPath, profileDir, now: () => NOW });

beforeEach(async () => {
  root = await createTempDir("session-refresh-");
  profileDir = join(root, "profile"); envPath = join(root, "runtime.env"); output = join(root, "session.json");
  await mkdir(join(profileDir, "Default"), { recursive: true });
  db = new Database(join(profileDir, "Default", "Cookies"));
  db.exec("PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0");
  db.exec("CREATE TABLE meta(key TEXT,value TEXT); INSERT INTO meta VALUES('version','24')");
  db.exec("CREATE TABLE cookies(host_key TEXT,name TEXT PRIMARY KEY,value TEXT,encrypted_value BLOB,expires_utc INTEGER,path TEXT)");
  cookie("sessionid", "new_session"); cookie("csrftoken", "new_csrf"); cookie("ds_user_id", ACCOUNT.webId);
  await writeFile(envPath, `SNS_PERSONA=eunji\nTHREADS_USER_ID=7001\nTHREADS_USERNAME=${ACCOUNT.username}\nSNS_BROWSER_ACCOUNT_ID=${ACCOUNT.webId}\nSNS_WEB_SESSION_PATH=${output}\nSNS_WEB_RETRY_AT=${NOW + 3600_000}\n`, { mode: 0o600 });
  await writeFile(output, JSON.stringify(old), { mode: 0o600 });
});
afterEach(async () => { db.close(); await removeTempDir(root); });

test("dry-run reads live WAL cookies but preserves the existing protected session and hold", async () => {
  const before = await readFile(output), envBefore = await readFile(envPath);
  expect(await run()).toMatchObject({ code: 0, value: { status: "planned" } });
  expect(await readFile(output)).toEqual(before);
  expect(await readFile(envPath)).toEqual(envBefore);
});

test("refresh atomically replaces the protected session with committed live browser cookies", async () => {
  const envBefore = await readFile(envPath), inode = (await stat(output)).ino;
  const result = await run("--execute");
  expect(result).toEqual({ code: 0, value: { status: "refreshed", expiresAt: new Date(NOW + 86400_000).toISOString() } });
  expect(JSON.stringify(result)).not.toContain("new_session");
  const loaded = await loadThreadsSession(output, ACCOUNT, NOW);
  expect(new Bun.CookieMap(loaded.cookie).get("sessionid")).toBe("new_session");
  expect(loaded.capturedAt).toBe(NOW);
  expect((await stat(output)).mode & 0o777).toBe(0o600);
  expect((await stat(output)).ino).not.toBe(inode);
  expect(await readFile(envPath)).toEqual(envBefore);
});

test("identical cookies and expiry do not rewrite the protected session", async () => {
  await writeFile(output, JSON.stringify({ ...old, cookie: "csrftoken=new_csrf; ds_user_id=10001; sessionid=new_session" }));
  const before = await readFile(output), inode = (await stat(output)).ino;
  expect(await run("--execute")).toMatchObject({ code: 0, value: { status: "unchanged" } });
  expect(await readFile(output)).toEqual(before);
  expect((await stat(output)).ino).toBe(inode);
});

test.each(["wrong-account", "logged-out", "unknown-keyring", "bad-file", "permissions", "symlink"] as const)(
  "%s refuses without replacing the previous session", async kind => {
  switch (kind) {
    case "wrong-account": cookie("ds_user_id", "20002"); break;
    case "logged-out": db.exec("DELETE FROM cookies WHERE name='sessionid'"); break;
    case "unknown-keyring": cookie("sessionid", "different", "v11"); break;
    case "bad-file": await writeFile(output, "invalid json"); break;
    case "permissions": await chmod(output, 0o644); break;
    case "symlink": {
      const target = join(root, "original.json");
      await writeFile(target, JSON.stringify(old), { mode: 0o600 });
      await rm(output); await symlink(target, output); break;
    }
    default: { const impossible: never = kind; throw new TypeError(String(impossible)); }
  }
  const before = await readFile(output);
  expect((await run("--execute")).code).toBe(1);
  expect(await readFile(output)).toEqual(before);
});

test("a browser that has not created its profile refuses and preserves the session", async () => {
  const before = await readFile(output);
  expect(await runWebSessionRefresh(["run", "--execute"], { envPath, profileDir: join(root, "absent"), now: () => NOW }))
    .toEqual({ code: 1, value: { status: "refused", reason: "profile_missing" } });
  expect(await readFile(output)).toEqual(before);
});
