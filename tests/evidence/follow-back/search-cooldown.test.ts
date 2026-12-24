import { afterEach, expect, test } from "bun:test";
import type { ThreadsBrowser } from "../../../src/engagement/browser";
import { scopedReadFailure } from "../../../src/engagement/browser";
import { searchSkipKey } from "../../../src/engagement/discovery-skip-memory";
import { runInvitationFirst } from "../../../src/engagement/reciprocity-browser-run";
import { processExitCode } from "../../../src/engagement/reciprocity-cli";
import { createReciprocityStore } from "../../../src/engagement/reciprocity-journal";
import { createTempDir, removeTempDir } from "../shared/temp-dir";

const OWNER = "fixture_owner", START = 1793773800000;
const directories: string[] = [];
afterEach(async () => { for (const path of directories.splice(0)) await removeTempDir(path); });

test("an unavailable search exits through the target-scoped path and is not asked again for ten minutes", async () => {
  const dir = await createTempDir("search-cooldown-");
  directories.push(dir);
  const store = createReciprocityStore(dir, "7001");
  let clock = START, searches = 0;
  const browser = { identity: async () => ({ status: "ok", value: OWNER }),
    discover: async () => { searches++; return scopedReadFailure({ status: "blocked", reason: "missing_data",
      detail: "native_read_search_unavailable" }, "target"); },
  } as unknown as ThreadsBrowser;
  const ports = { browser, store, owner: OWNER, now: () => clock };
  const options = { owner: OWNER, persona: "eunji", queries: ["fixture query"], limit: 3, execute: true } as never;

  const first = await runInvitationFirst(options, ports);
  expect(first.value).toMatchObject({ status: "no_action", unavailable: [{ source: "discovery", detail: "native_read_search_unavailable" }] });
  expect(processExitCode({ code: first.code, status: first.value.status })).not.toBe(1);
  expect(searches).toBe(1);
  expect(await store.discoverySkips?.read()).toEqual([{ postId: searchSkipKey("fixture query"), reason: "search_unavailable", skippedAt: START }]);

  clock = START + 599_999;
  expect((await runInvitationFirst(options, ports)).value).toMatchObject({ unavailable: [{ source: "discovery", detail: "search_cooldown" }] });
  expect(searches).toBe(1);

  clock = START + 600_000;
  await runInvitationFirst(options, ports);
  expect(searches).toBe(2);
});
