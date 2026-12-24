export type CoreJournalKey = {
  readonly namespace: "app" | "browser"; readonly accountId: string;
};
export type CoreSource = {
  readonly filename: string; readonly sha256: string; readonly byteLength: number;
};
export type CoreManifest = {
  readonly version: 1;
  readonly journals: readonly (CoreJournalKey & { readonly source: CoreSource | null })[];
  readonly drafts: readonly (CoreSource & { readonly id: string })[];
};
export type CoreBinding = { readonly importId: string; readonly manifestSha256: string };
export type CoreAuthority =
  | { readonly version: 1; readonly mode: "json" }
  | { readonly version: 1; readonly mode: "maintenance"; readonly previous: "json"; readonly importId: string }
  | ({ readonly version: 1; readonly mode: "sqlite" } & CoreBinding);
export type CoreJournal = CoreJournalKey & { readonly raw: Uint8Array | null };
export type CoreDraft = { readonly filename: string; readonly id: string; readonly raw: Uint8Array };
export type CoreImport = {
  readonly importId: string; readonly manifestRaw: Uint8Array;
  readonly journals: readonly CoreJournal[]; readonly drafts: readonly CoreDraft[];
};
export type CoreSnapshot = {
  readonly phase: "prepared" | "active"; readonly manifest: CoreManifest;
  readonly journals: readonly CoreJournal[]; readonly drafts: readonly CoreDraft[];
};
export class CoreStorageError extends Error {
  constructor(readonly code: "authority" | "schema" | "binding" | "rows" | "manifest" | "path" | "phase") {
    super(`core_storage_${code}`); this.name = "CoreStorageError";
  }
}
// Canonical SQL is also the on-disk schema identity; foreign triggers/views/indexes are refused.
export const CORE_SCHEMA = [
  `CREATE TABLE storage_meta (
    id INTEGER PRIMARY KEY CHECK(id=1), version INTEGER NOT NULL CHECK(version=1),
    import_id TEXT NOT NULL, phase TEXT NOT NULL CHECK(phase IN ('prepared','active')),
    manifest_sha256 TEXT NOT NULL, manifest_json BLOB NOT NULL
  ) STRICT`,
  `CREATE TABLE journals (
    namespace TEXT NOT NULL CHECK(namespace IN ('app','browser')),
    account_id TEXT NOT NULL CHECK(account_id GLOB '[1-9]*' AND account_id NOT GLOB '*[^0-9]*'),
    raw_json BLOB, PRIMARY KEY(namespace,account_id)
  ) STRICT`,
  `CREATE TABLE drafts (
    filename TEXT PRIMARY KEY NOT NULL, id TEXT NOT NULL UNIQUE,
    raw_json BLOB NOT NULL, CHECK(filename=id||'.json')
  ) STRICT`,
] as const;
