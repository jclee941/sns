import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { createCipheriv, createHash, pbkdf2Sync } from "node:crypto";
import { chmod, open } from "node:fs/promises";
import { join } from "node:path";
import { exportChromeSession } from "../../../deploy/operator/export-web-session";
import { loadThreadsSession, ThreadsSessionError } from "../../../src/integrations/threads-session";
import { createTempDir, removeTempDir } from "../shared/temp-dir";

const account = { webId: "10001", username: "fixture_owner" } as const;
const now = 1_793_548_800_000;
const host = ".threads.com";

test("isolated SQLite session transfers only matching live Threads cookies into a protected HTTP file", async () => {
  const directory = await createTempDir("sns-http-session-");
  try {
    const databasePath = join(directory, "Cookies"), output = join(directory, "session.json");
    const db = new Database(databasePath);
    db.exec("CREATE TABLE meta(key TEXT,value TEXT); INSERT INTO meta VALUES('version','24');");
    db.exec("CREATE TABLE cookies(host_key TEXT,name TEXT,value TEXT,encrypted_value BLOB,expires_utc INTEGER,path TEXT)");
    const encrypt = (domain: string, value: string) => {
      const cipher = createCipheriv("aes-128-cbc", pbkdf2Sync("peanuts", "saltysalt", 1, 16, "sha1"), Buffer.alloc(16, 0x20));
      return Buffer.concat([Buffer.from("v10"), cipher.update(Buffer.concat([
        createHash("sha256").update(domain).digest(), Buffer.from(value),
      ])), cipher.final()]);
    };
    const expiry = ((BigInt(now + 86_400_000) + 11_644_473_600_000n) * 1000n).toString();
    for (const [name, value] of [["sessionid", "synthetic_session"], ["csrftoken", "synthetic_csrf"], ["ds_user_id", account.webId]]) {
      if (name === undefined || value === undefined) throw new TypeError("fixture");
      db.query("INSERT INTO cookies VALUES(?,?,'',?,?, '/')").run(host, name, encrypt(host, value), expiry);
    }
    db.query("INSERT INTO cookies VALUES('.unrelated.invalid','foreign','never_export',X'',0,'/')").run();
    db.close();

    const session = exportChromeSession(databasePath, account, now);
    const destination = await open(output, "wx", 0o600);
    try { await destination.writeFile(JSON.stringify(session)); } finally { await destination.close(); }
    const loaded = await loadThreadsSession(output, account, now);

    expect(loaded.account).toEqual(account);
    expect(loaded.expiresAt).toBe(now + 86_400_000);
    const cookies = new Bun.CookieMap(loaded.cookie);
    expect([...cookies.keys()].sort()).toEqual(["csrftoken", "ds_user_id", "sessionid"]);
    expect(cookies.get("sessionid")).toBe("synthetic_session");
    await expect(loadThreadsSession(output, { ...account, webId: "10002" }, now)).rejects.toMatchObject({ reason: "account" });
    await expect(loadThreadsSession(output, account, now + 86_400_000)).rejects.toMatchObject({ reason: "expired" });
    await chmod(output, 0o644);
    await expect(loadThreadsSession(output, account, now)).rejects.toMatchObject({ reason: "permissions" });
  } finally { await removeTempDir(directory); }
});

test.each(["v11", "wrong_host"] as const)("session export refuses unsupported or mismatched encryption: %s", async kind => {
  const directory = await createTempDir("sns-http-session-invalid-");
  try {
    const databasePath = join(directory, "Cookies"), db = new Database(databasePath);
    db.exec("CREATE TABLE meta(key TEXT,value TEXT); INSERT INTO meta VALUES('version','24');");
    db.exec("CREATE TABLE cookies(host_key TEXT,name TEXT,value TEXT,encrypted_value BLOB,expires_utc INTEGER,path TEXT)");
    const cipher = createCipheriv("aes-128-cbc", pbkdf2Sync("peanuts", "saltysalt", 1, 16, "sha1"), Buffer.alloc(16, 0x20));
    const encrypted = Buffer.concat([Buffer.from(kind === "v11" ? "v11" : "v10"),
      cipher.update(Buffer.concat([createHash("sha256").update(".wrong.invalid").digest(), Buffer.from("secret_fixture")])),
      cipher.final()]);
    db.query("INSERT INTO cookies VALUES(?,'sessionid','',?,0,'/')").run(host, encrypted);
    db.close();

    expect(() => exportChromeSession(databasePath, account, now)).toThrow(ThreadsSessionError);
    try { exportChromeSession(databasePath, account, now); }
    catch (error) {
      if (!(error instanceof ThreadsSessionError)) throw error;
      expect(error.reason).toBe("encryption");
      expect(error.message).not.toContain("secret_fixture");
    }
  } finally { await removeTempDir(directory); }
});
