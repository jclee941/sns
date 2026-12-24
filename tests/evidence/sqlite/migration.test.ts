import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { chmodSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createNormalPostStore } from "../../../src/content/normal-posts";
import { dailyPostGate } from "../../../src/content/invitation-photo";
import { createReciprocityStore, evaluateReciprocity } from "../../../src/engagement/reciprocity-journal";
import { approveReviewCandidate, beginReviewDelivery, createReviewCandidate, settleReviewDelivery } from "../../../src/review/review";
import { readCoreDrafts, registerJsonAuthority, resolveCoreAuthority } from "../../../src/storage/core-storage";
import { runMigrationCli } from "../../../src/storage/migrate-cli";
import { sha256, syncPath, writePrivate } from "../../../src/storage/migration-manifest";
import { NOW, publication } from "../api-review/fixture";

const cli = join(import.meta.dir, "../../../src/storage/migrate-cli.ts");
function fixture() {
  const root = mkdtempSync(join(tmpdir(), "sns-migrate-")), dataDir = join(root, "data"), manifest = join(root, "manifest.json");
  mkdirSync(dataDir, { mode: 0o700 }); mkdirSync(join(dataDir, "drafts"), { mode: 0o700 });
  mkdirSync(join(dataDir, "reciprocity-123.json.lock"), { mode: 0o700 });
  mkdirSync(join(dataDir, "review-assets"), { mode: 0o700 });
  const importId = crypto.randomUUID(), lock = join(root, "publish.lock"), ledger = join(root, "maintenance.json");
  writeFileSync(lock, "", { mode: 0o600 });
  const stat = lstatSync(lock), account = lstatSync(join(dataDir, "reciprocity-123.json.lock"));
  const ownership = { version: 1, importId, dataDir, phase: "drained", publishLock: { path: lock, dev: String(stat.dev), ino: String(stat.ino) },
    accountLocks: [{ accountId: "123", dev: String(account.dev), ino: String(account.ino) }],
    gates: { filesystem: true, inventory: true, bridge: true, drain: true } };
  writeFileSync(ledger, JSON.stringify(ownership), { mode: 0o600 });
  const journal = { version: 1, accountId: "123", updatedAt: 100, entries: [{ source: "discovery", targetUsername: "unknown_actor",
    postId: "777", attemptedAt: 1, status: "uncertain", actions: { follow: "uncertain", like: "pending", repost: "pending" } }],
    nativeExchange: { version: 1, binding: { accountId: "123", webId: "456", username: "fixture", persona: "eunji", accountNamespace: "app" },
      initializedAt: 0, runs: [], events: [], claims: [], actions: [], replies: [], grants: [], relations: [],
      holds: { web: NOW + 1000, graph: 0, restriction: "retained restriction", epoch: 0 }, checkpoints: [] } };
  writeFileSync(join(dataDir, "reciprocity-123.json"), JSON.stringify(journal, null, 1) + "\n", { mode: 0o600 });
  const p = publication("photo");
  if (!p.media) throw new TypeError("photo fixture requires media");
  const image = join(dataDir, "review-assets/selected.png");
  writeFileSync(image, "synthetic private image bytes", { mode: 0o600 });
  const candidate = createReviewCandidate({ persona: "eunji", main: p.main, account: { ...p.account, id: "123" },
    media: { ...p.media, path: image }, createdAt: new Date(NOW - 20_000).toISOString(), publicMediaRoot: join(dataDir, "media") });
  const sent = settleReviewDelivery(beginReviewDelivery(candidate, { attemptId: "preview", chatId: p.ownerMessage.chatId,
    threadId: p.ownerMessage.threadId, at: p.ownerMessage.at }), { state: "sent", messageId: 17, at: p.ownerMessage.at });
  if (!sent.ownerReview) throw new TypeError("missing review fixture");
  const approved = approveReviewCandidate(sent, { contentHash: sent.ownerReview.contentHash, ownerMessage: p.ownerMessage });
  const normal = { ...approved, status: "scheduling" as const, publishChannel: "native-schedule", images: [image],
    ownerApprovalHash: approved.ownerReview?.approval?.approvalHash, nativeSchedule: { version: 1 as const, publishAt: NOW + 90_000_000, attemptedAt: NOW },
    historicalExtra: { nested: ["preserved", null, 7] } };
  const ad = { id: "ad", createdAt: candidate.createdAt, kind: "ad", main: "advertisement", reply: "", links: [], images: [], status: "published", mainId: "999" };
  const legacy = { ...ad, id: "legacy", kind: undefined, main: "default-kind", mainId: "998" };
  for (const draft of [normal, ad, legacy]) writeFileSync(join(dataDir, `drafts/${draft.id}.json`), JSON.stringify(draft, null, 3) + "\n", { mode: 0o600 });
  writeFileSync(join(dataDir, "drafts/interrupted.tmp"), "unresolved sidecar", { mode: 0o600 });
  const args = (action: string) => [action, "--data-dir", dataDir, "--import-id", importId, "--ledger", ledger, "--publish-lock", lock,
    ...(action === "maintenance" ? [] : ["--manifest", manifest]),
    ...(action === "inventory" ? ["--journal", "app:123", "--journal", "browser:123"] : [])];
  return { root, dataDir, lock, ledger, importId, manifest, ownership, normal, journal, args,
    [Symbol.dispose]() { rmSync(root, { recursive: true, force: true }); } };
}
async function execute(f: ReturnType<typeof fixture>, action: string, leased = true, extra: readonly string[] = []) {
  const child = Bun.spawn([...(leased ? ["flock", "-x", "-F", f.lock] : []), process.execPath, cli, ...f.args(action), ...extra], {
    env: { ...process.env, SNS_ENV_PATH: undefined, SNS_DATA_DIR: undefined, SNS_PUBLISH_LEASE: "true" },
    stdin: "ignore", stdout: "pipe", stderr: "pipe",
  });
  const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  return { code, out, err };
}
async function frozen(f: ReturnType<typeof fixture>) {
  expect(await execute(f, "maintenance")).toMatchObject({ code: 0, err: "" });
  expect(await execute(f, "inventory")).toMatchObject({ code: 0, err: "" });
}

if (process.argv[2] === "driver") {
  const root = process.argv[3], boundary = process.argv[4];
  if (!root || !boundary || !process.send || !process.disconnect) throw new TypeError("driver IPC arguments required");
  const value: unknown = JSON.parse(readFileSync(join(root, "maintenance.json"), "utf8"));
  if (typeof value !== "object" || value === null || !("importId" in value) || typeof value.importId !== "string") throw new TypeError("invalid driver ledger");
  const importId = value.importId, dataDir = join(root, "data"), manifest = join(root, "manifest.json"), directory = join(dataDir, ".storage");
  const args = (action: string) => [action, "--data-dir", dataDir, "--import-id", importId, "--ledger", join(root, "maintenance.json"),
    "--publish-lock", join(root, "publish.lock"), ...(action === "maintenance" ? [] : ["--manifest", manifest]),
    ...(action === "inventory" ? ["--journal", "app:123", "--journal", "browser:123"] : [])];
  if (boundary === "json") registerJsonAuthority(dataDir);
  else runMigrationCli(args("maintenance"));
  if (!["json", "maintenance"].includes(boundary)) runMigrationCli(args("inventory"));
  if (["prepared", "installed", "active-meta", "authority-temp", "authority"].includes(boundary)) runMigrationCli(args("import"));
  const installed = join(directory, "core.sqlite");
  if (["installed", "active-meta", "authority-temp", "authority"].includes(boundary)) {
    renameSync(join(directory, `import-${importId}.sqlite`), installed); syncPath(installed); syncPath(directory);
  }
  if (boundary === "active-meta" || boundary === "authority-temp") {
    using db = new Database(installed, { create: false, readwrite: true, strict: true });
    db.run("PRAGMA synchronous=EXTRA");
    db.transaction(() => db.run("UPDATE storage_meta SET phase='active' WHERE id=1")).immediate();
  }
  if (boundary === "authority-temp") writePrivate(join(directory, `authority-${crypto.randomUUID()}.tmp`),
    new TextEncoder().encode(JSON.stringify({ version: 1, mode: "sqlite", importId, manifestSha256: sha256(readFileSync(manifest)) }) + "\n"));
  if (boundary === "authority") runMigrationCli(args("activate"));
  process.on("message", () => { throw new TypeError("driver must be killed at the IPC barrier"); });
  process.send({ boundary });
} else {
  test("offline CLI imports exact mixed bytes and preserves approval, unknown history, native holds and KST admission", async () => {
    using f = fixture();
    const before = await createNormalPostStore(f.dataDir, "123").read();
    const journal = await createReciprocityStore(f.dataDir, "123").read();
    await frozen(f);
    expect(await execute(f, "import")).toMatchObject({ code: 0, err: "" });
    expect(await execute(f, "import")).toMatchObject({ code: 0, err: "" });
    expect(await execute(f, "verify")).toMatchObject({ code: 0, err: "" });
    expect(await execute(f, "activate")).toMatchObject({ code: 0, err: "" });
    const after = await createNormalPostStore(f.dataDir, "123").read();
    expect(after).toEqual(before);
    expect(after.drafts[0]).toEqual(f.normal);
    expect(dailyPostGate(after, f.normal.nativeSchedule.publishAt)).toBe("daily_cap_reached");
    expect(dailyPostGate(after, NOW)).toBeNull();
    expect(await createReciprocityStore(f.dataDir, "123").read()).toEqual(journal);
    expect(await createReciprocityStore(f.dataDir, "123", { accountNamespace: "browser" }).read()).toEqual({ version: 1, accountId: "123", updatedAt: 0, entries: [] });
    expect(evaluateReciprocity(journal, { accountId: "123", source: "discovery", targetUsername: "actor", postId: "8", now: 99 }).status).toBe("clock_rollback");
    for (const row of readCoreDrafts(f.dataDir)) expect(Buffer.from(row.raw)).toEqual(readFileSync(join(f.dataDir, "drafts", row.filename)));
    expect(readCoreDrafts(f.dataDir).map(row => row.id)).toEqual(["ad", f.normal.id, "legacy"].sort());
    expect(await execute(f, "activate")).toMatchObject({ code: 0, err: "" });
    const marker = readFileSync(join(f.dataDir, ".storage/authority.json")), db = readFileSync(join(f.dataDir, ".storage/core.sqlite"));
    expect(runMigrationCli(["status", "--data-dir", f.dataDir])).toMatchObject({ status: "sqlite", drafts: 3, journals: 2 });
    expect(readFileSync(join(f.dataDir, ".storage/authority.json"))).toEqual(marker);
    expect(readFileSync(join(f.dataDir, ".storage/core.sqlite"))).toEqual(db);
    expect(await execute(f, "abort-json", true, ["--archive", f.root])).toMatchObject({ code: 1 });
  });

  test("a runtime owner's directory is not a migration lease even with matching ledger inode", async () => {
    using f = fixture();
    expect(await execute(f, "maintenance")).toMatchObject({ code: 0 });
    writeFileSync(join(f.dataDir, "reciprocity-123.json.lock/owner.json"), "retained", { mode: 0o600 });
    expect(await execute(f, "inventory")).toMatchObject({ code: 1 });
    expect(readFileSync(join(f.dataDir, "reciprocity-123.json.lock/owner.json"), "utf8")).toBe("retained");
  });

  test.each(["json", "maintenance", "inventory", "prepared", "installed", "active-meta", "authority-temp", "authority"])(
    "a killed independent importer restarts safely at the %s disk boundary", async boundary => {
      using f = fixture();
      const ready = Promise.withResolvers<unknown>();
      const child = Bun.spawn(["flock", "-x", "-F", f.lock, process.execPath, import.meta.path, "driver", f.root, boundary], {
        env: { ...process.env, SNS_ENV_PATH: undefined, SNS_DATA_DIR: undefined }, stdin: "ignore", stdout: "pipe", stderr: "pipe",
        ipc: message => ready.resolve(message),
        onExit: (_child, code) => { if (code !== null) ready.reject(new TypeError(`driver exited ${code}`)); },
      });
      try { expect(await ready.promise).toEqual({ boundary }); }
      finally { child.kill("SIGKILL"); await child.exited; }
      expect(resolveCoreAuthority(f.dataDir)?.mode).toBe(boundary === "authority" ? "sqlite" : boundary === "json" ? "json" : "maintenance");
      if (boundary === "active-meta" || boundary === "authority-temp") {
        expect(await execute(f, "abort-json", true, ["--archive", f.root])).toMatchObject({ code: 1 });
        expect(resolveCoreAuthority(f.dataDir)?.mode).toBe("maintenance");
      }
      if (boundary === "json") expect(await execute(f, "maintenance")).toMatchObject({ code: 0 });
      if (boundary === "json" || boundary === "maintenance") expect(await execute(f, "inventory")).toMatchObject({ code: 0 });
      if (boundary !== "authority") {
        expect(await execute(f, "import")).toMatchObject({ code: 0 });
        expect(await execute(f, "activate")).toMatchObject({ code: 0 });
      }
      expect(runMigrationCli(["status", "--data-dir", f.dataDir])).toMatchObject({ status: "sqlite", drafts: 3 });
      expect(readCoreDrafts(f.dataDir).map(row => sha256(row.raw))).toEqual(readCoreDrafts(f.dataDir).map(row =>
        sha256(readFileSync(join(f.dataDir, "drafts", row.filename)))));
    });

  test.each(["source-bytes", "source-added", "source-absent", "sidecar", "media", "lock-replaced", "manifest", "db-schema"])(
    "frozen import refuses changed %s and retains maintenance", async kind => {
      using f = fixture(); await frozen(f);
      switch (kind) {
        case "source-bytes": writeFileSync(join(f.dataDir, "drafts/ad.json"), "{}"); break;
        case "source-added": writeFileSync(join(f.dataDir, "reciprocity-999.json"), "{}"); break;
        case "source-absent": writeFileSync(join(f.dataDir, "reciprocity-browser-123.json"), "{}"); break;
        case "sidecar": writeFileSync(join(f.dataDir, "drafts/interrupted.tmp"), "changed"); break;
        case "media": writeFileSync(join(f.dataDir, "review-assets/selected.png"), "changed"); break;
        case "lock-replaced": renameSync(join(f.dataDir, "reciprocity-123.json.lock"), join(f.root, "old-lock")); mkdirSync(join(f.dataDir, "reciprocity-123.json.lock"), { mode: 0o700 }); break;
        case "manifest": writeFileSync(f.manifest, "{}"); break;
        case "db-schema": {
          expect(await execute(f, "import")).toMatchObject({ code: 0 });
          using db = new Database(join(f.dataDir, `.storage/import-${f.importId}.sqlite`), { create: false, readwrite: true });
          db.run("CREATE TABLE foreign_table(id INTEGER)"); break;
        }
        default: throw new TypeError("unexpected case");
      }
      expect(await execute(f, "import")).toMatchObject({ code: 1 });
      expect(resolveCoreAuthority(f.dataDir)?.mode).toBe("maintenance");
    });

  test.each(["malformed", "unsafe-name", "symlink", "duplicate-key", "unregistered", "invalid-normal"])(
    "inventory refuses %s before creating a manifest", async kind => {
      using f = fixture(); expect(await execute(f, "maintenance")).toMatchObject({ code: 0 });
      switch (kind) {
        case "malformed": writeFileSync(join(f.dataDir, "drafts/ad.json"), "{"); break;
        case "unsafe-name": renameSync(join(f.dataDir, "drafts/ad.json"), join(f.dataDir, "drafts/other.json")); break;
        case "symlink": symlinkSync(join(f.dataDir, "drafts/ad.json"), join(f.dataDir, "drafts/link.json")); break;
        case "unregistered": writeFileSync(join(f.dataDir, "reciprocity-999.json"), "{}"); break;
        case "invalid-normal": writeFileSync(join(f.dataDir, `drafts/${f.normal.id}.json`), JSON.stringify({ ...f.normal, ownerReview: {} })); break;
        case "duplicate-key": break;
        default: throw new TypeError("unexpected case");
      }
      const extra = kind === "duplicate-key" ? ["--journal", "app:123"] : [];
      expect(await execute(f, "inventory", true, extra)).toMatchObject({ code: 1 });
      expect(() => lstatSync(f.manifest)).toThrow();
    });

  test.each(["unleased", "ledger-identity", "ledger-mode", "gates", "lease-inode"])(
    "maintenance refuses %s rather than trusting environment assertions", async kind => {
      using f = fixture();
      if (kind === "ledger-identity") writeFileSync(f.ledger, JSON.stringify({ ...f.ownership, importId: crypto.randomUUID() }));
      if (kind === "ledger-mode") chmodSync(f.ledger, 0o644);
      if (kind === "gates") writeFileSync(f.ledger, JSON.stringify({ ...f.ownership, gates: { ...f.ownership.gates, drain: false } }));
      if (kind === "lease-inode") writeFileSync(f.ledger, JSON.stringify({ ...f.ownership, publishLock: { ...f.ownership.publishLock, ino: "0" } }));
      expect(await execute(f, "maintenance", kind !== "unleased")).toMatchObject({ code: 1 });
      expect(runMigrationCli(["status", "--data-dir", f.dataDir])).toEqual({ status: "unregistered" });
    });

  test("pre-active abort archives only the exact prepared database and leaves source JSON unchanged", async () => {
    using f = fixture(); await frozen(f);
    const raw = readFileSync(join(f.dataDir, "reciprocity-123.json"));
    expect(await execute(f, "import")).toMatchObject({ code: 0 });
    expect(await execute(f, "abort-json", true, ["--archive", f.root])).toMatchObject({ code: 0 });
    expect(resolveCoreAuthority(f.dataDir)).toEqual({ version: 1, mode: "json" });
    expect(readFileSync(join(f.dataDir, "reciprocity-123.json"))).toEqual(raw);
    expect(lstatSync(join(f.root, `import-${f.importId}.sqlite`)).isFile()).toBe(true);
  });

  test.each(["valid", "unleased", "unrecorded", "replaced", "empty", "drain-claimed"] as const)(
    "early maintenance checks positive account ownership and the actual publish lease: %s", async kind => {
      using f = fixture();
      const early = { ...f.ownership, phase: "admissions-closed",
        gates: { ...f.ownership.gates, drain: kind === "drain-claimed" },
        accountLocks: kind === "empty" ? [] : f.ownership.accountLocks.map(row => ({
          ...row, createdBy: kind === "unrecorded" ? undefined : f.importId,
        })) };
      writeFileSync(f.ledger, JSON.stringify(early));
      if (kind === "replaced") {
        renameSync(join(f.dataDir, "reciprocity-123.json.lock"), join(f.root, "old-lock"));
        mkdirSync(join(f.dataDir, "reciprocity-123.json.lock"), { mode: 0o700 });
      }
      expect(await execute(f, "maintenance", kind !== "unleased")).toMatchObject({ code: kind === "valid" ? 0 : 1 });
      expect(runMigrationCli(["status", "--data-dir", f.dataDir])).toMatchObject({
        status: kind === "valid" ? "maintenance" : "unregistered",
      });
      if (kind === "valid") {
        for (const action of ["inventory", "import", "verify", "activate", "abort-json"])
          expect(await execute(f, action)).toMatchObject({ code: 1 });
        expect(await execute(f, "maintenance")).toMatchObject({ code: 0 });
      }
    });

  test("an interrupted uncommitted database file remains closed without inventing import ownership", async () => {
    using f = fixture(); await frozen(f);
    const path = join(f.dataDir, `.storage/import-${f.importId}.sqlite`);
    writeFileSync(path, "", { mode: 0o600 });
    expect(await execute(f, "import")).toMatchObject({ code: 1 });
    expect(await execute(f, "activate")).toMatchObject({ code: 1 });
    expect(await execute(f, "abort-json", true, ["--archive", f.root])).toMatchObject({ code: 1 });
    expect(resolveCoreAuthority(f.dataDir)?.mode).toBe("maintenance");
    expect(readFileSync(path).byteLength).toBe(0);
  });
}
