import { open } from "node:fs/promises";
import { parseEnv } from "../../src/config/env";
import { parseReporterConfig } from "../../src/reporting/activity-report";

class CopyError extends Error {
  constructor(readonly reason: "arguments" | "source" | "destination") { super(`Private SNS copy refused: ${reason}`); }
}

if (import.meta.main) {
  try {
    const kind = Bun.argv[2];
    if (Bun.argv.length !== 3 || kind !== "activity-config" && kind !== "activity-telegram") throw new CopyError("arguments");
    const text = await Bun.stdin.text();
    if (!text || text.length > 65_536) throw new CopyError("source");
    if (kind === "activity-config") parseReporterConfig(JSON.parse(text));
    else {
      const file = parseEnv(text);
      if (!/^\d+:[A-Za-z0-9_-]+$/.test(file["SNS_TELEGRAM_BOT_TOKEN"] ?? "") ||
        !/^@?[A-Za-z0-9_]{5,32}$/.test(file["SNS_TELEGRAM_BOT_USERNAME"] ?? "")) throw new CopyError("source");
    }
    const path = kind === "activity-config" ? "/out/activity-report.json" : "/out/activity-telegram";
    const file = await open(path, "wx", 0o600);
    try { await file.writeFile(text); await file.sync(); } finally { await file.close(); }
    console.log(JSON.stringify({ status: "private_copy_created", kind, bytes: Buffer.byteLength(text) }));
  } catch (error) {
    if (!(error instanceof Error)) throw error;
    console.log(JSON.stringify({ status: "refused", reason: error instanceof CopyError ? error.reason : "copy" }));
    process.exitCode = 1;
  }
}
