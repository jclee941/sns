import { describe, expect, test } from "bun:test";
import { chmod, lstat, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  effectiveFilesOf,
  gcBlobs,
  isRotatingRelPath,
  isTopLevelCritical,
  normalizeStrongEtag,
  R2Client,
  restoreAll,
  restoredMarkerPath,
  seedBase,
  shouldSyncRelPath,
  signS3Request,
  uploadAll,
} from "../container/r2-state";

function createMockR2Server() {
  const objects = new Map<string, { bytes: Uint8Array; etag: string; lastModifiedMs: number }>();
  let seq = 0;
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const parsed = new URL(req.url);
      const key = parsed.pathname;
      if (req.method === "PUT") {
        const ifMatch = req.headers.get("if-match");
        const existing = objects.get(key);
        if (ifMatch && (!existing || existing.etag !== ifMatch)) {
          return new Response("Precondition Failed", { status: 412 });
        }
        const etag = `"etag-${++seq}"`;
        objects.set(key, { bytes: new Uint8Array(await req.arrayBuffer()), etag, lastModifiedMs: Date.now() });
        return new Response(null, { status: 200, headers: { etag } });
      }
      if (req.method === "DELETE") {
        objects.delete(key);
        return new Response(null, { status: 204 });
      }
      if (req.method === "GET" && parsed.searchParams.get("list-type") === "2") {
        const prefix = parsed.searchParams.get("prefix") ?? "";
        const bucketPrefix = key.endsWith("/") ? key : `${key}/`;
        const entries: string[] = [];
        for (const [objPath, meta] of objects.entries()) {
          if (!objPath.startsWith(bucketPrefix)) continue;
          const relKey = decodeURIComponent(objPath.slice(bucketPrefix.length));
          if (!relKey.startsWith(prefix)) continue;
          entries.push(`<Contents><Key>${relKey}</Key><LastModified>${new Date(meta.lastModifiedMs).toISOString()}</LastModified></Contents>`);
        }
        const xml = `<?xml version="1.0" encoding="UTF-8"?><ListBucketResult><IsTruncated>false</IsTruncated>${entries.join("")}</ListBucketResult>`;
        return new Response(xml, { status: 200, headers: { "content-type": "application/xml" } });
      }
      if (req.method === "GET") {
        const val = objects.get(key);
        // Simulate Cloudflare Edge returning weak ETag on gzipped JSON unless Accept-Encoding: identity.
        const weak = req.headers.get("accept-encoding") !== "identity";
        return val
          ? new Response(new Uint8Array(val.bytes), { status: 200, headers: { etag: weak ? `W/${val.etag}` : val.etag } })
          : new Response("Not Found", { status: 404 });
      }
      return new Response(null, { status: 405 });
    },
  });
  return { server, objects };
}

describe("r2-state", () => {
  test("excludes locks, Chromium caches/bloat, temp files, graph-stage, and bare top dirs", () => {
    expect(shouldSyncRelPath("runtime/runtime.env")).toBe(true);
    expect(shouldSyncRelPath("data/drafts/a.json")).toBe(true);
    expect(shouldSyncRelPath("data/review-assets/x.png")).toBe(true);
    expect(shouldSyncRelPath("data/.recovered-locks/abc/owner.json")).toBe(true);
    expect(shouldSyncRelPath("session-browser/Default/Cookies")).toBe(true);
    expect(shouldSyncRelPath("session-browser/Default/Network/Cookies")).toBe(true);
    expect(shouldSyncRelPath("session-browser/Default/Local Storage/leveldb/LOG")).toBe(true);
    expect(shouldSyncRelPath("seal/cutover.sealed")).toBe(true);
    expect(shouldSyncRelPath("config/health.json")).toBe(true);
    expect(shouldSyncRelPath("secrets/activity-telegram")).toBe(true);

    // P0-1 & P1-6 lock/path exclusions
    expect(shouldSyncRelPath("runtime")).toBe(false);
    expect(shouldSyncRelPath("data/reciprocity-10000000000000001.json.lock/owner.json")).toBe(false);
    expect(shouldSyncRelPath("data/browser-growth-1.json.lock/owner.json")).toBe(false);
    expect(shouldSyncRelPath("runtime/activity-report/state.lock/owner.json")).toBe(false);
    expect(shouldSyncRelPath("data/jieun/reciprocity-1.json.lock/owner.json")).toBe(false);
    expect(shouldSyncRelPath("data/.released-123-reciprocity-1.json.lock/owner.json")).toBe(false);
    expect(normalizeStrongEtag('W/"abc123"')).toBe('"abc123"');
    expect(normalizeStrongEtag('"abc123"')).toBe('"abc123"');
    expect(normalizeStrongEtag('abc123')).toBe('"abc123"');
    expect(normalizeStrongEtag(null)).toBe(null);
    expect(shouldSyncRelPath("runtime/publish.lock")).toBe(false);
    expect(shouldSyncRelPath("runtime/review-generation.lock")).toBe(false);
    expect(shouldSyncRelPath("runtime/runtime.env.flock")).toBe(false);
    expect(shouldSyncRelPath("runtime/publish.queue/00001.comments.ticket")).toBe(false);
    expect(shouldSyncRelPath("runtime/publish.queue/00001.comments.gate")).toBe(false);
    expect(shouldSyncRelPath("runtime/publish.queue/allocator")).toBe(false);
    expect(shouldSyncRelPath("runtime/publish.queue/turnstile")).toBe(false);
    expect(shouldSyncRelPath("runtime/publish.queue/priority")).toBe(false);
    expect(shouldSyncRelPath("runtime/publish.queue/sequence")).toBe(true);

    // Chromium caches & bloat
    expect(shouldSyncRelPath("session-browser/Default/Cache/Cache_Data/foo")).toBe(false);
    expect(shouldSyncRelPath("session-browser/Default/Code Cache/js/bar")).toBe(false);
    expect(shouldSyncRelPath("session-browser/Default/History")).toBe(false);
    expect(shouldSyncRelPath("session-browser/Default/History-journal")).toBe(false);
    expect(shouldSyncRelPath("session-browser/Default/Favicons")).toBe(false);
    expect(shouldSyncRelPath("session-browser/CertificateRevocation/123/crl")).toBe(false);
    expect(shouldSyncRelPath("session-browser/WasmTtsEngine/v1/model")).toBe(false);
    expect(shouldSyncRelPath("session-browser/segmentation_platform/db")).toBe(false);
    expect(shouldSyncRelPath("session-browser/OnDeviceHeadSuggestModel/m")).toBe(false);
    expect(shouldSyncRelPath("session-browser/OptimizationHints/h")).toBe(false);
    expect(shouldSyncRelPath("session-browser/ActorSafetyLists/a")).toBe(false);
    expect(shouldSyncRelPath("session-browser/hyphen-data/h")).toBe(false);
    expect(shouldSyncRelPath("session-browser/ZxcvbnData/z")).toBe(false);
    expect(shouldSyncRelPath("session-browser/Variations")).toBe(false);
    expect(shouldSyncRelPath("session-browser/Safe Browsing/db")).toBe(false);
    expect(shouldSyncRelPath("session-browser/Default/DIPS")).toBe(false);
    expect(shouldSyncRelPath("session-browser/Default/DIPS-wal")).toBe(false);
    expect(shouldSyncRelPath("session-browser/Default/Reporting and NEL")).toBe(false);
    expect(shouldSyncRelPath("session-browser/Default/Top Sites")).toBe(false);
    expect(shouldSyncRelPath("session-browser/Default/Network Action Predictor")).toBe(false);
    expect(shouldSyncRelPath("session-browser/Default/shared_proto_db/000009.log")).toBe(false);
    expect(shouldSyncRelPath("session-browser/Default/Site Characteristics Database/000001.ldb")).toBe(false);
    expect(shouldSyncRelPath("session-browser/SingletonLock")).toBe(false);
    expect(shouldSyncRelPath("session-browser/.owner.lock")).toBe(false);
    expect(shouldSyncRelPath("data/graph-stage/abc.jpg")).toBe(false);
    expect(shouldSyncRelPath("runtime/runtime.env.tmp")).toBe(false);
    expect(shouldSyncRelPath("other/secret")).toBe(false);

    // P2-2 critical real-time Chromium cookie paths vs sweep-only high-churn stores
    expect(isTopLevelCritical("session-browser/Default/Network/Cookies")).toBe(true);
    expect(isTopLevelCritical("session-browser/Default/Network/Cookies-journal")).toBe(true);
    expect(isTopLevelCritical("session-browser/Default/Network/Network Persistent State")).toBe(true);
    expect(isTopLevelCritical("data/threads-webhooks/abc.json")).toBe(true);
    expect(isTopLevelCritical("session-browser/Default/Local Storage/leveldb/000001.ldb")).toBe(false);
    expect(isTopLevelCritical("session-browser/Default/Session Storage/000001.ldb")).toBe(false);
    expect(isTopLevelCritical("session-browser/Default/Sessions/Tabs_123")).toBe(false);
    expect(isTopLevelCritical("data/scheduler-outcomes/comments.json")).toBe(false);
    expect(shouldSyncRelPath("data/scheduler-outcomes/exchange.unadmitted.json")).toBe(true);
    expect(isTopLevelCritical("data/scheduler-outcomes/exchange.unadmitted.json")).toBe(true);
    expect(isTopLevelCritical("runtime/publish.queue/sequence")).toBe(false);
    expect(isTopLevelCritical("data/reciprocity-1.json.lock/owner.json")).toBe(false);
    expect(isRotatingRelPath("data/threads-webhooks/abc.json")).toBe(true);
    expect(isRotatingRelPath("data/persona-private/persona-evidence/x.json")).toBe(true);
    expect(isRotatingRelPath("session-browser/Default/Local Storage/leveldb/000001.ldb")).toBe(true);
    expect(isRotatingRelPath("session-browser/Default/Session Storage/000001.ldb")).toBe(true);
    expect(isRotatingRelPath("session-browser/Default/Sessions/Tabs_1")).toBe(true);
    expect(isRotatingRelPath("session-browser/PKIMetadata/1863/x")).toBe(true);
    expect(isRotatingRelPath("session-browser/Default/Cookies")).toBe(false);
    expect(isRotatingRelPath("session-browser/Default/Network/Cookies")).toBe(false);
    expect(isRotatingRelPath("session-browser/Default/Preferences")).toBe(false);
    expect(isRotatingRelPath("session-browser/Local State")).toBe(false);
    expect(isRotatingRelPath("data/drafts/a.json")).toBe(false);
    expect(isRotatingRelPath("runtime/runtime.env")).toBe(false);
  });

  test("signs S3 SigV4 requests deterministically including If-Match", () => {
    const signed = signS3Request({
      method: "PUT",
      endpoint: "https://acct.r2.cloudflarestorage.com",
      bucket: "sns-state",
      key: "sns-k3s-v1/files/data/space name.txt",
      accessKeyId: "AKID",
      secretAccessKey: "SECRET",
      body: Buffer.from("hello"),
      contentType: "text/plain",
      extraHeaders: { "If-Match": '"etag-1"' },
      now: new Date("2026-12-24T04:00:00Z"),
    });
    expect(signed.url).toBe("https://acct.r2.cloudflarestorage.com/sns-state/sns-k3s-v1/files/data/space%20name.txt");
    expect(signed.headers["If-Match"]).toBe('"etag-1"');
    expect(signed.headers["Authorization"]).toStartWith("AWS4-HMAC-SHA256 Credential=AKID/20261224/auto/s3/aws4_request, SignedHeaders=content-type;host;if-match;x-amz-content-sha256;x-amz-date, Signature=");
  });

  test("round-trips upload and restore preserving SHA-256 and file modes", async () => {
    const { server } = createMockR2Server();
    const src = await mkdtemp(join(tmpdir(), "sns-r2-src-"));
    const dst = await mkdtemp(join(tmpdir(), "sns-r2-dst-"));
    try {
      await mkdir(join(src, "runtime"), { recursive: true });
      await mkdir(join(src, "data/drafts"), { recursive: true });
      await mkdir(join(src, "data/graph-stage"), { recursive: true });
      await mkdir(join(src, "session-browser/Default/Cache/Cache_Data"), { recursive: true });
      await writeFile(join(src, "runtime/runtime.env"), "KEY=val\n");
      await chmod(join(src, "runtime/runtime.env"), 0o600);
      await writeFile(join(src, "data/drafts/d1.json"), '{"id":"d1"}');
      await writeFile(join(src, "data/graph-stage/temp.jpg"), "skip");
      await writeFile(join(src, "session-browser/Default/Cache/Cache_Data/big"), "skip");
      await writeFile(join(src, "session-browser/SingletonLock"), "skip");

      const client = new R2Client({
        accountId: "test",
        bucket: "sns-state",
        accessKeyId: "ak",
        secretAccessKey: "sk",
        prefix: "sns-k3s-v1",
        endpoint: server.url.origin,
        statusPath: join(dst, "status.json"),
      });

      const up1 = await uploadAll(client, src);
      expect(up1.uploaded).toBe(2);
      expect(up1.skipped).toBe(0);

      const up2 = await uploadAll(client, src);
      expect(up2.uploaded).toBe(0);
      expect(up2.skipped).toBe(2);

      const restored = await restoreAll(client, dst);
      expect(restored.downloaded).toBe(2);
      expect(await readFile(join(dst, "runtime/runtime.env"), "utf8")).toBe("KEY=val\n");
      expect((await stat(join(dst, "runtime/runtime.env"))).mode & 0o777).toBe(0o600);
      expect(await readFile(join(dst, "data/drafts/d1.json"), "utf8")).toBe('{"id":"d1"}');
      expect(await Bun.file(join(dst, "data/graph-stage/temp.jpg")).exists()).toBe(false);
      expect(await Bun.file(join(dst, "session-browser/Default/Cache/Cache_Data/big")).exists()).toBe(false);
      expect((await stat(join(dst, "data/media"))).isDirectory()).toBe(true);
      expect(await Bun.file(restoredMarkerPath(dst)).exists()).toBe(true);
    } finally {
      await server.stop(true);
      await rm(src, { recursive: true, force: true });
      await rm(dst, { recursive: true, force: true });
    }
  });

  test("round-trips v2 base tar.zst seed, incremental overlay, 0700 dirs, stale lock cleanup, and deletion guards", async () => {
    const { server } = createMockR2Server();
    const src = await mkdtemp(join(tmpdir(), "sns-r2-v2-src-"));
    const dst1 = await mkdtemp(join(tmpdir(), "sns-r2-v2-dst1-"));
    const dst2 = await mkdtemp(join(tmpdir(), "sns-r2-v2-dst2-"));
    try {
      await mkdir(join(src, "config"), { recursive: true });
      await mkdir(join(src, "secrets"), { recursive: true });
      await mkdir(join(src, "seal"), { recursive: true });
      await mkdir(join(src, "runtime"), { recursive: true });
      await mkdir(join(src, "data/drafts"), { recursive: true });
      await mkdir(join(src, "data/media"), { recursive: true });
      await mkdir(join(src, "data/persona-private/persona-evidence"), { recursive: true });
      await mkdir(join(src, "data/.recovered-locks/old"), { recursive: true });
      await mkdir(join(src, "data/reciprocity-123.json.lock"), { recursive: true });
      await mkdir(join(src, "data/review-assets"), { recursive: true });
      await mkdir(join(src, "session-browser/Default"), { recursive: true });

      await writeFile(join(src, "config/health.json"), '{"v":1}');
      await writeFile(join(src, "secrets/activity-telegram"), "TOK=1\n");
      await chmod(join(src, "secrets/activity-telegram"), 0o600);
      await writeFile(join(src, "seal/cutover.sealed"), "sealed\n");
      await writeFile(join(src, "runtime/runtime.env"), "SNS_ENV=1\n");
      await chmod(join(src, "runtime/runtime.env"), 0o600);
      await writeFile(join(src, "runtime/publish.lock"), "");
      await writeFile(join(src, "data/drafts/keep.json"), '{"k":1}');
      await writeFile(join(src, "data/drafts/mod.json"), '{"m":1}');
      await writeFile(join(src, "data/drafts/del.json"), '{"d":1}');
      await writeFile(join(src, "data/persona-private/persona-evidence/e.json"), '{"e":1}');
      await writeFile(join(src, "data/.recovered-locks/old/owner.json"), '{"recovered":true}');
      await writeFile(join(src, "data/reciprocity-123.json.lock/owner.json"), '{"stale":true}');
      await writeFile(join(src, "data/review-assets/a.png"), Buffer.from([137, 80, 78, 71]));
      await writeFile(join(src, "session-browser/Default/Cookies"), "cookie-db");
      await writeFile(join(src, "session-browser/Default/History"), "should-skip");

      const client = new R2Client({
        accountId: "test",
        bucket: "sns-state",
        accessKeyId: "ak",
        secretAccessKey: "sk",
        prefix: "sns-k3s-v2",
        endpoint: server.url.origin,
        statusPath: join(dst1, "status.json"),
      });

      const seeded = await seedBase(client, src, { baseId: "base-test-1" });
      expect(seeded.manifest.version).toBe(2);
      expect(seeded.parts.length).toBe(7);
      expect(seeded.fileCount).toBe(11);
      expect(seeded.manifest.base?.files["data/reciprocity-123.json.lock/owner.json"]).toBeUndefined();
      expect(seeded.manifest.base?.files["runtime/publish.lock"]).toBeUndefined();
      expect(seeded.manifest.base?.files["data/.recovered-locks/old/owner.json"]).toBeDefined();
      expect(Object.keys(effectiveFilesOf(seeded.manifest)).length).toBe(11);

      const map1 = {
        data: join(dst1, "data"),
        runtime: join(dst1, "state"),
        "session-browser": join(dst1, "profile"),
        seal: join(dst1, "run/sns-seal"),
        config: join(dst1, "run/config/sns"),
        secrets: join(dst1, "run/secrets/sns"),
      };
      // Simulate pre-fix stale account lock existing before restoreAll cleanup.
      await mkdir(join(map1.data, "reciprocity-999.json.lock"), { recursive: true });
      await writeFile(join(map1.data, "reciprocity-999.json.lock/owner.json"), "{}");

      const r1 = await restoreAll(client, "@container", { pathMap: map1 });
      expect(r1.baseRestored).toBe(true);
      expect(r1.downloaded).toBe(0);
      expect(await Bun.file(join(map1.data, "reciprocity-999.json.lock/owner.json")).exists()).toBe(false);
      expect((await stat(join(map1.data, "media"))).isDirectory()).toBe(true);
      expect((await stat(join(map1.data, "persona-private"))).mode & 0o777).toBe(0o700);
      expect((await stat(join(map1.data, "persona-private/persona-evidence"))).mode & 0o777).toBe(0o700);
      expect((await stat(join(map1.data, ".recovered-locks"))).mode & 0o777).toBe(0o700);
      expect((await stat(join(map1.data, "scheduler-outcomes"))).mode & 0o777).toBe(0o700);
      expect((await stat(map1.runtime)).mode & 0o777).toBe(0o700);
      expect((await stat(join(map1.runtime, "runtime.env"))).mode & 0o777).toBe(0o600);
      expect(await readFile(join(map1.data, ".recovered-locks/old/owner.json"), "utf8")).toBe('{"recovered":true}');
      expect(await Bun.file(join(map1["session-browser"], "Default/History")).exists()).toBe(false);
      for (const dir of Object.values(map1)) {
        const st = await lstat(dir);
        expect(st.isDirectory()).toBe(true);
        expect(st.isSymbolicLink()).toBe(false);
      }

      // Modify 1 file, add 1 file, delete 1 base file -> stat-cached sweep uploads only delta.
      await writeFile(join(src, "data/drafts/mod.json"), '{"m":2}');
      await writeFile(join(src, "data/drafts/new.json"), '{"n":1}');
      await rm(join(src, "data/drafts/del.json"));
      const upDelta = await uploadAll(client, src, { trustStatCache: true });
      expect(upDelta.manifest.version).toBe(2);
      expect(upDelta.uploaded).toBe(2);
      expect(upDelta.skipped).toBe(9);
      expect(upDelta.manifest.deleted).toEqual(["data/drafts/del.json"]);

      // Critical file deletion guard refuses to wipe runtime.env or cutover.sealed.
      await rm(join(src, "runtime/runtime.env"));
      await expect(uploadAll(client, src, { trustStatCache: false })).rejects.toThrow("r2_refused_critical_file_missing:runtime/runtime.env");
      await writeFile(join(src, "runtime/runtime.env"), "SNS_ENV=1\n");

      // Re-restore into a fresh mapped dir applies base + overlay + deletion cleanly.
      const map2 = {
        data: join(dst2, "data"),
        runtime: join(dst2, "state"),
        "session-browser": join(dst2, "profile"),
        seal: join(dst2, "run/sns-seal"),
        config: join(dst2, "run/config/sns"),
        secrets: join(dst2, "run/secrets/sns"),
      };
      const r2 = await restoreAll(client, "@container", { pathMap: map2 });
      expect(r2.baseRestored).toBe(true);
      expect(r2.downloaded).toBe(2);
      expect(await readFile(join(map2.data, "drafts/keep.json"), "utf8")).toBe('{"k":1}');
      expect(await readFile(join(map2.data, "drafts/mod.json"), "utf8")).toBe('{"m":2}');
      expect(await readFile(join(map2.data, "drafts/new.json"), "utf8")).toBe('{"n":1}');
      expect(await Bun.file(join(map2.data, "drafts/del.json")).exists()).toBe(false);
    } finally {
      await server.stop(true);
      await rm(src, { recursive: true, force: true });
      await rm(dst1, { recursive: true, force: true });
      await rm(dst2, { recursive: true, force: true });
    }
  });

  test("interrupted upload never corrupts previously committed manifest because blobs are content-addressed", async () => {
    const { server, objects } = createMockR2Server();
    const src = await mkdtemp(join(tmpdir(), "sns-r2-cas-src-"));
    const dst = await mkdtemp(join(tmpdir(), "sns-r2-cas-dst-"));
    try {
      await mkdir(join(src, "runtime"), { recursive: true });
      await mkdir(join(src, "session-browser/Default"), { recursive: true });
      await writeFile(join(src, "runtime/runtime.env"), "V=1\n");
      await writeFile(join(src, "session-browser/Default/Preferences"), '{"v":1}');

      const client = new R2Client({
        accountId: "test",
        bucket: "sns-state",
        accessKeyId: "ak",
        secretAccessKey: "sk",
        prefix: "sns-k3s-v1",
        endpoint: server.url.origin,
        statusPath: join(dst, "status.json"),
      });

      const first = await uploadAll(client, src);
      const committedPrefs = first.manifest.files["session-browser/Default/Preferences"]!;
      expect(committedPrefs.blob).toBe(committedPrefs.sha256);
      expect(objects.has(`/sns-state/sns-k3s-v1/blobs/${committedPrefs.sha256}`)).toBe(true);
      expect(objects.has("/sns-state/sns-k3s-v1/files/session-browser/Default/Preferences")).toBe(false);

      // Simulate a crash after uploading a newer version of Preferences but BEFORE manifest.json is written.
      await writeFile(join(src, "session-browser/Default/Preferences"), '{"v":2,"extra":true}');
      const originalWriteManifest = client.writeManifest.bind(client);
      client.writeManifest = async () => { throw new Error("simulated_sigkill_before_manifest"); };
      await expect(uploadAll(client, src)).rejects.toThrow("simulated_sigkill_before_manifest");
      client.writeManifest = originalWriteManifest;

      // The previously committed manifest still restores cleanly from its immutable blob!
      const restored = await restoreAll(client, dst);
      expect(restored.downloaded).toBe(2);
      expect(await readFile(join(dst, "session-browser/Default/Preferences"), "utf8")).toBe('{"v":1}');

      // Subsequent unchanged upload preserves the blob pointer (never silently falls back to missing files/<rel>).
      await writeFile(join(src, "session-browser/Default/Preferences"), '{"v":1}');
      const second = await uploadAll(client, src, { trustStatCache: false });
      expect(second.uploaded).toBe(0);
      expect(second.manifest.files["session-browser/Default/Preferences"]?.blob).toBe(committedPrefs.sha256);
    } finally {
      await server.stop(true);
      await rm(src, { recursive: true, force: true });
      await rm(dst, { recursive: true, force: true });
    }
  });

  test("restoreAll remains backwards-compatible with legacy files/<rel> manifest entries without blob field", async () => {
    const { server } = createMockR2Server();
    const dst = await mkdtemp(join(tmpdir(), "sns-r2-legacy-dst-"));
    try {
      const client = new R2Client({
        accountId: "test",
        bucket: "sns-state",
        accessKeyId: "ak",
        secretAccessKey: "sk",
        prefix: "sns-k3s-v1",
        endpoint: server.url.origin,
        statusPath: join(dst, "status.json"),
      });
      const bytes = Buffer.from("LEGACY=1\n", "utf8");
      const sha256 = new Bun.CryptoHasher("sha256").update(bytes).digest("hex");
      await client.putObject(client.fileKey("runtime/runtime.env"), bytes);
      await client.writeManifest({
        version: 1,
        updatedAt: Date.now(),
        files: {
          "runtime/runtime.env": { sha256, size: bytes.byteLength, mode: 0o600, uid: 0, gid: 0, mtimeMs: Date.now() },
        },
      });
      const restored = await restoreAll(client, dst);
      expect(restored.downloaded).toBe(1);
      expect(await readFile(join(dst, "runtime/runtime.env"), "utf8")).toBe("LEGACY=1\n");
    } finally {
      await server.stop(true);
      await rm(dst, { recursive: true, force: true });
    }
  });

  test("gcBlobs deletes only unreferenced blobs past grace window while preserving live and recent orphan blobs", async () => {
    const { server, objects } = createMockR2Server();
    const src = await mkdtemp(join(tmpdir(), "sns-r2-gc-src-"));
    try {
      await mkdir(join(src, "runtime"), { recursive: true });
      await writeFile(join(src, "runtime/runtime.env"), "V=1\n");
      const client = new R2Client({
        accountId: "test",
        bucket: "sns-state",
        accessKeyId: "ak",
        secretAccessKey: "sk",
        prefix: "sns-k3s-v1",
        endpoint: server.url.origin,
        statusPath: join(src, "status.json"),
      });

      const v1 = await uploadAll(client, src);
      const oldLiveHash = v1.manifest.files["runtime/runtime.env"]!.blob!;

      // Upload v2 so oldLiveHash becomes unreferenced; upload v3 so v2 becomes a recent orphan.
      await writeFile(join(src, "runtime/runtime.env"), "V=2\n");
      const v2 = await uploadAll(client, src);
      const recentOrphanHash = v2.manifest.files["runtime/runtime.env"]!.blob!;

      await writeFile(join(src, "runtime/runtime.env"), "V=3\n");
      const v3 = await uploadAll(client, src);
      const currentLiveHash = v3.manifest.files["runtime/runtime.env"]!.blob!;

      const now = Date.now();
      // Age oldLiveHash AND currentLiveHash beyond 24h; keep recentOrphanHash inside 24h grace.
      objects.get(`/sns-state/sns-k3s-v1/blobs/${oldLiveHash}`)!.lastModifiedMs = now - 48 * 3_600_000;
      objects.get(`/sns-state/sns-k3s-v1/blobs/${currentLiveHash}`)!.lastModifiedMs = now - 48 * 3_600_000;
      objects.get(`/sns-state/sns-k3s-v1/blobs/${recentOrphanHash}`)!.lastModifiedMs = now - 2 * 3_600_000;

      const gc = await gcBlobs(client, { now, graceMs: 24 * 3_600_000 });
      expect(gc).toEqual({ scanned: 3, live: 1, deleted: 1, retainedGrace: 1 });
      expect(objects.has(`/sns-state/sns-k3s-v1/blobs/${oldLiveHash}`)).toBe(false);
      expect(objects.has(`/sns-state/sns-k3s-v1/blobs/${recentOrphanHash}`)).toBe(true);
      expect(objects.has(`/sns-state/sns-k3s-v1/blobs/${currentLiveHash}`)).toBe(true);

      // Concurrent manifest update mid-scan aborts GC cleanly without deleting newly eligible blobs.
      objects.get(`/sns-state/sns-k3s-v1/blobs/${recentOrphanHash}`)!.lastModifiedMs = now - 48 * 3_600_000;
      const origList = client.listObjects.bind(client);
      client.listObjects = async (prefix, shouldStop) => {
        const listed = await origList(prefix, shouldStop);
        await client.writeManifest({ ...v3.manifest, updatedAt: v3.manifest.updatedAt + 1 });
        return listed;
      };
      const aborted = await gcBlobs(client, { now, graceMs: 24 * 3_600_000 });
      expect(aborted).toEqual({ scanned: 2, live: 1, deleted: 0, retainedGrace: 0, aborted: true });
      expect(objects.has(`/sns-state/sns-k3s-v1/blobs/${recentOrphanHash}`)).toBe(true);
      client.listObjects = origList;

      // shouldStop aborts before deleting anything.
      const stopped = await gcBlobs(client, { now, graceMs: 24 * 3_600_000, shouldStop: () => true });
      expect(stopped.aborted).toBe(true);
      expect(stopped.deleted).toBe(0);
      expect(objects.has(`/sns-state/sns-k3s-v1/blobs/${recentOrphanHash}`)).toBe(true);
    } finally {
      await server.stop(true);
      await rm(src, { recursive: true, force: true });
    }
  });

  test("putBlobFile fails fast on non-retryable 4xx without extra retries", async () => {
    let attempts = 0;
    const server = Bun.serve({
      port: 0,
      fetch() {
        attempts++;
        return new Response("forbidden", { status: 403 });
      },
    });
    const src = await mkdtemp(join(tmpdir(), "sns-r2-403-src-"));
    try {
      const file = join(src, "sample.txt");
      await writeFile(file, "hello");
      const client = new R2Client({
        accountId: "test",
        bucket: "sns-state",
        accessKeyId: "ak",
        secretAccessKey: "sk",
        prefix: "sns-k3s-v1",
        endpoint: server.url.origin,
        statusPath: join(src, "status.json"),
      });
      await expect(client.putBlobFile(file)).rejects.toThrow("r2_put_file_failed:403");
      expect(attempts).toBe(1);
    } finally {
      await server.stop(true);
      await rm(src, { recursive: true, force: true });
    }
  });

  test("signS3Request sorts query parameters by exact UTF-8 codepoint order (AWS SigV4)", () => {
    const signed = signS3Request({
      method: "GET",
      endpoint: "https://account.r2.cloudflarestorage.com",
      bucket: "sns-state",
      key: "",
      query: { a: "1", Z: "2", _k: "3", "-k": "4" },
      accessKeyId: "ak",
      secretAccessKey: "sk",
      now: new Date("2026-12-28T00:00:00Z"),
    });
    // Codepoint order: '-' (45) < 'Z' (90) < '_' (95) < 'a' (97), unlike localeCompare where 'a' < 'Z'.
    expect(signed.url.split("?")[1]).toBe("-k=4&Z=2&_k=3&a=1");
  });

  test("deletion guard allows retention pruning in rotating dirs while blocking durable or sudden mass wipes", async () => {
    const { server } = createMockR2Server();
    const src = await mkdtemp(join(tmpdir(), "sns-r2-rot-src-"));
    try {
      await mkdir(join(src, "seal"), { recursive: true });
      await mkdir(join(src, "runtime"), { recursive: true });
      await mkdir(join(src, "data/drafts"), { recursive: true });
      await mkdir(join(src, "data/threads-webhooks"), { recursive: true });
      await mkdir(join(src, "data/persona-private/persona-evidence"), { recursive: true });
      await mkdir(join(src, "session-browser/Default/Local Storage/leveldb"), { recursive: true });

      await writeFile(join(src, "seal/cutover.sealed"), "sealed\n");
      await writeFile(join(src, "runtime/runtime.env"), "SNS=1\n");
      for (let i = 0; i < 12; i++) {
        await writeFile(join(src, `data/drafts/d${i}.json`), `{"id":${i}}`);
      }
      // 60 rotating files in base (exceeds 25% & 50% of total base once pruned).
      for (let i = 0; i < 40; i++) {
        await writeFile(join(src, `data/threads-webhooks/w${i}.json`), `{"w":${i}}`);
      }
      for (let i = 0; i < 15; i++) {
        await writeFile(join(src, `data/persona-private/persona-evidence/e${i}.json`), `{"e":${i}}`);
      }
      for (let i = 0; i < 5; i++) {
        await writeFile(join(src, `session-browser/Default/Local Storage/leveldb/00000${i}.ldb`), `ldb-${i}`);
      }

      const client = new R2Client({
        accountId: "test",
        bucket: "sns-state",
        accessKeyId: "ak",
        secretAccessKey: "sk",
        prefix: "sns-rot",
        endpoint: server.url.origin,
        statusPath: join(src, "status.json"),
      });

      await seedBase(client, src, { baseId: "base-rot-1" });

      // Simulate gradual retention pruning of >80% of rotating base files (0 durable files lost).
      for (let i = 0; i < 38; i++) await rm(join(src, `data/threads-webhooks/w${i}.json`));
      for (let i = 0; i < 14; i++) await rm(join(src, `data/persona-private/persona-evidence/e${i}.json`));
      for (let i = 0; i < 4; i++) await rm(join(src, `session-browser/Default/Local Storage/leveldb/00000${i}.ldb`));

      const swept = await uploadAll(client, src, { trustStatCache: false });
      expect(swept.manifest.deleted?.length).toBe(56);

      // Mass-wiping durable files (drafts) must still fail closed with r2_refused_mass_deletion.
      for (let i = 0; i < 12; i++) await rm(join(src, `data/drafts/d${i}.json`));
      await expect(uploadAll(client, src, { trustStatCache: false })).rejects.toThrow("r2_refused_mass_deletion:12");
    } finally {
      await server.stop(true);
      await rm(src, { recursive: true, force: true });
    }
  });

  test("deletion guard refuses a sudden single-commit wipe of >50% of >=500 live rotating files", async () => {
    const { server } = createMockR2Server();
    const src = await mkdtemp(join(tmpdir(), "sns-r2-wipe-src-"));
    try {
      await mkdir(join(src, "seal"), { recursive: true });
      await mkdir(join(src, "runtime"), { recursive: true });
      await mkdir(join(src, "data/threads-webhooks"), { recursive: true });
      await writeFile(join(src, "seal/cutover.sealed"), "sealed\n");
      await writeFile(join(src, "runtime/runtime.env"), "SNS=1\n");
      for (let i = 0; i < 520; i++) {
        await writeFile(join(src, `data/threads-webhooks/w${i}.json`), `{"w":${i}}`);
      }

      const client = new R2Client({
        accountId: "test",
        bucket: "sns-state",
        accessKeyId: "ak",
        secretAccessKey: "sk",
        prefix: "sns-wipe",
        endpoint: server.url.origin,
        statusPath: join(src, "status.json"),
      });

      await seedBase(client, src, { baseId: "base-wipe-1" });
      for (let i = 0; i < 400; i++) await rm(join(src, `data/threads-webhooks/w${i}.json`));
      await expect(uploadAll(client, src, { trustStatCache: false })).rejects.toThrow("r2_refused_mass_deletion:400");
    } finally {
      await server.stop(true);
      await rm(src, { recursive: true, force: true });
    }
  });

  test("putBlobFile fails fast on ENOENT without retrying", async () => {
    let calls = 0;
    const server = Bun.serve({
      port: 0,
      fetch() { calls++; return new Response("ok"); },
    });
    const dir = await mkdtemp(join(tmpdir(), "sns-r2-enoent-"));
    try {
      const client = new R2Client({
        accountId: "test",
        bucket: "sns-state",
        accessKeyId: "ak",
        secretAccessKey: "sk",
        prefix: "sns-enoent",
        endpoint: server.url.origin,
        statusPath: join(dir, "status.json"),
      });
      const missingPath = join(dir, "vanished.ldb");
      let caught: unknown;
      try {
        await client.putBlobFile(missingPath);
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(Error);
      expect((caught as NodeJS.ErrnoException).code).toBe("ENOENT");
      expect(calls).toBe(0);
    } finally {
      await server.stop(true);
      await rm(dir, { recursive: true, force: true });
    }
  });
});
