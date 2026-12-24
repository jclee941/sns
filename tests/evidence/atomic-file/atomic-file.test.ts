import { expect, test } from "bun:test";
import { readdir, readFile, rename, stat, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { writeFileAtomic } from "../../../src/config/atomic-file";
import { createTempDir, removeTempDir } from "../shared/temp-dir";

async function inTempDirectory(run: (directory: string, path: string) => Promise<void>): Promise<void> {
  const directory = await createTempDir("sns-atomic-file-");
  try { await run(directory, join(directory, "state")); }
  finally { await removeTempDir(directory); }
}

for (const [sync, expected] of [
  ["none", ["rename"]],
  ["file", ["file", "rename"]],
  ["file+dir", ["file", "rename", "dir"]],
] as const) {
  test(`atomic replacement orders durability steps for ${sync}`, async () => {
    await inTempDirectory(async (directory, path) => {
      await writeFile(path, "old");
      const events: string[] = [];
      await writeFileAtomic(path, new TextEncoder().encode("new"), {
        sync,
        async syncHandle(handle, syncedPath) {
          const isDirectory = (await handle.stat()).isDirectory();
          expect(syncedPath === directory).toBe(isDirectory);
          events.push(isDirectory ? "dir" : "file");
          await handle.sync();
        },
        async move(temporary, target) {
          expect(temporary).toMatch(/^.+\/state\.[0-9a-f-]{36}\.tmp$/);
          expect(await readFile(target, "utf8")).toBe("old");
          expect(await readFile(temporary, "utf8")).toBe("new");
          events.push("rename");
          await rename(temporary, target);
        },
      });
      expect(events).toEqual([...expected]);
      expect(await readFile(path, "utf8")).toBe("new");
      expect(await readdir(directory)).toEqual([basename(path)]);
    });
  });
}

test("rename failure removes only the temporary file and retains the previous state", async () => {
  await inTempDirectory(async (directory, path) => {
    await writeFile(path, "old");
    const failure = new Error("injected rename failure");
    await expect(writeFileAtomic(path, "new", {
      async move() { throw failure; },
    })).rejects.toBe(failure);
    expect(await readFile(path, "utf8")).toBe("old");
    expect(await readdir(directory)).toEqual([basename(path)]);
  });
});

test("directory sync failure reports the error without undoing publication", async () => {
  await inTempDirectory(async (directory, path) => {
    const failure = new Error("injected directory sync failure");
    await expect(writeFileAtomic(path, "new", {
      sync: "file+dir",
      async syncHandle(handle, syncedPath) {
        if (syncedPath === directory) throw failure;
        await handle.sync();
      },
    })).rejects.toBe(failure);
    expect(await readFile(path, "utf8")).toBe("new");
    expect(await readdir(directory)).toEqual([basename(path)]);
  });
});

test("private default and shared exact modes respect their umask contracts", async () => {
  await inTempDirectory(async (_directory, path) => {
    const previousUmask = process.umask(0o077);
    try {
      await writeFileAtomic(path, "private");
      expect((await stat(path)).mode & 0o777).toBe(0o600);
      await writeFileAtomic(path, "masked", { mode: 0o644 });
      expect((await stat(path)).mode & 0o777).toBe(0o600);
      await writeFileAtomic(path, "shared", { mode: 0o644, exactMode: true });
      expect((await stat(path)).mode & 0o777).toBe(0o644);
    } finally { process.umask(previousUmask); }
  });
});
