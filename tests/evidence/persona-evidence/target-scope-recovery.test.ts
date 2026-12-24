import { expect, onTestFinished, test } from "bun:test";
import { openPersonaEvidenceStore, type PersonaEvidenceBinding } from "../../../src/content/persona-evidence";
import { collectPersonaEvidence, type GeneratedPersonaReceipt } from "../../../src/engagement/persona-evidence-collector";
import { createNativeApiReader } from "../../../src/engagement/native-api-read";
import type { NativePersonaReadPort } from "../../../src/engagement/native-api-types";
import { connection, harness, keyed, media, now, user, type ReadHarnessOptions } from "../native-api/read-fixture";
import { createTempDir, removeTempDir } from "../shared/temp-dir";

const account: PersonaEvidenceBinding = {
  persona: "eunji", accountNamespace: "app", accountId: "700", username: "owner", browserAccountId: "100",
};
const link = (p: ReturnType<typeof media>) => `https://www.threads.com/@${p.user.username}/post/${p.code}`;
const own = (pk: string) => media(pk, user("100", "owner"));
const receipt = (post: ReturnType<typeof media>): GeneratedPersonaReceipt => ({
  account, id: post.fbid, permalink: link(post), text: "Unmatched managed text",
  publishedAt: post.taken_at * 1000, attemptedAt: now - 200_000, confirmedAt: now, parentPermalink: null,
});

async function setup(extra: ReadHarnessOptions = {}) {
  const dataDir = await createTempDir("persona-native-target-");
  onTestFinished(() => removeTempDir(dataDir));
  const storeOptions = { dataDir, trustedBinding: account, excludedRoots: [process.cwd()] };
  const store = await openPersonaEvidenceStore(storeOptions), saved = own("67");
  const h = harness({ byPath: { "/@owner": [user("100", "owner")] }, payloads: {
    BarcelonaProfileThreadsTabDirectQuery: [{ data: { xdt_text_app_user: { id: "100" },
      mediaData: connection([{ thread_items: [{ post: saved }] }]) } }],
  } });
  await collectPersonaEvidence({ account, store, reader: createNativeApiReader(h.context).persona,
    maxPages: 1, maxMillis: 1000, now: () => now });
  const native = harness(extra), reader = createNativeApiReader(native.context);
  const run = (options: Partial<Parameters<typeof collectPersonaEvidence>[0]> = {}) =>
    collectPersonaEvidence({ account, store, reader: reader.persona, maxPages: 3, maxMillis: 1000,
      now: () => now, ...options });
  return { store, storeOptions, saved, native, reader, run };
}

test.each(["known-root", "known-receipt"] as const)(
  "%s native target rejection preserves prior evidence and cursor while another scope succeeds", async kind => {
    const bad = kind === "known-root" ? own("64") : media("64", user("100", "owner"), 1);
    const good = own("66"), parent = own("65");
    const badScripts = kind === "known-root" ? [{ ...bad, fbid: undefined }]
      : [bad, keyed(bad, [parent], ["999"])];
    const h = await setup({ byPath: {
      [new URL(link(bad)).pathname]: badScripts, [new URL(link(good)).pathname]: [good],
    } });
    const scope = `${kind === "known-root" ? "known-root-direct" : "known-receipt"}:64`;
    const after = kind === "known-root" ? "saved-cursor" : null;
    await h.store.commit({ account, sources: [], page: {
      source: "threads-native-api", scope, scanId: "past-locator", requestedAfter: null, nextAfter: after,
      status: after === null ? "unavailable" : "partial", observedAt: now,
    } });
    await h.store.commit({ account, sources: [], page: {
      source: "threads-native-api", scope: "known-receipt:66", scanId: "healthy-locator",
      requestedAfter: null, nextAfter: null, status: "unavailable", observedAt: now,
    } });
    const previous = await h.store.read();
    const options = { ...(kind === "known-root" ? { knownRoots: [link(bad)] } : {}),
      generatedReceipts: [...(kind === "known-receipt" ? [receipt(bad)] : []), receipt(good)] };

    const outcome = await h.run(options);

    expect(outcome).toMatchObject({ status: "partial", pages: 1, accepted: 1 });
    expect(outcome.reason).toBeUndefined();
    expect(outcome.gaps).toContain(`unavailable:${scope}`);
    expect(outcome.gaps).not.toContain("unavailable:known-receipt:66");
    const state = await h.store.read();
    expect(state.sources).toEqual([...previous.sources, expect.objectContaining({ id: link(good), origin: "unknown" })]);
    expect(state.checkpoints.find(p => p.scope === scope)).toMatchObject({
      scanId: "past-locator", requestedAfter: after, nextAfter: after, status: "unavailable",
      pages: kind === "known-root" ? 1 : 0,
    });
    expect(state.checkpoints.find(p => p.scope === "known-receipt:66"))
      .toMatchObject({ status: "endpoint-exhausted", pages: 1 });
    expect(h.native.navigations).toEqual([
      new URL(link(bad)).pathname, ...(kind === "known-receipt" ? [new URL(link(bad)).pathname] : []),
      new URL(link(good)).pathname,
    ]);
    expect(h.native.executions).toEqual([]);
    expect(h.native.waits).toEqual([]);
    expect(h.native.context.uncertain.size).toBe(0);
    const retried = await h.run({ ...options, store: await openPersonaEvidenceStore(h.storeOptions) });
    expect(retried).toMatchObject({ status: "partial", pages: 0, accepted: 0 });
    expect(retried.reason).toBeUndefined();
    expect(h.native.navigations.at(-1)).toBe(new URL(link(bad)).pathname);
    expect(await h.reader.port.identity()).toEqual({ status: "ok", value: "owner" });
  },
);

test.each(["runtime", "identity", "provider", "rate", "transport", "owner-profile", "owner-target"] as const)(
  "native %s failures still stop collection before a healthy receipt", async kind => {
    const bad = own("64"), good = own("66");
    const h = await setup({ scripts: kind === "owner-profile" ? [user("999", "owner")] : kind === "owner-target" ? [] : [bad],
      ...(kind === "identity" ? { viewer: { id: "999", username: "owner" } } : {}),
      ...(kind === "transport" ? { origin: "https://example.com" } : {}),
      ...(kind === "runtime" ? { missing: ["BarcelonaPostPageDirectRepliesRefetchQuery"] } : {}),
      payloads: {
        BarcelonaPostPageDirectRepliesRefetchQuery: [{ errors: [{ code: kind === "rate" ? 429 : 1 }] }],
        BarcelonaProfileThreadsTabDirectQuery: [{ data: { mediaData: connection([]) } }],
      },
    });
    const ownerProfile = kind === "owner-profile" || kind === "owner-target";
    if (ownerProfile) await h.store.commit({ account, sources: [], page: {
      source: "threads-native-api", scope: "known-receipt:66", scanId: "healthy-locator",
      requestedAfter: null, nextAfter: null, status: "unavailable", observedAt: now,
    } });
    const outcome = await h.run({ ...(ownerProfile ? { refresh: true } : { knownRoots: [link(bad)] }),
      generatedReceipts: [receipt(good)] });
    expect(outcome).toMatchObject({ status: "unavailable", pages: 0, accepted: 0,
      reason: kind === "identity" || kind === "owner-profile" ? "identity_mismatch" :
        kind === "rate" ? "rate_limit" : kind === "provider" ? "browser_error" : "missing_data" });
    expect((await h.store.read()).sources).toHaveLength(1);
    expect(h.native.navigations).not.toContain(new URL(link(good)).pathname);
    expect(h.native.context.uncertain.size).toBe(0);
  },
);

test.each(["unscoped", "legacy-flat", "instance-redirect", "before-read"] as const)(
  "%s cannot grant private target continuation", async kind => {
    const bad = own("64"), good = own("66"), h = await setup(), calls: string[] = [];
    const failure = { status: "blocked" as const, reason: "missing_data" as const,
      detail: kind === "instance-redirect" ? "native_read_own_post_profile_redirect" : "native_read_post_association",
      ...(kind === "legacy-flat" ? { scope: "target" } : {}),
      ...(kind === "instance-redirect" ? { nativeScope: "instance" as const } : {}),
    };
    const reader: NativePersonaReadPort = { ...h.reader.persona, authoredRepliesPage: async root => {
      calls.push(root); return failure;
    } };
    const outcome = await h.run({ reader, knownRoots: [link(bad)], generatedReceipts: [receipt(good)],
      ...(kind === "before-read" ? { beforeRead: async () => ({ reason: "missing_data" }) } : {}) });
    expect(outcome).toMatchObject({ status: "unavailable", pages: 0, accepted: 0, reason: "missing_data" });
    expect(calls).toEqual(kind === "before-read" ? [] : [link(bad)]);
    expect(h.native.navigations).toEqual([]);
    expect((await h.store.read()).sources).toHaveLength(1);
  },
);
