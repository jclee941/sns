import { describe, expect, test } from "bun:test";
import { executeNativeReply } from "../../../src/engagement/native-api-reply-page";
import type { NativeEffectFailure } from "../../../src/engagement/native-api-mutation-page";
import { pageFixture } from "./mutation-fixture";

const identityCases = [
  ["missing ID", undefined, "username", { field: "id", actualType: "undefined" }, 0],
  ["wrong-type ID", 10, "username", { field: "id", actualType: "number" }, 0],
  ["wrong ID", "11", "username", { field: "id", actualType: "string" }, 0],
  ["missing username", "10", undefined, { field: "username", actualType: "undefined" }, 1],
  ["wrong-type username", "10", 10, { field: "username", actualType: "number" }, 1],
  ["wrong username", "10", "other", { field: "username", actualType: "string", caseFoldMatch: false }, 1],
  ["case-different username", "10", "OWNER", { field: "username", actualType: "string", caseFoldMatch: true }, 1],
] satisfies readonly [
  string, unknown, unknown, NonNullable<NativeEffectFailure["identity"]>, number,
][];

describe("fixed native text configure", () => {
  test("constructs the native form/context and returns only a bounded receipt", async () => {
    const f = pageFixture();
    const result = await executeNativeReply(f.reply);
    expect(result).toEqual({ status: "accepted", pk: f.own.mediaId, code: f.own.code, permalink: f.own.candidate.permalink });
    expect(f.counts.postCount).toBe(1);
    expect(f.counts.subscribeCount).toBe(0);
    expect(f.form).toMatchObject({
      audience: "default", caption: "thanks", upload_id: "987654321", publish_mode: "text_post",
      should_include_permalink: true, barcelona_source_reply_id: f.root.mediaId,
      web_session_id: "page-private-session", nav_chain: "actual-nav", container_module: "actual-page",
      creator_geo_gating_info: "{}", internal_features: "", music_failures_supported: "1",
    });
    expect(JSON.parse(String(f.form?.text_post_app_info))).toEqual({
      excluded_inline_media_ids: "[]", fediverse_composer_enabled: true, is_genai_invocation_post: false,
      is_reply_approval_enabled: false, reply_control: 0, reply_id: f.root.mediaId,
      tag_header: null, text_with_entities: { entities: [], text: "thanks" },
    });
    for (const key of ["async_publish", "chain_id", "chain_index", "chain_length", "retry_configure"]) expect(f.form).not.toHaveProperty(key);
    expect(JSON.stringify(result)).not.toContain("page-private-session");
  });
  test("native gate omits source attribution and empty navigation without manufacturing values", async () => {
    const f = pageFixture();
    f.modules.gkx = () => false;
    f.modules.IGNavChain = { getInstance: () => null };
    expect((await executeNativeReply(f.reply)).status).toBe("accepted");
    expect(f.form).not.toHaveProperty("barcelona_source_reply_id");
    expect(f.form).not.toHaveProperty("nav_chain");
    expect(f.form).not.toHaveProperty("container_module");
    expect(JSON.parse(String(f.form?.text_post_app_info)).reply_id).toBe(f.root.mediaId);
  });
  test("a gate the bundle no longer defines is off, so the reply still dispatches without source attribution", async () => {
    const f = pageFixture();
    f.modules.gkx = (gate: string) => {
      if (gate === "28143") throw new Error("Minified invariant 11797");
      return false;
    };
    expect((await executeNativeReply(f.reply)).status).toBe("accepted");
    expect(f.form).not.toHaveProperty("barcelona_source_reply_id");
    expect(f.form).not.toHaveProperty("is_upload_type_override_allowed");
    expect(JSON.parse(String(f.form?.text_post_app_info)).reply_id).toBe(f.root.mediaId);
  });
  test.each(identityCases)("identity refusal reports bounded provenance for %s", async (_kind, id, username, identity, expectedUsernameReads) => {
    const f = pageFixture();
    let idReads = 0, usernameReads = 0;
    f.modules.BarcelonaSharedData = { viewer: {
      get id() { idReads++; return id; },
      get username() { usernameReads++; return username; },
    } };
    const result = await executeNativeReply(f.reply);
    expect(result.status).toBe("failed");
    if (result.status !== "failed") throw new Error("Expected failed reply");
    expect(result.reason).toBe("identity");
    expect(result.dispatched).toBe(false);
    expect(result.identity).toEqual(identity);
    expect(idReads).toBe(1);
    expect(usernameReads).toBe(expectedUsernameReads);
    expect(f.counts.postCount).toBe(0);
    expect(JSON.stringify(result)).not.toContain("other");
  });
  test.each(["helper", "session", "upload", "gate", "parent"])("missing %s proof prevents configure", async kind => {
    const f = pageFixture();
    if (kind === "helper") delete f.modules.BarcelonaNetworkUtils;
    if (kind === "session") f.modules.WebSession = { getId: () => "" };
    if (kind === "upload") f.modules.BarcelonaComposerUploadID = { createUploadID: () => undefined };
    if (kind === "gate") f.modules.MetaConfig = { _: () => undefined };
    const result = await executeNativeReply({ ...f.reply, ...(kind === "parent" ? { mediaId: "" } : {}) });
    expect(result.status).toBe("failed");
    expect(f.counts.postCount).toBe(0);
  });
  test.each([
    ["HTTP 202", { status: 202, json: { status: "ok" } }],
    ["HTTP 200 error", { status: 200, json: { status: "fail", message: "untrusted" } }],
    ["status only", { status: 200, json: { status: "ok" } }],
    ["empty async media", { status: 200, json: { status: "ok", media: { pk: "", code: "", permalink: "" } } }],
    ["wrong shortcode", { status: 200, json: { status: "ok", media: {
      pk: "4001", code: "wrong", permalink: "https://www.threads.com/@owner/post/wrong",
    } } }],
    ["wrong owner", { status: 200, json: { status: "ok", media: {
      pk: "4001", code: "-h", permalink: "https://www.threads.com/@other/post/-h",
    } } }],
    ["errors with success", { status: 200, json: { status: "ok", errors: [{}] } }],
  ])("%s stays unresolved and never retries", async (_name, response) => {
    const f = pageFixture();
    f.configure(() => response);
    expect((await executeNativeReply(f.reply)).status).toBe("failed");
    expect(f.counts.postCount).toBe(1);
  });
  test("configure timeout sends once and ignores a later response", async () => {
    const f = pageFixture();
    let finish: ((value: unknown) => void) | undefined;
    f.configure(() => new Promise(resolve => { finish = resolve; }));
    const result = await executeNativeReply(f.reply);
    expect(result.status).toBe("failed");
    finish?.({ status: 200, json: { status: "ok" } });
    expect(f.counts.postCount).toBe(1);
  });
  test("rate limit is bounded and never exposes provider data", async () => {
    const f = pageFixture();
    f.configure(() => ({ status: 429, json: { message: "private" } }));
    expect(await executeNativeReply(f.reply)).toEqual({ status: "failed", reason: "provider", dispatched: true, rateLimited: true,
      providerDiagnostic: { origin: "payload_errors", httpStatus: 429, dataPresent: false } });
  });
  test("native InstagramAPIFetchError classifies HTTP 429 without exporting its response", async () => {
    const f = pageFixture();
    f.configure(() => Promise.reject({ name: "InstagramAPIFetchError", statusCode: 429,
      responseObject: { message: "private" }, responseText: "private body" }));
    expect(await executeNativeReply(f.reply)).toEqual({ status: "failed", reason: "provider", dispatched: true, rateLimited: true,
      providerDiagnostic: { origin: "payload_errors", httpStatus: 429, dataPresent: false } });
    expect(f.counts.postCount).toBe(1);
  });
  test("HTTP 200 rate errors still stop the native instance", async () => {
    const f = pageFixture();
    f.configure(() => ({ status: 200, json: { status: "ok", errors: [{ code: 1675004 }] } }));
    expect(await executeNativeReply(f.reply)).toEqual({ status: "failed", reason: "provider", dispatched: true, rateLimited: true,
      providerDiagnostic: { origin: "payload_errors", httpStatus: 200, code: 1675004, errors: 1, dataPresent: false } });
    expect(f.counts.postCount).toBe(1);
  });
});
