import { describe, expect, test } from "bun:test";
import { FLOW_IMAGE_MODEL } from "../../../src/config/models";
import { renderEunjiScene } from "../../../src/content/autonomous-photo-cli";
import { ACTIVE_INVITE_SCENES } from "../../../src/content/invitation-photo";
import { PERSONAS } from "../../../src/config/personas";
import { object } from "../../../src/engagement/api";
import { PHOTO_REALISM, preparePhoto, renderPhoto, renderSceneImage, sha256Hex } from "../../../src/review/review-image";
import type { PhotoService } from "../../../src/review/review-image";

const reference = Uint8Array.from([255, 216, 255, 1, 2, 3, 255, 217]);
const output = Uint8Array.from([255, 216, 255, 4, 5, 6, 255, 217]);
const hash = sha256Hex(reference);
const config = { SNS_PERSONA: "eunji", SNS_REVIEW_REFERENCE_IMAGE: "/reference.jpg",
  SNS_REVIEW_REFERENCE_SHA256: hash, SNS_REVIEW_REFERENCE_MIME_TYPE: "image/jpeg", CLIPROXY_API_KEY: "key" };

function boundary() {
  const bodies: Record<string, unknown>[] = [];
  const service: PhotoService = {
    apiKey: "key", now: () => new Date("2026-01-01T00:00:00Z"), readFile: async () => reference,
    fetch: async (_url, init) => {
      const body: unknown = JSON.parse(init.body);
      if (!object(body)) throw new TypeError("body");
      bodies.push(body);
      return new Response(JSON.stringify({ candidates: [{ content: { parts: [
        { inlineData: { mimeType: "image/jpeg", data: Buffer.from(output).toString("base64") } }] } }] }), { status: 200 });
    },
  };
  return { service, bodies };
}
function parts(body: Record<string, unknown> | undefined): readonly Record<string, unknown>[] {
  const contents = body?.["contents"], first: unknown = Array.isArray(contents) ? contents[0] : undefined;
  const list = object(first) && Array.isArray(first["parts"]) ? first["parts"] : [];
  return list.filter(object);
}
const text = (body: Record<string, unknown> | undefined): string => String(parts(body)[0]?.["text"]);

describe("persona-consistent natural photo prompts", () => {
  test("shared Flow guidance bans generated lettering and artificial photo styling", () => {
    expect(PHOTO_REALISM).toMatch(/no readable text[^.]*letters[^.]*numbers[^.]*labels[^.]*logos[^.]*watermarks/i);
    expect(PHOTO_REALISM).toMatch(/printed surfaces and screens turned away, covered or outside the crop/i);
    expect(PHOTO_REALISM).toMatch(/distant signs[^.]*naturally indistinct/i);
    expect(PHOTO_REALISM).toMatch(/no beauty filter[^.]*glamour retouching[^.]*stock-photo staging/i);
    expect(PHOTO_REALISM).toMatch(/without extreme artificial bokeh or unnaturally blank surroundings/i);
  });

  test("every active scene reaches the reference-scene request with profile, realism and intact reference", async () => {
    for (const scene of ACTIVE_INVITE_SCENES) {
      const b = boundary();
      const result = await renderEunjiScene(scene, async () => config, () => b.service);
      expect(result.status).toBe("ok");
      expect(b.bodies).toHaveLength(1);
      const prompt = text(b.bodies[0]);
      expect(prompt).toContain(PERSONAS.eunji.profile);
      expect(prompt).toContain(PERSONAS.eunji.look);
      expect(prompt).toContain(PHOTO_REALISM);
      expect(prompt).not.toMatch(/\b(profile|persona)\s*:/i);
      expect(parts(b.bodies[0])[1]?.["inlineData"]).toEqual({ mimeType: "image/jpeg", data: Buffer.from(reference).toString("base64") });
      expect(JSON.stringify(b.bodies[0]?.["generationConfig"])).toContain('"mode":"references"');
      if (result.status === "ok") expect(result.value.provenance).toMatchObject({ mode: "references", scene: scene.id, referenceSha256: hash });
    }
  });

  test("reference-free scenes get profile and realism without any identity reference", async () => {
    for (const scene of ACTIVE_INVITE_SCENES) {
      const b = boundary();
      const result = await renderSceneImage({ scene: scene.id, prompt: scene.prompt }, b.service);
      expect(result.status).toBe("ok");
      const prompt = text(b.bodies[0]);
      expect(prompt).toContain(PERSONAS.eunji.profile);
      expect(prompt).toContain(PERSONAS.eunji.look);
      expect(prompt).toContain(PHOTO_REALISM);
      expect(parts(b.bodies[0])).toHaveLength(1);
      expect(JSON.stringify(b.bodies[0])).not.toMatch(/inlineData|"flow"/);
      expect(prompt).not.toMatch(/reference|same (person|woman)/i);
      if (result.status === "ok") expect(result.value.provenance.mode).toBe("text");
    }
  });

  test("hand and walking scenes no longer contradict themselves with a blanket no-people rule", () => {
    for (const id of ["hands", "walking-shoes"]) {
      const prompt = ACTIVE_INVITE_SCENES.find(scene => scene.id === id)?.prompt ?? "";
      expect(prompt).not.toMatch(/no people/i);
      expect(prompt).toMatch(/no face/i);
      expect(prompt).toMatch(/identifiable reflections|no mirror/i);
    }
  });

  test("standard reference photo route carries realism with exact reference bytes", async () => {
    const b = boundary();
    const prepared = await preparePhoto({ scene: "commute", persona: "eunji",
      reference: { persona: "eunji", path: "/reference.jpg", expectedSha256: hash, mime: "image/jpeg" } }, b.service);
    expect(prepared.status).toBe("ok");
    if (prepared.status !== "ok") return;
    const result = await renderPhoto(prepared.value, b.service);
    expect(result.status).toBe("ok");
    expect(b.bodies).toHaveLength(1);
    expect(text(b.bodies[0])).toContain(PHOTO_REALISM);
    expect(text(b.bodies[0])).toContain("same person as in the reference image");
    expect(parts(b.bodies[0])[1]?.["inlineData"]).toEqual({ mimeType: "image/jpeg", data: Buffer.from(reference).toString("base64") });
    if (result.status === "ok") expect(result.value).toMatchObject({ referenceSha256: hash, provenance: { mode: "references", model: FLOW_IMAGE_MODEL } });
  });
});
