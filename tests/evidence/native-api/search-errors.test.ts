import { afterEach, describe, expect, test } from "bun:test";
import { readFailureScope } from "../../../src/engagement/browser";
import { createNativeApiReader } from "../../../src/engagement/native-api-read";
import { connection, harness, media, now } from "./read-fixture";

const writes: string[] = [], original = console.error;
afterEach(() => { console.error = original; writes.length = 0; });
const capture = () => { console.error = (line: unknown) => { writes.push(String(line)); }; };
const diagnostics = () => writes.map(line => JSON.parse(line) as Record<string, unknown>)
  .filter(row => row.event === "native_read_provider_rejected_diagnostic");
const providerError = (extra: Record<string, unknown> = {}) => ({ message: "Resolver failed for private text", severity: "ERROR",
  path: ["x_alias", 0, "node", "text_post_app_info", "other_field"], ...extra });
const searchData = (p: unknown) => ({ searchResults: connection([{ thread: { thread_items: [{ post: p }] } }]) });
function search(payload: unknown) {
  const p = media(), h = harness({ byPath: { [`/@actor/post/${p.code}`]: [p] }, payloads: { BarcelonaSearchResultsQuery: [payload] } });
  return { p, h, reader: createNativeApiReader(h.context) };
}

describe("search GraphQL errors", () => {
  test("errors with usable data keep the data and never stop the instance", async () => {
    capture();
    const f = search({ data: searchData(media()), errors: [providerError(), providerError({ severity: "WARNING" })], status: "ok" });
    expect(await f.reader.port.discover("hello", 1)).toMatchObject({ status: "ok", value: [{ id: f.p.fbid }] });
    expect(await f.reader.port.identity()).toEqual({ status: "ok", value: "owner" });
    expect(diagnostics()).toEqual([]);
  });

  test("one search result in an unknown shape is skipped instead of voiding the other results", async () => {
    const f = search({ data: { searchResults: connection([
      { thread: { thread_items: [{ post: { id: "unknown-shape" } }] } },
      { thread: { thread_items: [{ post: media() }] } },
    ]) }, status: "ok" });
    expect(await f.reader.port.discover("hello", 1)).toMatchObject({ status: "ok", value: [{ id: f.p.fbid }] });
  });

  test.each([[null], [{}], [{ searchResults: null }]])("errors without usable data (%j) make only this search unavailable", async data => {
    capture();
    const f = search({ data, errors: [providerError({ severity: "WARNING" })], status: "ok" });
    const result = await f.reader.port.discover("hello", 1);
    expect(result).toEqual({ status: "blocked", reason: "missing_data", detail: "native_read_search_unavailable" });
    expect(readFailureScope(result)).toBe("target");
    // Not latched: the next read of the same instance still runs.
    expect(await f.reader.port.identity()).toEqual({ status: "ok", value: "owner" });
    expect(diagnostics()).toEqual([{ event: "native_read_provider_rejected_diagnostic", mode: "search", scope: "target",
      category: "graphql_errors", errors: 1, dataPresent: false, severity: "warning", pathHead: "x_alias",
      pathFields: ["x_alias", "node", "text_post_app_info", "other_field"] }]);
    expect(writes.join(" ")).not.toContain("private text");
  });

  test.each([
    ["restriction wording", providerError({ message: "Account restricted: policy violation" })],
    ["rate wording", providerError({ message: "Please wait before trying again" })],
    ["critical severity", providerError({ severity: "CRITICAL" })],
    ["unknown key", providerError({ code: 1 })],
  ])("%s stays a global stop even with usable data", async (_name, error) => {
    capture();
    const f = search({ data: searchData(media()), errors: [error], status: "ok" });
    const result = await f.reader.port.discover("hello", 1);
    expect(result).toMatchObject({ status: "blocked", reason: "browser_error", detail: "native_read_provider_rejected" });
    expect(readFailureScope(result)).toBe("instance");
    expect(Bun.deepEquals(await f.reader.port.identity(), result, true)).toBe(true);
    expect(diagnostics()).toMatchObject([{ scope: "instance", category: "graphql_errors", errors: 1, dataPresent: true }]);
    expect(writes.join(" ")).not.toMatch(/private text|restricted|violation/);
  });

  test("a provider wait keeps its deadline and the diagnostic carries a lowercase critical token and a valid path head only", async () => {
    capture();
    const f = search({ data: null, errors: [{ code: 429, retry_after: 30 }] });
    expect(await f.reader.port.discover("hello", 1)).toMatchObject({ status: "blocked", reason: "rate_limit", retryAt: now + 30_000 });
    expect(f.h.waits).toEqual([now + 30_000]);
    writes.length = 0;
    const g = search({ data: searchData(media()), errors: [providerError({ severity: "CRITICAL", path: ["OpaqueAlias", 0] })] });
    await g.reader.port.discover("hello", 1);
    expect(diagnostics()).toMatchObject([{ severity: "critical", errors: 1, dataPresent: true }]);
    expect(diagnostics()[0]).not.toHaveProperty("pathHead");
  });
});
