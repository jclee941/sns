import { open, rename, unlink, type FileHandle } from "node:fs/promises";
import { dirname } from "node:path";

type AtomicFileOptions = {
  readonly mode?: number;
  /** Apply the mode exactly, even when the process umask is more restrictive. */
  readonly exactMode?: boolean;
  readonly sync?: "none" | "file" | "file+dir";
  readonly syncDirectory?: string;
  readonly tempPrefix?: string;
  readonly move?: typeof rename;
  readonly syncHandle?: (handle: FileHandle, path: string) => Promise<void>;
  readonly mapOpenError?: (error: unknown) => unknown;
};

/** Publishes a complete file. A directory sync failure can occur after publication. */
export async function writeFileAtomic(path: string, data: string | Uint8Array,
  options: AtomicFileOptions = {}): Promise<void> {
  const { mode = 0o600, sync = "none", move = rename, syncHandle = handle => handle.sync() } = options;
  const temporary = `${options.tempPrefix ?? `${path}.`}${crypto.randomUUID()}.tmp`;
  // Open outside the cleanup block: an exclusive-create collision is not ours to unlink.
  const file = await open(temporary, "wx", mode).catch((error: unknown) => {
    throw options.mapOpenError ? options.mapOpenError(error) : error;
  });
  try {
    try {
      await file.writeFile(data);
      if (options.exactMode) await file.chmod(mode);
      if (sync !== "none") await syncHandle(file, temporary);
    } finally { await file.close(); }
    await move(temporary, path);
  } catch (error) {
    await unlink(temporary).catch(() => {}); // Keep the original write/publish error.
    throw error;
  }
  if (sync === "file+dir") {
    const parent = options.syncDirectory ?? dirname(path);
    const directory = await open(parent, "r");
    try { await syncHandle(directory, parent); } finally { await directory.close(); }
  }
}
