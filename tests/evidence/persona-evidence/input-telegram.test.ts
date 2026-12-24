import { expect, test } from "bun:test";
import { mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { acquireFileLock } from "../../../src/config/file-lock";
import { ensurePersonaEvidencePrivateRoot, openPersonaEvidenceStore } from "../../../src/content/persona-evidence";
import { runReviewButtons } from "../../../src/review/review-buttons-cli";
import { recordTelegramPersonaInput } from "../../../src/review/persona-input";
import { resolveReviewRuntime } from "../../../src/review/review-publish";
import { validateReviewAuthorization } from "../../../src/review/review";
import { BOT, inputFixture, NOW, offeredCandidate, personaUpdate } from "./input-fixture";

test("one dedicated verified poller accepts explicit owner/topic commands with actual provenance and no sends", async () => {
  const f = await inputFixture();
  const text = "/persona@" + BOT.toUpperCase() + " " + JSON.stringify({
    version: 1, text: "coffee engineer", declarations: [{ field: "occupation", value: "coffee engineer" }],
  });
  f.incoming.push(personaUpdate(100, text));
  expect(await runReviewButtons(["poll"], f.buttons)).toMatchObject({ code: 0,
    value: { offset: 101, inputs: [{ disposition: "accepted", status: "recorded" }] } });
  expect(f.calls.map(call => call.method)).toEqual(["getMe", "getUpdates"]);
  expect(f.calls[1]?.payload.allowed_updates).toEqual(["callback_query", "message", "edited_message"]);
  const state = await f.store.read(), metadata = JSON.parse((await f.textOf(state.sources[0]!))!);
  expect(metadata).toMatchObject({ botId: "9999", botUsername: BOT, updateId: 100, messageId: 31, senderId: "1001",
    chatId: "-1005555555", threadId: 5, messageDate: NOW / 1000, editDate: null, edited: false,
    history: "received-updates-only", attachments: "not-collected", disposition: "accepted" });
  expect(state.sources[1]).toMatchObject({ source: "telegram-owner-persona", authorId: "1001", authoredAt: NOW,
    id: "tg:9999:-1005555555:31:0", revisionId: "update:100", declaration: { field: "occupation" } });
  expect((await f.store.view({ question: "occupation", now: NOW })).excerpts[0]).toMatchObject({ label: "declared-fiction" });
  expect(JSON.stringify(state)).not.toMatch(/ownerMessage|approval|callback/);
  expect(JSON.parse(await readFile(f.offsetPath, "utf8"))).toMatchObject({ version: 3, offset: 101, botId: "9999" });
});

test.each([
  ["wrong owner", { from: { id: 2002, is_bot: false } }, "owner"],
  ["bot sender", { from: { id: 1001, is_bot: true } }, "sender"],
  ["anonymous sender", { sender_chat: { id: -1005555555 } }, "sender"],
  ["foreign room", { chat: { id: -1006666666, type: "supergroup", is_forum: true } }, "chat"],
  ["nonnumeric room", { chat: { id: "-1005555555", type: "supergroup", is_forum: true } }, "chat"],
  ["ordinary group", { chat: { id: -1005555555, type: "group", is_forum: false } }, "chat"],
  ["nonforum", { chat: { id: -1005555555, type: "supergroup", is_forum: false } }, "chat"],
  ["DM", { chat: { id: 1001, type: "private" } }, "chat"],
  ["wrong topic", { message_thread_id: 6 }, "topic"],
  ["bare room", { message_thread_id: undefined }, "topic"],
  ["not topic message", { is_topic_message: false }, "topic"],
  ["missing date", { date: undefined }, "message"],
  ["missing message id", { message_id: undefined }, "message"],
  ["forward", { forward_origin: { type: "user" } }, "content"],
  ["via bot", { via_bot: { id: 8888 } }, "content"],
  ["attachment", { photo: [{ file_id: "private-file" }] }, "content"],
  ["caption", { caption: "/persona private-value", text: undefined }, "content"],
  ["ordinary text", { text: "private-value is not a declaration" }, "irrelevant"],
  ["other bot", { text: "/persona@other_owner_bot private-value" }, "irrelevant"],
  ["prefix only", { text: "/personality private-value" }, "irrelevant"],
] as const)("rejects %s and durably saves only a redacted disposition", async (_label, changes, reason) => {
  const f = await inputFixture(), update = personaUpdate(100, "/persona private-value");
  f.incoming.push({ ...update, message: { ...update.message, ...changes } });
  expect(await runReviewButtons(["poll"], f.buttons)).toMatchObject({ code: 0, value: { inputs: [{ disposition: reason }] } });
  const state = await f.store.read();
  expect(state.sources).toHaveLength(1);
  expect(state.sources[0]?.kind).toBe("operator-control");
  expect(await f.textOf(state.sources[0]!)).not.toContain("private-value");
  expect((await f.store.view({ question: "private-value", now: NOW })).excerpts).toEqual([]);
  expect(f.calls.map(call => call.method)).toEqual(["getMe", "getUpdates"]);
});

test("duplicate updates replay idempotently, changed update payload conflicts, and edits retain history then invalidate removed commands", async () => {
  const f = await inputFixture(), runtime = await resolveReviewRuntime(f.buttons);
  const context = { bot: { id: "9999", username: BOT }, runtime: runtime.review, authority: f.authority, store: f.store, now: NOW };
  const first = personaUpdate(100, "/persona coffee original");
  expect(await recordTelegramPersonaInput(first, context)).toMatchObject({ status: "recorded" });
  expect(await recordTelegramPersonaInput(first, { ...context, now: NOW + 1000 })).toMatchObject({ status: "duplicate", revision: 1 });
  await expect(recordTelegramPersonaInput(personaUpdate(100, "/persona coffee changed"), context)).rejects.toMatchObject({ reason: "conflict" });
  const edit = { update_id: 101, edited_message: { ...first.message, edit_date: NOW / 1000 + 1, text: "/persona coffee edited" } };
  await recordTelegramPersonaInput(edit, context);
  expect((await f.store.view({ question: "coffee", now: NOW })).excerpts.map(row => row.text)).toEqual(["coffee edited"]);
  await recordTelegramPersonaInput({ ...edit, update_id: 102, edited_message: { ...edit.edited_message,
    edit_date: NOW / 1000 + 2, text: "removed private command" } }, context);
  expect((await f.store.view({ question: "coffee", now: NOW })).excerpts).toEqual([]);
  const state = await f.store.read();
  expect(state.sources.filter(row => row.id === "tg:9999:-1005555555:31:0")).toHaveLength(3);
  expect(await f.textOf(state.sources.at(-1)!)).toBeNull();
});

test("editing a structured command removes old fields omitted in the new revision", async () => {
  const f = await inputFixture();
  f.incoming.push(personaUpdate(100, "/persona " + JSON.stringify({ version: 1, text: "coffee engineer train",
    declarations: [{ field: "occupation", value: "engineer" }, { field: "commute", value: "train" }] })));
  expect((await runReviewButtons(["poll"], f.buttons)).code).toBe(0);
  f.incoming.push({ update_id: 101, edited_message: { ...personaUpdate().message,
    edit_date: NOW / 1000 + 1, text: "/persona " + JSON.stringify({ version: 1, text: "coffee editor",
      declarations: [{ field: "occupation", value: "editor" }] }) } });
  expect((await runReviewButtons(["poll"], f.buttons)).code).toBe(0);
  const view = await f.store.view({ question: "occupation commute", now: NOW });
  expect(view.excerpts).toHaveLength(1);
  expect(view.excerpts[0]?.field).toBe("occupation");
});

test("dedicated messages preserve explicit correction intent, exact span and validity without promoting plain notes", async () => {
  const f = await inputFixture();
  const first = personaUpdate(100, "/persona " + JSON.stringify({ version: 1, text: "engineer",
    declarations: [{ field: "occupation", value: "engineer", intent: "set" }] }));
  f.incoming.push(first, { ...personaUpdate(101, "/persona occupation pilot"), message: {
    ...first.message, message_id: 32, text: "/persona occupation pilot",
  } });
  expect((await runReviewButtons(["poll"], f.buttons)).code).toBe(0);
  expect((await f.store.view({ question: "occupation", now: NOW })).excerpts
    .filter(row => row.label === "declared-fiction").map(row => row.text)).toEqual(["engineer"]);
  f.incoming.push({ ...personaUpdate(102), message: { ...first.message, message_id: 33,
    text: "/persona " + JSON.stringify({ version: 1, text: "\u{1f642} editor editor",
      declarations: [{ field: "occupation", value: "editor", intent: "correct", span: { start: 9, end: 15 },
        effectiveFrom: NOW, effectiveUntil: NOW + 1000 }] }),
  } });
  expect((await runReviewButtons(["poll"], f.buttons)).code).toBe(0);
  expect((await f.store.read()).sources.at(-1)).toMatchObject({
    source: "telegram-owner-persona", id: "tg:9999:-1005555555:33:0", authorId: "1001",
    declaration: { intent: "correct", span: { start: 9, end: 15 }, validFrom: NOW, validUntil: NOW + 1000 },
  });
  const fiction = async (now: number) => (await f.store.view({ question: "occupation", now })).excerpts
    .filter(row => row.label === "declared-fiction").map(row => row.text);
  expect(await fiction(NOW)).toEqual(["editor"]);
  expect(await fiction(NOW + 1000)).toEqual(["engineer"]);
  expect(JSON.parse(await readFile(f.offsetPath, "utf8")).offset).toBe(103);
  expect(f.calls.every(row => row.method === "getMe" || row.method === "getUpdates")).toBe(true);
});

test("plain model and approval commands are controls, secrets and account-shaped fields are excluded", async () => {
  const f = await inputFixture();
  for (const [index, text] of ["/persona /model coffee", "/persona approve coffee now",
    "/persona password is private-value", `/persona 1234567:${"s".repeat(32)}`,
    '/persona {"version":1,"text":"private-value","accountId":"111"}'].entries()) {
    f.incoming.push({ ...personaUpdate(100 + index, text), message: { ...personaUpdate().message, message_id: index + 40, text } });
  }
  expect((await runReviewButtons(["poll"], f.buttons)).code).toBe(0);
  expect((await f.store.view({ question: "coffee private-value", now: NOW })).excerpts).toEqual([]);
  const bodies = await Promise.all((await f.store.read()).sources.map(f.textOf));
  expect(JSON.stringify(bodies)).not.toContain("private-value");
  expect(JSON.stringify(bodies)).not.toContain("s".repeat(32));
});

test("failed persona writes leave that update and later callbacks unconfirmed; durable replay then advances", async () => {
  const f = await inputFixture(), offered = await offeredCandidate(f);
  f.incoming.push(personaUpdate(100), offered.update);
  const failed = await runReviewButtons(["poll"], { ...f.buttons, personaStore: async authority => openPersonaEvidenceStore({
    dataDir: await ensurePersonaEvidencePrivateRoot({ sharedDataDir: authority.dataDir, excludedRoots: authority.excludedRoots }),
    trustedBinding: authority.account, excludedRoots: authority.excludedRoots,
    durability: { rename: async () => { throw new Error("private disk failure"); } },
  }) });
  expect(failed).toEqual({ code: 1, value: { status: "error", reason: "io" } });
  expect(JSON.parse(await readFile(f.offsetPath, "utf8")).offset).toBe(0);
  expect((await f.store.read()).revision).toBe(0);
  expect((await offered.store.read()).drafts[0]?.ownerReview?.approval).toBeUndefined();
  expect((await runReviewButtons(["poll"], f.buttons)).code).toBe(0);
  expect(JSON.parse(await readFile(f.offsetPath, "utf8")).offset).toBe(201);
});

test("commit-before-offset failure replays the persisted input without a duplicate revision", async () => {
  const f = await inputFixture();
  f.incoming.push(personaUpdate(100));
  const fetch = f.buttons.transport.fetch;
  const broken = await runReviewButtons(["poll"], { ...f.buttons, transport: { timeoutMs: 1000, fetch: async (url, init) => {
    const response = await fetch(url, init);
    if (url.endsWith("/getUpdates")) { await rm(f.offsetPath); await mkdir(f.offsetPath, { mode: 0o700 }); }
    return response;
  } } });
  expect(broken.code).toBe(1);
  expect((await f.store.read()).revision).toBe(1);
  await rm(f.offsetPath, { recursive: true });
  await writeFile(f.offsetPath, JSON.stringify({ version: 1, offset: 0 }), { mode: 0o600 });
  expect(await runReviewButtons(["poll"], f.buttons)).toMatchObject({ code: 0, value: { inputs: [{ status: "duplicate" }] } });
  expect((await f.store.read()).revision).toBe(1);
});

test("busy input and offset locks do not disappear or advance the cursor", async () => {
  const f = await inputFixture();
  f.incoming.push(personaUpdate(100));
  await mkdir(f.manifestPath + ".lock", { mode: 0o700 });
  expect(await runReviewButtons(["poll"], f.buttons)).toMatchObject({ code: 1, value: { reason: "busy" } });
  expect(JSON.parse(await readFile(f.offsetPath, "utf8")).offset).toBe(0);
  await rm(f.manifestPath + ".lock", { recursive: true });
  await using held = await acquireFileLock(f.offsetPath + ".flock", { wait: false });
  expect(held).not.toBeNull();
  const before = f.calls.length;
  expect(await runReviewButtons(["poll"], f.buttons)).toEqual({ code: 75, value: { status: "busy" } });
  expect(f.calls).toHaveLength(before);
});

test("a legacy mkdir lock directory does not block the offset poll and is left in place", async () => {
  const f = await inputFixture();
  f.incoming.push(personaUpdate(100));
  await mkdir(f.offsetPath + ".lock", { mode: 0o700 });
  expect((await runReviewButtons(["poll"], f.buttons)).code).toBe(0);
  expect((await stat(f.offsetPath + ".lock")).isDirectory()).toBe(true);
});

test("an offset lock held by a killed process does not block the next poll", async () => {
  const f = await inputFixture();
  f.incoming.push(personaUpdate(100));
  const lockModule = new URL("../../../src/config/file-lock.ts", import.meta.url).href;
  const child = Bun.spawn([process.execPath, "-e",
    `const { acquireFileLock } = await import(${JSON.stringify(lockModule)});\n` +
    `if (!await acquireFileLock(${JSON.stringify(f.offsetPath + ".flock")}, { wait: false })) process.exit(3);\n` +
    `console.log("held"); await new Promise(() => {});`], { stdout: "pipe", stderr: "inherit" });
  const reader = child.stdout.getReader();
  expect(new TextDecoder().decode((await reader.read()).value)).toContain("held");
  expect(await runReviewButtons(["poll"], f.buttons)).toEqual({ code: 75, value: { status: "busy" } });
  child.kill("SIGKILL");
  await child.exited;
  expect((await runReviewButtons(["poll"], f.buttons)).code).toBe(0);
});

test("legacy numeric offset is preserved; another verified bot or changed bound account cannot inherit it", async () => {
  const f = await inputFixture();
  await writeFile(f.offsetPath, JSON.stringify({ version: 1, offset: 7000 }), { mode: 0o600 });
  expect((await runReviewButtons(["poll"], f.buttons)).code).toBe(0);
  expect(JSON.parse(await readFile(f.offsetPath, "utf8"))).toMatchObject({ version: 3, offset: 7000, botId: "9999" });
  f.setBotId(9998);
  const before = f.calls.filter(row => row.method === "getUpdates").length;
  expect(await runReviewButtons(["poll"], f.buttons)).toEqual({ code: 1, value: { status: "error", reason: "bot_mismatch" } });
  expect(f.calls.filter(row => row.method === "getUpdates")).toHaveLength(before);
  f.setBotId(9999);
  expect(await runReviewButtons(["poll"], { ...f.buttons, environment: async () => ({ ...f.env, THREADS_USER_ID: "333" }) }))
    .toEqual({ code: 1, value: { status: "error", reason: "account_mismatch" } });
  expect(JSON.parse(await readFile(f.offsetPath, "utf8")).offset).toBe(7000);
});

test("existing callback owner, room, preview, hash and per-post authorization remain separate from persona input", async () => {
  const f = await inputFixture(), offered = await offeredCandidate(f), runtime = await resolveReviewRuntime(f.buttons);
  const query = offered.update.callback_query;
  f.incoming.push(
    { update_id: 190, callback_query: { ...query, id: "wrong-owner", from: { id: 9001 } } },
    { update_id: 191, callback_query: { ...query, id: "wrong-room", message: { ...query.message, chat: { id: -1006666666 } } } },
    { update_id: 192, callback_query: { ...query, id: "wrong-preview", message: { ...query.message, message_id: 999 } } },
    { update_id: 193, callback_query: { ...query, id: "wrong-hash", data: String(query.data).slice(0, -16) + "f".repeat(16) } },
    { update_id: 194, callback_query: { ...query, id: "wrong-topic", message: { ...query.message, message_thread_id: 6 } } },
    offered.update,
  );
  const result = await runReviewButtons(["poll"], f.buttons);
  expect(result).toMatchObject({ code: 0, value: { decisions: [
    { status: "refused", reason: "owner" }, { status: "refused", reason: "chat" },
    { status: "refused", reason: "preview_message" }, { status: "refused", reason: "content_changed" },
    { status: "refused", reason: "topic" }, { status: "approved" },
  ] } });
  const stored = (await offered.store.read()).drafts.find(row => row.id === offered.sent.id)!;
  expect(validateReviewAuthorization(stored, runtime.review).status).toBe("approved");
  expect(stored.ownerReview?.approval?.selection.ownerMessage).toMatchObject({ source: "telegram-owner", userId: "1001",
    callback: { queryId: "input-callback", previewMessageId: 91 } });
  expect((await f.store.read()).revision).toBe(0);
  expect(f.calls.some(row => row.method.startsWith("send"))).toBe(false);
});

test("apply remains callback-only and cannot fabricate Telegram persona provenance from stdin", async () => {
  const f = await inputFixture();
  f.setStdin(JSON.stringify(personaUpdate()));
  expect(await runReviewButtons(["apply"], { ...f.buttons, stdin: async () => JSON.stringify(personaUpdate()) }))
    .toMatchObject({ code: 1, value: { status: "applied", decision: { status: "refused" } } });
  expect((await f.store.read()).revision).toBe(0);
  expect(f.calls).toEqual([]);
});

test("shared-bot, mismatched route, malformed bot identity and malformed update gates never ingest", async () => {
  const f = await inputFixture();
  f.incoming.push(personaUpdate());
  expect(await runReviewButtons(["poll"], { ...f.buttons, telegramEnvironment: async () => ({ ...f.file, SNS_REVIEW_BOT_DEDICATED: "false" }) }))
    .toMatchObject({ code: 0, value: { status: "paused" } });
  expect(await runReviewButtons(["poll"], { ...f.buttons, telegramEnvironment: async () => ({ ...f.file, SNS_REVIEW_THREAD_ID: "6" }) }))
    .toMatchObject({ code: 1, value: { reason: "route_mismatch" } });
  expect(f.calls).toEqual([]);
  f.setBotId(0);
  expect(await runReviewButtons(["poll"], f.buttons)).toMatchObject({ code: 1, value: { status: "telegram_unavailable" } });
  expect((await f.store.read()).revision).toBe(0);
  f.setBotId(9999);
  f.incoming.splice(0, f.incoming.length, { message: personaUpdate().message });
  expect(await runReviewButtons(["poll"], f.buttons)).toMatchObject({ code: 1, value: { status: "telegram_unavailable" } });
  expect(JSON.parse(await readFile(f.offsetPath, "utf8")).offset).toBe(0);
});

test("private persona persistence does not depend on the draft/publication lock", async () => {
  const f = await inputFixture(), offered = await offeredCandidate(f);
  if (!await offered.store.lock()) throw new Error("fixture lock");
  try {
    f.incoming.push(personaUpdate());
    expect((await runReviewButtons(["poll"], f.buttons)).code).toBe(0);
    expect((await f.store.read()).revision).toBe(1);
  } finally { await offered.store.unlock(); }
});

test("contradictory copies of one update ID stop before any destination or cursor advances", async () => {
  const f = await inputFixture();
  f.incoming.push(personaUpdate(100, "/persona coffee first"), personaUpdate(100, "/persona coffee changed"));
  expect(await runReviewButtons(["poll"], f.buttons)).toMatchObject({ code: 1, value: { reason: "conflict" } });
  expect((await f.store.read()).revision).toBe(0);
  expect(JSON.parse(await readFile(f.offsetPath, "utf8")).offset).toBe(0);
});
