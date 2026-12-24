/// <reference lib="dom" />
/// <reference lib="dom.iterable" />
/// <reference lib="esnext" />
import { parseArgs } from "node:util";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { readEnv } from "../../../src/config/env";
import { resolveBrowserAccount } from "../../../src/config/personas";
import type { PersonaId } from "../../../src/config/personas";
import { REVIEW_RUNTIME_PATHS, holdOf } from "../../../src/review/review-publish";
import { createReciprocityStore } from "../../../src/engagement/reciprocity-journal";
import type { ReciprocityStore } from "../../../src/engagement/reciprocity-journal";
import { createThreadsBrowserApi } from "../../../src/engagement/browser-api";
import { inspect } from "../../../src/engagement/browser-dom";
import type { Sdk } from "../../../src/engagement/browser";

const ACCOUNTS = {
  eunji: { username: "demo_acct", namespace: "app", accountId: "10000000000000001", browserId: "10000000001" },
  jieun: { username: "demo_acct_2", namespace: "browser", accountId: "20000000002", browserId: "20000000002" },
} as const;
const RUN = "ulw-auto-20261028-063438";

// Runs in the owned page. Returns only the code of the exact recorded original, never provider/configuration objects.
function originalCode(input: { readonly id: string; readonly author: string }): string | null {
  const record = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
  const codes = new Set<string>();
  const visit = (value: unknown): void => {
    if (Array.isArray(value)) { value.forEach(visit); return; }
    if (!record(value)) return;
    const user = value["user"], info = value["text_post_app_info"], code = value["code"];
    const share = record(info) ? info["share_info"] : null;
    if (value["fbid"] === input.id && record(user) && user["username"] === input.author &&
      record(info) && info["reply_to_author"] === null && record(share) && share["reposted_post"] === null &&
      typeof code === "string" && /^[\w-]+$/.test(code)) codes.add(code);
    Object.values(value).filter(item => typeof item === "object" && item !== null).forEach(visit);
  };
  for (const script of document.querySelectorAll('script[type="application/json"]')) {
    if (!script.textContent?.includes(input.id)) continue;
    try { const value: unknown = JSON.parse(script.textContent); visit(value); }
    catch (error) { if (!(error instanceof SyntaxError)) throw error; }
  }
  return codes.size === 1 ? [...codes][0] ?? null : null;
}

export async function observeReceipt(args: readonly string[]): Promise<{ readonly code: number; readonly value: Readonly<Record<string, unknown>> }> {
  const { values, positionals } = parseArgs({ args: [...args], allowPositionals: false, options: {
    persona: { type: "string" }, "post-id": { type: "string" }, permalink: { type: "string" },
    "capture-tag": { type: "string" }, "require-reposted": { type: "boolean", default: false },
  } });
  if (positionals.length || (values.persona !== "eunji" && values.persona !== "jieun") ||
    !values["post-id"] || !/^[1-9]\d{0,63}$/.test(values["post-id"]) ||
    (values["capture-tag"] !== undefined && !/^[a-z0-9-]{1,60}$/.test(values["capture-tag"]))) throw new TypeError("invalid_observation_scope");
  const persona: PersonaId = values.persona, expected = ACCOUNTS[persona], paths = REVIEW_RUNTIME_PATHS[persona];
  const environment = await readEnv(paths.envPath), binding = resolveBrowserAccount(environment);
  if (binding.persona !== persona || binding.username !== expected.username || binding.accountId !== expected.accountId ||
    binding.accountNamespace !== expected.namespace || environment["SNS_BROWSER_ACCOUNT_ID"] !== expected.browserId) {
    throw new TypeError("observation_binding_mismatch");
  }
  const hold = holdOf(environment, process.env, Date.now());
  if (hold !== null) return { code: 1, value: { ...hold, persona, publicActions: 0 } };
  const store: Pick<ReciprocityStore, "read"> = createReciprocityStore(paths.dataDir, binding.accountId, { accountNamespace: binding.accountNamespace });
  const journal = await store.read(), entries = journal.entries.filter(entry => entry.postId === values["post-id"]), entry = entries[0];
  if (entries.length !== 1 || entry === undefined) throw new TypeError("recorded_original_missing");
  const unrelatedHistorySha256 = new Bun.CryptoHasher("sha256").update(JSON.stringify({
    version: journal.version, accountId: journal.accountId, entries: journal.entries.filter(item => item.postId !== entry.postId),
    acknowledgements: journal.acknowledgements ?? [],
  })).digest("hex");
  const originalReservationSha256 = new Bun.CryptoHasher("sha256").update(JSON.stringify({
    source: entry.source, targetUsername: entry.targetUsername, postId: entry.postId, attemptedAt: entry.attemptedAt,
    proof: entry.proof ?? null, reaction: entry.reaction ?? null, comment: entry.comment ?? null, order: entry.order ?? null,
  })).digest("hex");
  const loaderPath = process.env["SNS_OMOWRIGHT_LOADER"] ?? "/opt/sns-browser/scripts/omowright.mjs";
  const api = await createThreadsBrowserApi({ cdpUrl: paths.cdpUrl, loaderPath, expectedUsername: expected.username, expectedBrowserId: expected.browserId });
  let viewer: Awaited<ReturnType<typeof api.status>>;
  try { viewer = await api.status(); } finally { await api.close(); }
  switch (viewer.status) {
    case "ok": break;
    case "busy": case "auth_required": case "identity_mismatch": case "unavailable": case "provider_error":
      return { code: 1, value: { ...viewer, persona, publicActions: 0 } };
    default: { const unreachable: never = viewer; throw new TypeError(`Unexpected identity: ${typeof unreachable}`); }
  }
  const loader: { loadOmowright(): Promise<{ omowright: Sdk }> } = await import(loaderPath);
  const { omowright } = await loader.loadOmowright(), raw = await omowright.connect(paths.cdpUrl), tabs = omowright.createAgentTabs(raw);
  let owned: Awaited<ReturnType<typeof tabs.create>>;
  try { owned = await tabs.create("about:blank"); }
  catch (error) { try { await tabs.dispose({ closeOwned: false }); } finally { await raw.cdp.close(); } throw error; }
  try {
    let permalink = values.permalink;
    if (permalink !== undefined && !new RegExp(`^https://www\\.threads\\.com/@${entry.targetUsername.replaceAll(".", "\\.")}/post/[\\w-]+$`).test(permalink)) {
      throw new TypeError("observation_permalink_mismatch");
    }
    if (permalink === undefined) {
      for (const route of [`https://www.threads.com/@${entry.targetUsername}`, `https://www.threads.com/@${expected.username}/reposts`]) {
        await owned.page.goto(route);
        await owned.page.locator('a[href*="/post/"]').first().waitFor({ state: "attached", timeout: 15_000 });
        const code = await owned.page.evaluate(originalCode, { id: entry.postId, author: entry.targetUsername });
        if (code !== null) { permalink = `https://www.threads.com/@${entry.targetUsername}/post/${code}`; break; }
      }
    }
    if (permalink === undefined) return { code: 1, value: { status: "unavailable", reason: "canonical_code_missing", persona, postId: entry.postId, publicActions: 0 } };
    await owned.page.goto(permalink);
    await owned.page.locator(`a[href="${new URL(permalink).pathname}"]:has(time)`).first().waitFor({ state: "attached", timeout: 15_000 });
    const input = { owner: expected.username, permalink, action: null, dispatch: false, candidateId: entry.postId };
    const snapshot = await owned.page.evaluate(inspect, input);
    const exact = snapshot.owner === expected.username && snapshot.original === true &&
      snapshot.candidate?.id === entry.postId && snapshot.candidate.username === entry.targetUsername;
    if (!exact || snapshot.candidate === null) return { code: 1, value: { status: "unavailable", reason: "exact_original_mismatch", persona, publicActions: 0 } };
    const controls: Record<string, string> = {};
    for (const action of ["follow", "like", "repost"] as const) {
      const state = await owned.page.evaluate(inspect, { ...input, action });
      if (state.clicked) throw new TypeError("observation_dispatched");
      controls[action] = state.state;
    }
    let capture: { readonly path: string; readonly sha256: string; readonly bytes: number } | null = null;
    if (values["capture-tag"] !== undefined) {
      const picture = await owned.page.cdp.send("Page.captureScreenshot", { format: "png", captureBeyondViewport: false }, await owned.page.resolveSessionId());
      if (typeof picture !== "object" || picture === null || !("data" in picture) || typeof picture.data !== "string") {
        throw new TypeError("screenshot_unavailable");
      }
      const bytes = Buffer.from(picture.data, "base64"), directory = join(paths.dataDir, "review-assets", `_${RUN}`);
      await mkdir(directory, { recursive: true, mode: 0o700 });
      const path = join(directory, `${values["capture-tag"]}.png`);
      await Bun.write(path, bytes);
      capture = { path, sha256: new Bun.CryptoHasher("sha256").update(bytes).digest("hex"), bytes: bytes.length };
    }
    const provider = snapshot.candidate.evidence;
    const confirmed = entry.status === "succeeded" && provider?.following === true && provider.liked === true &&
      provider.reposted === true && Object.values(controls).every(state => state === "already");
    return { code: values["require-reposted"] && !confirmed ? 1 : 0, value: {
      status: values["require-reposted"] && !confirmed ? "not_confirmed" : "observed", persona, observedAt: new Date().toISOString(),
      viewer: viewer.value, postId: entry.postId, targetUsername: entry.targetUsername, permalink, exact, entryStatus: entry.status,
      attemptedAt: entry.attemptedAt, completedAt: entry.completedAt ?? null, actions: entry.actions,
      provider: { following: provider?.following ?? null, liked: provider?.liked ?? null, reposted: provider?.reposted ?? null },
      controls, capture, unrelatedHistorySha256, originalReservationSha256, publicActions: 0, journalWrites: 0,
    } };
  } finally {
    try { await tabs.close(owned.targetId); } finally { try { await tabs.dispose({ closeOwned: false }); } finally { await raw.cdp.close(); } }
  }
}

if (import.meta.main) {
  try {
    const result = await observeReceipt(Bun.argv.slice(2));
    console.log(JSON.stringify(result.value));
    process.exitCode = result.code;
  } catch (error) {
    if (!(error instanceof Error)) throw error;
    console.log(JSON.stringify({ status: "unavailable", reason: error.name, publicActions: 0, journalWrites: 0 }));
    process.exitCode = 1;
  }
}
