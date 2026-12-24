import { expect, spyOn, test } from "bun:test";
import { lstatSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { inventorySources, safePath } from "../../../src/storage/migration-manifest";
import { bytes, createCoreFixture, sha256 } from "./fixture";

test("source inventory preserves retained owners and bytes when the importer has a different UID", () => {
  using f = createCoreFixture();
  const directory = join(f.dataDir, "review-inputs"), reference = join(directory, "reference.jpg");
  mkdirSync(directory, { mode: 0o700 });
  const original = bytes("opaque original reference fixture");
  writeFileSync(reference, original, { mode: 0o600 });
  const before = lstatSync(reference), uid = process.getuid?.();
  if (uid === undefined) throw new TypeError("Linux UID required");
  const identity = spyOn(process, "getuid").mockReturnValue(uid === 0 ? 1000 : 0);
  try {
    const inventory = inventorySources(f.dataDir, f.journals);
    expect(inventory.journals).toEqual([...f.journals]);
    expect(inventory.drafts).toEqual([...f.drafts]);
    expect(inventory.manifest.preserved.find(row => row.path === "review-inputs/reference.jpg"))
      .toMatchObject({ kind: "file", mode: 0o600, sha256: sha256(original), byteLength: original.byteLength });
  } finally { identity.mockRestore(); }
  const after = lstatSync(reference);
  expect([after.uid, after.gid, after.mode, after.ino, after.ctimeMs])
    .toEqual([before.uid, before.gid, before.mode, before.ino, before.ctimeMs]);
  expect(readFileSync(reference)).toEqual(Buffer.from(original));
});

test("private administrative files still require the importer UID", () => {
  using f = createCoreFixture();
  const ledger = join(f.dataDir, "private-ledger.json"), raw = '{"phase":"fixture"}\n';
  writeFileSync(ledger, raw, { mode: 0o600 });
  const uid = process.getuid?.();
  if (uid === undefined) throw new TypeError("Linux UID required");
  const identity = spyOn(process, "getuid").mockReturnValue(uid === 0 ? 1000 : 0);
  try { expect(() => safePath(ledger, false, true)).toThrow("storage_migration_path"); }
  finally { identity.mockRestore(); }
  expect(readFileSync(ledger, "utf8")).toBe(raw);
});
