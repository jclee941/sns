import { expect, test } from "bun:test";
import { executeNativeMutation } from "../../../src/engagement/native-api-mutation-page";
import { createNativeApiEffects } from "../../../src/engagement/native-api-mutations";
import { NATIVE_UNFOLLOW_CONTRACT, unfollowEnabled, type NativeUnfollowContract } from "../../../src/engagement/native-unfollow-contract";
import { effectFixture, pageFixture } from "../native-api/mutation-fixture";
import capturedOperation from "./captured-operation.json";

// Deliberately fictional: verifies the typed executor slot, not a Threads contract.
// The separately retained live operation below proves the Threads-specific contract.
const synthetic: NativeUnfollowContract = {
  name: "FixtureRemoveRelationshipMutation", id: "123456789",
  argumentNames: ["fixtureTarget", "fixtureContainer"], targetArgument: "fixtureTarget", containerArgument: "fixtureContainer",
  response: {
    root: { name: "fixture_remove", key: "removal" }, user: { name: "person", key: "person" },
    id: { name: "identity", key: "identity" }, relation: { name: "relation", key: "relation" },
    following: { name: "following", key: "following" }, requested: { name: "requested", key: "requested" },
  },
};
function fixture() {
  const f = pageFixture(), r = synthetic.response;
  const scalar = (s: { name: string; key: string }) => ({ name: s.name, alias: s.key, kind: "ScalarField" });
  const linked = (s: { name: string; key: string }, selections: unknown[]) => ({ name: s.name, alias: s.key, kind: "LinkedField", selections });
  const operation = { argumentDefinitions: synthetic.argumentNames.map(name => ({ kind: "LocalArgument", name, defaultValue: null })),
    selections: [linked(r.root, [linked(r.user, [scalar(r.id), linked(r.relation, [scalar(r.following), scalar(r.requested)])])])] };
  f.modules[`${synthetic.name}.threads.graphql`] = {
    kind: "Request", params: { id: synthetic.id, name: synthetic.name, operationKind: "mutation" }, operation,
  };
  f.location.pathname = "/@author";
  const input = { ...f.input, action: "unfollow" as const, path: "/@author", targetId: "20", unfollowContract: synthetic };
  const receipt = (identity: unknown = "20", following: unknown = false, requested: unknown = false) => ({
    data: { removal: { person: { identity, relation: { following, requested } } } },
  });
  f.payload(receipt());
  return { ...f, f, input, operation, receipt };
}
test("missing contract never dispatches even after a proven contract is available", async () => {
  expect(NATIVE_UNFOLLOW_CONTRACT).toMatchObject({
    name: capturedOperation.params.name, id: capturedOperation.params.id,
  });
  const f = pageFixture();
  for (const contract of [undefined, null])
    expect(await executeNativeMutation({ ...f.input, action: "unfollow", targetId: "20", unfollowContract: contract }))
      .toEqual({ status: "failed", reason: "contract", dispatched: false });
  expect(f.counts.executeCount).toBe(0);
  expect(f.counts.subscribeCount).toBe(0);
});
test("only the trusted runtime flag enables both removal kinds and ambient configuration can only tighten it", () => {
  expect(unfollowEnabled({}, {})).toBe(false);
  expect(unfollowEnabled({}, { SNS_UNFOLLOW_ENABLED: "true" })).toBe(false);
  expect(unfollowEnabled({ SNS_UNFOLLOW_ENABLED: "false" }, { SNS_UNFOLLOW_ENABLED: "true" })).toBe(false);
  expect(unfollowEnabled({ SNS_UNFOLLOW_ENABLED: "true" }, {})).toBe(true);
  expect(unfollowEnabled({ SNS_UNFOLLOW_ENABLED: "true" }, { SNS_UNFOLLOW_ENABLED: "false" })).toBe(false);
});
test("native effect adapter refuses a newly mutual target before effect markers or dispatch", async () => {
  const f = effectFixture(), port = createNativeApiEffects(f.context, f.reader);
  f.profile({ ...f.page.root.user, relation: { followedBy: true, following: true, outgoingRequest: false } });
  expect(await port.unfollow({ id: "20", username: "author" }))
    .toMatchObject({ status: "blocked", detail: "native_unfollow_relation" });
  expect(f.calls).toEqual(["read-profile"]);
  expect(f.context.uncertain.size).toBe(0);
  expect(f.page.counts.executeCount).toBe(0);
});
test("typed executor maps the supplied synthetic target/container slots and validates exact response selections", async () => {
  const { f, input } = fixture();
  expect(await executeNativeMutation(input)).toEqual({
    status: "accepted", action: "unfollow", id: "20", following: false, requested: false, operationId: synthetic.id,
  });
  expect(f.variables).toEqual({ fixtureTarget: "20", fixtureContainer: "ig_text_feed_profile" });
  expect(f.counts).toEqual({ executeCount: 1, subscribeCount: 1, unsubscribeCount: 1, postCount: 0 });
  expect(Object.keys(f.executionOptions as object)).toEqual(["operation"]);
});
test.each([
  ["wrong identity", "999", false, false],
  ["still following", "20", true, false],
  ["requested", "20", false, true],
  ["unknown following", "20", undefined, false],
  ["unknown request", "20", false, undefined],
])("synthetic removal rejects %s without accepting a toggle or ambiguous receipt", async (_label, identity, following, requested) => {
  const { f, input } = fixture();
  f.payload({ data: { removal: { person: { identity, relation: { following, requested } } } } });
  expect(await executeNativeMutation(input)).toEqual({ status: "failed", reason: "response", dispatched: true });
  expect(f.counts.subscribeCount).toBe(1);
});
test("synthetic artifact missing response identity or invalid persisted id never dispatches", async () => {
  const { f, input, operation } = fixture();
  operation.selections = [];
  expect(await executeNativeMutation(input)).toEqual({ status: "failed", reason: "contract", dispatched: false });
  for (const invalidId of ["", "abc", undefined]) {
    const fresh = fixture();
    fresh.f.modules[`${synthetic.name}.threads.graphql`] = {
      kind: "Request", params: { ...(invalidId === undefined ? {} : { id: invalidId }), name: synthetic.name, operationKind: "mutation" }, operation,
    };
    expect(await executeNativeMutation(fresh.input)).toEqual({ status: "failed", reason: "contract", dispatched: false });
  }
  expect(f.counts.executeCount).toBe(0);
});
test("synthetic provider rejection preserves dispatched ambiguity and rate-limit evidence", async () => {
  const { f, input } = fixture();
  f.sequence(observer => observer.error({ status: 429, source: { code: 1675004, retry_after: 30 } }));
  expect(await executeNativeMutation(input)).toMatchObject({
    status: "failed", reason: "provider", dispatched: true, rateLimited: true, retryAt: input.now + 30_000,
  });
  expect(f.counts.subscribeCount).toBe(1);
});
test("synthetic 1675030-style restriction remains an ambiguous dispatched rejection", async () => {
  const { f, input } = fixture();
  f.sequence(observer => observer.error({ source: { code: 1675030 } }));
  expect(await executeNativeMutation(input)).toMatchObject({
    status: "failed", reason: "provider", dispatched: true, providerDiagnostic: { code: 1675030 },
  });
  expect(f.counts.subscribeCount).toBe(1);
});

const capturedPayload = (id = "20") => ({ data: { data: { user: { id,
  friendship_status: { following: false, outgoing_request: false, text_post_app_pre_following: false },
} } } });
function capturedPage() {
  const f = pageFixture();
  f.modules[`${capturedOperation.params.name}.threads.graphql`] = structuredClone(capturedOperation);
  f.location.pathname = "/@author";
  f.payload(capturedPayload());
  return { f, input: { ...f.input, action: "unfollow" as const, path: "/@author", targetId: "20",
    unfollowContract: NATIVE_UNFOLLOW_CONTRACT } };
}
test("captured UI operation builds the same six variables and accepts its exact false/false receipt", async () => {
  const { f, input } = capturedPage();
  expect(await executeNativeMutation(input)).toEqual({
    status: "accepted", action: "unfollow", id: "20", following: false, requested: false, operationId: capturedOperation.params.id,
  });
  expect(f.variables).toEqual({
    target_user_id: "20", media_id_attribution: null, container_module: "ig_text_feed_profile",
    ranking_info_token: null, barcelona_source_quote_post_id: null, barcelona_source_reply_id: null,
  });
  expect(f.counts).toEqual({ executeCount: 1, subscribeCount: 1, unsubscribeCount: 1, postCount: 0 });
});
test.each(["wrong_id", "following", "requested", "missing_relation", "provider_error"])(
  "captured operation rejects %s after dispatch without inventing a success", async failure => {
    const { f, input } = capturedPage();
    const payload = capturedPayload(failure === "wrong_id" ? "999" : "20");
    f.payload(failure === "missing_relation" ? { data: { data: { user: { id: "20" } } } } :
      failure === "provider_error" ? { ...payload, errors: [{ code: 1 }] } :
        { data: { data: { user: { ...payload.data.data.user, friendship_status: {
          ...payload.data.data.user.friendship_status, following: failure === "following", outgoing_request: failure === "requested",
        } } } } });
    expect(await executeNativeMutation(input)).toMatchObject({ status: "failed", dispatched: true });
    expect(f.counts.subscribeCount).toBe(1);
  });
test("captured argument defaults cannot drift into a different request", async () => {
  const { f, input } = capturedPage(), artifact = structuredClone(capturedOperation);
  const changed: Record<string, unknown> = artifact.operation.argumentDefinitions[0]!;
  changed.defaultValue = "changed";
  f.modules[`${capturedOperation.params.name}.threads.graphql`] = artifact;
  expect(await executeNativeMutation(input)).toEqual({ status: "failed", reason: "contract", dispatched: false });
  expect(f.counts.executeCount).toBe(0);
});
test("native unfollow confirms a fresh exact relationship after the captured receipt", async () => {
  const f = effectFixture();
  f.page.modules[`${capturedOperation.params.name}.threads.graphql`] = structuredClone(capturedOperation);
  f.profile({ ...f.page.root.user, relation: { following: true, followedBy: false, outgoingRequest: false } });
  f.page.sequence(observer => {
    observer.next(capturedPayload());
    f.profile({ ...f.page.root.user, relation: { following: false, followedBy: false, outgoingRequest: false } });
    observer.complete();
  });
  const port = createNativeApiEffects(f.context, f.reader);
  expect(await port.unfollow({ id: "20", username: "author" })).toEqual({ status: "done", proof: {
    ownerId: "10", ownerUsername: "owner", targetId: "20", targetUsername: "author", observedAt: f.context.now(),
    relation: { following: false, followedBy: false, outgoingRequest: false },
  } });
  expect(f.profiles).toBe(2);
  expect(f.markersObserved).toBe(true);
  expect(f.context.uncertain.size).toBe(0);
});
test("a positive mutation receipt without confirmed live removal stays uncertain and never replays", async () => {
  const f = effectFixture();
  f.page.modules[`${capturedOperation.params.name}.threads.graphql`] = structuredClone(capturedOperation);
  f.profile({ ...f.page.root.user, relation: { following: true, followedBy: false, outgoingRequest: false } });
  f.page.payload(capturedPayload());
  const port = createNativeApiEffects(f.context, f.reader), target = { id: "20", username: "author" };
  expect(await port.unfollow(target)).toEqual({ status: "uncertain" });
  expect(await port.unfollow(target)).toEqual({ status: "uncertain" });
  expect(f.page.counts.subscribeCount).toBe(1);
});
test("captured UI unfollow accepts a rotated numeric persisted ID when arguments and selections stay intact", async () => {
  const f = effectFixture(), artifact = structuredClone(capturedOperation);
  (artifact.params as { id: string }).id = "29685421194395254";
  f.page.modules[`${capturedOperation.params.name}.threads.graphql`] = artifact;
  f.profile({ ...f.page.root.user, relation: { following: true, followedBy: false, outgoingRequest: false } });
  f.page.sequence(observer => {
    observer.next(capturedPayload());
    f.profile({ ...f.page.root.user, relation: { following: false, followedBy: false, outgoingRequest: false } });
    observer.complete();
  });
  const logs: string[] = [], origError = console.error;
  console.error = (...args: unknown[]) => { logs.push(args.map(String).join(" ")); };
  try {
    const port = createNativeApiEffects(f.context, f.reader);
    expect(await port.unfollow({ id: "20", username: "author" })).toEqual({ status: "done", proof: {
      ownerId: "10", ownerUsername: "owner", targetId: "20", targetUsername: "author", observedAt: f.context.now(),
      relation: { following: false, followedBy: false, outgoingRequest: false },
    } });
  } finally { console.error = origError; }
  expect(logs.some(line => line.includes("native_mutation_id_rotated") && line.includes("29685421194395254"))).toBe(true);
});

test("1675030 unfollow rejection persists the shared follow cooldown and stops the next target", async () => {
  const f = effectFixture(), deadlines: number[] = [];
  f.page.modules[`${capturedOperation.params.name}.threads.graphql`] = structuredClone(capturedOperation);
  f.profile({ ...f.page.root.user, relation: { following: true, followedBy: false, outgoingRequest: false } });
  f.page.sequence(observer => observer.error({ source: { code: 1675030 } }));
  const port = createNativeApiEffects({ ...f.context, onFollowRateLimit: async deadline => { deadlines.push(deadline); } }, f.reader);
  expect(await port.unfollow({ id: "20", username: "author" })).toEqual({ status: "uncertain" });
  expect(deadlines).toEqual([f.context.now() + 5 * 60_000]);
  expect(await port.unfollow({ id: "30", username: "other" })).toMatchObject({
    status: "blocked", reason: "rate_limit", detail: "follow_provider_wait", retryAt: deadlines[0],
  });
  expect(f.page.counts.subscribeCount).toBe(1);
});
test("unfollow HTTP 429 persists provider wait evidence without replay", async () => {
  const f = effectFixture(), deadlines: (number | undefined)[] = [];
  f.page.modules[`${capturedOperation.params.name}.threads.graphql`] = structuredClone(capturedOperation);
  f.profile({ ...f.page.root.user, relation: { following: true, followedBy: false, outgoingRequest: false } });
  f.page.sequence(observer => observer.error({ status: 429, source: { code: 1675004, retry_after: 30 } }));
  const port = createNativeApiEffects({ ...f.context, onRateLimit: async deadline => { deadlines.push(deadline); } }, f.reader);
  const target = { id: "20", username: "author" };
  expect(await port.unfollow(target)).toEqual({ status: "uncertain" });
  expect(await port.unfollow(target)).toEqual({ status: "uncertain" });
  expect(deadlines).toEqual([f.context.now() + 30_000]);
  expect(f.page.counts.subscribeCount).toBe(1);
});
