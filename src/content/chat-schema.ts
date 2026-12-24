/** The subset of JSON Schema used by chat responses. Every object is closed and fully required. */
type Description = { readonly description?: string };
type StringOptions = Description & { readonly minLength?: number; readonly maxLength?: number };
type Shape = Description & (ObjectShape | ({ readonly type: "string"; readonly enum?: readonly string[] } & StringOptions) |
  { readonly type: "boolean" } |
  { readonly type: "array"; readonly items: Shape; readonly minItems?: number; readonly maxItems?: number } |
  { readonly anyOf: readonly Shape[] });
type ObjectShape = Description & { readonly type: "object"; readonly properties: Readonly<Record<string, Shape>>;
  readonly required: readonly string[]; readonly additionalProperties: false };
export type ChatSchema<S extends ObjectShape = ObjectShape> = { readonly name: string; readonly schema: S };
export type ChatValue<S extends Shape> = Shape extends S ? unknown
  : S extends { readonly properties: infer P extends ObjectShape["properties"] }
  ? { readonly [K in keyof P]: ChatValue<P[K]> }
  : S extends { readonly anyOf: readonly (infer U extends Shape)[] } ? ChatValue<U>
  : S extends { readonly items: infer I extends Shape } ? readonly ChatValue<I>[]
  : S extends { readonly enum: readonly (infer E extends string)[] } ? E
  : S extends { readonly type: "boolean" } ? boolean : string;

export const fields = <const P extends ObjectShape["properties"]>(properties: P) =>
  ({ type: "object", properties, required: Object.keys(properties), additionalProperties: false } as const);
export const string = { type: "string" } as const;
export const text = (options: StringOptions) => ({ ...options, type: "string" } as const);
export const boolean = { type: "boolean" } as const;
export const described = <S extends Shape>(shape: S, description: string) => ({ ...shape, description });
export const choice = <const T extends readonly string[]>(...values: T) => ({ type: "string", enum: values } as const);
export const array = <S extends Shape>(items: S, bounds?: { readonly minItems: number; readonly maxItems: number }) =>
  ({ type: "array", items, ...bounds } as const);
export const either = <const T extends readonly Shape[]>(...anyOf: T) => ({ anyOf } as const);
export const chatSchema = <S extends ObjectShape>(name: string, schema: S): ChatSchema<S> => ({ name, schema });

export function strictResponseFormat(schema: ChatSchema) {
  return { type: "json_schema", json_schema: { ...schema, strict: true } } as const;
}

export class InvalidChatOutput extends Error {
  /** `sample` is the start of the model's own reply text (never request data), kept for rejection diagnostics. */
  constructor(readonly reason: "invalid_json" | "schema_mismatch", readonly sample?: string) { super(`Invalid chat output: ${reason}`); }
}

function matches(shape: Shape, value: unknown): boolean {
  if ("anyOf" in shape) return shape.anyOf.some(option => matches(option, value));
  switch (shape.type) {
    // String length hints guide generation only; domain validators own length rejections and retries.
    case "string": return typeof value === "string" && (shape.enum === undefined || shape.enum.includes(value));
    case "boolean": return typeof value === "boolean";
    case "array": return Array.isArray(value) && value.length >= (shape.minItems ?? 0) &&
      value.length <= (shape.maxItems ?? Infinity) && value.every(item => matches(shape.items, item));
    case "object": {
      if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
      const record = value as Record<string, unknown>;
      return Object.keys(record).length === shape.required.length &&
        shape.required.every(key => Object.hasOwn(record, key) && matches(shape.properties[key]!, record[key]));
    }
  }
}

/** 2026-11-23 gemini-hydrogen sometimes ignores strict mode and wraps the object in one ```json fence; only that wrapper is removed. */
const FENCED_JSON = /^\s*```(?:json)?\s*([\s\S]*?)\s*```\s*$/u;
export function parseChatOutput<S extends ObjectShape>(schema: ChatSchema<S>, content: unknown): ChatValue<S> {
  if (typeof content !== "string") throw new InvalidChatOutput("schema_mismatch", `<${content === null ? "null" : typeof content}>`);
  const sample = content.slice(0, 200);
  let value: unknown;
  try { value = JSON.parse(FENCED_JSON.exec(content)?.[1] ?? content); }
  catch { throw new InvalidChatOutput("invalid_json", sample); }
  if (!matches(schema.schema, value)) throw new InvalidChatOutput("schema_mismatch", sample);
  return value as ChatValue<S>;
}
