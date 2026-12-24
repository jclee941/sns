import { existsSync, mkdirSync, mkdtempSync, rmSync, watch, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createNormalPostStore } from "../../../src/content/normal-posts";
import type { NormalDraft } from "../../../src/content/normal-posts";
import { readEnv } from "../../../src/config/env";
import { dispatchApproved } from "../../../src/review/approved-dispatch";
import { startApprovedDispatchWorker } from "../../../src/review/approved-dispatch-cli";
import { recordButtonDecision } from "../../../src/review/review-buttons";
import { callbackData } from "../../../src/review/review-callback";
import { beginReviewDelivery, createReviewCandidate, settleReviewDelivery } from "../../../src/review/review";
import { resolveReviewRuntime, REVIEW_RUNTIME_PATHS } from "../../../src/review/review-publish";
import type { PublishPorts } from "../../../src/review/review-publish";
import { activateCoreDatabase, prepareCoreDatabase, registerJsonAuthority, writeCoreAuthority } from "../../../src/storage/core-storage";
import { inventorySources, loadImport } from "../../../src/storage/migration-manifest";

export const NOW = Date.parse("2026-11-09T03:00:00Z");
export const ACCOUNT = { namespace: "app", id: "111", username: "demo_acct", browserUserId: "222" } as const;
export const CHAT = "-1005555555", THREAD = 42;
export const record = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

export function fixturePorts(root: string) {
  const dataDir = join(root, "data"), envPath = join(root, "runtime.env");
  const clock = { now: NOW }, effects: string[] = [];
  const paths = { ...REVIEW_RUNTIME_PATHS, eunji: { ...REVIEW_RUNTIME_PATHS.eunji, dataDir, envPath,
    lockPath: join(root, "publish.lock") } };
  const ports: PublishPorts = {
    environment: readEnv, processEnv: { SNS_ENV_PATH: envPath, SNS_DATA_DIR: dataDir }, paths,
    publishTransport: "web-api", stageRoot: join(root, "stage"), now: () => clock.now,
    identity: async () => ({ status: async () => ({ status: "ok", value: {
      ...ACCOUNT, source: "threads-web-graphql", capturedAt: clock.now,
    } }), close: async () => {} }),
    text: async () => ({ publish: async body => {
      effects.push(body);
      return { status: "published", id: "333", permalink: `https://www.threads.com/@${ACCOUNT.username}/post/SQL1` };
    }, close: async () => {} }),
    photo: async () => { throw new Error("unexpected photo submission"); },
    reader: async () => { throw new Error("unexpected public observation"); },
  };
  return { ports, clock, effects, dataDir };
}

/** Every byte, owner callback and delivery identifier below belongs only to a temporary test fixture. */
export function createApprovalFixture() {
  const root = mkdtempSync(join(tmpdir(), "sns-sqlite-approval-")), base = fixturePorts(root);
  mkdirSync(base.dataDir, { mode: 0o700 });
  mkdirSync(join(base.dataDir, "drafts"), { mode: 0o700 });
  mkdirSync(join(base.dataDir, "review-assets"), { mode: 0o700 });
  writeFileSync(join(root, "runtime.env"), [
    "SNS_PERSONA=eunji", `THREADS_USERNAME=${ACCOUNT.username}`, `THREADS_USER_ID=${ACCOUNT.id}`,
    `SNS_BROWSER_ACCOUNT_ID=${ACCOUNT.browserUserId}`, "SNS_REVIEW_OWNER_ID=1001",
    `SNS_REVIEW_CHAT_ID=${CHAT}`, `SNS_REVIEW_THREAD_ID=${THREAD}`, "SNS_THREADS_TRANSPORT=web-api", "SNS_WEB_RETRY_AT=0",
  ].join("\n") + "\n", { mode: 0o600 });
  const store = createNormalPostStore(base.dataDir, ACCOUNT.id);
  let sequence = 0;
  async function candidate(main: string, photo = false) {
    const image = join(base.dataDir, "review-assets", `${sequence}.png`), raw = Buffer.from("private fixture image");
    if (photo) writeFileSync(image, raw, { mode: 0o600 });
    const draft = createReviewCandidate({ persona: "eunji", main, account: ACCOUNT,
      createdAt: new Date(NOW - 5000 + sequence++).toISOString(), publicMediaRoot: join(base.dataDir, "media"),
      media: photo ? { path: image, sha256: new Bun.CryptoHasher("sha256").update(raw).digest("hex"),
        mimeType: "image/png", referenceSha256: [] } : null });
    const sending = beginReviewDelivery(draft, { attemptId: `preview-${sequence}`, chatId: CHAT, threadId: THREAD,
      at: new Date(NOW - 4000).toISOString() });
    const sent = settleReviewDelivery(sending, { state: "sent", messageId: sequence, at: new Date(NOW - 3000).toISOString() });
    if (!await store.lock()) throw new Error("fixture candidate lock busy");
    try { await store.save(draft); await store.save(sending, draft); await store.save(sent, sending); }
    finally { await store.unlock(); }
    return sent;
  }
  function press(draft: NormalDraft, changes: { owner?: number; chat?: number; topic?: number; message?: number; hash?: string } = {}) {
    const data = callbackData("approve", draft.id, changes.hash ?? draft.ownerReview?.contentHash ?? "");
    if (data === null) throw new Error("invalid fixture callback");
    return { update_id: 7001, callback_query: { id: `query-${draft.id}`, from: { id: changes.owner ?? 1001 },
      message: { message_id: changes.message ?? draft.ownerReview?.delivery?.messageId,
        message_thread_id: changes.topic ?? THREAD, chat: { id: changes.chat ?? Number(CHAT) } }, data } };
  }
  async function decide(draft: NormalDraft, changes: Parameters<typeof press>[1] = {}, held = false) {
    const runtime = await resolveReviewRuntime(base.ports);
    if (!held && !await store.lock()) throw new Error("fixture decision lock busy");
    try { return await recordButtonDecision(press(draft, changes), {
      persona: runtime.persona, runtime: runtime.review, store, now: base.ports.now,
    }); } finally { if (!held) await store.unlock(); }
  }
  function migrate() {
    const importId = crypto.randomUUID(), manifest = join(root, "manifest.json");
    registerJsonAuthority(base.dataDir);
    writeCoreAuthority(base.dataDir, { version: 1, mode: "maintenance", previous: "json", importId }, { version: 1, mode: "json" });
    const inventory = inventorySources(base.dataDir, [
      { namespace: "app", accountId: ACCOUNT.id }, { namespace: "browser", accountId: ACCOUNT.id },
      { namespace: "app", accountId: "999" },
    ]);
    writeFileSync(manifest, JSON.stringify(inventory.manifest, null, 2) + "\n", { mode: 0o600 });
    const input = loadImport(base.dataDir, importId, manifest);
    const binding = prepareCoreDatabase(join(base.dataDir, ".storage", "core.sqlite"), input);
    activateCoreDatabase(base.dataDir, binding);
    return inventory.drafts.map(row => ({ filename: row.filename, raw: Buffer.from(row.raw) }));
  }
  return { root, ...base, store, candidate, press, decide, migrate,
    [Symbol.dispose]() { rmSync(root, { recursive: true, force: true }); },
  };
}

if (import.meta.main) {
  const [role, root, id, clock] = process.argv.slice(2);
  if (!root) throw new Error("test driver requires root");
  const base = fixturePorts(root);
  if (role === "publish") {
    if (!id) throw new Error("missing exact selected id");
    if (clock === undefined || !Number.isSafeInteger(Number(clock))) throw new Error("missing publisher clock");
    base.clock.now = Number(clock);
    const send = (event: unknown) => console.log(JSON.stringify(event));
    const original = base.ports.text;
    const ports: PublishPorts = { ...base.ports, text: async options => {
      const publisher = await original(options);
      return { ...publisher, publish: async body => {
        send({ event: "entered", draftId: id });
        if (await Bun.stdin.text() !== "release") throw new Error("invalid publisher command");
        return publisher.publish(body);
      } };
    } };
    const result = await dispatchApproved(id, ports);
    send({ event: "outcome", draftId: id, result });
  } else if (role === "worker") {
    if (!process.send || !process.disconnect) throw new Error("worker requires IPC");
    const send = process.send.bind(process), disconnect = process.disconnect.bind(process);
    const children = new Set<Bun.Subprocess<"pipe", "pipe", "inherit">>(), observers = new Set<ReturnType<typeof watch>>();
    let count = 0, running = 0, maximum = 0, stopped = false;
    const deadlines = new Map<string, { fire(): void; selection: { retryAt: number } }>();
    const worker = await startApprovedDispatchWorker({ publish: base.ports, spawn: argv => {
      count++; running++; maximum = Math.max(maximum, running);
      const selected = argv.at(-1);
      if (!selected) throw new Error("missing selection");
      send({ event: "spawn", argv, count, running, maximum });
      // Use inherited stdio through the real queue wrapper. IPC fd 3 belongs to the publish lease.
      const at = argv.indexOf("src/review/approved-dispatch-cli.ts");
      if (at < 0) throw new Error("missing selected child");
      const child = Bun.spawn([...argv.slice(0, at), import.meta.path, "publish", root, selected, String(base.clock.now)], {
        env: { ...process.env, SNS_ENV_PATH: join(root, "runtime.env"), SNS_DATA_DIR: base.dataDir },
        stdin: "pipe", stdout: "pipe", stderr: "inherit",
      });
      children.add(child);
      const events = (async () => {
        let pending = "";
        const reader = child.stdout.pipeThrough(new TextDecoderStream()).getReader();
        for (let item = await reader.read(); !item.done; item = await reader.read()) {
          const lines = (pending + item.value).split("\n"); pending = lines.pop()!;
          for (const line of lines) send(JSON.parse(line));
        }
      })();
      return { exited: Promise.all([child.exited, events]).then(([code]) => { children.delete(child); running--; return code; }) };
    }, log: send, deadline: (selection, fire) => {
      deadlines.set(selection.draftId, { fire, selection });
      send({ event: "deadline", selection });
      return () => { deadlines.delete(selection.draftId); send({ event: "cancelled", draftId: selection.draftId }); };
    } });
    process.on("message", async message => {
      if (!record(message) || typeof message.command !== "string") throw new Error("invalid worker command");
      const token = message.token;
      if (message.command === "release") {
        for (const child of children) { child.stdin.write("release"); child.stdin.end(); }
      } else if (message.command === "inspect") {
        send({ event: "snapshot", token, count, running, maximum, stopped });
      } else if (message.command === "idle") {
        await worker.idle(); send({ event: "idle", token, count, running, maximum, stopped });
      } else if (message.command === "observe") {
        const directory = message.directory, filename = message.filename;
        if (typeof directory !== "string" || typeof filename !== "string" ||
          ![base.dataDir, join(base.dataDir, "drafts")].includes(directory)) throw new Error("invalid observation");
        const observer = watch(directory, async (_event, name) => {
          if (name?.toString() !== filename) return;
          observer.close(); observers.delete(observer);
          if (message.settle !== false) await worker.idle();
          send({ event: "observed", token, count, running, maximum, accountLocked: existsSync(join(base.dataDir, `reciprocity-${ACCOUNT.id}.json.lock`)) });
        });
        observers.add(observer);
        send({ event: "armed", token });
      } else if (message.command === "fire") {
        if (typeof message.draftId !== "string" || typeof message.now !== "number") throw new Error("invalid deadline");
        base.clock.now = message.now;
        deadlines.get(message.draftId)?.fire();
        send({ event: "fired", token });
      } else if (message.command === "stop") {
        const stopping = worker.stop();
        send({ event: "stopping", token, running });
        await stopping; stopped = true;
        for (const observer of observers) observer.close();
        observers.clear();
        send({ event: "stopped", token, count, running, maximum });
        disconnect();
      } else throw new Error("unknown worker command");
    });
    send({ event: "ready", count, running, maximum });
  } else throw new Error("unknown test driver role");
}
