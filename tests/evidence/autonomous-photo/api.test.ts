import { expect, test } from "bun:test";
import { world, ACCOUNT } from "./fixture";
import type { AutonomousPhotoPorts } from "../../../src/content/autonomous-photo-types";

test("HTTP photo execution needs no CDP setting and records its actual channel without changing account namespaces", async () => {
  const w = await world();
  await w.source();
  await w.configure({ SNS_THREADS_TRANSPORT: "web-api" });
  const ports: AutonomousPhotoPorts = {
    ...w.ports, transport: "web-api",
    processEnv: { SNS_ENV_PATH: w.paths.envPath, SNS_DATA_DIR: w.paths.dataDir, SNS_THREADS_TRANSPORT: "web-api" },
    identity: async () => ({ status: async () => ({ status: "ok", value: { source: "threads-web-http",
      browserUserId: ACCOUNT.browserUserId, username: ACCOUNT.username, capturedAt: w.clock.now } }), close: async () => {} }),
  };

  const result = await w.run(["run", "--execute"], ports);

  expect(result.value.status).toBe("published");
  const drafts = await w.automatic();
  expect(drafts).toHaveLength(1);
  expect(drafts[0]).toMatchObject({ publishChannel: "web-api", status: "published",
    autonomousPhoto: { account: ACCOUNT } });
});

test("an ambient HTTP selection cannot replace the trusted runtime transport", async () => {
  const w = await world(), source = await w.source(), before = await w.sourceBytes(source);
  const ports: AutonomousPhotoPorts = { ...w.ports, transport: "web-api",
    processEnv: { SNS_ENV_PATH: w.paths.envPath, SNS_DATA_DIR: w.paths.dataDir, SNS_THREADS_TRANSPORT: "web-api" } };

  const result = await w.run(["run", "--execute"], ports);

  expect(result.value).toEqual({ status: "refused", reason: "transport_mismatch" });
  expect(w.events).toEqual([]);
  expect(await w.sourceBytes(source)).toBe(before);
});
