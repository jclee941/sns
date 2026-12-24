import { describe, expect, test } from "bun:test";
import { executeNativeMutation as executeWithFacts, type NativeEffectFailure } from "../../../src/engagement/native-api-mutation-page";
import { createNativeApiEffects } from "../../../src/engagement/native-api-mutations";
import { account, effectFixture, now, pageFixture } from "./mutation-fixture";

// The structural facts (errors, dataPresent, severity, pathHead) have their own tests in provider-facts.test.ts;
// the exact-shape assertions in this file pin the older diagnostic fields only.
const executeNativeMutation: typeof executeWithFacts = async input => {
  const result = await executeWithFacts(input);
  if (result.status !== "failed" || result.providerDiagnostic === undefined) return result;
  const { errors: _errors, dataPresent: _present, severity: _severity, pathHead: _head, ...diagnostic } = result.providerDiagnostic;
  return { ...result, providerDiagnostic: diagnostic };
};
const absentSourceDetails = { debugInfo: "absent", exception: "absent", exceptionMessage: "absent" } as const;

describe("fixed native operation subscriptions", () => {
  test("uses operation-only IDs, a single descriptor and subscription, and no optimistic options", async () => {
    const f = pageFixture();
    const result = await executeNativeMutation(f.input);
    expect(result).toEqual({ status: "accepted", action: "like", id: f.root.providerId, operationId: "29134644422857818" });
    expect(f.variables).toEqual({ mediaID: f.root.mediaId,
      requestData: { container_module: "ig_text_post_permalink", nav_chain: "actual-nav" } });
    const options = f.executionOptions;
    if (typeof options !== "object" || options === null) throw new TypeError("execution options missing");
    expect(Object.keys(options)).toEqual(["operation"]);
    expect(f.descriptorOptions).toEqual({ force: true });
    expect(f.counts).toEqual({ executeCount: 1, subscribeCount: 1, unsubscribeCount: 1, postCount: 0 });
    expect(JSON.stringify(result)).not.toContain("actual-nav");
  });
  test("merges array and incremental multipart data but requires completion", async () => {
    const f = pageFixture();
    f.sequence(observer => {
      observer.next([{ data: { record: { media: { id: f.root.providerId } } } },
        { incremental: [{ path: ["record", "media"], data: { has_liked: true } }] }]);
      observer.complete();
    });
    expect((await executeNativeMutation(f.input)).status).toBe("accepted");
    expect(f.counts.subscribeCount).toBe(1);
    expect(f.counts.unsubscribeCount).toBe(1);
  });
  test.each([
    ["fragment-only", { data: { record: { media: { has_liked: true } } } }],
    ["wrong identity", { data: { record: { media: { id: "wrong", has_liked: true } } } }],
    ["optimistic marker", { isOptimistic: true, data: { record: { media: { id: "4000_20", has_liked: true } } } }],
    ["optimistic extension", { extensions: { isOptimistic: true }, data: { record: { media: { id: "4000_20", has_liked: true } } } }],
    ["negative state", { data: { record: { media: { id: "4000_20", has_liked: false } } } }],
    ["malformed errors", { errors: {}, data: { record: { media: { id: "4000_20", has_liked: true } } } }],
    ["HTTP 200 provider error", { errors: [{ code: 1 }], data: { record: { media: { id: "4000_20", has_liked: true } } } }],
  ])("rejects %s without retry", async (_name, payload) => {
    const f = pageFixture();
    f.payload(payload);
    expect((await executeNativeMutation(f.input)).status).toBe("failed");
    expect(f.counts.subscribeCount).toBe(1);
    expect(f.counts.unsubscribeCount).toBe(1);
  });
  test("retains late errors across batches and notifies only bounded provider wait", async () => {
    const f = pageFixture();
    f.sequence(observer => {
      observer.next({ data: { record: { media: { id: f.root.providerId, has_liked: true } } } });
      observer.next([{ errors: [{ code: 1675004, message: "private untrusted message" }] }]);
      observer.complete();
    });
    expect(await executeNativeMutation(f.input)).toEqual({ status: "failed", reason: "provider", dispatched: true, rateLimited: true,
      providerDiagnostic: { origin: "payload_errors", code: 1675004 } });
  });
  test("does not accept a positive payload without completion", async () => {
    const f = pageFixture();
    f.sequence(observer => observer.next({ data: { record: { media: { id: f.root.providerId, has_liked: true } } } }));
    expect(await executeNativeMutation(f.input)).toEqual({ status: "failed", reason: "timeout", dispatched: true });
    expect(f.disposed).toBe(true);
    expect(f.counts.subscribeCount).toBe(1);
  });
  test("an empty completion is not a receipt", async () => {
    const f = pageFixture();
    f.sequence(observer => observer.complete());
    expect((await executeNativeMutation(f.input)).status).toBe("failed");
    expect(f.disposed).toBe(true);
  });
  test("conflicting multipart IDs cannot be repaired by a later match", async () => {
    const f = pageFixture();
    f.sequence(observer => {
      observer.next({ data: { record: { media: { id: "wrong" } } } });
      observer.next({ data: { record: { media: { id: f.root.providerId, has_liked: true } } } });
      observer.complete();
    });
    expect((await executeNativeMutation(f.input)).status).toBe("failed");
  });
  test("subscription errors stay dispatched and release their resource", async () => {
    const f = pageFixture();
    f.sequence(observer => observer.error({ source: { errors: [{ code: 1675004 }] } }));
    expect(await executeNativeMutation(f.input)).toEqual({ status: "failed", reason: "provider", dispatched: true, rateLimited: true,
      providerDiagnostic: { origin: "subscription_error", code: 1675004 } });
    expect(f.disposed).toBe(true);
  });
  describe("bounded provider diagnostics", () => {
    test.each(["payload_errors", "subscription_error"] as const)("%s retains only finite own-data provider facts", async origin => {
      const f = pageFixture();
      const error = { statusCode: 403, code: 190, transient: false, message: "secret-provider-message",
        checkpoint_url: "https://secret.invalid/checkpoint", headers: { authorization: "secret-token" },
        source: { error: 1675030, is_transient: true, requires_reauth: false, is_silent: true,
          description: "secret field_exception description",
          extensions: { error_subcode: 459, challenge: { token: "secret-challenge" } },
          response: { code: 999, url: "https://secret.invalid" } } };
      f.sequence(observer => {
        if (origin === "subscription_error") observer.error(error);
        else { observer.next({ errors: [error] }); observer.complete(); }
      });
      const result = await executeNativeMutation({ ...f.input, action: "follow", targetId: "20" });
      expect(result).toEqual({ status: "failed", reason: "provider", dispatched: true,
        providerDiagnostic: { origin, httpStatus: 403, code: 190, errorSubcode: 459,
          checkpointPresent: true, challengePresent: true, errorCode: 1675030,
          transient: false, requiresReauth: false, isSilent: true, fieldException: true,
          descriptionLength: 34, messageLength: 23, sourceDetails: absentSourceDetails,
          descriptionText: error.source.description,
          fieldExceptionSources: ["source_description"], followErrorPath: "absent" } });
      expect(JSON.stringify(result)).not.toMatch(/secret-provider-message|secret-token|secret-challenge|secret\.invalid/);
      expect(f.counts).toEqual({ executeCount: 1, subscribeCount: 1, unsubscribeCount: 1, postCount: 0 });
    });
    test.each([false, true, undefined, null, 0, 1, "false"])(
      "provider boolean %p preserves false versus absent without coercion", async value => {
        const f = pageFixture();
        f.sequence(observer => observer.error({ source: {
          is_transient: value, requires_reauth: value, is_silent: value,
        } }));
        expect(await executeNativeMutation(f.input)).toEqual({ status: "failed", reason: "provider", dispatched: true,
          providerDiagnostic: { origin: "subscription_error", ...(typeof value === "boolean"
            ? { transient: value, requiresReauth: value, isSilent: value } : {}) } });
        expect(f.counts).toEqual({ executeCount: 1, subscribeCount: 1, unsubscribeCount: 1, postCount: 0 });
      });
    test.each([
      ["description", "secret field_exception", true], ["summary", "field_exception secret", true],
      ["errorDescription", "secret field_exception", true], ["errorSummary", "field_exception secret", true],
      ["message", "secret field_exception", true],
      ["description", "FIELD_EXCEPTION secret", false], ["summary", "secret unrelated description", false],
      ["summary", "field_exception" + "x".repeat(5000), true],
      ["summary", "x".repeat(4096) + "field_exception", false],
      ["description", "x".repeat(4081) + "field_exception", true],
      ["description", "x".repeat(4082) + "field_exception", false],
    ] as const)("only the bounded literal prefix of %s yields a marker", async (key, text, marked) => {
      const f = pageFixture();
      f.payload({ errors: [{ source: { [key]: text },
        response: { description: "field_exception" } }] });
      const result = await executeNativeMutation(f.input);
      expect(result).toEqual({ status: "failed", reason: "provider", dispatched: true,
        providerDiagnostic: { origin: "payload_errors", ...(marked ? { fieldException: true,
          fieldExceptionSources: [key === "message" ? "source_message" :
            key === "summary" || key === "errorSummary" ? "source_summary" : "source_description"] } : {}) } });
      expect(JSON.stringify(result)).not.toContain("secret");
      expect(f.counts).toEqual({ executeCount: 1, subscribeCount: 1, unsubscribeCount: 1, postCount: 0 });
    });
    test.each([undefined, null, "", "source unrelated", "x".repeat(5000)])(
      "1675030 text lengths distinguish absent, empty and capped strings", async text => {
        const f = pageFixture();
        f.sequence(observer => observer.error({ source: { code: 1675030, description: text, summary: text, message: text } }));
        const result = await executeNativeMutation(f.input);
        expect(result).toEqual({ status: "failed", reason: "provider", dispatched: true,
          providerDiagnostic: { origin: "subscription_error", code: 1675030, sourceDetails: absentSourceDetails, ...(typeof text === "string"
            ? { descriptionLength: Math.min(text.length, 4096), summaryLength: Math.min(text.length, 4096),
              messageLength: Math.min(text.length, 4096), descriptionText: text.slice(0, 200),
              summaryText: text.slice(0, 200), messageText: text.slice(0, 200) } : {}) } });
        expect(JSON.stringify(result)).not.toContain("secret");
        expect(f.counts).toEqual({ executeCount: 1, subscribeCount: 1, unsubscribeCount: 1, postCount: 0 });
      });
    test.each([
      ["feedback_required", "feedback_required"], ["action_blocked", "action_blocked"], ["sentry_block", "sentry_block"],
      ["login_required", "login_required"], ["checkpoint_required", "checkpoint_required"],
      ["challenge_required", "challenge_required"], ["rate_limit", "rate_limit"],
      ["We restrict certain activity", "activity_restricted"], ["We limit how often", "frequency_limited"],
      ["try again later", "try_again_later"], ["cannot follow", "cannot_follow"], ["can't follow", "cannot_follow"],
      ["user not found", "user_not_found"], ["invalid_parameter", "invalid_parameter"],
      ["Invalid parameter", "invalid_parameter"], ["invalid-variable", "invalid_variable"],
      ["invalid_variable", "invalid_variable"],
    ] as const)("exception message signal %s never becomes a provider hold", async (text, signal) => {
      const f = pageFixture();
      f.sequence(observer => observer.error({ source: { code: 1675030,
        exception: { message: `secret ${text}` }, response: { message: "field_exception" } } }));
      const result = await executeNativeMutation(f.input);
      expect(result).toEqual({ status: "failed", reason: "provider", dispatched: true,
        providerDiagnostic: { origin: "subscription_error", code: 1675030,
          exceptionMessageLength: 7 + text.length, textSignals: [signal],
          sourceDetails: { ...absentSourceDetails, exception: "object", exceptionMessage: "string" } } });
      expect(JSON.stringify(result)).not.toContain("secret");
      expect(f.counts).toEqual({ executeCount: 1, subscribeCount: 1, unsubscribeCount: 1, postCount: 0 });
    });
    test.each([
      { code: 190, description: "feedback_required", message: "try again later" },
      { code: 1675030, description: "x".repeat(4096) + "feedback_required",
        message: "x".repeat(4096) + "try again later" },
    ])("only 1675030 bounded prefixes receive text signals", async error => {
      const f = pageFixture();
      f.payload({ errors: [error] });
      expect(await executeNativeMutation(f.input)).toEqual({ status: "failed", reason: "provider", dispatched: true,
        providerDiagnostic: { origin: "payload_errors", code: error.code,
          ...(error.code === 1675030 ? { descriptionLength: 4096, messageLength: 4096,
            sourceDetails: absentSourceDetails } : {}) } });
      expect(f.counts).toEqual({ executeCount: 1, subscribeCount: 1, unsubscribeCount: 1, postCount: 0 });
    });
    test("text lengths retain the longest allowed surface and signals deduplicate across payloads", async () => {
      const f = pageFixture();
      f.sequence(observer => {
        observer.next({ errors: [{ code: 1675030, description: "feedback_required",
          source: { description: "source feedback_required try again later" } }] });
        observer.next({ errors: [{ code: 1675030, errorDescription: "feedback_required", errorSummary: "",
          message: "feedback_required" }] });
        observer.complete();
      });
      const result = await executeNativeMutation(f.input);
      expect(result).toEqual({ status: "failed", reason: "provider", dispatched: true,
        providerDiagnostic: { origin: "payload_errors", code: 1675030, descriptionLength: 40, summaryLength: 0,
          messageLength: 17, descriptionText: "source feedback_required try again later",
          textSignals: ["feedback_required", "try_again_later"], sourceDetails: absentSourceDetails } });
      expect(JSON.stringify(result)).not.toContain("secret");
      expect(f.counts).toEqual({ executeCount: 1, subscribeCount: 1, unsubscribeCount: 1, postCount: 0 });
    });
    test.each(["source", "envelope"] as const)("outer 1675030 cannot hide four distinct %s.errors child codes", async scope => {
      const f = pageFixture();
      const children = [1404006, 1404006, "1404078", -1, 1.5, 2_147_483_648, 0, 2_147_483_647, 1390008, 1404078]
        .map(code => ({ code, message: "secret child detail", response: { code: 999 } }));
      f.sequence(observer => observer.error({ code: 1675030,
        ...(scope === "source" ? { source: { errors: children } } : { errors: children }) }));
      const result = await executeNativeMutation(f.input);
      expect(result).toEqual({ status: "failed", reason: "provider", dispatched: true,
        providerDiagnostic: { origin: "subscription_error", code: 1675030,
          childCodes: [1404006, 0, 2_147_483_647, 1390008], sourceDetails: absentSourceDetails,
          messageLength: 19 } });
      expect(JSON.stringify(result)).not.toContain("secret");
      expect(f.counts).toEqual({ executeCount: 1, subscribeCount: 1, unsubscribeCount: 1, postCount: 0 });
    });
    test("synthetic generic field-exception lengths preserve shape without asserting unknown live text", async () => {
      const f = pageFixture();
      const description = "field_exception" + "x".repeat(8), summary = "x".repeat(11);
      f.sequence(observer => observer.error({ code: 1675030, description, summary, message: "x".repeat(119),
        source: { code: 1675030, description, summary, is_transient: false, requires_reauth: false, is_silent: false } }));
      expect(await executeNativeMutation({ ...f.input, action: "follow", targetId: "20" })).toEqual({
        status: "failed", reason: "provider", dispatched: true, providerDiagnostic: {
          origin: "subscription_error", code: 1675030, transient: false, requiresReauth: false, isSilent: false,
          fieldException: true, fieldExceptionSources: ["envelope_description", "source_description"],
          descriptionLength: 23, summaryLength: 11, messageLength: 119,
          descriptionText: description, summaryText: summary,
          sourceDetails: absentSourceDetails, followErrorPath: "absent",
        },
      });
      expect(f.counts).toEqual({ executeCount: 1, subscribeCount: 1, unsubscribeCount: 1, postCount: 0 });
    });
    test("outer 1675030 retains distinct codes from child source and extension records", async () => {
      const f = pageFixture();
      f.sequence(observer => observer.error({ code: 1675030, source: { errors: [
        { extensions: { code: 190 } },
        { source: { code: 191, extensions: { code: 192 } } },
        { code: 193 },
        { code: 194 },
      ] } }));
      expect(await executeNativeMutation(f.input)).toEqual({
        status: "failed", reason: "provider", dispatched: true,
        providerDiagnostic: { origin: "subscription_error", code: 1675030,
          childCodes: [190, 191, 192, 193], sourceDetails: absentSourceDetails },
      });
      expect(f.counts).toEqual({ executeCount: 1, subscribeCount: 1, unsubscribeCount: 1, postCount: 0 });
    });
    test.each([
      [undefined, "undefined"], [null, "null"], [false, "boolean"], [9, "number"], [{}, "object"], ["", "string"],
      ["feedback_required field_exception" + "x".repeat(5000), "string"],
      ["x".repeat(4096) + "feedback_required field_exception", "string"],
    ] as const)("own debug_info type %s and bounded prefix remain diagnostic", async (text, type) => {
      const f = pageFixture();
      f.sequence(observer => observer.error({ source: { code: 1675030, debug_info: text } }));
      const marked = typeof text === "string" && text.startsWith("feedback_required");
      const result = await executeNativeMutation(f.input);
      expect(result).toEqual({ status: "failed", reason: "provider", dispatched: true, providerDiagnostic: {
        origin: "subscription_error", code: 1675030, sourceDetails: { ...absentSourceDetails, debugInfo: type },
        ...(typeof text === "string" ? { debugInfoLength: Math.min(text.length, 4096) } : {}),
        ...(marked ? { fieldException: true, fieldExceptionSources: ["source_debug_info"], textSignals: ["feedback_required"] } : {}),
      } });
      expect(JSON.stringify(result)).not.toContain("x".repeat(20));
      expect(f.counts).toEqual({ executeCount: 1, subscribeCount: 1, unsubscribeCount: 1, postCount: 0 });
    });
    test.each([
      [{ description: "field_exception" }, "envelope_description"],
      [{ source: { description: "field_exception" } }, "source_description"],
      [{ message: "field_exception" }, "envelope_message"],
      [{ source: { message: "field_exception" } }, "source_message"],
      [{ source: { exception: { message: "field_exception" } } }, "source_exception_message"],
    ] as const)("field-exception provenance is finite for %s", async (fields, provenance) => {
      const f = pageFixture();
      f.sequence(observer => observer.error({ code: 1675030, ...fields }));
      const result = await executeNativeMutation(f.input);
      expect(result).toMatchObject({ status: "failed", reason: "provider", dispatched: true,
        providerDiagnostic: { fieldException: true, fieldExceptionSources: [provenance] } });
      expect(f.counts).toEqual({ executeCount: 1, subscribeCount: 1, unsubscribeCount: 1, postCount: 0 });
    });
    test.each([
      [undefined, "absent"], [["data"], "root"], [["xdt_text_app_follow_user", "user"], "user"],
      [["data", "user", "id"], "user_id"], [["data", "user", "friendship_status"], "friendship_status"],
      [["data", "user", "friendship_status", "following"], "following"],
      [["data", "user", "friendship_status", "outgoing_request"], "outgoing_request"],
      [["data", "user", "secret-field"], "unsupported"], [["secret-id"], "unsupported"],
      [["data", 0], "unsupported"], [[], "unsupported"], ["secret-path", "unsupported"],
    ] as const)("follow path %s emits only its finite discriminator", async (path, discriminator) => {
      const f = pageFixture();
      f.sequence(observer => observer.error({ source: { code: 1675030, ...(path === undefined ? {} : { path }) } }));
      const result = await executeNativeMutation({ ...f.input, action: "follow", targetId: "20" });
      expect(result).toEqual({ status: "failed", reason: "provider", dispatched: true,
        providerDiagnostic: { origin: "subscription_error", code: 1675030,
          sourceDetails: absentSourceDetails, followErrorPath: discriminator } });
      expect(JSON.stringify(result)).not.toContain("secret");
      expect(f.counts).toEqual({ executeCount: 1, subscribeCount: 1, unsubscribeCount: 1, postCount: 0 });
    });
    test.each(["getter", "proxy"] as const)("%s diagnostic surfaces cannot invoke getters or change subscriber failure", async kind => {
      const f = pageFixture();
      let reads = 0;
      const source: Record<string, unknown> = { code: 1675030 };
      if (kind === "getter") {
        for (const key of ["debug_info", "exception", "path"])
          Object.defineProperty(source, key, { get() { reads++; throw new Error("secret getter"); } });
      } else {
        const hostile = new Proxy({}, {
          get() { reads++; throw new Error("secret proxy get"); },
          ownKeys() { reads++; throw new Error("secret proxy keys"); },
          getOwnPropertyDescriptor() { throw new Error("secret descriptor rejection"); },
        });
        source.debug_info = hostile; source.exception = hostile;
        source.path = new Proxy([], {
          get() { reads++; throw new Error("secret path get"); },
          getOwnPropertyDescriptor() { throw new Error("secret path descriptor rejection"); },
        });
      }
      f.sequence(observer => observer.error({ source }));
      const result = await executeNativeMutation({ ...f.input, action: "follow", targetId: "20" });
      expect(result).toEqual({ status: "failed", reason: "provider", dispatched: true, providerDiagnostic: {
        origin: "subscription_error", code: 1675030, followErrorPath: "unsupported",
        sourceDetails: kind === "getter" ? { debugInfo: "accessor", exception: "accessor", exceptionMessage: "absent" }
          : { debugInfo: "object", exception: "object", exceptionMessage: "uninspectable" },
      } });
      expect(reads).toBe(0);
      expect(f.counts).toEqual({ executeCount: 1, subscribeCount: 1, unsubscribeCount: 1, postCount: 0 });
    });
    test("an ordinary Error in the subscription callback keeps its original failure semantics", async () => {
      const f = pageFixture();
      f.sequence(observer => observer.error(new Error("secret client exception")));
      expect(await executeNativeMutation({ ...f.input, action: "follow", targetId: "20" })).toEqual({
        status: "failed", reason: "provider", dispatched: true,
        providerDiagnostic: { origin: "subscription_error" },
      });
      expect(f.disposed).toBe(true);
    });
    test("array and incremental errors retain first valid facts and accumulate presence", async () => {
      const f = pageFixture();
      f.sequence(observer => {
        observer.next([{ errors: [{ status: 403, transient: false, error: 0, extensions: { code: 190 } }] },
          { incremental: [{ errors: [{ status: 500, code: 999, transient: true, error: 2_147_483_647, error_subcode: 460,
            challenge_url: null }] }] }]);
        observer.complete();
      });
      expect(await executeNativeMutation(f.input)).toEqual({ status: "failed", reason: "provider", dispatched: true,
        providerDiagnostic: { origin: "payload_errors", httpStatus: 403, code: 190,
          errorSubcode: 460, challengePresent: true, transient: false, errorCode: 0 } });
    });
    test.each(["403", "secret-token", -1, 1.5, NaN, Infinity, 2_147_483_648, Number.MAX_SAFE_INTEGER, null, true, {}])(
      "invalid diagnostic value %p never escapes", async value => {
        const f = pageFixture();
        f.payload({ errors: [{ status: value, statusCode: value, code: value, error: value, error_subcode: value,
          source: { error: value, description: value, summary: value, errorDescription: value, errorSummary: value },
          message: "secret-message", response: { status: 403, error: 1675030, transient: true,
            description: "field_exception", checkpoint_url: "secret-url" } }] });
        const result = await executeNativeMutation(f.input);
        expect(result).toEqual({ status: "failed", reason: "provider", dispatched: true,
          providerDiagnostic: { origin: "payload_errors" } });
        expect(JSON.stringify(result)).not.toContain("secret");
      });
    test.each(["exception", "message"] as const)("only own data fields count without invoking %s accessors", async accessor => {
      const f = pageFixture();
      let reads = 0;
      const error = Object.create({ checkpoint_url: "secret-inherited", error_subcode: 459,
        error: 1675030, transient: true, is_transient: true, requires_reauth: true, is_silent: true, summary: "field_exception" });
      Object.defineProperty(error, "challenge_url", { get() { reads++; throw new Error("secret getter"); } });
      Object.defineProperty(error, "error_subcode", { get() { reads++; throw new Error("secret getter"); } });
      for (const key of ["error", "transient", "is_transient", "requires_reauth", "is_silent",
        "description", "summary", "errorDescription", "errorSummary", "message"])
        Object.defineProperty(error, key, { get() { reads++; throw new Error("secret diagnostic getter"); } });
      const source: object = Object.create({ description: "field_exception", message: "feedback_required" });
      Object.defineProperty(source, "code", { value: 1675030 });
      Object.defineProperty(source, "exception", accessor === "exception"
        ? { get() { reads++; throw new Error("secret exception getter"); } }
        : { value: Object.defineProperty({}, "message", { get() { reads++; throw new Error("secret message getter"); } }) });
      Object.defineProperty(error, "source", { value: source });
      f.payload({ errors: [error] });
      expect(await executeNativeMutation(f.input)).toEqual({ status: "failed", reason: "provider", dispatched: true,
        providerDiagnostic: { origin: "payload_errors", code: 1675030, sourceDetails: {
          debugInfo: "absent", exception: accessor === "exception" ? "accessor" : "object",
          exceptionMessage: accessor === "exception" ? "absent" : "accessor",
        } } });
      expect(reads).toBe(0);
      expect(f.counts).toEqual({ executeCount: 1, subscribeCount: 1, unsubscribeCount: 1, postCount: 0 });
    });
    test("subscription failure takes origin precedence after payload errors", async () => {
      const f = pageFixture();
      f.sequence(observer => {
        observer.next({ errors: [{ extensions: { code: 190 } }] });
        observer.error({ source: { status: 403, error_subcode: 459 } });
      });
      expect(await executeNativeMutation(f.input)).toEqual({ status: "failed", reason: "provider", dispatched: true,
        providerDiagnostic: { origin: "subscription_error", code: 190, httpStatus: 403, errorSubcode: 459 } });
    });
    test.each([
      [{ status: 100, code: 0, error: 2_147_483_647, error_subcode: 2_147_483_647 },
        { httpStatus: 100, code: 0, errorCode: 2_147_483_647, errorSubcode: 2_147_483_647 }],
      [{ extensions: { statusCode: 599, code: 2_147_483_647, error_subcode: 0 } },
        { httpStatus: 599, code: 2_147_483_647, errorSubcode: 0 }],
      [{ status: 99, statusCode: 600 }, {}],
      [{ extensions: { status: 429, error_subcode: 1675004 } }, { httpStatus: 429, errorSubcode: 1675004 }],
      [{ source: { error: 0 } }, { errorCode: 0 }],
      [{ source: { error: 1675004, is_transient: true, requires_reauth: true } },
        { errorCode: 1675004, transient: true, requiresReauth: true }],
      [{ error: 429 }, { errorCode: 429 }],
      [{ code: 1675030, transient: false }, { code: 1675030, transient: false, sourceDetails: absentSourceDetails }],
    ])("numeric boundaries and extension facts do not broaden provider waits: %p", async (error, facts) => {
      const f = pageFixture();
      f.payload({ errors: [error] });
      expect(await executeNativeMutation(f.input)).toEqual({ status: "failed", reason: "provider", dispatched: true,
        providerDiagnostic: { origin: "payload_errors", ...facts } });
      expect(f.counts).toEqual({ executeCount: 1, subscribeCount: 1, unsubscribeCount: 1, postCount: 0 });
    });
    test("an uninspectable diagnostic record preserves the provider failure", async () => {
      const f = pageFixture();
      f.payload({ errors: [new Proxy({}, {
        getOwnPropertyDescriptor() { throw new Error("secret descriptor exception"); },
      })] });
      expect(await executeNativeMutation(f.input)).toEqual({ status: "failed", reason: "provider", dispatched: true,
        providerDiagnostic: { origin: "payload_errors" } });
      expect(f.counts.unsubscribeCount).toBe(1);
    });
  });
  test("a throwing native executeMutation call cannot prove no dispatch", async () => {
    const f = pageFixture();
    let writes = 0;
    f.modules.BarcelonaRelayEnvironment = { executeMutation: () => {
      writes++;
      throw new Error("transport disconnected after starting");
    } };
    expect(await executeNativeMutation(f.input)).toEqual({
      status: "failed", reason: "contract", dispatched: true, errorKind: "exception",
    });
    expect(writes).toBe(1);
    expect(f.counts.subscribeCount).toBe(0);
  });
  test("disposal failure cannot settle accepted", async () => {
    const f = pageFixture();
    f.modules.BarcelonaRelayEnvironment = { executeMutation: () => ({ subscribe: (o: { next(v: unknown): void; complete(): void }) => {
      o.next({ data: { record: { media: { id: f.root.providerId, has_liked: true } } } }); o.complete();
      return { unsubscribe() { throw new Error("dispose failed"); } };
    } }) };
    expect(await executeNativeMutation(f.input)).toEqual({ status: "failed", reason: "cleanup", dispatched: true, errorKind: "exception" });
  });
  test("a subscribe exception after synchronous completion remains uncertain", async () => {
    const f = pageFixture();
    f.sequence(observer => {
      observer.next({ data: { record: { media: { id: f.root.providerId, has_liked: true } } } });
      observer.complete();
      throw new Error("post-dispatch subscription failure");
    });
    expect(await executeNativeMutation(f.input)).toEqual({ status: "failed", reason: "contract", dispatched: true, errorKind: "exception" });
    expect(f.counts.unsubscribeCount).toBe(1);
  });
  test.each(["viewer", "route", "artifact", "variables", "native context"])("%s failure sends nothing", async kind => {
    const f = pageFixture();
    if (kind === "viewer") f.modules.BarcelonaSharedData = { viewer: { id: "999", username: account.username } };
    if (kind === "route") f.location.pathname = "/@other";
    if (kind === "artifact") f.modules["useTHLikeMutationLikeMutation.threads.graphql"] = { kind: "Request", params: { name: "bad" } };
    if (kind === "variables") f.modules["useTHLikeMutationLikeMutation.threads.graphql"] = {
      kind: "Request", params: { id: "29134644422857818", name: "useTHLikeMutationLikeMutation", operationKind: "mutation" },
      operation: { argumentDefinitions: [] },
    };
    if (kind === "native context") delete f.modules.IGNavChain;
    expect((await executeNativeMutation(f.input)).status).toBe("failed");
    expect(f.counts.subscribeCount).toBe(0);
  });
  type ViewerFixture = { id?: unknown; username?: unknown };
  const identityCases = [
    ["missing viewer ID", (viewer: ViewerFixture) => { delete viewer.id; },
      { field: "id", actualType: "undefined" }],
    ["typed viewer ID", (viewer: ViewerFixture) => { viewer.id = 10; },
      { field: "id", actualType: "number" }],
    ["wrong viewer ID", (viewer: ViewerFixture) => { viewer.id = "999"; },
      { field: "id", actualType: "string" }],
    ["missing viewer username", (viewer: ViewerFixture) => { delete viewer.username; },
      { field: "username", actualType: "undefined" }],
    ["typed viewer username", (viewer: ViewerFixture) => { viewer.username = 10; },
      { field: "username", actualType: "number" }],
    ["wrong viewer username", (viewer: ViewerFixture) => { viewer.username = "other"; },
      { field: "username", actualType: "string", caseFoldMatch: false }],
    ["case-different viewer username", (viewer: ViewerFixture) => { viewer.username = "Owner"; },
      { field: "username", actualType: "string", caseFoldMatch: true }],
  ] as const satisfies readonly [
    string,
    (viewer: ViewerFixture) => void,
    NonNullable<NativeEffectFailure["identity"]>,
  ][];
  test.each(identityCases)("%s refusal includes only predicate provenance", async (_name, mutate, diagnostic) => {
    const f = pageFixture();
    const viewer: ViewerFixture = { id: f.input.account.webId, username: f.input.account.username };
    f.modules.BarcelonaSharedData = { viewer };
    mutate(viewer);
    expect(await executeNativeMutation(f.input)).toEqual({
      status: "failed", reason: "identity", dispatched: false, identity: diagnostic,
    });
    expect(f.counts).toEqual({ executeCount: 0, subscribeCount: 0, unsubscribeCount: 0, postCount: 0 });
  });
  test("follow uses the web target PK and preserves private request distinction", async () => {
    const f = pageFixture();
    f.location.pathname = "/@author";
    f.payload({ data: { data: { user: { id: "20", friendship_status: {
      following: false, outgoing_request: true, text_post_app_pre_following: false,
    } } } } });
    const result = await executeNativeMutation({ ...f.input, path: "/@author", action: "follow", targetId: "20", mediaId: undefined });
    expect(result).toEqual({ status: "accepted", action: "follow", id: "20", following: false, requested: true });
    expect(f.variables).toEqual({ target_user_id: "20", container_module: "ig_text_feed_profile" });
  });
  test("supplementary follow navigation stays within the page and is JSON encoded", async () => {
    const f = pageFixture();
    f.modules.BarcelonaTopicTagSuppNavChain = { getSuppNavChainWithTopicTagMediaID: () => ["", "4000"] };
    f.payload({ data: { data: { user: { id: "20", friendship_status: { following: true, outgoing_request: false } } } } });
    await executeNativeMutation({ ...f.input, action: "follow", targetId: "20" });
    expect(f.variables?.canonical_supp_nav_chain_with_topic_tag_media_id).toBe('["","4000"]');
    expect(f.variables?.media_id_attribution).toBe(f.root.mediaId);
    expect(f.variables).not.toHaveProperty("user_id");
    expect(f.variables).not.toHaveProperty("ranking_info_token");
  });
  test("follow accepts a rotated numeric persisted ID on the exact operation", async () => {
    const f = pageFixture();
    f.payload({ data: { data: { user: { id: "20", friendship_status: { following: true, outgoing_request: false } } } } });
    expect(await executeNativeMutation({ ...f.input, action: "follow", targetId: "20" }))
      .toEqual({ status: "accepted", action: "follow", id: "20", following: true, requested: false });
    expect(f.counts.executeCount).toBe(1);
  });
  const followName = "useTHFollowMutationFollowMutation", followKey = followName + ".threads.graphql";
  test.each([
    ["non-numeric ID", (r: any) => { r.params.id = "abc"; }],
    ["leading zero ID", (r: any) => { r.params.id = "0123"; }],
    ["numeric ID", (r: any) => { r.params.id = 29524342280587077; }],
    ["unrelated name", (r: any) => { r.params.name = "useTHLikeMutationLikeMutation"; }],
    ["query kind", (r: any) => { r.params.operationKind = "query"; }],
    ["argument drift", (r: any) => { r.operation.argumentDefinitions.pop(); }],
    ["missing selections", (r: any) => { r.operation.selections = []; }],
    ["fragment-only selections", (r: any) => { r.fragment.selections = r.operation.selections; r.operation.selections = []; }],
    ["flat misplaced fields", (r: any) => { r.operation.selections = ["user", "id", "friendship_status", "following", "outgoing_request"]
      .map(name => ({ kind: "ScalarField", name })); }],
    ["wrong response alias", (r: any) => { r.operation.selections[0].alias = "result"; }],
    ["wrong response field", (r: any) => { r.operation.selections[0].name = "xdt_follow"; }],
    ["response not linked", (r: any) => { r.operation.selections[0].kind = "ScalarField"; }],
    ["user not linked", (r: any) => { r.operation.selections[0].selections[0].kind = "ScalarField"; }],
    ["status not linked", (r: any) => { r.operation.selections[0].selections[0].selections[1].kind = "ScalarField"; }],
    ["receipt field not scalar", (r: any) => { r.operation.selections[0].selections[0].selections[1].selections[0].kind = "LinkedField"; }],
    ["status field aliased away", (r: any) => { r.operation.selections[0].selections[0].selections[1].selections[1].alias = "requested"; }],
    ["id outside user", (r: any) => { const user = r.operation.selections[0].selections[0]; user.selections.pop(); r.operation.selections[0].selections.push({ kind: "ScalarField", name: "id" }); }],
    ["id absent from operation", (r: any) => { r.operation.selections[0].selections[0].selections.pop(); }],
    ["following nested under wrong parent", (r: any) => { const user = r.operation.selections[0].selections[0]; user.selections[1].selections = [user.selections[1].selections[0]]; user.selections.push(...[{ kind: "ScalarField", name: "outgoing_request" }]); }],
  ])("follow contract %s never dispatches", async (_name, mutate) => {
    const f = pageFixture();
    mutate(f.modules[followKey]);
    expect(await executeNativeMutation({ ...f.input, action: "follow", targetId: "20" }))
      .toEqual({ status: "failed", reason: "contract", dispatched: false });
    expect(f.counts.executeCount).toBe(0);
    expect(f.counts.subscribeCount).toBe(0);
  });
  test("a rotated like ID with the receipt structure intact dispatches and reports the live ID", async () => {
    const f = pageFixture();
    (f.modules["useTHLikeMutationLikeMutation.threads.graphql"] as any).params.id = "30000000000000001";
    f.payload({ data: { record: { media: { id: f.root.providerId, has_liked: true } } } });
    expect(await executeNativeMutation(f.input))
      .toEqual({ status: "accepted", action: "like", id: f.root.providerId, operationId: "30000000000000001" });
    expect(f.counts.executeCount).toBe(1);
  });
  test.each([
    ["like", "non-numeric ID", (r: any) => { r.params.id = "abc"; }],
    ["like", "has_liked dropped", (r: any) => { r.operation.selections[0].selections[0].selections.pop(); }],
    ["like", "record alias changed", (r: any) => { r.operation.selections[0].alias = "result"; }],
    ["repost", "is_reposted_by_viewer dropped", (r: any) => {
      const original = r.operation.selections[0].selections[0].selections[1].selections[0].selections[0];
      original.selections.pop(); }],
    ["repost", "reposted_post id dropped", (r: any) => {
      const original = r.operation.selections[0].selections[0].selections[1].selections[0].selections[0];
      original.selections.shift(); }],
  ] as const)("%s contract with %s never dispatches", async (action, _name, mutate) => {
    const f = pageFixture();
    mutate(f.modules[action === "like" ? "useTHLikeMutationLikeMutation.threads.graphql" : "useTHCreateRepostMutation.threads.graphql"]);
    expect(await executeNativeMutation({ ...f.input, action })).toEqual({ status: "failed", reason: "contract", dispatched: false });
    expect(f.counts.executeCount).toBe(0);
  });
  test.each(["valid", "temporary", "wrong original", "same wrapper"])("repost %s wrapper association", async kind => {
    const f = pageFixture();
    f.payload({ data: { record: { repost: {
      id: kind === "temporary" ? "temp-123" : kind === "same wrapper" ? f.root.providerId : "5000_10",
      text_post_app_info: { share_info: { reposted_post: {
        id: kind === "wrong original" ? "999_20" : f.root.providerId,
        text_post_app_info: { share_info: { is_reposted_by_viewer: true } },
      } } },
    } } } });
    expect((await executeNativeMutation({ ...f.input, action: "repost" })).status).toBe(kind === "valid" ? "accepted" : "failed");
    expect(f.variables).toEqual({ mediaID: f.root.mediaId, containerModule: "ig_text_post_permalink" });
  });
  describe("transport rate-limit evidence", () => {
    const nested = { source: { errors: [{ code: 1, message: "private" }] } };
    const wait = (ms: number): NativeEffectFailure => ({ status: "failed", reason: "provider", dispatched: true, rateLimited: true, retryAt: now + ms });
    const stop: NativeEffectFailure = { status: "failed", reason: "provider", dispatched: true, rateLimited: true };
    const date = (ms: number) => new Date(now + ms).toUTCString();
    const cases: [string, unknown, NativeEffectFailure][] = [
      ["outer 429 with nested source errors", { statusCode: 429, headers: { "retry-after": "30" }, ...nested }, wait(30_000)],
      ["upper-case record header", { status: 429, headers: { "Retry-After": 45 }, ...nested }, wait(45_000)],
      ["Headers.get", { statusCode: 429, headers: new Headers({ "retry-after": "60" }), ...nested }, wait(60_000)],
      ["getter on a plain object", { statusCode: 429, headers: { get: (k: string) => k === "retry-after" ? "15" : null } }, wait(15_000)],
      ["HTTP date", { statusCode: 429, headers: { "retry-after": date(90_000) } }, wait(90_000)],
      ["rate code with header only deadline", { headers: { "retry-after": "20" }, source: { errors: [{ code: 1675004 }] } }, wait(20_000)],
      ["maximum across header, JSON and error extensions", { statusCode: 429, headers: { "retry-after": "30" },
        source: { retry_after: 10, errors: [{ code: 1, retry_after: 25 }, { code: 429, extensions: { retry_after: 80 } }] } }, wait(80_000)],
      ["numeric deadline from nested extensions", { statusCode: 429, source: { errors: [{ extensions: { retry_after: 12 } }] } }, wait(12_000)],
      ["missing deadline", { statusCode: 429, ...nested }, stop],
      ["invalid text", { statusCode: 429, headers: { "retry-after": "soon" } }, stop],
      ["zero", { statusCode: 429, headers: { "retry-after": "0" } }, stop],
      ["negative", { statusCode: 429, headers: { "retry-after": -5 } }, stop],
      ["past date", { statusCode: 429, headers: { "retry-after": date(-60_000) } }, stop],
      ["unsafe overflow", { statusCode: 429, headers: { "retry-after": "9007199254740991" }, source: { retry_after: Number.MAX_VALUE } }, stop],
      ["throwing getter without header", { statusCode: 429, headers: { get: () => null } }, stop],
      ["string status is not numeric", { statusCode: "429", headers: { "retry-after": "30" }, ...nested }, { status: "failed", reason: "provider", dispatched: true }],
      ["non-rate status ignores header", { statusCode: 500, headers: { "retry-after": "30" } }, { status: "failed", reason: "provider", dispatched: true }],
      ["message text is never parsed", { message: "429 rate limit retry-after 30", source: { errors: [{ message: "1675004" }] } },
        { status: "failed", reason: "provider", dispatched: true }],
    ];
    test.each(cases)("%s", async (_name, error, expected) => {
      const f = pageFixture();
      f.sequence(observer => observer.error(error));
      expect(await executeNativeMutation(f.input)).toEqual({ ...expected,
        providerDiagnostic: expect.objectContaining({ origin: "subscription_error" }) });
      expect(f.counts).toEqual({ executeCount: 1, subscribeCount: 1, unsubscribeCount: 1, postCount: 0 });
    });
    test.each([["deadline", { statusCode: 429, headers: { "retry-after": "30" } }, [now + 30_000]],
      ["missing deadline", { statusCode: 429 }, [undefined]]])("%s reaches the callback once and stays uncertain", async (_name, error, expected) => {
      const f = effectFixture(), deadlines: (number | undefined)[] = [];
      const api = createNativeApiEffects({ ...f.context, onRateLimit: async at => { deadlines.push(at); } }, f.reader);
      f.page.sequence(observer => observer.error(error));
      expect(await api.like(f.page.root.candidate)).toEqual({ status: "uncertain" });
      expect(deadlines).toEqual(expected);
      expect(f.page.counts.executeCount).toBe(1);
    });
  });
});
