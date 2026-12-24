import { expect, test } from "bun:test";
import { createWebApiReplyPin } from "../../../src/engagement/web-api-pin";
import type { createThreadsWebHttp, WebHttpResult } from "../../../src/integrations/threads-web-http";
import { ACCOUNT } from "./fixture";

const account = { webId: ACCOUNT.browserUserId, username: ACCOUNT.username };
function transport(result: WebHttpResult<unknown>, identity = true) {
  const calls: unknown[] = [];
  const http: Pick<ReturnType<typeof createThreadsWebHttp>, "read" | "graphql" | "identityVersion"> = {
    read: async () => ({ status: "ok", value: { viewer: identity ? account : null, people: [], posts: [] } }),
    identityVersion: () => 1,
    graphql: async (operation, variables) => { calls.push({ operation, variables }); return result; },
  };
  return { pin: createWebApiReplyPin(http, account), calls };
}
test.each(["data", "xdt_api__v1__text_feed__pin_post_to_parent_post"])(
  "the web mutation uses the documented doc_id, numeric reply media ID and nested acknowledgement under %s", async key => {
  const world = transport({ status: "ok", value: { [key]: { pinned_post_info: { is_pinned_to_parent_post: true } } } });
  expect(await world.pin.pinReplyToParent("99999999")).toEqual({ status: "known_success" });
  expect(world.calls).toEqual([{ operation: { id: "35549034021410458", name: "useTHPinReplyMutationPinMutation",
    path: "/api/graphql", mutation: true }, variables: { post_id: "99999999" } }]);
});
test.each(["uncertain", "network"] as const)("a %s transport result preserves unknown pin effect", async status => {
  expect(await transport({ status }).pin.pinReplyToParent("99999999")).toEqual({ status: "unknown" });
});
test("an unknown acknowledgement never manufactures pin success", async () => {
  for (const response of [undefined, { status: "ok" }, { pinned_post_info: { is_pinned_to_parent_post: false } }])
    expect(await transport({ status: "ok", value: { data: response } }).pin.pinReplyToParent("99999999"))
      .toEqual({ status: "unknown" });
});
test.each([{ status: "provider_error", httpStatus: 400, code: 10 },
  { status: "auth_required" }, { status: "identity_mismatch" }, { status: "invalid_response" },
  { status: "rate_limited", retryAt: 1_800_000_000_000 }] as const)("known HTTP failure has no effect: %j", async failure => {
  expect(await transport(failure).pin.pinReplyToParent("99999999"))
    .toEqual({ status: "no_effect",
      reason: failure.status === "provider_error" ? "provider_error:400:10" : failure.status,
      ...("retryAt" in failure ? { retryAt: failure.retryAt } : {}) });
});
test.each(["data", "xdt_api__v1__text_feed__pin_post_to_parent_post"])(
  "only explicit mutation refusal under %s is permanent and its reason is bounded", async key => {
  for (const message of [undefined, "denied", "x".repeat(300)]) {
    expect(await transport({ status: "ok", value: {
      [key]: { status: "fail", message, pinned_post_info: { is_pinned_to_parent_post: true } },
    } }).pin.pinReplyToParent("99999999")).toEqual({ status: "known_refusal",
      reason: message?.slice(0, 256) ?? "pin_post_to_parent_post_fail" });
  }
});
test("a bounded refusal reason never splits an emoji into a lone surrogate", async () => {
  const message = `${"x".repeat(255)}😀😀`;
  expect(await transport({ status: "ok", value: { data: { status: "fail", message } } }).pin.pinReplyToParent("99999999"))
    .toEqual({ status: "known_refusal", reason: `${"x".repeat(255)}😀` });
});
test("identity rate limiting is unsent and retains the provider deadline", async () => {
  let mutations = 0;
  const pin = createWebApiReplyPin({
    identityVersion: () => 1,
    read: async () => ({ status: "rate_limited", retryAt: 1_800_000_000_000 }),
    graphql: async () => { mutations++; return { status: "uncertain" }; },
  }, account);
  expect(await pin.pinReplyToParent("99999999")).toEqual({ status: "not_sent",
    reason: "web_identity_rate_limit", retryAt: 1_800_000_000_000 });
  expect(mutations).toBe(0);
});
test("an invalid reply or mismatching fresh web viewer cannot dispatch a pin", async () => {
  const world = transport({ status: "uncertain" }, false);
  expect(await world.pin.pinReplyToParent("99999999")).toEqual({ status: "not_sent", reason: "web_document_viewer" });
  expect(await world.pin.pinReplyToParent("invalid")).toEqual({ status: "not_sent", reason: "invalid_reply_id" });
  expect(world.calls).toHaveLength(0);
});
test.each([{ pk: "111", viewer: account.webId, author: account.webId },
  { pk: "99999999", viewer: "111", author: account.webId },
  { pk: "99999999", viewer: account.webId, author: "111" }])("readback rejects mismatching reply/viewer/author: %j", async value => {
  const world = transport({ status: "ok", value: { viewer: { user: { id: value.viewer } }, media: {
    pk: value.pk, user: { pk: value.author, username: account.username },
    text_post_app_info: { is_reply: true, pinned_post_info: { is_pinned_to_parent_post: true } },
  } } });
  expect(await world.pin.pinnedToParent("99999999")).toBeNull();
});

test.each([
  { pinned_post_info: { is_pinned_to_parent_post: true }, is_pinned_to_parent_post: false, expected: true },
  { pinned_post_info: { is_pinned_to_parent_post: false }, is_pinned_to_parent_post: true, expected: false },
  { is_pinned_to_parent_post: true, expected: true },
  { is_pinned_to_parent_post: false, expected: false },
  { expected: null },
])("readback uses nested pin state and retains the legacy flat fallback: %j", async ({ expected, ...info }) => {
  const world = transport({ status: "ok", value: { viewer: { user: { id: account.webId } }, media: {
    pk: "99999999", user: { pk: account.webId, username: account.username }, text_post_app_info: { is_reply: true, ...info },
  } } });
  expect(await world.pin.pinnedToParent("99999999")).toBe(expected);
  expect(world.calls).toHaveLength(1);
});
