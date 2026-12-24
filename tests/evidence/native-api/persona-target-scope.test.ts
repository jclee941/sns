import { expect, test } from "bun:test";
import { createNativeApiReader } from "../../../src/engagement/native-api-read";
import { connection, harness, media, user } from "./read-fixture";

const link = (p: ReturnType<typeof media>) => `https://www.threads.com/@${p.user.username}/post/${p.code}`;
const blocked = { status: "blocked", reason: "missing_data", detail: "native_read_post_association" } as const;

test("only private native failures retain exact page provenance while public reads stay unchanged", async () => {
  const bad = media("64", user("100", "owner"));
  Reflect.deleteProperty(bad, "fbid");
  const h = harness({ scripts: [bad] }), reader = createNativeApiReader(h.context);

  expect(await reader.post(link(bad))).toEqual(blocked);
  expect(await reader.persona.ownedPost(link(bad))).toEqual({ ...blocked, nativeScope: "target" });
  expect(await reader.persona.authoredRepliesPage(link(bad), "saved-cursor"))
    .toEqual({ ...blocked, nativeScope: "target" });
  expect(await reader.port.identity()).toEqual({ status: "ok", value: "owner" });
  expect(h.executions).toEqual([]);
  expect(h.waits).toEqual([]);
  expect(h.context.uncertain.size).toBe(0);
});

test("a prior target failure never lends provenance to a host association failure or gate result", async () => {
  const bad = media("64", user("100", "owner")), foreign = media("65");
  Reflect.deleteProperty(bad, "fbid");
  const h = harness({ byPath: {
    [new URL(link(bad)).pathname]: [bad], [new URL(link(foreign)).pathname]: [foreign],
  } });
  let held = false;
  const reader = createNativeApiReader({ ...h.context, run: async work => held ? blocked : work() });
  expect(await reader.persona.ownedPost(link(bad))).toEqual({ ...blocked, nativeScope: "target" });
  expect(await reader.persona.ownedPost(link(foreign))).toEqual({
    status: "blocked", reason: "missing_data", detail: "native_read_persona_author",
  });
  expect(await reader.persona.authoredRepliesPage(link(foreign), "\n")).toEqual({
    status: "blocked", reason: "invalid_input", detail: "native_read_cursor_or_root",
  });
  held = true;
  expect(await reader.persona.ownedPost(link(bad))).toBe(blocked);
  expect(h.executions).toEqual([]);
  expect(h.context.uncertain.size).toBe(0);
});

test.each(["identity", "provider", "rate", "runtime"] as const)(
  "private %s failure retains instance provenance without changing public poison or rate hooks", async kind => {
    const own = media("64", user("100", "owner"));
    const h = harness({ scripts: [own],
      ...(kind === "identity" ? { viewer: { id: "999", username: "owner" } } : {}),
      ...(kind === "runtime" ? { missing: ["BarcelonaPostPageDirectRepliesRefetchQuery"] } : {}),
      payloads: { BarcelonaPostPageDirectRepliesRefetchQuery: [{
        errors: [{ code: kind === "rate" ? 429 : 1 }],
      }] },
    });
    const reader = createNativeApiReader(h.context);
    const privateResult = await reader.persona.authoredRepliesPage(link(own), null);
    const publicResult = await reader.port.identity();
    if (publicResult.status !== "blocked") throw new Error("Expected the native instance stop");
    expect(privateResult).toEqual({ ...publicResult, nativeScope: "instance" });
    expect(publicResult.status).toBe("blocked");
    expect("nativeScope" in publicResult).toBe(false);
    expect(h.navigations).toHaveLength(kind === "identity" ? 1 : 2);
    expect(h.waits).toEqual(kind === "rate" ? [undefined] : []);
    expect(h.context.uncertain.size).toBe(0);
  },
);

test("private owner profile failures retain the native instance scope", async () => {
  const h = harness({ scripts: [user("999", "owner")], payloads: {
    BarcelonaProfileThreadsTabDirectQuery: [{ data: { mediaData: connection([]) } }],
  } }), reader = createNativeApiReader(h.context);
  const found = await reader.persona.ownerPostsPage(null);
  expect(found).toMatchObject({ status: "blocked", nativeScope: "instance" });
  expect(await reader.port.identity()).toEqual({
    status: "blocked", reason: "identity_mismatch", detail: "native_read_profile_owner",
  });
});
