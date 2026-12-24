import { createThreadsAccountRuntime } from "./threads-account-runtime";
import { createThreadsMcpRuntime } from "./threads-mcp-runtime";
import { runThreadsMcpStdio } from "./threads-mcp-stdio";
export { createThreadsMcpServer, MCP_INPUT_BYTES, MCP_OUTPUT_BYTES } from "./threads-mcp-server";

if (import.meta.main) {
  const runtime = createThreadsMcpRuntime(createThreadsAccountRuntime());
  try { await runThreadsMcpStdio(runtime); }
  catch { process.stderr.write("sns-threads stdio failed\n"); process.exitCode = 1; }
}
