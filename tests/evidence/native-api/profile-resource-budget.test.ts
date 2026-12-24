import { expect, test } from "bun:test";
import { readNativeApiPage } from "../../../src/engagement/native-api-read-page";
import { account, harness, now, user } from "./read-fixture";

function setup(change?: "foreign-viewer" | "navigation" | "epoch" | "timeout" | "parsing") {
  const query = "BarcelonaProfilePageDirectQuery", pendingResource = Promise.withResolvers<void>();
  const requested: string[] = [];
  let registered = false;
  const artifact = {
    kind: "Request", params: { id: "123456789", name: query, operationKind: "query" },
    operation: { argumentDefinitions: ["userID", "showLinkedIGStats"].map(name => ({ name })) },
  };
  const h = harness({
    nativeModules: {
      get [`${query}.graphql`]() { return registered ? artifact : undefined; },
      get [`${query}.threads.graphql`]() { return registered ? artifact : undefined; },
      JSResourceForInteraction: (root: string) => ({ load() {
        requested.push(root); return pendingResource.promise;
      } }),
    },
    payloads: { [query]: [{ data: { user: user() } }] },
    readiness: {
      event: "timeline", initialReadyState: change === "timeout" || change === "parsing" ? "loading" : "complete",
      steps: change === "timeout" ? [
        { at: 29_000, event: "DOMContentLoaded" }, { at: 30_000, event: "checkpoint" }, { at: 37_000, event: "checkpoint" },
      ] : [
        ...(change === "parsing" ? [{ at: 5_000, event: "DOMContentLoaded" as const }] : []),
        { at: change === "parsing" ? 20_000 : 9_538, event: "checkpoint", arrive: true,
          ...(change === "epoch" ? { epoch: now + 1 } : {}) },
      ],
      ...(change === "foreign-viewer" ? { viewer: { id: "999", username: "foreign_owner" } } : {}),
      ...(change === "navigation" ? { path: "/activity" } : {}),
      get scripts() {
        registered = true; pendingResource.resolve(); return [];
      },
    },
  });
  return { h, query, requested, read: async () => {
    await h.context.navigate("/@actor");
    return h.context.page.evaluate(readNativeApiPage, {
      account, path: "/@actor", now, mode: "profile", target: { id: "200", username: "actor" },
    });
  } };
}

test("parsed profile resource settling after the old eight-second budget executes its exact query", async () => {
  const { h, query, requested, read } = setup();
  expect(await read()).toMatchObject({ status: "ok", value: { person: { id: "200", username: "actor" } } });
  expect(requested).toEqual(["BarcelonaProfilePage.react"]);
  expect(h.executions).toEqual([{
    name: query, variables: { userID: "200", showLinkedIGStats: false, nativeProvided: true },
  }]);
  expect(h.deadlines).toEqual([30_000, 15_000]);
  expect(h.lifecycle.filter(row => row.event === "settled")).toEqual([
    { event: "settled", at: 9_538, readyState: "complete" },
  ]);
  expect(h.pending).toEqual({ observers: 0, listeners: 0, timers: 0 });
});

test("parsing does not shorten the fixed profile resource budget", async () => {
  const { h, read } = setup("parsing");
  expect((await read()).status).toBe("ok");
  expect(h.deadlines).toEqual([30_000, 15_000]);
  expect(h.lifecycle.filter(row => row.event === "settled")).toEqual([
    { event: "settled", at: 20_000, readyState: "interactive" },
  ]);
  expect(h.pending).toEqual({ observers: 0, listeners: 0, timers: 0 });
});

test("an unresolved profile resource stops at thirty seconds even when parsing finishes just before its bound", async () => {
  const { h, requested, read } = setup("timeout");
  expect(await read()).toMatchObject({ status: "blocked", detail: "native_read_module_unavailable",
    scope: "target",
    moduleDiagnostic: { stage: "resource", outcome: "timeout", readyState: "interactive" } });
  expect(requested).toEqual(["BarcelonaProfilePage.react"]);
  expect(h.executions).toEqual([]);
  expect(h.deadlines).toEqual([30_000]);
  expect(h.lifecycle.filter(row => row.event === "settled")).toEqual([
    { event: "settled", at: 30_000, readyState: "interactive" },
  ]);
  expect(h.pending).toEqual({ observers: 0, listeners: 0, timers: 0 });
});

test.each(["foreign-viewer", "navigation", "epoch"] as const)(
  "extended profile resource wait still stops on %s after eight seconds", async change => {
    const { h, read } = setup(change);
    expect(await read()).toMatchObject({ status: "blocked",
      reason: change === "foreign-viewer" ? "identity_mismatch" : "missing_data",
      detail: change === "foreign-viewer" ? "native_read_viewer" : "native_read_navigation" });
    expect(h.executions).toEqual([]);
    expect(h.deadlines).toEqual([30_000]);
    expect(h.lifecycle.filter(row => row.event === "settled")).toEqual([
      { event: "settled", at: 9_538, readyState: "complete" },
    ]);
    expect(h.pending).toEqual({ observers: 0, listeners: 0, timers: 0 });
  });
