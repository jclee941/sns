import { resolve } from "node:path";

export type OperationStage = "cli_setup" | "native_login" | "persona_refresh" | "native_construct" |
  "native_work" | "native_close" | "incoming_work" | "unknown";

const sourceRoot = resolve(import.meta.dir, "..");
const sourceFiles: ReadonlySet<string> = new Set([
  "engagement/reciprocity-cli.ts", "engagement/incoming-cli.ts", "engagement/native-api.ts",
  "engagement/persona-collect-cli.ts", "engagement/persona-evidence-collector.ts",
  "engagement/reciprocity-browser-run.ts", "engagement/incoming-comments.ts",
  "engagement/incoming-discovery.ts", "engagement/incoming-web-discovery.ts",
  "engagement/incoming-webhooks.ts", "engagement/threads-notices.ts", "engagement/ai-comment-hides.ts",
  "engagement/native-api-read.ts", "engagement/native-api-mutations.ts", "engagement/reciprocity-browser.ts", "engagement/reciprocity.ts", "engagement/reciprocity-journal.ts", "engagement/reciprocity-responses.ts", "engagement/inbound-recovery.ts", "engagement/comment-confirmation.ts", "engagement/acknowledgement-reconcile.ts", "engagement/follow-return-reconcile.ts", "content/writer.ts",
  "content/persona-generation-context.ts", "content/incoming-reply.ts", "config/env.ts", "config/file-lock.ts",
]);

/** Never serialize the exception itself, including its name, message or cause. */
export function operationErrorDiagnostic(error: unknown): {
  readonly errorKind: "type_error" | "range_error" | "syntax_error" | "error" | "non_error";
  readonly sourceFile?: string;
  readonly sourceLine?: number;
} {
  const errorKind = error instanceof TypeError ? "type_error" : error instanceof RangeError ? "range_error" :
    error instanceof SyntaxError ? "syntax_error" : error instanceof Error ? "error" : "non_error";
  // Ignore custom stack accessors and non-Errors. Only an exact source-root/file match can leave this boundary.
  const stack: unknown = error instanceof Error ? Object.getOwnPropertyDescriptor(error, "stack")?.value : undefined;
  if (typeof stack === "string") {
    for (const frame of stack.split("\n").slice(1)) {
      const match = /^ {4}at (\/[^\s()]+):([1-9]\d*):([1-9]\d*)$/.exec(frame) ??
        /^ {4}at [^()\r\n]+ \((\/[^\s()]+):([1-9]\d*):([1-9]\d*)\)$/.exec(frame);
      if (match === null) continue;
      const path = match[1], line = Number(match[2]), column = Number(match[3]);
      const prefix = path.startsWith(`${sourceRoot}/`) ? `${sourceRoot}/` : "/app/src/";
      const file = path.startsWith(prefix) ? path.slice(prefix.length) : "";
      if (sourceFiles.has(file) && Number.isSafeInteger(line) && Number.isSafeInteger(column)) {
        return { errorKind, sourceFile: `/app/src/${file}`, sourceLine: line };
      }
    }
  }
  return { errorKind };
}

/** Collector/provider text is untrusted even when it is called a reason. */
export function personaRefreshReason(value: unknown) {
  switch (value) {
    case "identity_mismatch": case "missing_data": case "invalid_input": case "browser_error": case "closed":
    case "rate_limit": case "provider_wait": case "provider_or_operator_hold": case "cancelled":
    case "collection_unavailable": case "binding": case "unsafe_path": case "invalid": case "corrupt":
    case "persona_disabled": return value;
    default: return "unknown";
  }
}
