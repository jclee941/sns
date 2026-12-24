import { expect, test } from "bun:test";
import { readNativeApiPage } from "../../../src/engagement/native-api-read-page";
import { account, connection, harness, now } from "./read-fixture";

const queries = {
  followers: { name: "BarcelonaFriendshipsFollowersTabQuery", args: ["userID", "first", "after"] },
  search: { name: "BarcelonaSearchResultsQuery", args: ["query", "recent", "search_surface"] },
  activity: { name: "BarcelonaActivityFeedV2ListPaginationQuery", args: ["first", "after", "selected_filters"] },
} as const;
type Mode = keyof typeof queries;
type Scenario = "ready" | "stuck" | "foreign-viewer" | "navigation" | "epoch";
type Request = {
  readonly params: { readonly name: string; readonly providedVariables: {
    readonly nativeProvided: { readonly get: () => boolean };
  } };
};

function setup(mode: Mode, value: boolean, initialReadyState: "loading" | "complete", scenario: Scenario = "ready") {
  const spec = queries[mode];
  let configured = false;
  const provider = { value, get(): boolean {
    if (!configured) throw new Error("Minified invariant #11797; Params: private-provider");
    return this.value;
  } };
  const artifact = { kind: "Request", params: { id: "123456789", name: spec.name, operationKind: "query",
    providedVariables: { nativeProvided: provider } },
    fragment: { kind: "Fragment", name: spec.name, argumentDefinitions: [], selections: [] },
    operation: { kind: "Operation", name: spec.name, selections: [],
      argumentDefinitions: [...spec.args, "nativeProvided"].map(name => ({ kind: "LocalArgument", name, defaultValue: null })) } };
  const path = mode === "followers" ? "/@owner" : `/${mode}`;
  const payload = mode === "followers" ? { user: { id: account.webId, followers: connection([]) } } :
    mode === "search" ? { searchResults: connection([]) } : { notifications: connection([]) };
  const h = harness({ nativeModules: {
    [`${spec.name}.graphql`]: artifact,
    [`${spec.name}.threads.graphql`]: artifact,
  }, queryRuntime: { createOperationDescriptor(request: Request, variables: Record<string, unknown>) {
      return { name: request.params.name,
        variables: { ...variables, nativeProvided: request.params.providedVariables.nativeProvided.get() } };
    },
  }, payloads: { [spec.name]: [{ data: payload }] }, readiness: {
    event: "timeline", initialReadyState,
    steps: scenario === "stuck" ? [{ at: initialReadyState === "loading" ? 30_000 : 8_000, event: "checkpoint" }] : [
      { at: 654, event: "checkpoint" },
      { at: 1_129, event: "mutation", arrive: true, ...(scenario === "epoch" ? { epoch: now + 1 } : {}) },
    ],
    ...(scenario === "foreign-viewer" ? { viewer: { id: "999", username: "foreign_owner" } } : {}),
    ...(scenario === "navigation" ? { path: "/activity" } : {}),
    get scripts() {
      expect(h.executions).toEqual([]);
      configured = true;
      return [];
    },
  } });
  return { h, spec, read: async () => {
    await h.context.navigate(path);
    return h.context.page.evaluate(readNativeApiPage, { account, path, now, mode, query: "fixture" });
  } };
}

test.each([
  ["followers", true, "loading"], ["followers", false, "loading"],
  ["search", true, "loading"], ["search", false, "loading"],
  ["activity", true, "complete"], ["activity", false, "complete"],
] as const)("%s waits for native provided data and preserves its %s value from %s", async (mode, value, initial) => {
  const { h, spec, read } = setup(mode, value, initial);
  expect((await read()).status).toBe("ok");
  expect(h.executions.map(row => ({ name: row.name, provided: row.variables.nativeProvided }))).toEqual([
    { name: spec.name, provided: value },
  ]);
  expect(h.lifecycle.filter(row => row.event === "settled")).toEqual([
    { event: "settled", at: 1_129, readyState: initial },
  ]);
  expect(h.navigations).toHaveLength(1);
  expect(h.pending).toEqual({ observers: 0, listeners: 0, timers: 0 });
});

test.each([["loading", 30_000], ["complete", 8_000]] as const)(
  "unavailable native provided data remains bounded from %s", async (initial, deadline) => {
    const { h, read } = setup("followers", true, initial, "stuck");
    const result = await read();
    expect(result).toMatchObject({ status: "blocked", detail: "native_read_module_unavailable",
      moduleDiagnostic: { stage: "execution", outcome: "timeout", missingDependency: "provided_variables" } });
    if (result.status !== "blocked") throw new Error("Expected provided-data timeout");
    expect(result.moduleDiagnostic).toEqual({ stage: "execution", outcome: "timeout", readyState: initial,
      missingDependency: "provided_variables" });
    expect(JSON.stringify(result)).not.toContain("private");
    expect(h.executions).toEqual([]);
    expect(h.lifecycle.filter(row => row.event === "settled")).toEqual([
      { event: "settled", at: deadline, readyState: initial },
    ]);
    expect(h.pending).toEqual({ observers: 0, listeners: 0, timers: 0 });
  });

test.each(["foreign-viewer", "navigation", "epoch"] as const)(
  "provided-data arrival never authorizes a query after %s changes", async scenario => {
    const { h, read } = setup("followers", true, "loading", scenario);
    const result = await read();
    expect(result).toMatchObject({ status: "blocked",
      reason: scenario === "foreign-viewer" ? "identity_mismatch" : "missing_data",
      detail: scenario === "foreign-viewer" ? "native_read_viewer" : "native_read_navigation" });
    if (scenario === "epoch") expect(result).toMatchObject({ navigationDiagnostic: {
      stage: "read", expectedRoute: "profile", observedRoute: "profile", documentChanged: true,
    } });
    expect(h.executions).toEqual([]);
    expect(h.pending).toEqual({ observers: 0, listeners: 0, timers: 0 });
  });

test.each([
  ["request", "other-code"], ["descriptor", "other-code"],
  ["request", "lookalike"], ["descriptor", "lookalike"],
  ["request", "undefined"], ["descriptor", "undefined"],
] as const)("an unrelated %s preparation error %s is preserved without retry", async (stage, kind) => {
  let calls = 0;
  const failure = kind === "undefined" ? undefined :
    new Error(kind === "other-code" ? "Minified invariant #11798; private" : "private Minified invariant #11797;");
  const h = harness({ queryRuntime: {
    getRequest(request: unknown) {
      if (stage === "request" && ++calls === 1) throw failure;
      return request;
    },
    createOperationDescriptor(request: Request, variables: Record<string, unknown>) {
      if (stage === "descriptor" && ++calls === 1) throw failure;
      return { name: request.params.name, variables: { ...variables, nativeProvided: true } };
    },
  }, payloads: { BarcelonaSearchResultsQuery: [{ data: { searchResults: connection([]) } }] } });
  await h.context.navigate("/search");
  const result = await h.context.page.evaluate(readNativeApiPage, { account, path: "/search", now, mode: "search", query: "fixture" });
  expect(result).toMatchObject({ status: "blocked", detail: "native_read_query_execution",
    queryExecutionDiagnostic: { stage, contractMethodMissing: false } });
  expect(JSON.stringify(result)).not.toContain("private");
  expect(calls).toBe(1);
  expect(h.executions).toEqual([]);
});

test("preparation never invokes a custom exception message getter", async () => {
  let messageReads = 0;
  const failure = Object.defineProperty({}, "message", { get() { messageReads++; throw new Error("private"); } });
  const h = harness({ queryRuntime: { createOperationDescriptor() { throw failure; } } });
  await h.context.navigate("/search");
  const result = await h.context.page.evaluate(readNativeApiPage, { account, path: "/search", now, mode: "search", query: "fixture" });
  expect(result).toMatchObject({ status: "blocked", detail: "native_read_query_execution",
    queryExecutionDiagnostic: { stage: "descriptor", errorKind: "non_error" } });
  expect(messageReads).toBe(0);
  expect(h.executions).toEqual([]);
});
