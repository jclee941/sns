import { lstatSync, readFileSync, renameSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { activateCoreDatabase, CoreStorageError, prepareCoreDatabase, registerJsonAuthority, resolveCoreAuthority, verifyCoreDatabase, writeCoreAuthority } from "./core-storage";
import type { CoreBinding, CoreImport, CoreSnapshot } from "./core-storage";
import { assertMigrationLease, inventorySources, journalKey, loadImport, MigrationError, outsideDataDir,
  present, safePath, sha256, syncPath, writePrivate } from "./migration-manifest";

const COMMANDS = ["maintenance", "inventory", "import", "verify", "activate", "abort-json", "status"] as const;
type Command = typeof COMMANDS[number];
function command(value: string | undefined): Command {
  for (const candidate of COMMANDS) if (candidate === value) return candidate;
  throw new MigrationError("arguments");
}
function options(argv: readonly string[]) {
  const action = command(argv[0]), values = new Map<string, string>(), journals: string[] = [];
  const allowed = action === "status" ? ["--data-dir"] :
    ["--data-dir", "--import-id", "--ledger", "--publish-lock",
      ...(action === "maintenance" ? [] : ["--manifest"]),
      ...(action === "inventory" ? ["--journal"] : []), ...(action === "abort-json" ? ["--archive"] : [])];
  for (let i = 1; i < argv.length; i += 2) {
    const key = argv[i], value = argv[i + 1];
    if (!key || !allowed.includes(key) || !value || value.startsWith("--")) throw new MigrationError("arguments");
    if (key === "--journal") journals.push(value);
    else { if (values.has(key)) throw new MigrationError("arguments"); values.set(key, value); }
  }
  const required = (key: string): string => {
    const value = values.get(key); if (!value) throw new MigrationError("arguments"); return value;
  };
  const dataDir = required("--data-dir");
  if (!isAbsolute(dataDir) || resolve(dataDir) !== dataDir) throw new MigrationError("path");
  safePath(dataDir, true);
  return { action, dataDir, required, journals };
}
function compare(path: string, input: CoreImport): CoreSnapshot {
  const binding = { importId: input.importId, manifestSha256: sha256(input.manifestRaw) };
  let snapshot: CoreSnapshot;
  try { snapshot = verifyCoreDatabase(path, binding, "prepared"); }
  catch (e) {
    if (!(e instanceof CoreStorageError) || e.code !== "phase") throw e;
    snapshot = verifyCoreDatabase(path, binding, "active");
  }
  if (!isDeepStrictEqual(snapshot.journals, input.journals) || !isDeepStrictEqual(snapshot.drafts, input.drafts))
    throw new MigrationError("database");
  // Existing read validators parsed every source. Exact BLOB equality also preserves their entire projections,
  // including owner approval, native/unknown histories, absent fields and KST reservation inputs.
  return snapshot;
}
/** Offline only: imports have no provider, credential, process-drain or service-resume effects. */
export function runMigrationCli(argv: readonly string[]): Readonly<Record<string, unknown>> {
  const args = options(argv), { dataDir } = args, directory = join(dataDir, ".storage"), installed = join(directory, "core.sqlite");
  const selected = resolveCoreAuthority(dataDir);
  if (args.action === "status") {
    if (selected?.mode === "sqlite") {
      const snapshot = verifyCoreDatabase(installed, selected, "active");
      return { status: "sqlite", importId: selected.importId, manifestSha256: selected.manifestSha256,
        journals: snapshot.journals.length, drafts: snapshot.drafts.length };
    }
    return { status: selected?.mode ?? "unregistered", ...(selected?.mode === "maintenance" ? { importId: selected.importId } : {}) };
  }
  const importId = args.required("--import-id");
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(importId)) throw new MigrationError("arguments");
  const lease = { importId, dataDir, ledger: args.required("--ledger"), publishLock: args.required("--publish-lock") };
  outsideDataDir(dataDir, lease.ledger); outsideDataDir(dataDir, lease.publishLock);
  assertMigrationLease(lease, [], args.action === "maintenance");
  if (args.action === "maintenance") {
    if (selected === null) registerJsonAuthority(dataDir);
    const current = resolveCoreAuthority(dataDir);
    if (current?.mode === "json") writeCoreAuthority(dataDir, { version: 1, mode: "maintenance", previous: "json", importId }, current);
    else if (current?.mode !== "maintenance" || current.importId !== importId) throw new MigrationError("authority");
    return { status: "maintenance", importId };
  }
  if (selected?.mode !== "maintenance" && selected?.mode !== "sqlite" || selected.importId !== importId)
    throw new MigrationError("authority");
  const manifestPath = args.required("--manifest");
  outsideDataDir(dataDir, manifestPath);
  if (args.action === "inventory") {
    if (selected.mode !== "maintenance") throw new MigrationError("authority");
    const keys = args.journals.map(journalKey);
    assertMigrationLease(lease, keys);
    const inventory = inventorySources(dataDir, keys), raw = new TextEncoder().encode(JSON.stringify(inventory.manifest, null, 2) + "\n");
    if (present(manifestPath)) {
      safePath(manifestPath, false, true);
      if (!Buffer.from(raw).equals(readFileSync(manifestPath))) throw new MigrationError("manifest");
    } else writePrivate(manifestPath, raw);
    return { status: "inventoried", importId, manifestSha256: sha256(raw), journals: inventory.journals.length,
      drafts: inventory.drafts.length, preserved: inventory.manifest.preserved.length };
  }
  const input = loadImport(dataDir, importId, manifestPath);
  assertMigrationLease(lease, input.journals);
  const binding: CoreBinding = { importId, manifestSha256: sha256(input.manifestRaw) }, prepared = join(directory, `import-${importId}.sqlite`);
  if (selected.mode === "sqlite" && selected.manifestSha256 !== binding.manifestSha256) throw new MigrationError("authority");
  const path = present(installed) ? installed : prepared;
  switch (args.action) {
    case "import":
      if (selected.mode !== "maintenance") throw new MigrationError("authority");
      if (!present(installed)) prepareCoreDatabase(prepared, input);
      compare(path, input); syncPath(path); syncPath(directory);
      return { status: "imported", ...binding };
    case "verify": {
      const snapshot = compare(path, input);
      return { status: "verified", phase: snapshot.phase, ...binding, journals: snapshot.journals.length, drafts: snapshot.drafts.length };
    }
    case "activate":
      compare(path, input);
      if (selected.mode === "sqlite") return { status: "sqlite", ...binding };
      if (path === prepared) {
        syncPath(prepared); renameSync(prepared, installed); syncPath(installed); syncPath(directory);
      } else if (present(prepared)) throw new MigrationError("database");
      // Recheck retained files after installation, immediately before irreversible active metadata.
      loadImport(dataDir, importId, manifestPath);
      activateCoreDatabase(dataDir, binding);
      return { status: "sqlite", ...binding };
    case "abort-json": {
      if (selected.mode !== "maintenance") throw new MigrationError("authority");
      if (present(path)) {
        if (compare(path, input).phase !== "prepared") throw new MigrationError("authority");
        const archive = args.required("--archive");
        outsideDataDir(dataDir, archive); safePath(archive, true, true);
        const destination = join(archive, `import-${importId}.sqlite`);
        if (present(destination) || present(prepared) && present(installed)) throw new MigrationError("database");
        if (lstatSync(archive).dev !== lstatSync(directory).dev) throw new MigrationError("path");
        renameSync(path, destination); syncPath(archive); syncPath(directory);
      }
      writeCoreAuthority(dataDir, { version: 1, mode: "json" }, selected);
      return { status: "json", importId };
    }
    default: {
      const unreachable: never = args.action; return unreachable;
    }
  }
}
if (import.meta.main) {
  try { console.log(JSON.stringify(runMigrationCli(process.argv.slice(2)))); }
  catch (e) {
    if (!(e instanceof Error)) throw e;
    console.error(JSON.stringify({ status: "refused", error: e instanceof MigrationError ? e.message : "storage_migration_failed" }));
    process.exitCode = 1;
  }
}
