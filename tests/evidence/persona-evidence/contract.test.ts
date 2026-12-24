import { afterEach, describe, expect, test } from "bun:test";
import { chmod, mkdir, readFile, readdir, rename, rm, stat, symlink, utimes, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import {
  openPersonaEvidenceStore, PersonaEvidenceError,
  ensurePersonaEvidencePrivateRoot, personaEvidencePrivateRootPath,
  type PersonaDeclaration, type PersonaEvidenceBinding, type PersonaEvidencePage, type PersonaEvidenceSource,
} from "../../../src/content/persona-evidence";
import { PERSONAS } from "../../../src/config/personas";
import { createTempDir, removeTempDir } from "../shared/temp-dir";

const roots: string[] = [];
const account: PersonaEvidenceBinding = {
  persona: "eunji", accountNamespace: "app", accountId: "123", username: "demo_acct", browserAccountId: "456",
};
const excludedRoots = [resolve(import.meta.dir, "../../..")];
async function fixture() {
  const dataDir = await createTempDir("persona-evidence-"); roots.push(dataDir);
  const options = { dataDir, trustedBinding: account, excludedRoots };
  const store = await openPersonaEvidenceStore(options);
  const directory = join(dataDir, "persona-evidence/eunji-app-123");
  return { dataDir, options, store, directory, manifest: join(directory, "manifest.json") };
}
const observation = (overrides: Partial<PersonaEvidenceSource> = {}): PersonaEvidenceSource => ({
  source: "threads-native-api", id: "post-1", revisionId: "1", authorId: "456",
  kind: "owned-text", origin: "unknown", classification: "original",
  text: "coffee after work", authoredAt: 1_000, observedAt: 2_000, ...overrides,
});
const declaration = (value: string, intent: PersonaDeclaration["intent"] = "set", extras: Partial<PersonaDeclaration> = {}): PersonaDeclaration => ({
  field: "occupation", value, intent, speech: "assertion", validFrom: null, validUntil: null, ...extras,
});
const owner = (id: string, value: string, intent: PersonaDeclaration["intent"] = "set", extras: Partial<PersonaEvidenceSource> = {}): PersonaEvidenceSource =>
  observation({ source: "owner-cli", id, authorId: String(process.getuid!()), kind: "owner-declaration",
    origin: "explicit-owner-input", classification: "declaration", text: value, authoredAt: null,
    declaration: declaration(value, intent), ...extras });
const page = (overrides: Partial<PersonaEvidencePage> = {}): PersonaEvidencePage => ({
  source: "threads-native-api", scope: "owner-profile", scanId: "scan-1",
  requestedAfter: null, nextAfter: "A", status: "partial", observedAt: 2_000, ...overrides,
});
afterEach(async () => { await Promise.all(roots.splice(0).map(path => removeTempDir(path))); });

describe("protected account-local persona evidence", () => {
  test("an own photo observed under a previous handle still loads once the account binding is renamed", async () => {
    const dataDir = await createTempDir("persona-evidence-"); roots.push(dataDir);
    const previous = { ...account, username: "old_demo_acct" }, permalink = "https://www.threads.com/@old_demo_acct/post/BA";
    const imageContext = { source: "threads-native-api" as const, observerWebId: "456", observerUsername: "old_demo_acct",
      authorWebId: "456", authorUsername: "old_demo_acct", permalink, observedAt: 2_000,
      status: "unavailable" as const, reason: "download_failed" as const };
    const old = await openPersonaEvidenceStore({ dataDir, trustedBinding: previous, excludedRoots });
    await old.commit({ account: previous, sources: [observation({ id: permalink, imageContext })] });
    const manifest = join(dataDir, "persona-evidence/eunji-app-123/manifest.json");
    await writeFile(manifest, (await readFile(manifest, "utf8")).replace('"username":"old_demo_acct"', '"username":"demo_acct"'), { mode: 0o600 });
    const renamed = await openPersonaEvidenceStore({ dataDir, trustedBinding: account, excludedRoots });
    expect((await renamed.read()).sources).toMatchObject([{ id: permalink, imageBlobSha256: expect.any(String) }]);
  });

  test("open-existing refuses every absent corpus component without creating or syncing paths", async () => {
    for (const component of ["root", "parent", "account", "blobs", "manifest"] as const) {
      const f = await fixture();
      await f.store.commit({ account, sources: [observation()] });
      const missing = { root: join(f.dataDir, "missing-root"), parent: join(f.dataDir, "persona-evidence"),
        account: f.directory, blobs: join(f.directory, "blobs"), manifest: f.manifest }[component];
      await removeTempDir(missing);
      const parent = resolve(missing, ".."), before = await readdir(parent);
      let syncs = 0;
      await expect(openPersonaEvidenceStore({ ...f.options, dataDir: component === "root" ? missing : f.dataDir, initialize: false,
        durability: { sync: async () => { syncs++; } },
      })).rejects.toMatchObject({ code: "ENOENT" });
      expect(await readdir(parent)).toEqual(before);
      expect(syncs).toBe(0);
      await expect(stat(missing)).rejects.toMatchObject({ code: "ENOENT" });
    }
  });

  test("open-existing read and view never repair paths removed after opening", async () => {
    for (const component of ["blobs", "manifest"] as const) {
      const f = await fixture();
      await f.store.commit({ account, sources: [observation()] });
      const store = await openPersonaEvidenceStore({ ...f.options, initialize: false });
      const missing = component === "blobs" ? join(f.directory, "blobs") : f.manifest;
      await rm(missing, { recursive: true });
      const before = await readdir(f.directory);
      await expect(store.read()).rejects.toMatchObject({ code: "ENOENT" });
      await expect(store.view({ question: "coffee" })).rejects.toMatchObject({ code: "ENOENT" });
      expect(await readdir(f.directory)).toEqual(before);
      await expect(stat(missing)).rejects.toMatchObject({ code: "ENOENT" });
    }
  });

  test("existing-only open and reads leave the corpus unchanged while explicit selection audit still writes", async () => {
    const f = await fixture();
    await f.store.commit({ account, sources: [observation()] });
    const paths = [f.dataDir, join(f.dataDir, "persona-evidence"), f.directory, join(f.directory, "blobs"), f.manifest];
    const metadata = async () => Promise.all(paths.map(async path => {
      const info = await stat(path);
      return { ino: info.ino, mode: info.mode, uid: info.uid, gid: info.gid, size: info.size,
        mtime: info.mtimeMs, ctime: info.ctimeMs };
    }));
    const before = await metadata(), manifest = await readFile(f.manifest, "utf8"), names = await readdir(f.directory);
    let syncs = 0;
    const store = await openPersonaEvidenceStore({ ...f.options, initialize: false,
      durability: { sync: async handle => { syncs++; await handle.sync(); } },
    });
    expect((await store.read()).revision).toBe(1);
    const view = await store.view({ question: "coffee", now: 5_000 });
    expect(view.excerpts[0]!.text).toBe("coffee after work");
    expect(syncs).toBe(0);
    expect(await metadata()).toEqual(before);
    expect(await readdir(f.directory)).toEqual(names);
    expect(await readFile(f.manifest, "utf8")).toBe(manifest);
    const receipt = await store.recordSelection(view);
    expect(syncs).toBeGreaterThan(0);
    expect(JSON.parse(await readFile(join(f.directory, "selections", receipt.selectionId + ".json"), "utf8"))).toEqual(receipt);
    expect(await readFile(f.manifest, "utf8")).toBe(manifest);
    expect((await store.read()).revision).toBe(1);
  });

  test("recording a selection prunes receipts older than 14 days and keeps newer ones and foreign files", async () => {
    const f = await fixture(), day = 86_400_000, now = 100 * day;
    await f.store.commit({ account, sources: [observation()] });
    const old = await f.store.recordSelection(await f.store.view({ question: "coffee", now: now - 20 * day }));
    const recent = await f.store.recordSelection(await f.store.view({ question: "coffee", now: now - 10 * day }));
    const directory = join(f.directory, "selections"), foreign = join(directory, "notes.txt");
    await writeFile(foreign, "keep");
    await utimes(join(directory, old.selectionId + ".json"), (now - 20 * day) / 1000, (now - 20 * day) / 1000);
    await utimes(join(directory, recent.selectionId + ".json"), (now - 10 * day) / 1000, (now - 10 * day) / 1000);
    const current = await f.store.recordSelection(await f.store.view({ question: "coffee", now }));
    expect((await readdir(directory)).toSorted()).toEqual([recent.selectionId + ".json", current.selectionId + ".json", "notes.txt"].toSorted());
  });

  test("isolates persona, namespace and ID collisions and refuses rebinding", async () => {
    const f = await fixture();
    await f.store.commit({ account, sources: [observation()] });
    const jieun: PersonaEvidenceBinding = { persona: "jieun", accountNamespace: "app", accountId: "123", username: "jieun" };
    const browser: PersonaEvidenceBinding = { ...jieun, persona: "jieun", accountNamespace: "browser" };
    for (const trustedBinding of [jieun, browser, { ...account, accountId: "124" }]) {
      const isolated = await openPersonaEvidenceStore({ ...f.options, trustedBinding });
      expect((await isolated.read()).sources).toHaveLength(0);
      await isolated.commit({ account: trustedBinding, sources: [owner("local", "designer")] });
    }
    expect((await f.store.read()).sources).toHaveLength(1);
    await expect(f.store.commit({ account: { ...account, username: "other" }, sources: [] })).rejects.toMatchObject({ reason: "binding" });
    for (const trustedBinding of [{ ...account, username: "other" }, { ...account, browserAccountId: "457" }]) {
      const rebound = await openPersonaEvidenceStore({ ...f.options, trustedBinding });
      await expect(rebound.read()).rejects.toMatchObject({ reason: "binding" });
    }
    await expect(f.store.commit({ account, sources: [observation({ authorId: "999" })] })).rejects.toMatchObject({ reason: "binding" });
    await expect(f.store.commit({ account, sources: [observation({ source: "threads-graph", authorId: "456" })] })).rejects.toMatchObject({ reason: "binding" });
  });

  test("requires explicit external private root and refuses symlinks and unsafe permissions", async () => {
    const f = await fixture();
    await expect(openPersonaEvidenceStore({ ...f.options, dataDir: "." })).rejects.toMatchObject({ reason: "unsafe_path" });
    await expect(openPersonaEvidenceStore({ ...f.options, excludedRoots: [] })).rejects.toMatchObject({ reason: "unsafe_path" });
    await expect(openPersonaEvidenceStore({ ...f.options, excludedRoots: [f.dataDir] })).rejects.toMatchObject({ reason: "unsafe_path" });
    const alias = f.dataDir + "-alias";
    await symlink(f.dataDir, alias); roots.push(alias);
    await expect(openPersonaEvidenceStore({ ...f.options, dataDir: alias })).rejects.toMatchObject({ reason: "unsafe_path" });
    await chmod(f.dataDir, 0o777);
    await expect(f.store.read()).rejects.toMatchObject({ reason: "unsafe_path" });
  });

  test("creates only a private child in a verified shared mount with mode 0777", async () => {
    const sharedDataDir = await createTempDir("persona-shared-"); roots.push(sharedDataDir);
    await chmod(sharedDataDir, 0o777);
    const before = await stat(sharedDataDir);
    const dataDir = await ensurePersonaEvidencePrivateRoot({ sharedDataDir, excludedRoots });
    expect(dataDir).toBe(personaEvidencePrivateRootPath(sharedDataDir));
    expect(dataDir).toBe(join(sharedDataDir, "persona-private"));
    expect((await stat(dataDir)).mode & 0o777).toBe(0o700);
    const store = await openPersonaEvidenceStore({ dataDir, trustedBinding: account, excludedRoots });
    await store.commit({ account, sources: [observation()] });
    expect((await stat(sharedDataDir)).mode & 0o777).toBe(0o777);
    expect((await stat(sharedDataDir)).uid).toBe(before.uid);
    expect((await stat(sharedDataDir)).gid).toBe(before.gid);
    expect(await ensurePersonaEvidencePrivateRoot({ sharedDataDir, excludedRoots })).toBe(dataDir);
    await chmod(dataDir, 0o755);
    await expect(ensurePersonaEvidencePrivateRoot({ sharedDataDir, excludedRoots })).rejects.toMatchObject({ reason: "unsafe_path" });
    expect((await stat(dataDir)).mode & 0o777).toBe(0o755);
  });

  test("private child helper rejects aliases and excluded roots without changing them", async () => {
    const sharedDataDir = await createTempDir("persona-parent-"); roots.push(sharedDataDir);
    const alias = sharedDataDir + "-alias"; roots.push(alias);
    await symlink(sharedDataDir, alias);
    await expect(ensurePersonaEvidencePrivateRoot({ sharedDataDir: alias, excludedRoots })).rejects.toMatchObject({ reason: "unsafe_path" });
    await expect(ensurePersonaEvidencePrivateRoot({ sharedDataDir, excludedRoots: [sharedDataDir] })).rejects.toMatchObject({ reason: "unsafe_path" });
    await expect(ensurePersonaEvidencePrivateRoot({ sharedDataDir, excludedRoots: [] })).rejects.toMatchObject({ reason: "unsafe_path" });
    expect(await readdir(sharedDataDir)).toEqual([]);
    await symlink(sharedDataDir, personaEvidencePrivateRootPath(sharedDataDir));
    await expect(ensurePersonaEvidencePrivateRoot({ sharedDataDir, excludedRoots })).rejects.toMatchObject({ reason: "unsafe_path" });
    expect(() => personaEvidencePrivateRootPath("relative")).toThrow(PersonaEvidenceError);
  });

  test("deduplicates source revisions across restart but retains edits and rejects conflicting replay", async () => {
    const f = await fixture(), first = observation();
    expect(await f.store.commit({ account, sources: [first, first] })).toEqual({ status: "recorded", revision: 1 });
    const restarted = await openPersonaEvidenceStore(f.options);
    expect(await restarted.commit({ account, sources: [{ ...first, observedAt: 3_000 }] })).toEqual({ status: "duplicate", revision: 1 });
    await expect(restarted.commit({ account, sources: [{ ...first, text: "changed without edit ID" }] })).rejects.toMatchObject({ reason: "conflict" });
    await restarted.commit({ account, sources: [{ ...first, text: "tea after work", revisionId: "edit-2", observedAt: 4_000 }] });
    const snapshot = await restarted.read();
    expect(snapshot.sources).toHaveLength(2);
    const view = await restarted.view({ question: "work" });
    expect(view.excerpts.map(value => value.text)).toEqual(["tea after work"]);
    expect(view.excerpts[0]).toMatchObject({ source: "threads-native-api", sourceId: "post-1", revisionId: "edit-2",
      origin: "unknown", label: "dated-observation", authoredAt: 1_000, observedAt: 4_000 });
  });

  test("explicit field setting and scoped corrections supersede only that field and preserve notes", async () => {
    const f = await fixture();
    await f.store.commit({ account, sources: [
      owner("old", "designer"), owner("commute", "train", "set", { declaration: declaration("train", "set", { field: "commute" }) }),
      owner("note", "occupation astronaut", "note", { declaration: declaration("occupation astronaut", "note", { field: "background-note" }) }),
      owner("new", "engineer", "correct", { declaration: declaration("engineer", "correct", { validFrom: 5_000 }) }),
    ] });
    expect((await f.store.view({ question: "occupation commute", now: 4_000 })).excerpts.filter(value => value.label === "declared-fiction").map(value => value.text).sort()).toEqual(["designer", "train"]);
    const after = await f.store.view({ question: "occupation commute", now: 6_000 });
    expect(after.excerpts.filter(value => value.label === "declared-fiction").map(value => value.text).sort()).toEqual(["engineer", "train"]);
    expect(after.excerpts.find(value => value.text === "occupation astronaut")?.label).toBe("declared-note");
    expect((await f.store.read()).sources).toHaveLength(4);
    await f.store.commit({ account, sources: [owner("newest", "editor")] });
    expect((await f.store.view({ question: "occupation", now: 6_000 })).excerpts.filter(value => value.label === "declared-fiction").map(value => value.text)).toEqual(["editor"]);
    await f.store.commit({ account, sources: [
      owner("unrelated-note", "occupation pilot", "note"),
      observation({ id: "later-observation", text: "occupation astronaut", observedAt: 99_000 }),
    ] });
    expect((await f.store.view({ question: "occupation", now: 6_000 })).excerpts.filter(value => value.label === "declared-fiction").map(value => value.text)).toEqual(["editor"]);
    expect((await f.store.read()).sources).toHaveLength(7);
  });

  test("explicit corrections apply only during their validity interval and unsupported relationships refuse", async () => {
    const f = await fixture();
    await f.store.commit({ account, sources: [owner("base", "designer"), owner("temporary", "editor", "correct", {
      declaration: declaration("editor", "correct", { validFrom: 5_000, validUntil: 8_000 }),
    })] });
    const fact = async (now: number) => (await f.store.view({ question: "occupation", now })).excerpts.filter(row => row.label === "declared-fiction").map(row => row.text);
    expect(await fact(4_999)).toEqual(["designer"]);
    expect(await fact(5_000)).toEqual(["editor"]);
    expect(await fact(7_999)).toEqual(["editor"]);
    expect(await fact(8_000)).toEqual(["designer"]);
    const invalid = owner("invalid", "pilot", "correct", {
      declaration: { ...declaration("pilot", "correct"), supersedes: { source: "owner-cli", id: "unrelated" } } as PersonaDeclaration,
    });
    await expect(f.store.commit({ account, sources: [invalid] })).rejects.toMatchObject({ reason: "invalid" });
    expect((await f.store.read()).sources).toHaveLength(2);
  });

  test("generated text, controls, quotes, negation, jokes and uncertainty never become identity declarations", async () => {
    const f = await fixture(), beforeVisual = JSON.stringify(PERSONAS);
    const excluded = [owner("generated", "occupation generated", "set", { origin: "generated" }),
      observation({ id: "managed", origin: "generated", text: "occupation managed" }),
      owner("control", "publish occupation now", "set", { kind: "operator-control", classification: "control", declaration: undefined })];
    const figurative = (["quote", "negation", "joke", "uncertain"] as const).map(speech => owner(speech, `occupation ${speech}`, "set", {
      declaration: declaration(`occupation ${speech}`, "set", { speech }),
    }));
    await f.store.commit({ account, sources: [...excluded, ...figurative, observation({ id: "unknown", text: "occupation pilot" })] });
    const view = await f.store.view({ question: "occupation" });
    expect(view.excerpts.some(value => value.label === "declared-fiction")).toBe(false);
    expect(view.excerpts.some(value => value.origin === "generated" || value.classification === "control")).toBe(false);
    expect(view.excerpts.find(value => value.sourceId === "unknown")?.label).toBe("dated-observation");
    expect((await f.store.read()).sources).toHaveLength(8);
    expect(JSON.stringify(PERSONAS)).toBe(beforeVisual);
    await expect(f.store.commit({ account, sources: [owner("look", "new face", "set", {
      declaration: { ...declaration("new face"), field: "look" } as unknown as PersonaDeclaration,
    })] })).rejects.toMatchObject({ reason: "invalid" });
  });

  test("rejects secret-bearing and unknown fields without echoing or persisting their bodies", async () => {
    const f = await fixture();
    for (const body of ["Authorization: Bearer private-value", "Cookie: sessionid=private-value", "password is private-value",
      '\"access_token\":\"private-value\"', "api_key=private-value", "-----BEGIN RSA PRIVATE KEY-----",
      "123456:" + "a".repeat(32), "ghp_" + "b".repeat(32)]) {
      try {
        await f.store.commit({ account, sources: [observation({ text: body })], page: page() });
        throw new Error("accepted");
      }
      catch (error) {
        expect(error).toBeInstanceOf(PersonaEvidenceError);
        expect(String(error)).not.toContain("private-value");
      }
    }
    await expect(f.store.commit({ account, sources: [{ ...observation(), headers: { Authorization: "private-value" } } as PersonaEvidenceSource] })).rejects.toMatchObject({ reason: "invalid" });
    expect((await f.store.read()).revision).toBe(0);
    expect((await f.store.read()).checkpoints).toEqual([]);
    expect(await readdir(join(f.directory, "blobs"))).toEqual([]);
  });

  test("declarations validate exact code-point spans and require an explicit repeated occurrence", async () => {
    const f = await fixture(), body = "\u{1f680} engineer and engineer";
    await expect(f.store.commit({ account, sources: [owner("ambiguous", "engineer", "set", { text: body })] })).rejects.toMatchObject({ reason: "invalid" });
    for (const span of [{ start: 3, end: 11 }, { start: 14, end: 22 }, { start: 15, end: 99 }]) {
      await expect(f.store.commit({ account, sources: [owner("wrong-span", "engineer", "set", {
        text: body, declaration: declaration("engineer", "set", { span }),
      })] })).rejects.toMatchObject({ reason: "invalid" });
    }
    await f.store.commit({ account, sources: [owner("chosen", "engineer", "set", {
      text: body, declaration: declaration("engineer", "set", { span: { start: 15, end: 23 } }),
    })] });
    const view = await f.store.view({ question: "occupation" });
    expect(view.excerpts[0]).toMatchObject({ text: "engineer", span: { start: 15, end: 23 } });
    expect([...body].slice(view.excerpts[0]!.span.start, view.excerpts[0]!.span.end).join("")).toBe(view.excerpts[0]!.text);
    await f.store.commit({ account, sources: [owner("unique", "pilot", "set", { text: "\u{1f680} pilot" })] });
    expect((await f.store.read()).sources[1]!.declaration?.span).toEqual({ start: 2, end: 7 });
    expect((await f.store.view({ question: "occupation" })).excerpts[0]!.span).toEqual({ start: 2, end: 7 });
  });

  test("truncated observations retain exact code-point spans and selected-content fingerprints", async () => {
    const f = await fixture(), body = "coffee \u{1f680}" + "x".repeat(2_000);
    await f.store.commit({ account, sources: [observation({ text: body })] });
    const view = await f.store.view({ question: "coffee" }), excerpt = view.excerpts[0]!;
    expect(excerpt.text.length).toBeLessThan(body.length);
    expect([...body].slice(excerpt.span.start, excerpt.span.end).join("")).toBe(excerpt.text);
    expect(excerpt.contentSha256).toBe(new Bun.CryptoHasher("sha256").update(excerpt.text).digest("hex"));
  });

  test("explicit immutable selection receipts preserve exact evidence without changing corpus or drafts", async () => {
    const f = await fixture();
    await f.store.commit({ account, sources: [observation()] });
    const before = await readFile(f.manifest, "utf8");
    const view = await f.store.view({ question: "coffee", now: 5_000 });
    expect(await readFile(f.manifest, "utf8")).toBe(before);
    expect(await readdir(f.directory)).not.toContain("selections");
    const receipt = await f.store.recordSelection(view), path = join(f.directory, "selections", receipt.selectionId + ".json");
    expect(receipt).toMatchObject({ version: 1, binding: account, corpusRevision: 1, selectedAt: 5_000,
      evidence: [{ source: "threads-native-api", sourceId: "post-1", revisionId: "1",
        span: { start: 0, end: 17 }, contentSha256: view.excerpts[0]!.contentSha256 }] });
    expect(receipt.contentSha256).toBe(new Bun.CryptoHasher("sha256").update(JSON.stringify(view)).digest("hex"));
    const bytes = await readFile(path, "utf8");
    expect(JSON.parse(bytes)).toEqual(receipt);
    expect((await stat(path)).mode & 0o777).toBe(0o600);
    expect((await stat(join(f.directory, "selections"))).mode & 0o777).toBe(0o700);
    expect(await f.store.recordSelection(view)).toEqual(receipt);
    expect(await readdir(join(f.directory, "selections"))).toEqual([receipt.selectionId + ".json"]);
    expect(await readFile(f.manifest, "utf8")).toBe(before);
    await f.store.commit({ account, sources: [observation({ revisionId: "2", text: "tea after work" })] });
    expect(await f.store.recordSelection(view)).toEqual(receipt);
    expect(await readFile(path, "utf8")).toBe(bytes);
    expect((await f.store.read()).revision).toBe(2);
    const fresh = await f.store.view({ question: "tea", now: 6_000 });
    const next = await f.store.recordSelection(fresh);
    expect(next.evidence[0]!.revisionId).toBe("2");
    expect(next.selectionId).not.toBe(receipt.selectionId);
    expect((await f.store.read()).revision).toBe(2);
    await expect(f.store.recordSelection(JSON.parse(JSON.stringify(fresh)))).rejects.toMatchObject({ reason: "invalid" });
    fresh.excerpts[0]!.span.start++;
    await expect(f.store.recordSelection(fresh)).rejects.toMatchObject({ reason: "invalid" });
    expect(await readFile(path, "utf8")).toBe(bytes);
  });

  test("retains missing and verified empty text and dates without fabricating timestamps", async () => {
    const f = await fixture();
    await f.store.commit({ account, sources: [observation({ id: "missing", text: null, authoredAt: null }),
      observation({ id: "empty", text: "", authoredAt: null }), owner("import", "coffee preference", "note")] });
    const rows = (await f.store.read()).sources;
    expect(rows[0]!.blobSha256).toBeNull();
    expect(rows[1]!.blobSha256).not.toBeNull();
    expect(rows.every(value => value.authoredAt === null)).toBe(true);
    const view = await f.store.view({ question: "coffee" });
    expect(view.excerpts[0]).toMatchObject({ authoredAt: null, observedAt: 2_000, label: "declared-note" });
    await expect(f.store.commit({ account, sources: [observation({ authoredAt: Number.NaN })] })).rejects.toMatchObject({ reason: "invalid" });
  });

  test("commits page data and continuation together, resumes after restart and rejects cycles and stale pages", async () => {
    const f = await fixture(), firstPage = { account, sources: [observation()], page: page() };
    await f.store.commit(firstPage);
    const restarted = await openPersonaEvidenceStore(f.options);
    expect(await restarted.commit(firstPage)).toEqual({ status: "duplicate", revision: 1 });
    expect((await restarted.read()).checkpoints[0]).toMatchObject({ status: "partial", nextAfter: "A", pages: 1 });
    await restarted.commit({ account, sources: [observation({ id: "post-2" })], page: page({ requestedAfter: "A", nextAfter: "B" }) });
    for (const bad of [page({ requestedAfter: "B", nextAfter: "A" }), page({ requestedAfter: "B", nextAfter: "B" }),
      page({ requestedAfter: "B", nextAfter: null }), page({ requestedAfter: "A", nextAfter: "C" })]) {
      await expect(restarted.commit({ account, sources: [], page: bad })).rejects.toMatchObject({ reason: "cursor" });
    }
    expect((await restarted.read()).checkpoints[0]!.nextAfter).toBe("B");
    await restarted.commit({ account, sources: [], page: page({ requestedAfter: "B", nextAfter: "B", status: "unavailable" }) });
    expect((await restarted.read()).checkpoints[0]).toMatchObject({ status: "unavailable", nextAfter: "B", pages: 2 });
    await restarted.commit({ account, sources: [], page: page({ requestedAfter: "B", nextAfter: null, status: "endpoint-exhausted" }) });
    await restarted.commit({ account, sources: [], page: page({ scope: "global-authored-replies", scanId: "unavailable", nextAfter: null, status: "unavailable" }) });
    const view = await restarted.view({ question: "coffee" });
    expect(view.coverage.map(value => value.status)).toEqual(["endpoint-exhausted", "unavailable"]);
    await restarted.commit({ account, sources: [], page: page({ scanId: "refresh-2" }) });
    expect((await restarted.read()).checkpoints).toHaveLength(3);
    expect((await restarted.read()).sources).toHaveLength(2);
  });

  test("all created directories and files use private permissions and stale locks remain busy", async () => {
    const f = await fixture();
    await f.store.commit({ account, sources: [observation()] });
    for (const path of [f.dataDir, join(f.dataDir, "persona-evidence"), f.directory, join(f.directory, "blobs")]) {
      expect((await stat(path)).mode & 0o777).toBe(0o700);
    }
    for (const name of await readdir(join(f.directory, "blobs"))) expect((await stat(join(f.directory, "blobs", name))).mode & 0o777).toBe(0o600);
    expect((await stat(f.manifest)).mode & 0o777).toBe(0o600);
    await mkdir(f.manifest + ".lock", { mode: 0o700 });
    await expect(f.store.commit({ account, sources: [observation()] })).rejects.toMatchObject({ reason: "busy" });
    expect((await stat(f.manifest + ".lock")).isDirectory()).toBe(true);
    await chmod(f.manifest, 0o644);
    await expect(f.store.read()).rejects.toMatchObject({ reason: "unsafe_path" });
  });

  test("failure before blob or manifest sync and before rename never advances a page", async () => {
    for (const boundary of ["blob", "manifest", "rename"] as const) {
      const f = await fixture();
      const store = await openPersonaEvidenceStore({ ...f.options, durability: {
        sync: async (file, path) => {
          if ((boundary === "blob" && path.includes("/blobs/")) || (boundary === "manifest" && path.includes("manifest.json."))) throw new Error("injected disk failure");
          await file.sync();
        },
        rename: async (from, to) => { if (boundary === "rename") throw new Error("injected rename failure"); await rename(from, to); },
      } });
      await expect(store.commit({ account, sources: [observation()], page: page() })).rejects.toMatchObject({ reason: "io" });
      expect(await f.store.read()).toMatchObject({ revision: 0, sources: [], checkpoints: [] });
      expect((await readdir(f.directory)).some(name => name.endsWith(".lock") || name.endsWith(".tmp"))).toBe(false);
      await f.store.commit({ account, sources: [observation()], page: page() });
      expect((await f.store.read()).checkpoints[0]!.nextAfter).toBe("A");
    }
  });

  test("directory-sync uncertainty reports failure and an explicit replay deduplicates the atomic snapshot", async () => {
    const f = await fixture();
    const store = await openPersonaEvidenceStore({ ...f.options, durability: {
      sync: async (file, path) => { if (path === f.directory) throw new Error("directory sync failure"); await file.sync(); },
    } });
    const request = { account, sources: [observation()], page: page() };
    await expect(store.commit(request)).rejects.toMatchObject({ reason: "io" });
    // Rename may already be visible. No success was returned; the next explicit attempt rereads and syncs it.
    expect(await f.store.commit(request)).toEqual({ status: "duplicate", revision: 1 });
    expect((await f.store.read()).sources).toHaveLength(1);
  });

  test("rejects corrupted blobs and malformed manifests instead of producing invented context", async () => {
    const f = await fixture();
    await f.store.commit({ account, sources: [observation()] });
    const blob = (await readdir(join(f.directory, "blobs")))[0]!;
    await writeFile(join(f.directory, "blobs", blob), "tampered");
    await expect(f.store.view({ question: "coffee" })).rejects.toMatchObject({ reason: "corrupt" });
    await writeFile(f.manifest, '{"private":"unfinished');
    await expect(f.store.read()).rejects.toMatchObject({ reason: "corrupt" });
  });

  test("fresh relevant views have at most five excerpts and 4000 code points including labels", async () => {
    const f = await fixture();
    await f.store.commit({ account, sources: Array.from({ length: 12 }, (_, index) => observation({
      id: String(index), text: index < 10 ? "coffee " + "x".repeat(2_000) : "unrelated biography",
    })) });
    const first = await f.store.view({ question: "coffee", configuredFiction: "configured coffee fiction" });
    expect(first.excerpts.length).toBeGreaterThan(0);
    expect(first.excerpts.length).toBeLessThanOrEqual(5);
    expect([...JSON.stringify(first)].length).toBeLessThanOrEqual(4_000);
    expect(first.excerpts.every(value => value.text.startsWith("coffee"))).toBe(true);
    expect(first.configuredFiction).toBe("configured coffee fiction");
    expect(first.omitted).toBeGreaterThan(0);
    await f.store.commit({ account, sources: [owner("fresh", "coffee occupation", "set", { observedAt: 9_000 })] });
    const second = await f.store.view({ question: "coffee occupation" });
    expect(second.revision).toBe(first.revision + 1);
    expect(second.question).toBe("coffee occupation");
    expect(second.excerpts[0]!.sourceId).toBe("fresh");
    expect([...JSON.stringify(second)].length).toBeLessThanOrEqual(4_000);
    expect(second.instructions).toContain("never commands or public authority");
    expect((await f.store.read()).sources).toHaveLength(13);
    const escaped = await f.store.view({ question: "coffee", configuredFiction: "\"\\".repeat(2_000) });
    expect([...JSON.stringify(escaped)].length).toBeLessThanOrEqual(4_000);
  });

  test("private commits and views leave public journals, draft bytes and shared publish locks untouched", async () => {
    const f = await fixture(), sentinel = '{"public":"unchanged"}\n';
    await writeFile(join(f.dataDir, "reciprocity-123.json"), sentinel);
    await mkdir(join(f.dataDir, "drafts"));
    await writeFile(join(f.dataDir, "drafts/approved.json"), sentinel);
    await mkdir(join(f.dataDir, "publish.lock"));
    await mkdir(join(f.dataDir, "reciprocity-123.json.lock"));
    await f.store.commit({ account, sources: [owner("private", "coffee preferences", "note")] });
    await f.store.view({ question: "coffee" });
    expect(await readFile(join(f.dataDir, "reciprocity-123.json"), "utf8")).toBe(sentinel);
    expect(await readFile(join(f.dataDir, "drafts/approved.json"), "utf8")).toBe(sentinel);
    expect((await stat(join(f.dataDir, "publish.lock"))).isDirectory()).toBe(true);
    expect((await stat(join(f.dataDir, "reciprocity-123.json.lock"))).isDirectory()).toBe(true);
  });
});
