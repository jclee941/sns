import { describe, expect, test } from "bun:test";
import { FLOW_IMAGE_MODEL } from "../../../src/config/models";
import { DEFAULT_LLM_BASE_URL } from "../../../src/config/served-models";
import { renderEunjiScene } from "../../../src/content/autonomous-photo-cli";
import { validFlow } from "../../../src/content/autonomous-photo-media";
import { ACTIVE_INVITE_SCENES } from "../../../src/content/invitation-photo";
import { renderReferenceSceneImage, sha256Hex } from "../../../src/review/review-image";
import type { PhotoService } from "../../../src/review/review-image";
import { object } from "../../../src/engagement/api";
import { world } from "../autonomous-photo/fixture";

const reference = Uint8Array.from([255, 216, 255, 1, 2, 3, 255, 217]);
const output = Uint8Array.from([255, 216, 255, 4, 5, 6, 255, 217]);
const hash = sha256Hex(reference);
const scene = ACTIVE_INVITE_SCENES[0];
const config = { SNS_PERSONA: "eunji", SNS_REVIEW_REFERENCE_IMAGE: "/reference.jpg",
  SNS_REVIEW_REFERENCE_SHA256: hash, SNS_REVIEW_REFERENCE_MIME_TYPE: "image/jpeg", CLIPROXY_API_KEY: "key" };

function boundary(status = 200) {
  const calls: { readonly url: string; readonly body: unknown }[] = [];
  let reads = 0;
  const service: PhotoService = {
    apiKey: "key", now: () => new Date("2026-01-01T00:00:00Z"),
    readFile: async path => { reads++; expect(path).toBe("/reference.jpg"); return reference; },
    fetch: async (url, init) => {
      calls.push({ url, body: JSON.parse(init.body) });
      return new Response(JSON.stringify({ candidates: [{ content: { parts: [
        { inlineData: { mimeType: "image/jpeg", data: Buffer.from(output).toString("base64") } },
      ] } }], flow: { mediaId: "media_1", projectId: "project_1" } }), { status });
    },
  };
  return { service, calls, reads: () => reads };
}

describe("Eunji reference-bound scene generation", () => {
  test("sends exact verified bytes and records reference provenance", async () => {
    const b = boundary();
    const result = await renderEunjiScene(scene, async () => config, () => b.service);
    expect(result.status).toBe("ok");
    if (result.status !== "ok") throw new Error("expected photo");
    expect(b.calls).toHaveLength(1);
    expect(b.calls[0]?.url).toBe(`${new URL(DEFAULT_LLM_BASE_URL).origin}/v1beta/models/${FLOW_IMAGE_MODEL}:generateContent`);
    const body = b.calls[0]?.body;
    if (!object(body) || !Array.isArray(body["contents"])) throw new TypeError("Missing request contents");
    const content: unknown = body["contents"][0];
    if (!object(content) || !Array.isArray(content["parts"])) throw new TypeError("Missing request parts");
    const imagePart: unknown = content["parts"][1], generation = body["generationConfig"];
    if (!object(imagePart) || !object(generation) || !object(generation["flow"])) throw new TypeError("Missing reference request");
    expect(imagePart["inlineData"]).toEqual({ mimeType: "image/jpeg", data: Buffer.from(reference).toString("base64") });
    expect(generation["imageConfig"]).toEqual({ aspectRatio: "3:4", imageSize: "1K" });
    expect(generation["flow"]["mode"]).toBe("references");
    expect(result.value.provenance).toMatchObject({ mode: "references", scene: scene.id, referenceSha256: hash,
      mediaId: "media_1", projectId: "project_1" });
    expect(validFlow(result.value.provenance)).toBe(true);
    expect(validFlow({ ...result.value.provenance, referenceSha256: "invalid" })).toBe(false);
  });

  test("rejects missing configuration, another persona, missing file and wrong hash without provider calls", async () => {
    const b = boundary();
    for (const [env, reason] of [
      [{ ...config, SNS_PERSONA: "jieun" }, "reference_persona_mismatch"],
      [{ ...config, SNS_REVIEW_REFERENCE_IMAGE: "" }, "reference_missing"],
      [{ ...config, SNS_REVIEW_REFERENCE_SHA256: "0".repeat(64) }, "reference_hash_mismatch"],
    ] as const) {
      expect(await renderEunjiScene(scene, async () => env, () => b.service)).toMatchObject({ status: "failed", reason });
    }
    const missing = { ...b.service, readFile: async () => { throw new Error("missing"); } };
    expect(await renderEunjiScene(scene, async () => config, () => missing)).toMatchObject({ status: "failed", reason: "reference_missing" });
    expect(await renderEunjiScene(scene, async () => { throw new Error("missing"); }, () => b.service))
      .toMatchObject({ status: "failed", reason: "reference_missing" });
    expect(b.calls).toHaveLength(0);
  });

  test("rejects reference belonging to another persona before reading or requesting", async () => {
    const b = boundary();
    const result = await renderReferenceSceneImage({ scene: scene.id, prompt: "snapshot", persona: "eunji",
      reference: { persona: "jieun", path: "/reference.jpg", expectedSha256: hash, mime: "image/jpeg" } }, b.service);
    expect(result).toMatchObject({ status: "failed", reason: "reference_persona_mismatch" });
    expect(b.reads()).toBe(0);
    expect(b.calls).toHaveLength(0);
  });

  test("provider failure is returned without fallback or retry", async () => {
    const b = boundary(503);
    expect(await renderEunjiScene(scene, async () => config, () => b.service)).toMatchObject({ status: "failed", reason: "provider_error" });
    expect(b.calls).toHaveLength(1);
  });

  test("active Flow provenance requires 1K imageSize", () => {
    expect(validFlow({ provider: "flow", model: FLOW_IMAGE_MODEL, mode: "text", scene: "desk",
      aspectRatio: "3:4", imageSize: "1K", generatedAt: "2026-01-01T00:00:00Z" })).toBe(true);
    expect(validFlow({ provider: "flow", model: FLOW_IMAGE_MODEL, mode: "text", scene: "desk",
      aspectRatio: "3:4", imageSize: "2K", generatedAt: "2026-01-01T00:00:00Z" })).toBe(false);
  });

  test("new automatic media retains the reference hash from actual renderer provenance", async () => {
    // Given: a reference-bound result at the narrow external renderer boundary.
    const w = await world();
    const ports = { ...w.ports, render: async (...args: Parameters<typeof w.ports.render>) => {
      const rendered = await w.ports.render(...args);
      if (rendered.status !== "ok") return rendered;
      return { status: "ok" as const, value: { ...rendered.value, provenance: {
        ...rendered.value.provenance, mode: "references" as const, referenceSha256: hash,
      } } };
    } };
    // When: the real automatic store path creates and publishes its distinct fixture intent.
    const result = await w.run(undefined, ports);
    // Then: the media association keeps the same reference rather than discarding it.
    expect(result.value.status).toBe("published");
    expect((await w.automatic())[0]?.autonomousPhoto.media.referenceSha256).toEqual([hash]);
  });
});
