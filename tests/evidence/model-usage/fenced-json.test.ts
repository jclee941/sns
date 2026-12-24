import { expect, test } from "bun:test";
import { boolean, chatSchema, fields, InvalidChatOutput, parseChatOutput, text } from "../../../src/content/chat-schema";

const RELEVANCE = chatSchema("relevance", fields({ relevant: boolean }));
const reason = (content: string) => { try { parseChatOutput(RELEVANCE, content); return "ok"; } catch (error) { return (error as InvalidChatOutput).reason; } };

test("one wrapping json fence (gemini-hydrogen ignoring strict mode) is unwrapped and still schema-checked", () => {
  expect(parseChatOutput(RELEVANCE, '```json\n{"relevant":true}\n```')).toEqual({ relevant: true });
  expect(parseChatOutput(RELEVANCE, '```\n{"relevant":false}\n```\n')).toEqual({ relevant: false });
  expect(reason('```json\n{"relevant":"yes"}\n```')).toBe("schema_mismatch");
});

test("a single-line fence is unwrapped too", () => {
  expect(parseChatOutput(RELEVANCE, '```json {"relevant":true}```')).toEqual({ relevant: true });
  expect(parseChatOutput(RELEVANCE, '```{"relevant":false}```')).toEqual({ relevant: false });
});

test("prose around a fence or a broken body stays invalid JSON", () => {
  expect(reason('결과:\n```json\n{"relevant":true}\n```')).toBe("invalid_json");
  expect(reason('```json\n{"relevant":\n```')).toBe("invalid_json");
  expect(reason("not JSON")).toBe("invalid_json");
});

test("string length hints leave the raw text for domain validation", () => {
  const schema = chatSchema("length_hint", fields({ line: text({ minLength: 2, maxLength: 3 }) }));
  for (const line of ["가", "가나다라"]) {
    expect(parseChatOutput(schema, JSON.stringify({ line }))).toEqual({ line });
  }
});
