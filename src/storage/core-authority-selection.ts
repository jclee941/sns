import { readCoreAuthorityMode } from "./core-storage";

/** Maps unexpected core storage and filesystem failures onto the caller's I/O error without hiding domain errors. */
export function runCoreStorage<T>(IoError: new (reason: "io") => Error, operation: () => T): T {
  try {
    return operation();
  } catch (error) {
    if (error instanceof IoError || !(error instanceof Error)) throw error;
    throw new IoError("io");
  }
}

/** Selects the active authority marker without opening SQLite twice; the immediate core read/write validates the DB. */
export function coreAuthoritySelectsSqlite(dataDir: string, IoError: new (reason: "io") => Error): boolean {
  return runCoreStorage(IoError, () => {
    const authority = readCoreAuthorityMode(dataDir);
    if (authority === null) return false;
    switch (authority.mode) {
      case "json": return false;
      case "sqlite": return true;
      case "maintenance": throw new IoError("io");
      default: {
        const unreachable: never = authority;
        throw new IoError("io");
      }
    }
  });
}
