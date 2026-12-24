import { expect, onTestFinished, spyOn, test } from "bun:test";
import { resolve } from "node:path";
import { operationErrorDiagnostic, personaRefreshReason } from "../../../src/engagement/operation-diagnostic";
import { refreshPersonaGenerationEvidence } from "../../../src/engagement/incoming-cli";
import { createNativeApiReader } from "../../../src/engagement/native-api-read";
import { readFailureScope } from "../../../src/engagement/browser";
import { account, connection, harness, media, user, type ReadHarnessOptions } from "./read-fixture";

test.each([
  ["artifact timeout", "artifact", "timeout", undefined],
  ["artifact unavailable", "artifact", "unavailable", undefined],
  ["artifact contract", "artifact", "contract", undefined],
  ["resource rejected", "resource", "rejected", undefined],
  ["resource throws", "resource", "rejected", undefined],
  ["resource contract", "resource", "contract", undefined],
  ["resource timeout", "resource", "timeout", undefined],
  ["request method", "execution", "timeout", "getRequest"],
  ["descriptor method", "execution", "timeout", "createOperationDescriptor"],
  ["execute method", "execution", "timeout", "execute"],
] as const)("native module diagnostics identify %s without leaking provider payloads", async (label, stage, outcome, missingMethod) => {
  const diagnostics: unknown[] = [];
  const log = spyOn(console, "error").mockImplementation(value => { diagnostics.push(JSON.parse(String(value))); });
  onTestFinished(() => log.mockRestore());
  let resources = 0;
  const nativeModules: Record<string, unknown> = {};
  if (label === "artifact contract") nativeModules["BarcelonaSearchResultsQuery.graphql"] = { privateToken: "private-token" };
  if (stage === "resource" || label === "artifact unavailable") nativeModules.JSResourceForInteraction = () => {
    resources++;
    if (label === "resource throws") throw new Error("private-message https://private.invalid");
    if (outcome === "contract") return { privateToken: "private-token" };
    return { load() {
      if (outcome === "rejected") return Promise.reject({ privateToken: "private-token" });
      if (label === "resource timeout") return new Promise<never>(() => {});
      return Promise.resolve();
    } };
  };
  const h = harness({ nativeModules, ...(missingMethod ? { missingExecutionMethod: missingMethod } : {}),
    ...(stage === "execution" ? {} : { missing: ["BarcelonaSearchResultsQuery"] }),
    readiness: { event: "timeline", scripts: [], steps: [{ at: 30_000, event: "checkpoint" }] } });
  const reader = createNativeApiReader(h.context), found = await reader.port.discover("private-query", 1);
  const detail = stage === "artifact" && outcome !== "timeout" ? "native_read_query_contract" : "native_read_module_unavailable";
  expect(found).toEqual({ status: "blocked", reason: "missing_data", detail });
  if (found.status !== "blocked") throw new Error("Expected native module failure");
  expect(diagnostics).toEqual([{
    event: "native_read_module_diagnostic", mode: "search", stage, outcome, readyState: "loading",
    ...(missingMethod ? { missingMethod } : {}),
  }, { event: "native_read_boundary_blocked", boundary: "discovery", mode: "search", reason: "missing_data", detail }]);
  expect(JSON.stringify(diagnostics)).not.toMatch(/private|https:|token=/);
  expect(h.lifecycle.filter(event => event.event === "settled")).toEqual([{
    event: "settled", at: outcome === "timeout" ? 30_000 : 0, readyState: "loading",
  }]);
  expect(await reader.port.identity()).toEqual(found);
  expect(h.executions).toEqual([]);
  expect(h.navigations).toEqual(["/search"]);
  expect(resources).toBe(stage === "resource" || label === "artifact unavailable" ? 1 : 0);
  expect(h.pending).toEqual({ observers: 0, listeners: 0, timers: 0 });
});

test.each([
  { stage: "execution", outcome: "timeout", readyState: "complete", missingMethod: "private-method" },
  { stage: "execution", outcome: "timeout", readyState: "complete", missingDependency: "provided_variables" },
  { stage: "execution", outcome: "timeout", readyState: "complete", missingDependency: "private-dependency" },
  { stage: "private-stage", outcome: "timeout", readyState: "complete" },
  { stage: "artifact", outcome: "private-outcome", readyState: "complete" },
  { stage: "artifact", outcome: "timeout", readyState: "private-state" },
])("module diagnostic metadata is stripped and allowlisted at the host boundary %#", async metadata => {
  const diagnostics: unknown[] = [];
  const log = spyOn(console, "error").mockImplementation(value => { diagnostics.push(JSON.parse(String(value))); });
  onTestFinished(() => log.mockRestore());
  const h = harness({ missing: ["RelayRuntime"], readiness: { event: "timeout", initialReadyState: "complete", scripts: [] } });
  const evaluate = h.context.page.evaluate;
  const reader = createNativeApiReader({ ...h.context, page: { ...h.context.page, evaluate: async (fn, input) => {
    const result = await evaluate(fn, input);
    if (result && typeof result === "object") Object.assign(result, { moduleDiagnostic: { ...metadata, privateToken: "private-token" } });
    return result;
  } } });
  expect(await reader.port.discover("private-query", 1)).toEqual({
    status: "blocked", reason: "missing_data", detail: "native_read_module_unavailable",
  });
  expect(diagnostics).toEqual([
    ...(metadata.stage === "execution" ? [{ event: "native_read_module_diagnostic", mode: "search",
      stage: "execution", outcome: "timeout", readyState: "complete",
      ...("missingDependency" in metadata && metadata.missingDependency === "provided_variables"
        ? { missingDependency: "provided_variables" } : {}) }] : []),
    { event: "native_read_boundary_blocked", boundary: "discovery", mode: "search",
      reason: "missing_data", detail: "native_read_module_unavailable" },
  ]);
});

test.each(["execute", "subscribe"] as const)(
  "native query execution diagnostics retain only the failing %s phase", async stage => {
    const diagnostics: unknown[] = [];
    const log = spyOn(console, "error").mockImplementation(value => { diagnostics.push(JSON.parse(String(value))); });
    onTestFinished(() => log.mockRestore());
    let executions = 0;
    const h = harness({ nativeModules: { BarcelonaRelayEnvironment: { execute: () => {
      executions++;
      if (stage === "execute") throw Object.assign(new Error("private-message"), { privateToken: "private-token" });
      return { privateToken: "private-token" };
    } } } });
    const reader = createNativeApiReader(h.context);
    const found = await reader.port.discover("private-query", 1);
    expect(found).toEqual({ status: "blocked", reason: "missing_data", detail: "native_read_query_execution" });
    if (found.status !== "blocked") throw new TypeError("Expected native query execution failure");
    expect(diagnostics).toEqual([{
      event: "native_read_query_execution_diagnostic", mode: "search", stage,
      errorKind: stage === "subscribe" ? "type_error" : "non_error",
      contractMethodMissing: stage === "subscribe",
    }, {
      event: "native_read_boundary_blocked", boundary: "discovery", mode: "search",
      reason: "missing_data", detail: "native_read_query_execution",
    }]);
    expect(JSON.stringify(diagnostics)).not.toMatch(/private|https:|token=/);
    expect(await reader.port.followers(1)).toEqual(found);
    expect(executions).toBe(1);
    expect(h.navigations).toEqual(["/search"]);
    expect(h.context.uncertain.size).toBe(0);
  });

test.each([
  [new TypeError("private-token"), "type_error"],
  [new RangeError("private-token"), "range_error"],
  [new SyntaxError("private-token"), "syntax_error"],
  [Object.assign(new Error("private-token", { cause: new Error("private-cause") }), { name: "private-name" }), "error"],
  [{ name: "TypeError", message: "private-token", stack: "private-stack" }, "non_error"],
  ["private-token", "non_error"], [null, "non_error"], [undefined, "non_error"],
] as const)("builtin error classification ignores arbitrary names and values %#", (error, errorKind) => {
  expect(operationErrorDiagnostic(error)).toEqual({ errorKind });
});

test("an actual refresh exception releases only its known application source location", async () => {
  const log = spyOn(console, "error").mockImplementation(() => {});
  onTestFinished(() => log.mockRestore());
  let failure: unknown;
  try {
    await refreshPersonaGenerationEvidence(async () => ({
      status: "partial", reason: "missing_data", revision: 0, pages: 0, accepted: 0, gaps: ["private-gap"],
    }));
  } catch (error) { failure = error; }
  const diagnostic = operationErrorDiagnostic(failure);
  expect(diagnostic).toMatchObject({ errorKind: "error", sourceFile: "/app/src/engagement/incoming-cli.ts" });
  expect(Number.isSafeInteger(diagnostic.sourceLine) && Number(diagnostic.sourceLine) > 0).toBe(true);
  expect(Object.keys(diagnostic).sort()).toEqual(["errorKind", "sourceFile", "sourceLine"]);
});

const source = resolve(import.meta.dir, "../../../src/engagement/incoming-cli.ts");
test.each([
  undefined,
  "private-message /app/src/engagement/incoming-cli.ts:10:2",
  "Error: private-token\n    at /foreign/src/engagement/incoming-cli.ts:10:2",
  "Error: private-token\n    at https://private.invalid/app/src/engagement/incoming-cli.ts:10:2",
  "Error: private-token\n    at file:///app/src/engagement/incoming-cli.ts:10:2",
  "Error: private-token\n    at /app/src/engagement/private-token.ts:10:2",
  "Error: private-token\n    at /app/src/engagement/incoming-cli.ts:0:2",
  "Error: private-token\n    at /app/src/engagement/incoming-cli.ts:10:0",
  "Error: private-token\n    at /app/src/engagement/incoming-cli.ts:9007199254740992:2",
  "Error: private-token\n    at /app/src/engagement/incoming-cli.ts:10:9007199254740992",
  "Error: private-token\n    at /app/src/engagement/../engagement/incoming-cli.ts:10:2",
  "Error: private-token\n    at private (/app/src/engagement/incoming-cli.ts:10:2) (/app/src/engagement/native-api.ts:20:3)",
  "Error: private-token\n    at /app/src/engagement/incoming-cli.ts:10:2?token=private-token",
  `Error: private-token\n    at ${source}:10:2)`,
  `Error: private-token\n    at private (${source}:10:2`,
])("missing, foreign, unsupported or ambiguous frames never leave the diagnostic boundary %#", stack => {
  const error = new Error("private-message");
  error.stack = stack;
  expect(operationErrorDiagnostic(error)).toEqual({ errorKind: "error" });
});

test.each([source, "/app/src/engagement/incoming-cli.ts"])(
  "a validated source frame normalizes the source root without its function text %#", path => {
    const error = new Error("private-token");
    error.name = "private-name";
    error.stack = `Error: private-token\n    at private_function (${path}:17:2)\n    at /private/secret.ts:1:1`;
    expect(operationErrorDiagnostic(error)).toEqual({
      errorKind: "error", sourceFile: "/app/src/engagement/incoming-cli.ts", sourceLine: 17,
    });
  },
);

test("stack accessors cannot run or change the diagnostic classification", () => {
  const error = new Error("private-token");
  Object.defineProperty(error, "stack", { get() { throw new Error("must not run"); } });
  expect(operationErrorDiagnostic(error)).toEqual({ errorKind: "error" });
});

test.each(["recent_own_posts", "discovery"] as const)(
  "native %s provider failure identifies only the owning boundary and read mode", async boundary => {
    const diagnostics: unknown[] = [];
    const log = spyOn(console, "error").mockImplementation(value => { diagnostics.push(JSON.parse(String(value))); });
    onTestFinished(() => log.mockRestore());
    const query = boundary === "recent_own_posts" ? "BarcelonaProfileThreadsTabDirectQuery" : "BarcelonaSearchResultsQuery";
    const h = harness({ byPath: { "/@owner": [user("100", "owner")] }, payloads: {
      [query]: [{ throw: new Error("private-token https://private.invalid/provider-response") }],
    } });
    const reader = createNativeApiReader(h.context);
    const result = boundary === "recent_own_posts" ? await reader.port.recentOwnPosts() : await reader.port.discover("hello", 1);
    expect(result).toMatchObject({ status: "blocked", reason: "browser_error", detail: "native_read_provider_rejected" });
    expect(diagnostics).toEqual([{ event: "native_read_provider_rejected_diagnostic",
      mode: boundary === "recent_own_posts" ? "posts" : "search", scope: "instance", category: "transport_error" },
    { event: "native_read_boundary_blocked", boundary,
      mode: boundary === "recent_own_posts" ? "posts" : "search",
      reason: "browser_error", detail: "native_read_provider_rejected" }]);
    expect(JSON.stringify(diagnostics)).not.toMatch(/private|https:|token=/);
    expect(h.executions).toHaveLength(1);
    expect(h.context.uncertain.size).toBe(0);
  });

test.each([
  "identity_mismatch", "missing_data", "invalid_input", "browser_error", "closed", "rate_limit",
  "provider_wait", "provider_or_operator_hold", "cancelled", "collection_unavailable", "binding",
  "unsafe_path", "invalid", "corrupt", "persona_disabled",
])("known collector reason %s survives the secret boundary", reason => {
  expect(personaRefreshReason(reason)).toBe(reason);
});
test.each(["private-token", "budget", "", null, undefined, { reason: "binding" }, 1])(
  "unrecognized collector reason becomes unknown %#", reason => {
    expect(personaRefreshReason(reason)).toBe("unknown");
  },
);

test.each([
  { initialReadyState: "complete", readyState: "complete", event: "timeout", elapsed: 8_000 },
  { initialReadyState: "loading", readyState: "loading", event: "timeout", elapsed: 30_000 },
  { initialReadyState: "loading", readyState: "interactive", event: "timeline", elapsed: 37_000 },
] satisfies readonly { initialReadyState: "loading" | "complete"; readyState: string;
  event: NonNullable<ReadHarnessOptions["readiness"]>["event"]; elapsed: number }[])(
  "discovery viewer failure logs truthful $elapsed ms timing and final flags while retaining its instance stop",
  async ({ initialReadyState, readyState, event, elapsed }) => {
  const diagnostics: unknown[] = [];
  const log = spyOn(console, "error").mockImplementation(value => { diagnostics.push(JSON.parse(String(value))); });
  onTestFinished(() => log.mockRestore());
  const p = media(), path = `/@actor/post/${p.code}`;
  p.caption = { text: "private-content" };
  const h = harness({
    get viewer() { return h.navigations.at(-1) === path ? { id: "private-id", username: "private-username" } :
      { id: account.webId, username: account.username }; },
    readiness: { event, initialReadyState, scripts: [], steps: [
      { at: 29_000, event: "readystatechange" }, { at: 37_000, event: "checkpoint" },
    ] },
    payloads: { BarcelonaSearchResultsQuery: [{ data: {
      searchResults: connection([p, media("65")].map(post => ({ thread: { thread_items: [{ post }] } }))),
    } }] },
  });
  const reader = createNativeApiReader(h.context), found = await reader.port.discover("private-query", 2);
  expect(found).toEqual({ status: "blocked", reason: "missing_data", detail: "native_read_viewer_unavailable" });
  if (found.status !== "blocked") throw new Error("Expected instance stop");
  expect(readFailureScope(found)).toBe("instance");
  expect(diagnostics).toEqual([{
    event: "native_read_boundary_blocked", boundary: "discovery", mode: "post",
    reason: "missing_data", detail: "native_read_viewer_unavailable", path,
    viewerDiagnostic: {
      readyState, waitEntered: true, waitElapsedMs: elapsed,
      loaderPresent: true, modulePresent: true, viewerRecord: true,
      idWellformed: false, usernameWellformed: false, idMatches: false, usernameMatches: false,
      routeMatches: true, sameDocument: true,
    },
  }]);
  expect(JSON.stringify(diagnostics)).not.toMatch(/private|https:|query|token=/);
  expect(await reader.port.discover("later-private-query", 1)).toEqual(found);
  expect(await reader.port.identity()).toEqual(found);
  expect(diagnostics).toHaveLength(1);
  // The first viewer miss re-navigates once before the stop latches.
  expect(h.navigations).toEqual(["/search", path, path]);
  expect(h.executions).toHaveLength(1);
  expect(h.context.uncertain.size).toBe(0);
  expect(h.pending).toEqual({ observers: 0, listeners: 0, timers: 0 });
});

test("discovery strips private diagnostic fields and validates each logged flag at the host boundary", async () => {
  const diagnostics: unknown[] = [];
  const log = spyOn(console, "error").mockImplementation(value => { diagnostics.push(JSON.parse(String(value))); });
  onTestFinished(() => log.mockRestore());
  const p = media(), path = `/@actor/post/${p.code}`;
  const h = harness({
    get viewer() { return h.navigations.at(-1) === path ? {} : { id: account.webId, username: account.username }; },
    readiness: { event: "timeout", initialReadyState: "complete", scripts: [] },
    payloads: { BarcelonaSearchResultsQuery: [{ data: {
      searchResults: connection([{ thread: { thread_items: [{ post: p }] } }]),
    } }] } });
  const evaluate = h.context.page.evaluate;
  const reader = createNativeApiReader({ ...h.context, page: { ...h.context.page,
    evaluate: async (fn, input) => {
      const result = await evaluate(fn, input);
      if (result && typeof result === "object" && input && typeof input === "object" && Reflect.get(input, "mode") === "post") {
        return Object.assign(result, { viewerDiagnostic: {
            readyState: "private-state", waitEntered: true, waitElapsedMs: Infinity,
            loaderPresent: "private-loader", modulePresent: true, viewerRecord: true,
            idWellformed: false, usernameWellformed: false, idMatches: false, usernameMatches: false,
            routeMatches: true, sameDocument: true, privateToken: "private-token", id: "private-id",
          } });
      }
      return result;
    },
  } });
  const result = await reader.port.discover("private-query", 1);
  expect(result).toEqual({ status: "blocked", reason: "missing_data", detail: "native_read_viewer_unavailable" });
  expect(diagnostics).toEqual([{
    event: "native_read_boundary_blocked", boundary: "discovery", mode: "post",
    reason: "missing_data", detail: "native_read_viewer_unavailable", path,
    viewerDiagnostic: { waitEntered: true, modulePresent: true, viewerRecord: true,
      idWellformed: false, usernameWellformed: false, idMatches: false, usernameMatches: false,
      routeMatches: true, sameDocument: true },
  }]);
});
