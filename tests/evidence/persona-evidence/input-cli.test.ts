import { expect, test } from "bun:test";
import { chmod, lstat, readdir, rename, symlink, writeFile } from "node:fs/promises";
import { runPersonaCli } from "../../../src/review/persona-cli";
import { parsePersonaInput, readPersonaStdin, resolvePersonaInputAuthority } from "../../../src/review/persona-input";
import { inputFixture, NOW } from "./input-fixture";

test("CLI stdin set records real local provenance, deduplicates supplied IDs, and never creates Telegram approval", async () => {
  const f = await inputFixture();
  f.setStdin("coffee designer");
  const args = ["set", "--stdin", "--field", "occupation", "--import-id", "manual-1"];
  expect(await runPersonaCli(args, f.cli)).toBe(0);
  expect(f.stdinReads()).toBe(1);
  expect(f.output[0]).toEqual({ status: "recorded", revision: 1, importId: "manual-1", sourceId: "cli:manual-1:0" });
  expect(JSON.stringify(f.output)).not.toContain("coffee designer");
  const state = await f.store.read(), metadata = JSON.parse((await f.textOf(state.sources[0]!))!);
  expect(metadata).toMatchObject({ transport: "stdin", suppliedImportId: true, uid: process.getuid!(), gid: process.getgid!() });
  expect(metadata.bindingFingerprint).toMatch(/^[a-f0-9]{64}$/);
  expect(state.sources[1]).toMatchObject({ source: "owner-cli", authorId: `uid:${process.getuid!()}`,
    kind: "owner-declaration", origin: "explicit-owner-input", authoredAt: null, observedAt: NOW,
    declaration: { field: "occupation", intent: "set" } });
  expect(JSON.stringify(state)).not.toMatch(/ownerMessage|telegram-owner"|chatId|messageId|approval/);
  expect(await runPersonaCli(args, f.cli)).toBe(0);
  expect(f.output[1]).toMatchObject({ status: "duplicate", revision: 1 });
  f.setStdin("changed job");
  expect(await runPersonaCli(args, f.cli)).toBe(1);
  expect(f.errors.at(-1)).toEqual({ status: "error", reason: "conflict" });
  expect((await f.store.read()).revision).toBe(1);
});

test("input notes remain quoted fiction, controls are excluded, and show is an explicit private read", async () => {
  const f = await inputFixture();
  f.setStdin("occupation coffee uncertain background");
  expect(await runPersonaCli(["input", "--stdin"], f.cli)).toBe(0);
  expect((f.output[0] as { importId: string }).importId).toMatch(/^[a-f0-9-]{36}$/);
  f.setStdin("/model coffee");
  expect(await runPersonaCli(["import", "--stdin", "--import-id", "control"], f.cli)).toBe(0);
  const view = await f.store.view({ question: "occupation coffee", now: NOW });
  expect(view.excerpts).toHaveLength(1);
  expect(view.excerpts[0]).toMatchObject({ label: "declared-note", speech: "uncertain" });
  expect(await runPersonaCli(["show", "--question", "coffee"], f.cli)).toBe(0);
  expect(f.output.at(-1)).toMatchObject({ question: "coffee", excerpts: [{ label: "declared-note" }] });
  expect(await runPersonaCli(["inputs"], f.cli)).toBe(0);
  expect(f.output.at(-1)).toMatchObject({ status: "private_inputs", telegramHistory: "received-updates-only", attachments: "not-collected" });
  expect(JSON.stringify(f.output.at(-1))).not.toContain("uncertain background");
});

test("strict structured declarations allow explicit field setting but no binding, visual, model or approval authority", async () => {
  const f = await inputFixture();
  f.setStdin(JSON.stringify({ version: 1, text: "coffee engineer", declarations: [{ field: "occupation", value: "coffee engineer" }] }));
  expect(await runPersonaCli(["import", "--stdin", "--format", "json", "--import-id", "first"], f.cli)).toBe(0);
  f.setStdin("coffee editor");
  expect(await runPersonaCli(["set", "--stdin", "--field", "occupation", "--import-id", "second"], f.cli)).toBe(0);
  expect((await f.store.view({ question: "occupation", now: NOW })).excerpts.map(row => row.text)).toEqual(["coffee editor"]);
  for (const field of ["look", "model", "approval", "accountId", "credentials", "enabled", "safety"]) {
    f.setStdin(JSON.stringify({ version: 1, text: "private value", declarations: [{ field, value: "private value" }] }));
    expect(await runPersonaCli(["input", "--stdin", "--format", "json"], f.cli)).toBe(1);
  }
  f.setStdin(JSON.stringify({ version: 1, text: "owner says", ownerId: 1001 }));
  expect(await runPersonaCli(["input", "--stdin", "--format", "json"], f.cli)).toBe(1);
  expect((await f.store.read()).revision).toBe(2);
});

test("structured code-point spans identify repeated values and reject ambiguous or false offsets", async () => {
  const f = await inputFixture(), text = "\u{1f642} tea tea";
  const body = (span?: { start: number; end: number }) => JSON.stringify({ version: 1, text,
    declarations: [{ field: "preferences", value: "tea", span }] });
  for (const value of [body(), body({ start: 3, end: 6 }), body({ start: 6, end: 10 }), body({ start: 6, end: 9.5 })]) {
    f.setStdin(value);
    expect(await runPersonaCli(["import", "--stdin", "--format", "json"], f.cli)).toBe(1);
  }
  f.setStdin(body({ start: 6, end: 9 }));
  expect(await runPersonaCli(["import", "--stdin", "--format", "json", "--import-id", "span"], f.cli)).toBe(0);
  expect((await f.store.read()).sources[1]?.declaration?.span).toEqual({ start: 6, end: 9 });
  expect((await f.store.view({ question: "preferences tea", now: NOW })).excerpts[0]).toMatchObject({
    text: "tea", span: { start: 6, end: 9 },
  });
  expect(parsePersonaInput(JSON.stringify({ version: 1, text: "\u{1f642} tea",
    declarations: [{ field: "preferences", value: "tea" }] }), "json").declarations[0]?.span).toEqual({ start: 2, end: 5 });
});

test("explicit corrections retain field and validity scope while ordinary notes never correct facts", async () => {
  const f = await inputFixture();
  f.setStdin(JSON.stringify({ version: 1, text: "engineer train", declarations: [
    { field: "occupation", value: "engineer", intent: "set" }, { field: "commute", value: "train", intent: "set" },
  ] }));
  expect(await runPersonaCli(["import", "--stdin", "--format", "json", "--import-id", "base"], f.cli)).toBe(0);
  f.setStdin("occupation pilot");
  expect(await runPersonaCli(["input", "--stdin", "--import-id", "ordinary-note"], f.cli)).toBe(0);
  const fiction = async (now: number) => (await f.store.view({ question: "occupation commute", now })).excerpts
    .filter(row => row.label === "declared-fiction").map(row => row.text).sort();
  expect(await fiction(NOW)).toEqual(["engineer", "train"]);
  f.setStdin(JSON.stringify({ version: 1, text: "temporary editor", declarations: [{
    field: "occupation", value: "editor", intent: "correct", effectiveFrom: NOW + 1000, effectiveUntil: NOW + 2000,
  }] }));
  expect(await runPersonaCli(["import", "--stdin", "--format", "json", "--import-id", "correction"], f.cli)).toBe(0);
  expect((await f.store.read()).sources.at(-1)?.declaration).toMatchObject({
    field: "occupation", intent: "correct", validFrom: NOW + 1000, validUntil: NOW + 2000, span: { start: 10, end: 16 },
  });
  expect(await fiction(NOW + 999)).toEqual(["engineer", "train"]);
  expect(await fiction(NOW + 1000)).toEqual(["editor", "train"]);
  expect(await fiction(NOW + 2000)).toEqual(["engineer", "train"]);
  expect((await f.store.view({ question: "occupation", now: NOW + 1000 })).excerpts
    .find(row => row.sourceId === "cli:ordinary-note:0")).toMatchObject({ label: "declared-note", speech: "uncertain" });
});

test("stdin is explicit, bounded UTF-8 and rejects secrets without persisting or logging them", async () => {
  const f = await inputFixture();
  for (const text of ["", "\0", "\ud800", "x".repeat(65_537), "Authorization: Bearer private-value",
    `1234567:${"x".repeat(32)}`, 'api_key="private-value"', "password is private-value"]) {
    f.setStdin(text);
    expect(await runPersonaCli(["input", "--stdin"], f.cli)).toBe(1);
  }
  expect(await runPersonaCli(["input"], f.cli)).toBe(1);
  expect(await runPersonaCli(["set", "--stdin", "--field", "model"], f.cli)).toBe(1);
  expect((await f.store.read()).revision).toBe(0);
  expect(await readdir(f.directory + "/blobs")).toEqual([]);
  expect(JSON.stringify([...f.output, ...f.errors])).not.toContain("private-value");
  await expect(readPersonaStdin(new Blob([new Uint8Array([0xc3, 0x28])]).stream())).rejects.toMatchObject({ reason: "invalid_input" });
  await expect(readPersonaStdin(new Blob(["x".repeat(65_537)]).stream())).rejects.toMatchObject({ reason: "invalid_input" });
  expect(parsePersonaInput("ordinary persona background").declarations[0]?.speech).toBe("uncertain");
});

test("CLI uses protected runtime paths and principal, refuses ambient authority and keeps Jieun unbound", async () => {
  const f = await inputFixture();
  f.setStdin("background note");
  for (const processEnv of [
    { ...f.cli.processEnv, SNS_DATA_DIR: f.root }, { ...f.cli.processEnv, SNS_ENV_PATH: f.root + "/other" },
    { ...f.cli.processEnv, THREADS_USER_ID: "999" }, { ...f.cli.processEnv, SNS_PERSONA: "jieun" },
  ]) expect(await runPersonaCli(["input", "--stdin"], { ...f.cli, processEnv })).toBe(1);
  expect(await runPersonaCli(["input", "--stdin", "--persona", "jieun"], f.cli)).toBe(1);
  const { SNS_PERSONA: _persona, ...withoutPersona } = f.env;
  await expect(resolvePersonaInputAuthority({ ...f.cli, environment: async () => withoutPersona }))
    .rejects.toMatchObject({ reason: "runtime_mismatch" });
  await chmod(f.envPath, 0o666);
  await expect(resolvePersonaInputAuthority(f.cli)).rejects.toMatchObject({ reason: "unsafe_authority" });
  await chmod(f.envPath, 0o600);
  await writeFile(f.envPath, "SNS_PERSONA=jieun\nTHREADS_USERNAME=jieun\nSNS_BROWSER_ACCOUNT_ID=333\n", { mode: 0o600 });
  const paths = { ...f.paths, jieun: { ...f.paths.jieun, envPath: f.envPath, dataDir: f.dataDir } };
  // Only one trusted topology row may own a runtime path.
  paths.eunji = { ...paths.eunji, envPath: f.root + "/eunji.env" };
  expect(await runPersonaCli(["input", "--stdin"], { ...f.cli, paths })).toBe(1);
  expect((await f.store.read()).revision).toBe(0);
});

test("shared data permissions stay unchanged while ingress creates only a private child", async () => {
  const f = await inputFixture();
  await chmod(f.dataDir, 0o777);
  const before = await lstat(f.dataDir);
  f.setStdin("private coffee note");
  expect(await runPersonaCli(["input", "--stdin"], f.cli)).toBe(0);
  const after = await lstat(f.dataDir), child = await lstat(f.privateRoot);
  expect({ uid: after.uid, gid: after.gid, mode: after.mode }).toEqual({ uid: before.uid, gid: before.gid, mode: before.mode });
  expect(child.mode & 0o777).toBe(0o700);
  expect(child.uid).toBe(process.getuid!());
  expect((await f.store.read()).revision).toBe(1);
});

test("runtime and data symlinks refuse before input persistence", async () => {
  const f = await inputFixture();
  await rename(f.envPath, f.envPath + ".real");
  await symlink(f.envPath + ".real", f.envPath);
  await expect(resolvePersonaInputAuthority(f.cli)).rejects.toMatchObject({ reason: "unsafe_authority" });
  f.setStdin("coffee note");
  expect(await runPersonaCli(["input", "--stdin"], f.cli)).toBe(1);
  expect((await f.store.read()).revision).toBe(0);
  await rename(f.dataDir, f.dataDir + ".real");
  await symlink(f.dataDir + ".real", f.dataDir);
  // Restore a real authority file so this refusal exercises the data boundary.
  const cli = { ...f.cli, paths: { ...f.paths, eunji: { ...f.paths.eunji, envPath: f.envPath + ".real" } },
    processEnv: { ...f.cli.processEnv, SNS_ENV_PATH: f.envPath + ".real" } };
  expect(await runPersonaCli(["input", "--stdin"], cli)).toBe(1);
  expect(f.errors.at(-1)).toEqual({ status: "error", reason: "unsafe_path" });
});

test("readable runtime secrets and an existing writable private child refuse without changing their modes", async () => {
  const f = await inputFixture();
  f.setStdin("coffee note");
  await chmod(f.envPath, 0o644);
  expect(await runPersonaCli(["input", "--stdin"], f.cli)).toBe(1);
  expect(f.errors.at(-1)).toEqual({ status: "error", reason: "unsafe_authority" });
  expect((await lstat(f.envPath)).mode & 0o777).toBe(0o644);
  await chmod(f.envPath, 0o600);
  await chmod(f.privateRoot, 0o777);
  expect(await runPersonaCli(["input", "--stdin"], f.cli)).toBe(1);
  expect(f.errors.at(-1)).toEqual({ status: "error", reason: "unsafe_path" });
  expect((await lstat(f.privateRoot)).mode & 0o777).toBe(0o777);
});
