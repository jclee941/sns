import { lstat } from "node:fs/promises";
import { isRecord as object } from "../config/record";

export type WebAccount = { readonly webId: string; readonly username: string };
export type ThreadsSession = {
  readonly version: 1;
  readonly account: WebAccount;
  readonly capturedAt: number;
  readonly expiresAt: number;
  readonly cookie: string;
};

export class ThreadsSessionError extends Error {
  constructor(readonly reason: "file" | "permissions" | "format" | "account" | "expired" | "encryption") {
    super(`Threads HTTP session unavailable: ${reason}`);
  }
}

/** Only the dedicated protected SNS file is accepted; no browser, page inspection or ambient cookie input. */
export async function loadThreadsSession(path: string, account: WebAccount, now = Date.now()): Promise<ThreadsSession> {
  let raw: unknown;
  try {
    const metadata = await lstat(path);
    if (!metadata.isFile() || metadata.isSymbolicLink() || (metadata.mode & 0o077) !== 0) {
      throw new ThreadsSessionError("permissions");
    }
    if (metadata.size > 65_536) throw new ThreadsSessionError("format");
    raw = JSON.parse(await Bun.file(path).text());
  } catch (error) {
    if (error instanceof ThreadsSessionError) throw error;
    if (error instanceof SyntaxError) throw new ThreadsSessionError("format");
    if (error instanceof Error) throw new ThreadsSessionError("file");
    throw error;
  }
  if (!object(raw) || raw.version !== 1 || !object(raw.account) ||
    typeof raw.account.webId !== "string" || !/^[1-9]\d{0,63}$/.test(raw.account.webId) ||
    typeof raw.account.username !== "string" || !/^[a-z0-9._]{1,30}$/.test(raw.account.username) ||
    typeof raw.cookie !== "string" || !raw.cookie || /[\r\n]/.test(raw.cookie) ||
    typeof raw.capturedAt !== "number" || !Number.isSafeInteger(raw.capturedAt) ||
    typeof raw.expiresAt !== "number" || !Number.isSafeInteger(raw.expiresAt)) {
    throw new ThreadsSessionError("format");
  }
  const cookies = new Bun.CookieMap(raw.cookie);
  if (!cookies.get("sessionid") || !cookies.get("csrftoken") || cookies.get("ds_user_id") !== raw.account.webId) {
    throw new ThreadsSessionError("format");
  }
  if (raw.account.webId !== account.webId || raw.account.username !== account.username.toLowerCase()) {
    throw new ThreadsSessionError("account");
  }
  if (raw.capturedAt > now || raw.expiresAt <= now) throw new ThreadsSessionError("expired");
  return { version: 1, account: { webId: raw.account.webId, username: raw.account.username },
    capturedAt: raw.capturedAt, expiresAt: raw.expiresAt, cookie: raw.cookie };
}
