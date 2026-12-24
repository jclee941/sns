import { expect, spyOn, test } from "bun:test";
import { runReciprocityCli } from "../../../src/engagement/reciprocity-cli";
import { wireFixture, NOW } from "../web-api/fixture";

test("explicit browser incoming mode selects the native factory under the trusted reactor grant", async () => {
  const fixture = await wireFixture();
  const log = spyOn(console, "log").mockImplementation(() => undefined);
  let opened = 0;
  try {
    const code = await runReciprocityCli(["run", "--browser-only", "--incoming-comments-only"], {
      environment: async () => ({ SNS_PERSONA: "eunji", THREADS_USERNAME: "demo_acct", THREADS_USER_ID: "70007",
        SNS_BROWSER_ACCOUNT_ID: "10001", SNS_OPERATION_MODE: "review", SNS_REACTOR_RETURNS_ENABLED: "true" }),
      dataDir: fixture.dir, now: () => NOW,
      browser: async options => {
        opened++;
        expect(options.expectedUsername).toBe("demo_acct");
        expect(options.expectedBrowserId).toBe("10001");
        return { ...fixture.api, identity: async () => ({ status: "ok", value: "demo_acct" }),
          activityCards: async () => ({ status: "ok", value: { cards: 0, items: [], ignored: [] } }) };
      },
      webApi: async () => { throw new Error("HTTP must not be selected"); },
      writeReply: async () => ({ text: "Thanks!", source: "model" }),
    });
    expect(code).toBe(0);
    expect(opened).toBe(1);
    expect(fixture.effects).toEqual([]);
  } finally { log.mockRestore(); await fixture.dispose(); }
});
