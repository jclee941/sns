import { expect, test } from "bun:test";
import { executeNativeMutation } from "../../../src/engagement/native-api-mutation-page";
import { createNativeApiEffects } from "../../../src/engagement/native-api-mutations";
import { effectFixture, pageFixture } from "./mutation-fixture";

// Argument names and root mappings observed on the owner's profile on 2026-12-17. No request values.
function currentOperation(page: ReturnType<typeof pageFixture>) {
  const request = page.modules["useTHFollowMutationFollowMutation.threads.graphql"] as {
    operation: { argumentDefinitions: { kind: string; name: string; defaultValue: unknown }[];
      selections: { args?: unknown[]; selections: unknown[] }[] };
  };
  const definitions = request.operation.argumentDefinitions;
  definitions.push({ kind: "LocalArgument", name: "nav_chain", defaultValue: null });
  const bindings = ["barcelona_source_quote_post_id", "barcelona_source_reply_id", "canonical_supp_nav_chain_with_topic_tag_media_id",
    "container_module", "media_id_attribution", "nav_chain", "ranking_info_token", "target_user_id"].map(variableName =>
      ({ kind: "Variable", name: variableName === "target_user_id" ? "user_id" : variableName, variableName }));
  request.operation.selections[0]!.args = bindings;
  return { request, definitions, bindings };
}

test.each([false, true])("current follow operation uses page navigation and a fresh matching profile, follow-back=%s", async back => {
  const f = effectFixture();
  currentOperation(f.page);
  f.page.modules.BarcelonaTopicTagSuppNavChain = { getSuppNavChainWithTopicTagMediaID: () => ["", "4000"] };
  f.page.sequence(observer => {
    observer.next({ data: { data: { user: { id: "20", friendship_status: { following: true, outgoing_request: false } } } } });
    f.profile({ ...f.page.root.user, relation: { followedBy: true, following: true, outgoingRequest: false } });
    observer.complete();
  });
  const api = createNativeApiEffects(f.context, f.reader);
  const result = back ? await api.followBack({ id: "20", username: "author" }) : await api.follow(f.page.root.candidate);
  expect(result).toEqual({ status: "done" });
  expect(f.profiles).toBe(2);
  expect(f.page.counts.executeCount).toBe(1);
  expect(f.page.variables).toEqual({ target_user_id: "20", nav_chain: "actual-nav",
    canonical_supp_nav_chain_with_topic_tag_media_id: '["","4000"]',
    container_module: back ? "ig_text_feed_profile" : "ig_text_post_permalink",
    ...back ? {} : { media_id_attribution: f.page.root.mediaId } });
});

test("legacy follows do not read or send nav_chain", async () => {
  const f = pageFixture();
  delete f.modules.IGNavChain;
  f.payload({ data: { data: { user: { id: "20", friendship_status: { following: false, outgoing_request: true } } } } });
  expect(await executeNativeMutation({ ...f.input, action: "follow", targetId: "20" }))
    .toMatchObject({ status: "accepted", following: false, requested: true });
  expect(f.variables).not.toHaveProperty("nav_chain");
});

test.each(["extra", "duplicate", "different kind", "non-null default", "wrong target", "missing binding", "wrong variable",
  "wrong receipt", "invalid navigation"])("follow preflight stops %s before dispatch", async change => {
  const f = pageFixture(), { request, definitions, bindings } = currentOperation(f);
  switch (change) {
    case "extra": definitions.push({ kind: "LocalArgument", name: "unknown", defaultValue: null }); break;
    case "duplicate": definitions[0]!.name = "nav_chain"; break;
    case "different kind": definitions.at(-1)!.kind = "RootArgument"; break;
    case "non-null default": definitions.at(-1)!.defaultValue = "arbitrary"; break;
    case "wrong target": bindings.at(-1)!.name = "viewer_id"; break;
    case "missing binding": bindings.splice(5, 1); break;
    case "wrong variable": bindings[5]!.variableName = "ranking_info_token"; break;
    case "wrong receipt": request.operation.selections[0]!.selections = []; break;
    case "invalid navigation": f.modules.IGNavChain = { getInstance: () => ({ getNavChainForSend: () => ({}) }) }; break;
  }
  expect(await executeNativeMutation({ ...f.input, action: "follow", targetId: "20" })).toEqual({
    status: "failed", dispatched: false, reason: change === "invalid navigation" ? "context" : "contract" });
  expect(f.counts.executeCount).toBe(0);
  expect(f.variables).toBeUndefined();
});

test("navigation is confined to the page and a mismatched receipt cannot trigger a second follow", async () => {
  const f = effectFixture();
  currentOperation(f.page);
  f.page.payload({ data: { data: { user: { id: "21", friendship_status: { following: true, outgoing_request: false } } } } });
  const api = createNativeApiEffects(f.context, f.reader);
  expect(await api.follow(f.page.root.candidate)).toEqual({ status: "uncertain" });
  expect(await api.follow(f.page.root.candidate)).toEqual({ status: "uncertain" });
  expect(f.page.counts.executeCount).toBe(1);
});
