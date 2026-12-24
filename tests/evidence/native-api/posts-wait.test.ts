import { expect, onTestFinished, test } from "bun:test";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { readFailureScope } from "../../../src/engagement/browser";
import { createNativeApiReader } from "../../../src/engagement/native-api-read";
import { createTempDir, removeTempDir } from "../shared/temp-dir";
import { account, connection, harness, now, user } from "./read-fixture";

const query = "BarcelonaProfileThreadsTabDirectQuery";
test.each([undefined, 90])("posts wait (%s seconds supplied) survives restart without stopping other reads", async seconds => {
  const dataDir = await createTempDir("native-posts-wait-");
  onTestFinished(() => removeTempDir(dataDir));
  const path = join(dataDir, `native-posts-wait-${account.webId}.json`);
  await writeFile(path, "{corrupt");
  let clock = now;
  const open = (payload: unknown) => {
    const h = harness({ byPath: { "/@actor": [user()] }, payloads: { [query]: [payload] } });
    const context = { ...h.context, dataDir, now: () => clock };
    return { h, port: createNativeApiReader(context).port };
  };
  const first = open({ errors: [{ code: 1675004, ...(seconds === undefined ? {} : { retry_after: seconds }) }] });
  const retryAt = now + (seconds ?? 3600) * 1000;
  const failure = await first.port.latestPost("actor");
  expect(failure).toEqual({ status: "blocked", reason: "missing_data", detail: "native_read_posts_wait" });
  expect(readFailureScope(failure)).toBe("target");
  expect(JSON.parse(await readFile(path, "utf8"))).toMatchObject({ retryAt });
  expect(await first.port.latestPost("actor")).toEqual(failure);
  expect(await first.port.identity()).toEqual({ status: "ok", value: account.username });
  expect(first.h.navigations).toEqual(["/@actor", "/@owner"]);
  expect(first.h.waits).toEqual([]);

  const next = open({ data: { xdt_text_app_user: { id: "200" }, mediaData: connection([]) } });
  clock = retryAt - 1;
  const skipped = await next.port.recentOwnPosts();
  expect(skipped).toMatchObject(failure);
  expect(readFailureScope(skipped)).toBe("target");
  expect(next.h.navigations).toEqual([]);
  expect(next.h.executions).toEqual([]);
  const other = { username: "second", webId: "101" };
  const separate = harness({ viewer: { username: other.username, id: other.webId }, byPath: { "/@actor": [user()] },
    payloads: { [query]: [{ data: { xdt_text_app_user: { id: "200" }, mediaData: connection([]) } }] } });
  const otherContext = { ...separate.context, dataDir, account: other, now: () => clock };
  expect(await createNativeApiReader(otherContext).port.latestPost("actor")).toMatchObject({ detail: "native_read_original_unavailable" });
  expect(separate.executions.map(row => row.name)).toEqual([query]);
  clock = retryAt;
  expect(await next.port.latestPost("actor")).toMatchObject({ detail: "native_read_original_unavailable" });
  expect(next.h.executions.map(row => row.name)).toEqual([query]);
});
