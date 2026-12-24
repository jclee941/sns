import { expect } from "bun:test";
import { object } from "../../../src/engagement/api";

/** Check the actual wire shape, including objects in arrays and union branches. */
export function expectStrictChat(request: unknown, name: string, properties?: Readonly<Record<string, unknown>>) {
  expect(request).toMatchObject({ response_format: { type: "json_schema", json_schema: { name, strict: true } } });
  function check(schema: unknown): void {
    if (!object(schema)) throw new TypeError("Invalid schema node");
    if (schema.type === "object") {
      if (!object(schema.properties) || !Array.isArray(schema.required)) throw new TypeError("Invalid object schema");
      expect(schema.additionalProperties).toBe(false);
      expect([...schema.required].sort()).toEqual(Object.keys(schema.properties).sort());
      for (const property of Object.values(schema.properties)) {
        expect(property).toMatchObject({ description: expect.stringMatching(/[가-힣]/u) });
        check(property);
      }
    }
    if (schema.items !== undefined) check(schema.items);
    if (Array.isArray(schema.anyOf)) schema.anyOf.forEach(check);
  }
  const format = object(request) ? request.response_format : null;
  const envelope = object(format) ? format.json_schema : null;
  const schema = object(envelope) ? envelope.schema : null;
  expect(schema).toMatchObject({ type: "object", ...(properties === undefined ? {} : { properties }) });
  check(schema);
}
