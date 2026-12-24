import type { Readable, Writable } from "node:stream";
import type { ThreadsMcpRuntime } from "./threads-mcp-runtime";
import { createThreadsMcpServer, MCP_INPUT_BYTES, MCP_OUTPUT_BYTES } from "./threads-mcp-server";

/** Byte framing and process lifetime are separate from the JSON-RPC state machine. */
export async function runThreadsMcpStdio(
  runtime: ThreadsMcpRuntime, input: Readable = process.stdin, output: Writable = process.stdout, now = Date.now,
): Promise<void> {
  let writes = Promise.resolve();
  const server = createThreadsMcpServer(runtime, frame => {
    if (Buffer.byteLength(frame) > MCP_OUTPUT_BYTES) return Promise.reject(new Error("Output frame too large"));
    const next = writes.then(() => new Promise<void>((resolve, reject) => {
      output.write(frame, error => error ? reject(error) : resolve());
    }));
    writes = next;
    return next;
  }, now);
  let failure = false;
  const stop = () => { void server.close().catch(() => { failure = true; }); input.destroy(); };
  const outputError = () => { failure = true; stop(); };
  process.once("SIGTERM", stop);
  process.once("SIGINT", stop);
  output.on("error", outputError);
  let pending = Buffer.alloc(0);
  try {
    for await (const chunk of input) {
      if (server.closed) break;
      if (!(chunk instanceof Uint8Array)) throw new Error("Expected byte input");
      let start = 0;
      for (let index = 0; index < chunk.length; index++) {
        if (chunk[index] !== 10) continue;
        const part = chunk.subarray(start, index);
        if (pending.length + part.length > MCP_INPUT_BYTES) {
          await server.receive(new Uint8Array(MCP_INPUT_BYTES + 1)); break;
        }
        await server.receive(Buffer.concat([pending, part]));
        pending = Buffer.alloc(0); start = index + 1;
        if (server.closed) break;
      }
      if (server.closed) break;
      const tail = chunk.subarray(start);
      if (pending.length + tail.length > MCP_INPUT_BYTES) {
        await server.receive(new Uint8Array(MCP_INPUT_BYTES + 1)); break;
      }
      pending = Buffer.concat([pending, tail]);
    }
  } catch (error) {
    if (!server.closed) throw error;
  } finally {
    await server.close();
    try { await writes; } catch { failure = true; }
    process.removeListener("SIGTERM", stop);
    process.removeListener("SIGINT", stop);
    output.removeListener("error", outputError);
    input.destroy();
  }
  if (failure) throw new Error("Stdio closed with an error");
}
