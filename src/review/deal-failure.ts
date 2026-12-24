import { ReviewError } from "./review-types";

export interface DealFailureDiagnostic {
  readonly name: string;
  readonly message: string;
}

const names = new Set(["ReviewError", "Error", "TypeError", "RangeError", "SyntaxError", "ReferenceError",
  "AbortError", "TimeoutError", "NonError"]);
const codes = new Set(["EACCES", "EADDRINUSE", "ECONNREFUSED", "ECONNRESET", "EIO", "ENOENT", "ENOSPC", "ENOTDIR",
  "EPERM", "EROFS", "ETIMEDOUT", "ENOTFOUND", "EAI_AGAIN"]);
const messages = new Set([
  "Private review failure: invalid_candidate", "Private review failure: invalid_delivery", "Private review failure: invalid_selection",
  "card_backgrounds_invalid", "card_sans_font_path_required", "card_serif_font_path_required",
  "card_sans_font_missing", "card_serif_font_missing", "card_sans_font_invalid", "card_serif_font_invalid",
  "card_font_decode_failed", "card_dimensions", "card_layout_overflow", "asset hash mismatch", "asset conflict",
  "Operation timed out", "Operation aborted", "Non-Error value thrown", "Unrecognized error message omitted",
  ...codes,
]);

/** Only closed labels cross into durable state; external messages can contain unlabeled secrets. */
export function dealFailureDiagnostic(error: unknown): DealFailureDiagnostic {
  if (!(error instanceof Error)) return { name: "NonError", message: "Non-Error value thrown" };
  const name = error instanceof ReviewError ? "ReviewError" : names.has(error.name) ? error.name : "Error";
  const code = "code" in error ? error.code : undefined;
  const message = messages.has(error.message) ? error.message
    : error.message.startsWith("card_layout_overflow:") ? "card_layout_overflow"
    : typeof code === "string" && codes.has(code) ? code
    : name === "TimeoutError" ? "Operation timed out"
    : name === "AbortError" ? "Operation aborted" : "Unrecognized error message omitted";
  return { name, message };
}

export function validDealFailureDiagnostic(value: unknown): value is DealFailureDiagnostic {
  return typeof value === "object" && value !== null && Object.keys(value).length === 2 &&
    "name" in value && typeof value.name === "string" && names.has(value.name) &&
    "message" in value && typeof value.message === "string" && messages.has(value.message);
}
