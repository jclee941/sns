import { describe, expect, test } from "bun:test";
import { chmod, lstat, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  effectiveFilesOf,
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
  const objects = new Map<string, { bytes: Uint8Array; etag: string }>();
  let seq = 0;
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const key = new URL(req.url).pathname;
      if (req.method === "PUT") {
        const ifMatch = req.headers.get("if-match");
        const existing = objects.get(key);
        if (ifMatch && (!existing || existing.etag !== ifMatch)) {
          return new Response("Precondition Failed", { status: 412 });
        }
        const etag = `"etag-${++seq}"`;
        objects.set(key, { bytes: new Uint8Array(await req.arrayBuffer()), etag });
        return new Response(null, { status: 200, headers: { etag } });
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
    expect(shouldSyncRelPath("session-browser/SingletonLock")).toBe(false);
    expect(shouldSyncRelPath("session-browser/.owner.lock")).toBe(false);
    expect(shouldSyncRelPath("data/graph-stage/abc.jpg")).toBe(false);
    expect(shouldSyncRelPath("runtime/runtime.env.tmp")).toBe(false);
    expect(shouldSyncRelPath("other/secret")).toBe(false);

    // P2-2 critical real-time Chromium cookie paths
    expect(isTopLevelCritical("session-browser/Default/Network/Cookies")).toBe(true);
    expect(isTopLevelCritical("session-browser/Default/Network/Cookies-journal")).toBe(true);
    expect(isTopLevelCritical("session-browser/Default/Network/Network Persistent State")).toBe(true);
    expect(isTopLevelCritical("data/reciprocity-1.json.lock/owner.json")).toBe(false);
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
});
