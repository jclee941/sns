import { constants, fstatSync } from "node:fs";
import { lstat, mkdir, open, readdir, readFile, rename, rmdir, stat, unlink } from "node:fs/promises";
import type { FileHandle } from "node:fs/promises";
import { hostname } from "node:os";
import { join } from "node:path";

export class FileLockError extends Error {
  constructor(readonly reason: "flock_failed" | "descriptor" | "inode" | "ownership") {
    super(`File lock failure: ${reason}`);
  }
}
export interface FileLock {
  readonly fd: number;
  readonly path: string;
  readonly close: () => Promise<void>;
  readonly [Symbol.asyncDispose]: () => Promise<void>;
}
export interface FileLockOptions {
  readonly shared?: boolean;
  readonly wait?: boolean;
  readonly signal?: AbortSignal;
}

/** fdinfo describes THIS open file description, unlike /proc/locks' PID-namespace view. */
export async function validateLockFd(fd: number, path: string, shared: boolean): Promise<void> {
  if (!Number.isSafeInteger(fd) || fd < 3) throw new FileLockError("descriptor");
  const actual = fstatSync(fd), expected = await stat(path);
  if (!actual.isFile() || !expected.isFile() || actual.dev !== expected.dev || actual.ino !== expected.ino)
    throw new FileLockError("inode");
  const info = await readFile(`/proc/self/fdinfo/${fd}`, "utf8");
  if (!new RegExp(`^lock:\\s+\\d+: FLOCK\\s+ADVISORY\\s+${shared ? "READ" : "WRITE"}\\s+`, "m").test(info))
    throw new FileLockError("ownership");
}

/** Locate an inherited open file descriptor already holding an exclusive flock on `path`, without acquiring one. */
export async function findInheritedLockFd(path: string, shared = false): Promise<number | null> {
  let expected;
  try { expected = await stat(path); }
  catch (error) { if (errno(error, "ENOENT")) return null; throw error; }
  if (!expected.isFile()) return null;
  for (const name of await readdir("/proc/self/fd")) {
    const fd = Number(name);
    if (!Number.isSafeInteger(fd) || fd < 3) continue;
    try {
      const actual = await stat(`/proc/self/fd/${fd}`);
      if (!actual.isFile() || actual.dev !== expected.dev || actual.ino !== expected.ino) continue;
      await validateLockFd(fd, path, shared);
      return fd;
    } catch (error) {
      if (error instanceof FileLockError && error.reason === "ownership") continue;
      if (errno(error, "ENOENT")) continue;
      throw error;
    }
  }
  return null;
}

/** The utility inherits fd 3 and exits. The lock belongs to the caller's open file description. */
export async function flockFd(fd: number, options: FileLockOptions): Promise<boolean> {
  const child = Bun.spawn(["/usr/bin/flock", ...(options.wait === false ? ["-n"] : []), options.shared ? "-s" : "-x", "3"], {
    env: process.env, stdio: ["ignore", "ignore", "ignore", fd], signal: options.signal,
  });
  const code = await child.exited;
  options.signal?.throwIfAborted();
  if (code === 1 && options.wait === false) return false;
  if (code !== 0) throw new FileLockError("flock_failed");
  return true;
}

export async function acquireFileLock(path: string, options: FileLockOptions = {}): Promise<FileLock | null> {
  options.signal?.throwIfAborted();
  const file: FileHandle = await open(path, constants.O_CREAT | constants.O_RDWR | constants.O_NOFOLLOW, 0o600);
  try {
    options.signal?.throwIfAborted();
    if (!await flockFd(file.fd, options)) { await file.close(); return null; }
    await validateLockFd(file.fd, path, options.shared === true);
    options.signal?.throwIfAborted();
    let closed = false;
    const close = async () => { if (!closed) { closed = true; await file.close(); } };
    return { fd: file.fd, path, close, [Symbol.asyncDispose]: close };
  } catch (error) { await file.close(); throw error; }
}

// The data directory is a stable allocator inode, never removed/recreated by lock clients.
// Its short flock protects name transitions only. Long-lived flocks are per account.
const openDirectory = (path: string) => open(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
async function flockDirectory(dir: FileHandle, options: FileLockOptions = {}) {
  if (!await flockFd(dir.fd, options)) return false;
  const info = await readFile(`/proc/self/fdinfo/${dir.fd}`, "utf8");
  if (!new RegExp(`^lock:\\s+\\d+: FLOCK\\s+ADVISORY\\s+${options.shared ? "READ" : "WRITE"}\\s+`, "m").test(info))
    throw new FileLockError("ownership");
  return true;
}
const errno = (error: unknown, code: string) => error instanceof Error && "code" in error && error.code === code;
const pinnedOwners = new Set<FileHandle>(); // An abandoned/unhealthy store must not lose its flock to GC.
export type AccountLockPurpose = "reciprocity-app" | "reciprocity-browser" | "normal-drafts" | "legacy-drafts";
interface AccountOwner {
  version: 1; accountId: string; dev: string; ino: string;
  hostname: string; pid: number; startedAt: number; acquiredAt: number; purpose: AccountLockPurpose;
}
function accountName(id: string) {
  if (!/^[1-9]\d{0,63}$/.test(id)) throw new FileLockError("inode");
  return `reciprocity-${id}.json.lock`;
}
async function ownerAt(path: string, accountId: string, dir: FileHandle): Promise<AccountOwner | null> {
  try {
    await using file = await open(join(path, "owner.json"), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const meta = await file.stat(), identity = await dir.stat({ bigint: true });
    if (!meta.isFile() || meta.nlink !== 1 || (meta.mode & 0o777) !== 0o600 || meta.size > 4096) return null;
    const o = JSON.parse(await file.readFile("utf8"));
    if (!o || Object.keys(o).length !== 9 || o.version !== 1 || o.accountId !== accountId || o.dev !== String(identity.dev) || o.ino !== String(identity.ino) ||
      typeof o.hostname !== "string" || !o.hostname || !Number.isSafeInteger(o.pid) || o.pid < 1 ||
      !Number.isSafeInteger(o.startedAt) || !Number.isSafeInteger(o.acquiredAt) ||
      !["reciprocity-app", "reciprocity-browser", "normal-drafts", "legacy-drafts"].includes(o.purpose)) return null;
    return o;
  } catch (error) {
    if (error instanceof SyntaxError || errno(error, "ENOENT") || errno(error, "ELOOP")) return null;
    throw error;
  }
}

/** Observe the account lock's current directory identity under the shared allocator flock so watchers never
 * catch the intermediate gap between a dead-lock archive rename and the replacement mkdir. */
export async function accountLockIdentity(dataDir: string, accountId: string): Promise<string | null> {
  const path = join(dataDir, accountName(accountId));
  try {
    await using allocator = await openDirectory(dataDir);
    await flockDirectory(allocator, { shared: true });
    const info = await lstat(path, { bigint: true });
    return `${info.dev}:${info.ino}`;
  } catch (error) {
    if (errno(error, "ENOENT")) return null;
    throw error;
  }
}

/** Observation only, including on a read-only mount: no allocator file or lock artifact is created. */
export async function unverifiedAccountLock(dataDir: string, accountId: string): Promise<string | null> {
  const path = join(dataDir, accountName(accountId));
  try {
    await using allocator = await openDirectory(dataDir);
    await flockDirectory(allocator, { shared: true });
    const info = await lstat(path, { bigint: true });
    if (info.isDirectory()) {
      await using dir = await openDirectory(path);
      if (await ownerAt(path, accountId, dir)) return null;
    }
    return `${info.dev}:${info.ino}:${info.ctimeNs}`;
  } catch (error) {
    if (errno(error, "ENOENT")) return null;
    throw error;
  }
}

async function assertSameDirectory(path: string, dir: FileHandle) {
  const named = await lstat(path, { bigint: true }), held = await dir.stat({ bigint: true });
  if (!named.isDirectory() || named.dev !== held.dev || named.ino !== held.ino) throw new FileLockError("inode");
}

/** Preserve mkdir/no-replace admission (including legacy/migration holders); never use PID or age as evidence. */
export async function acquireAccountLock(dataDir: string, accountId: string, purpose: AccountLockPurpose, now: () => number) {
  const name = accountName(accountId), path = join(dataDir, name);
  await using allocator = await openDirectory(dataDir);
  await flockDirectory(allocator);
  try { await mkdir(path, { mode: 0o700 }); }
  catch (error) {
    if (!errno(error, "EEXIST")) throw error;
    const priorDir = await openDirectory(path).catch(e => {
      if (["ENOENT", "ENOTDIR", "ELOOP", "EACCES"].some(code => errno(e, code))) return null;
      throw e;
    });
    if (!priorDir) return null;
    await using prior = priorDir;
    const owner = await ownerAt(path, accountId, prior);
    if (!owner || !await flockDirectory(prior, { wait: false })) return null;
    const archive = join(dataDir, ".recovered-locks");
    await mkdir(archive, { recursive: true, mode: 0o700 });
    await using archiveDir = await openDirectory(archive);
    if (((await archiveDir.stat()).mode & 0o777) !== 0o700) throw new FileLockError("ownership");
    const destination = `${now()}-${crypto.randomUUID()}-${name}`;
    await assertSameDirectory(path, prior);
    await rename(path, join(archive, destination));
    await archiveDir.sync(); await allocator.sync();
    console.error(JSON.stringify({ event: "account_lock_recovered", accountId, owner, destination }));
    // A pre-upgrade mkdir client does not take the allocator; it can win this gap.
    try { await mkdir(path, { mode: 0o700 }); }
    catch (e) { if (errno(e, "EEXIST")) return null; throw e; }
  }
  const dir = await openDirectory(path);
  try {
    if (!await flockDirectory(dir, { wait: false })) throw new FileLockError("ownership");
    const identity = await dir.stat({ bigint: true });
    const owner: AccountOwner = { version: 1, accountId, dev: String(identity.dev), ino: String(identity.ino),
      hostname: hostname(), pid: process.pid, startedAt: Math.floor(performance.timeOrigin), acquiredAt: now(), purpose };
    {
      await using file = await open(join(path, "owner.new"), "wx", 0o600);
      await file.writeFile(JSON.stringify(owner) + "\n"); await file.sync();
    }
    await rename(join(path, "owner.new"), join(path, "owner.json"));
    pinnedOwners.add(dir);
    await dir.sync(); await allocator.sync();
  } catch (error) {
    // Incomplete records stay fenced. Once published, even a sync failure must retain ownership.
    if (!pinnedOwners.has(dir)) await dir.close();
    throw error;
  }
  return async () => {
    await using guard = await openDirectory(dataDir);
    await flockDirectory(guard);
    await assertSameDirectory(path, dir);
    const entries = await readdir(path);
    if (entries.length !== 1 || entries[0] !== "owner.json") throw new FileLockError("ownership");
    // Remove the *name* atomically before dismantling its proof; a crash cannot leave a half-released live name.
    const released = join(dataDir, `.released-${crypto.randomUUID()}-${name}`);
    await rename(path, released);
    try {
      await unlink(join(released, "owner.json")); await rmdir(released); await guard.sync();
    } finally { await dir.close(); pinnedOwners.delete(dir); }
  };
}
