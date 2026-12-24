import { expect, test } from "bun:test";
import { readNativeApiPage } from "../../../src/engagement/native-api-read-page";
import { account, connection, harness, media, now, user } from "./read-fixture";

const resources = {
  search: { root: "BarcelonaSearchResultsColumn.react", query: "BarcelonaSearchResultsQuery",
    args: ["query", "recent", "search_surface"] },
  menu: { root: "BarcelonaRepostMenuPopover.react", query: "BarcelonaRepostMenuPopoverQuery", args: ["mediaID"] },
  followers: { root: "BarcelonaFriendshipsDialog.react", query: "BarcelonaFriendshipsFollowersTabQuery",
    args: ["userID", "first", "after"] },
  profile: { root: "BarcelonaProfilePage.react", query: "BarcelonaProfilePageDirectQuery",
    args: ["userID", "showLinkedIGStats"] },
} as const;
type Mode = keyof typeof resources;
type Scenario = "during-transfer" | "after-parsing" | "artifact-only" |
  "document-bound" | "data-bound" | "silent-before-deadline" | "silent-after-deadline" |
  "foreign-viewer" | "navigation" | "epoch" | "rejected";

function setup(mode: Mode, scenario: Scenario) {
  const spec = resources[mode], root = media(), pendingLoad = Promise.withResolvers<void>(), requested: string[] = [];
  const silentAt = scenario === "silent-before-deadline" ? 1_129 : scenario === "silent-after-deadline" ? 8_001 : undefined;
  let registered = false;
  const artifact = { kind: "Request", params: { id: "123456789", name: spec.query, operationKind: "query" },
    operation: { argumentDefinitions: spec.args.map(name => ({ name })) } };
  const nativeModules = {
    get [`${spec.query}.graphql`]() { return registered ? artifact : undefined; },
    get [`${spec.query}.threads.graphql`]() { return registered ? artifact : undefined; },
    JSResourceForInteraction: (name: string) => ({ load() {
      requested.push(name);
      if (scenario === "artifact-only") registered = true;
      return pendingLoad.promise;
    } }),
  };
  const path = mode === "search" ? "/search" : mode === "menu" ? `/@actor/post/${root.code}` :
    mode === "profile" ? "/@actor" : "/@owner";
  const scripts = mode === "menu" ? [root] : [];
  const payload = mode === "search" ? { searchResults: connection([]) } :
    mode === "menu" ? { media: root } : mode === "profile" ? { user: user() } :
      { user: { id: account.webId, followers: connection([]) } };
  const h = harness({ scripts, nativeModules, payloads: { [spec.query]: [{ data: payload }] }, readiness: {
    event: "timeline", initialReadyState: scenario === "data-bound" || silentAt !== undefined ? "complete" : "loading",
    steps: silentAt !== undefined ? [
      { at: silentAt, event: "checkpoint", arrive: true }, { at: 8_002, event: "checkpoint" },
    ] : scenario === "document-bound" ? [{ at: 30_000, event: "checkpoint" }] :
      scenario === "data-bound" || scenario === "artifact-only" ? [{ at: 8_000, event: "checkpoint" }] : [
        ...(scenario === "after-parsing" ? [{ at: 9_000, event: "DOMContentLoaded" as const }] : []),
        { at: 9_538, event: "mutation", arrive: true, ...(scenario === "epoch" ? { epoch: now + 1 } : {}) },
      ],
    ...(scenario === "foreign-viewer" ? { viewer: { id: "999", username: "foreign_owner" } } : {}),
    ...(scenario === "navigation" ? { path: "/activity" } : {}),
    get scripts() {
      if (scenario === "rejected") pendingLoad.reject(new Error("private-resource-error"));
      else if (silentAt !== undefined) registered = true;
      else { registered = true; pendingLoad.resolve(); }
      return scripts;
    },
  } });
  return { h, requested, spec, read: async () => {
    await h.context.navigate(path);
    return h.context.page.evaluate(readNativeApiPage, { account, path, now, mode, query: "fixture",
      ...(mode === "profile" ? { target: { id: "200", username: "actor" } } : {}) });
  } };
}

test.each([
  ["search", "during-transfer"], ["search", "after-parsing"],
  ["menu", "during-transfer"], ["menu", "after-parsing"],
  ["followers", "during-transfer"], ["followers", "after-parsing"],
  ["profile", "during-transfer"], ["profile", "after-parsing"],
] as const)("%s resource arriving after eight seconds remains readable %s", async (mode, scenario) => {
  const { h, requested, spec, read } = setup(mode, scenario);
  const result = await read();
  expect(result.status).toBe("ok");
  expect(h.executions.map(row => row.name)).toEqual([spec.query]);
  expect(requested).toEqual([spec.root]);
  expect(h.navigations).toHaveLength(1);
  expect(h.lifecycle.filter(row => row.event === "settled")).toEqual([
    { event: "settled", at: 9_538, readyState: scenario === "after-parsing" ? "interactive" : "loading" },
  ]);
  expect(h.pending).toEqual({ observers: 0, listeners: 0, timers: 0 });
});

test("an available exact query does not wait for an unrelated pending resource bundle", async () => {
  const { h, requested, spec, read } = setup("search", "artifact-only");
  expect((await read()).status).toBe("ok");
  expect(h.executions.map(row => row.name)).toEqual([spec.query]);
  expect(requested).toEqual([spec.root]);
  expect(h.lifecycle.filter(row => row.event === "settled")).toEqual([
    { event: "settled", at: 0, readyState: "loading" },
  ]);
  expect(h.pending).toEqual({ observers: 0, listeners: 0, timers: 0 });
});

test("a silently registered search artifact is read at the unchanged deadline while its resource stays pending", async () => {
  const { h, requested, spec, read } = setup("search", "silent-before-deadline");
  expect((await read()).status).toBe("ok");
  expect(h.executions.map(row => row.name)).toEqual([spec.query]);
  expect(requested).toEqual([spec.root]);
  expect(h.navigations).toHaveLength(1);
  expect(h.deadlines).toEqual([8_000, 15_000]);
  expect(h.lifecycle).toEqual([
    { event: "checkpoint", at: 1_129, readyState: "complete" },
    { event: "timer", at: 8_000, readyState: "complete" },
    { event: "settled", at: 8_000, readyState: "complete" },
    { event: "checkpoint", at: 8_002, readyState: "complete" },
  ]);
  expect(h.pending).toEqual({ observers: 0, listeners: 0, timers: 0 });
});

test("search registration after the deadline retains a resource timeout without executing a query", async () => {
  const { h, requested, spec, read } = setup("search", "silent-after-deadline");
  expect(await read()).toMatchObject({ status: "blocked", detail: "native_read_module_unavailable",
    moduleDiagnostic: { stage: "resource", outcome: "timeout", readyState: "complete" } });
  expect(h.executions).toEqual([]);
  expect(requested).toEqual([spec.root]);
  expect(h.navigations).toHaveLength(1);
  expect(h.deadlines).toEqual([8_000]);
  expect(h.lifecycle).toEqual([
    { event: "timer", at: 8_000, readyState: "complete" },
    { event: "settled", at: 8_000, readyState: "complete" },
    { event: "checkpoint", at: 8_001, readyState: "complete" },
    { event: "checkpoint", at: 8_002, readyState: "complete" },
  ]);
  expect(h.pending).toEqual({ observers: 0, listeners: 0, timers: 0 });
});

test.each([["document-bound", 30_000], ["data-bound", 8_000]] as const)(
  "a missing resource still stops at its %s", async (scenario, deadline) => {
    const { h, read } = setup("search", scenario);
    expect(await read()).toMatchObject({ status: "blocked", detail: "native_read_module_unavailable",
      moduleDiagnostic: { stage: "resource", outcome: "timeout" } });
    expect(h.executions).toEqual([]);
    expect(h.lifecycle.filter(row => row.event === "settled")).toEqual([
      { event: "settled", at: deadline, readyState: scenario === "data-bound" ? "complete" : "loading" },
    ]);
    expect(h.pending).toEqual({ observers: 0, listeners: 0, timers: 0 });
  });

test.each((["search", "profile"] as const).flatMap(mode =>
  (["foreign-viewer", "navigation", "epoch"] as const).map(scenario => ({ mode, scenario }))))(
  "$mode resource completion never authorizes a query after $scenario changes", async ({ mode, scenario }) => {
    const { h, read } = setup(mode, scenario);
    expect(await read()).toMatchObject({ status: "blocked",
      reason: scenario === "foreign-viewer" ? "identity_mismatch" : "missing_data",
      detail: scenario === "foreign-viewer" ? "native_read_viewer" : "native_read_navigation" });
    expect(h.executions).toEqual([]);
    expect(h.pending).toEqual({ observers: 0, listeners: 0, timers: 0 });
  });

test("a rejected resource stops its read and releases readiness observers", async () => {
  const { h, read } = setup("search", "rejected");
  expect(await read()).toMatchObject({ status: "blocked", detail: "native_read_module_unavailable",
    moduleDiagnostic: { stage: "resource", outcome: "rejected" } });
  expect(h.executions).toEqual([]);
  expect(h.lifecycle.filter(row => row.event === "settled")).toEqual([
    { event: "settled", at: 9_538, readyState: "loading" },
  ]);
  expect(h.pending).toEqual({ observers: 0, listeners: 0, timers: 0 });
});
