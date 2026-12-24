import { expect, onTestFinished, spyOn, test } from "bun:test";
import { createNativeApiEffects } from "../../../src/engagement/native-api-mutations";
import { executeNativeMutation } from "../../../src/engagement/native-api-mutation-page";
import { effectFixture, pageFixture } from "./mutation-fixture";

test.each(["code", "error"] as const)("1675030 %s retains bounded Korean source text in stderr", async codeKey => {
  const f = effectFixture(), events: Record<string, unknown>[] = [];
  const log = spyOn(console, "error").mockImplementation(value => events.push(JSON.parse(String(value))));
  onTestFinished(() => log.mockRestore());
  const source = { [codeKey]: 1675030, errorSummary: "\uC7A0\uC2DC \uAE30\uB2E4\uB824 \uC8FC\uC138\uC694",
    errorDescription: "\uD314\uB85C\uC6B0\uB97C \uC81C\uD55C\uD569\uB2C8\uB2E4".repeat(40),
    message: "\uB098\uC911\uC5D0 \uB2E4\uC2DC \uC2DC\uB3C4\uD558\uC138\uC694" };
  f.page.sequence(observer => observer.error({ source }));
  expect(await createNativeApiEffects(f.context, f.reader).follow(f.page.root.candidate)).toEqual({ status: "uncertain" });
  expect(events[0]).toMatchObject({ event: "native_effect_failure", action: "follow", dispatched: true,
    providerDiagnostic: { summaryText: source.errorSummary, descriptionText: source.errorDescription.slice(0, 200),
      messageText: source.message, descriptionLength: source.errorDescription.length } });
});

test("only 1675030 source string fields may retain text", async () => {
  const f = pageFixture();
  f.sequence(observer => observer.error({ code: 190,
    summary: "envelope", description: "envelope", message: "envelope",
    source: { summary: "source", description: "source", message: "source", debug_info: "debug" } }));
  const failure = await executeNativeMutation({ ...f.input, action: "follow", targetId: "20" });
  expect(failure).toEqual({ status: "failed", reason: "provider", dispatched: true,
    providerDiagnostic: { origin: "subscription_error", code: 190, errors: 1, dataPresent: false } });
});
