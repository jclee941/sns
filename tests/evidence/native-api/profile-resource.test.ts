import { expect, test } from "bun:test";
import { createNativeApiReader } from "../../../src/engagement/native-api-read";
import { harness, user } from "./read-fixture";

const operationName = "BarcelonaProfilePageDirectQuery";

test.each(["graphql", "threads.graphql"] as const)(
  "profile loads its absent %s artifact through its native component resource", async suffix => {
    const requested: string[] = [];
    let registered = false;
    const artifact = {
      kind: "Request",
      params: { id: "123456789", name: operationName, operationKind: "query" },
      operation: { argumentDefinitions: ["userID", "showLinkedIGStats"].map(name => ({ name })) },
    };
    const h = harness({
      nativeModules: {
        get [`${operationName}.graphql`]() { return registered && suffix === "graphql" ? artifact : undefined; },
        get [`${operationName}.threads.graphql`]() { return registered && suffix === "threads.graphql" ? artifact : undefined; },
        JSResourceForInteraction: (root: string) => ({ load() {
          requested.push(root);
          registered = true;
          return Promise.resolve();
        } }),
      },
      payloads: { [operationName]: [{ data: { user: user() } }] },
    });
    const reader = createNativeApiReader(h.context);
    expect(await reader.profile({ id: "200", username: "actor" })).toEqual({
      status: "ok", value: { id: "200", username: "actor",
        relation: { followedBy: true, following: false, outgoingRequest: false } },
    });
    expect(requested).toEqual(["BarcelonaProfilePage.react"]);
    expect(h.executions).toEqual([{
      name: operationName, variables: { userID: "200", showLinkedIGStats: false, nativeProvided: true },
    }]);
    expect(h.navigations).toEqual(["/@actor"]);
    expect(h.pending).toEqual({ observers: 0, listeners: 0, timers: 0 });
  });
