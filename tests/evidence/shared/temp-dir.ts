import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** One real temporary directory under the OS temp root; pair every call with `removeTempDir`. */
export const createTempDir = (prefix: string): Promise<string> => mkdtemp(join(tmpdir(), prefix));

export const removeTempDir = (dir: string): Promise<void> => rm(dir, { recursive: true, force: true });
