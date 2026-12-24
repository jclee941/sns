import { afterEach, expect, test } from "bun:test";
import { createNativeApiEffects } from "../../../src/engagement/native-api-mutations";
import { effectFixture } from "./mutation-fixture";

const writes: string[] = [], original = console.error;
afterEach(() => { console.error = original; writes.length = 0; });
const capture = () => { console.error = (line: unknown) => { writes.push(String(line)); }; };
const failures = () => writes.map(line => JSON.parse(line) as Record<string, unknown>).filter(row => row.event === "native_effect_failure");
const followAnswer = { data: { data: { user: { id: "20", friendship_status: { following: true, outgoing_request: false } } } } };

test("a follow answered with a GraphQL error prints its code, count, severity and path head without message text", async () => {
  capture();
  const f = effectFixture(), api = createNativeApiEffects(f.context, f.reader);
  f.page.sequence(observer => {
    observer.next({ errors: [{ code: 190, error_subcode: 459, message: "PRIVATE provider text @someone https://x.invalid", severity: "ERROR",
      path: ["xdt_follow_user", "user"] }] });
    observer.complete();
  });
  expect(await api.follow(f.page.root.candidate)).toEqual({ status: "uncertain" });
  expect(f.page.counts.subscribeCount).toBe(1);
  expect(f.context.uncertain.has(`follow:${f.page.root.user.id}`)).toBe(true);
  const events = failures();
  expect(events).toHaveLength(1);
  expect(events[0]).toMatchObject({ action: "follow", stage: "mutation", status: "failed", reason: "provider", detail: "payload_errors",
    dispatched: true, code: 190, errorSubcode: 459, errors: 1, dataPresent: false, severity: "error", category: "graphql_errors",
    pathHead: "xdt_follow_user" });
  expect(writes.join(" ")).not.toMatch(/PRIVATE|someone|x\.invalid/);
  for (const key of ["action", "stage", "status", "reason", "detail", "severity", "category", "pathHead"])
    expect(String(events[0]![key])).toMatch(/^[a-z0-9_]+$/);
});

test("usable data next to the errors is reported as dataPresent", async () => {
  capture();
  const f = effectFixture(), api = createNativeApiEffects(f.context, f.reader);
  f.page.sequence(observer => { observer.next({ ...followAnswer, errors: [{ code: 1, message: "x", severity: "WARNING" }] }); observer.complete(); });
  expect(await api.follow(f.page.root.candidate)).toEqual({ status: "uncertain" });
  expect(failures()).toMatchObject([{ reason: "provider", errors: 1, dataPresent: true, severity: "warning", category: "graphql_errors" }]);
});

test("a transport failure prints category transport_error with its HTTP status", async () => {
  capture();
  const f = effectFixture(), api = createNativeApiEffects(f.context, f.reader);
  f.page.sequence(observer => observer.error({ statusCode: 503, message: "PRIVATE transport text", source: { code: 2 } }));
  expect(await api.like(f.page.root.candidate)).toEqual({ status: "uncertain" });
  expect(failures()).toMatchObject([{ action: "like", status: "failed", reason: "provider", detail: "subscription_error",
    httpStatus: 503, code: 2, errors: 1, dataPresent: false, category: "transport_error" }]);
  expect(writes.join(" ")).not.toContain("PRIVATE");
  expect(f.page.counts.subscribeCount).toBe(1);
});

test("a refused reply post carries the same structural facts", async () => {
  capture();
  const f = effectFixture(), api = createNativeApiEffects(f.context, f.reader);
  f.page.configure(() => Promise.reject({ statusCode: 500, responseObject: { error_code: 9, message: "PRIVATE reply text",
    errors: [{ severity: "WARNING", path: ["a_b", 0] }] } }));
  expect(await api.reply(f.page.root.candidate, "thanks")).toEqual({ status: "uncertain" });
  expect(failures()).toMatchObject([{ action: "reply", stage: "mutation", status: "failed", reason: "response", detail: "payload_errors",
    dispatched: true, code: 9, httpStatus: 500, errors: 1, dataPresent: false, severity: "warning", category: "graphql_errors", pathHead: "a_b" }]);
  expect(writes.join(" ")).not.toContain("PRIVATE");
  expect(f.page.counts.postCount).toBe(1);
});

test("a failure without provider data still carries status and detail tokens", async () => {
  capture();
  const f = effectFixture(), api = createNativeApiEffects(f.context, f.reader);
  f.page.sequence(observer => { observer.next({ data: { unrelated: true } }); observer.complete(); });
  expect(await api.like(f.page.root.candidate)).toEqual({ status: "uncertain" });
  expect(failures()).toEqual([{ event: "native_effect_failure", action: "like", stage: "mutation", status: "failed", reason: "response",
    detail: "none", dispatched: true }]);
});
