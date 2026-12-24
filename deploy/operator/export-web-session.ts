import { open } from "node:fs/promises";
import { parseArgs } from "node:util";
import { exportChromeSession } from "../../src/integrations/chrome-session";
import { ThreadsSessionError } from "../../src/integrations/threads-session";

export { exportChromeSession };

if (import.meta.main) {
  try {
    const { values, positionals } = parseArgs({ args: Bun.argv.slice(2), allowPositionals: false, options: {
      profile: { type: "string" }, output: { type: "string" }, "web-id": { type: "string" }, username: { type: "string" },
    } });
    if (positionals.length || !values.profile || !values.output || !values["web-id"] || !values.username) {
      throw new ThreadsSessionError("format");
    }
    const session = exportChromeSession(values.profile, { webId: values["web-id"], username: values.username });
    const destination = await open(values.output, "wx", 0o600);
    try { await destination.writeFile(JSON.stringify(session)); await destination.sync(); } finally { await destination.close(); }
    console.log(JSON.stringify({ status: "session_exported", account: session.account, expiresAt: session.expiresAt }));
  } catch (error) {
    if (!(error instanceof Error)) throw error;
    console.log(JSON.stringify({ status: "refused", reason: error instanceof ThreadsSessionError ? error.reason : "file" }));
    process.exitCode = 1;
  }
}
