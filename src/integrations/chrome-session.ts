import { Database } from "bun:sqlite";
import { createDecipheriv, createHash, pbkdf2Sync } from "node:crypto";
import { ThreadsSessionError } from "./threads-session";
import type { ThreadsSession, WebAccount } from "./threads-session";

type CookieRow = {
  readonly host: string;
  readonly name: string;
  readonly plain: string;
  readonly encrypted: Uint8Array;
  readonly expires: string;
};

/** Read an isolated SNS Chrome profile's cookie SQLite database, never CDP or a page. Unknown keyrings fail closed. */
export function exportChromeSession(path: string, account: WebAccount, now = Date.now()): ThreadsSession {
  if (!/^[1-9]\d{0,63}$/.test(account.webId) || !/^[a-z0-9._]{1,30}$/.test(account.username)) {
    throw new ThreadsSessionError("account");
  }
  const db = new Database(path, { readonly: true });
  try {
    // A read transaction includes committed WAL rows without copying a live database mid-write.
    db.exec("BEGIN");
    const meta = db.query<{ readonly value: string }, []>("SELECT value FROM meta WHERE key='version'").get();
    const version = Number(meta?.value);
    if (!Number.isSafeInteger(version) || version < 1) throw new ThreadsSessionError("format");
    const rows = db.query<CookieRow, []>(`SELECT host_key AS host,name,value AS plain,
      encrypted_value AS encrypted,CAST(expires_utc AS TEXT) AS expires FROM cookies
      WHERE host_key IN ('.threads.com','www.threads.com','.threads.net','www.threads.net')
      AND path='/'`).all();
    const chosen = new Map<string, { readonly value: string; readonly expiresAt: number }>();
    for (const row of rows) {
      if (!/^[a-zA-Z0-9_]+$/.test(row.name)) throw new ThreadsSessionError("format");
      const expiresAt = row.expires === "0" ? null : Number(BigInt(row.expires) / 1000n - 11_644_473_600_000n);
      if (expiresAt !== null && expiresAt <= now) continue;
      let value = row.plain;
      if (!value) {
        const encrypted = Buffer.from(row.encrypted);
        if (encrypted.subarray(0, 3).toString() !== "v10") throw new ThreadsSessionError("encryption");
        const key = pbkdf2Sync("peanuts", "saltysalt", 1, 16, "sha1");
        const decipher = createDecipheriv("aes-128-cbc", key, Buffer.alloc(16, 0x20));
        const bytes = Buffer.concat([decipher.update(encrypted.subarray(3)), decipher.final()]);
        const prefix = version >= 24 ? 32 : 0;
        if (prefix && !bytes.subarray(0, prefix).equals(createHash("sha256").update(row.host).digest())) {
          throw new ThreadsSessionError("encryption");
        }
        value = bytes.subarray(prefix).toString("utf8");
      }
      if (!value || /[;\r\n]/.test(value)) throw new ThreadsSessionError("format");
      const previous = chosen.get(row.name);
      if (previous && previous.value !== value) throw new ThreadsSessionError("format");
      chosen.set(row.name, { value, expiresAt: expiresAt ?? now + 86_400_000 });
    }
    const session = chosen.get("sessionid"), csrf = chosen.get("csrftoken"), user = chosen.get("ds_user_id");
    if (!session || !csrf || !user || user.value !== account.webId) throw new ThreadsSessionError("account");
    return { version: 1, account, capturedAt: now, expiresAt: Math.min(session.expiresAt, csrf.expiresAt, user.expiresAt),
      cookie: [...chosen].sort(([a], [b]) => a.localeCompare(b)).map(([name, cookie]) => `${name}=${cookie.value}`).join("; ") };
  } finally { db.close(); }
}
