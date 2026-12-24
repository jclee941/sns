import { expect, test } from "bun:test";
import { createThreadsHttpIdentity } from "../../../src/engagement/web-api-identity";
import { NOW, OWNER, world } from "../api-photo/fixture";

test("backend HTTP identity is fresh and never reads legacy browser connection options", async () => {
  const w = await world();
  try {
    const identity = await createThreadsHttpIdentity({
      expectedUsername: OWNER.username, expectedBrowserId: OWNER.webId, now: () => NOW,
      get cdpUrl(): never { throw new Error("CDP is forbidden"); },
      get loaderPath(): never { throw new Error("Browser SDK is forbidden"); },
    }, w.settings);

    const result = await identity.status();

    expect(result).toEqual({ status: "ok", value: { source: "threads-web-http", browserUserId: OWNER.webId,
      username: OWNER.username, capturedAt: NOW } });
    expect(w.wire.steps).toEqual(["profile"]);
    await identity.close();
    expect(await identity.status()).toEqual({ status: "unavailable", reason: "closed" });
  } finally { await w.cleanup(); }
});
