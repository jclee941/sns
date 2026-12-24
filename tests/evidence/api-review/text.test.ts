import { afterEach, expect, test } from "bun:test";
import { chmod, readFile, writeFile } from "node:fs/promises";
import { createApiTextPublisher } from "../../../src/engagement/api-text";
import { parseReceipt } from "../../../src/review/review-receipts";
import { code, FBID, invalidCanonical, media, NOW, OWNER, PERMALINK, PK, publication, TEXT, world } from "./fixture";

const worlds: Awaited<ReturnType<typeof world>>[] = [];
afterEach(async () => {
  for (const value of worlds.splice(0)) {
    try { expect(value.wire.requests).toHaveLength(value.wire.steps.length); }
    finally { await value.cleanup(); }
  }
});
async function fixture() {
  const value = await world(); worlds.push(value); return value;
}

test("one standalone configure requires fresh canonical original proof and keeps all ID namespaces distinct", async () => {
  const w = await fixture(), publisher = await createApiTextPublisher(w.options, w.settings);
  expect(w.wire.steps).toEqual([]);
  const result = await publisher.publish(TEXT);
  expect(result).toEqual({ status: "published", id: FBID, permalink: PERMALINK });
  expect(parseReceipt(publication(), result, NOW, NOW)).toEqual({
    id: FBID, permalink: PERMALINK, publishedAt: new Date(NOW).toISOString(),
  });
  expect(FBID).not.toBe(PK);
  expect(FBID).not.toBe(media().id);
  expect(w.wire.steps).toEqual(["bootstrap", "configure", "bootstrap", "target"]);
  const form = w.wire.forms[0];
  expect(form?.get("caption")).toBe(TEXT);
  expect(form?.get("publish_mode")).toBe("text_post");
  expect(form?.get("audience")).toBe("default");
  expect(form?.get("should_include_permalink")).toBe("true");
  expect(form?.get("upload_id")).toMatch(/^[1-9]\d+$/);
  expect(JSON.parse(form?.get("text_post_app_info") ?? "null")).toEqual({
    excluded_inline_media_ids: "[]", gif_media_id: null, is_genai_invocation_post: false,
    is_reply_approval_enabled: false, is_spoiler_media: false, reply_control: 0, snippet_attachment: null,
    tag_header: null, text_with_entities: { entities: [], text: TEXT },
  });
  expect([...(form?.keys() ?? [])].sort()).toEqual([
    "audience", "caption", "creator_geo_gating_info", "internal_features", "jazoest", "publish_mode",
    "should_include_permalink", "text_post_app_info", "upload_id", "web_session_id",
  ].sort());
  const configure = w.wire.requests.find(request => new URL(request.url).pathname.includes("configure_text_only"));
  expect(configure?.headers.get("X-CSRFToken")).toBe("synthetic_cookie_csrf");
  expect(configure?.headers.get("X-Web-Session-ID")).toBe(form?.get("web_session_id") ?? null);
  expect(form?.get("jazoest")).toBe("2" + [..."synthetic_cookie_csrf"].reduce((sum, character) => sum + character.charCodeAt(0), 0));
  const canonical = w.wire.requests.find(request => request.headers.get("X-FB-Friendly-Name") === "BarcelonaPostPageTargetQuery");
  const canonicalForm = new URLSearchParams(await canonical?.text());
  expect(JSON.parse(canonicalForm.get("variables") ?? "null")).toMatchObject({ postID: PK });
  expect(canonical?.headers.get("X-CSRFToken")).toBe("synthetic_html_csrf");
  expect(await publisher.publish(TEXT)).toEqual({ status: "uncertain" });
  expect(w.wire.forms).toHaveLength(1);
  await publisher.close(); await publisher.close();
});

test.each(Object.entries(invalidCanonical))("canonical %s mismatch remains unresolved after one send", async (_name, change) => {
  const w = await fixture(); w.wire.canonical = () => change(media());
  const publisher = await createApiTextPublisher(w.options, w.settings);
  expect(await publisher.publish(TEXT)).toEqual({ status: "uncertain" });
  expect(await publisher.publish(TEXT)).toEqual({ status: "uncertain" });
  expect(w.wire.forms).toHaveLength(1);
  await publisher.close();
});

const unsupported: Readonly<Record<string, () => Response>> = {
  lost: () => { throw new Error("Synthetic possible-send loss"); },
  malformed: () => new Response("not-json"),
  server: () => Response.json({ status: "ok" }, { status: 503 }),
  rejected: () => Response.json({ status: "fail" }),
  async: () => Response.json({ status: "ok" }, { status: 202 }),
  optimistic: () => Response.json({ status: "published", id: FBID, permalink: PERMALINK }),
  caption_only: () => Response.json({ status: "ok", media: { caption: { text: TEXT } } }),
  wrong_pk: () => Response.json({ status: "ok", media: { pk: FBID, code: code(PK), permalink: PERMALINK } }),
  wrong_code: () => Response.json({ status: "ok", media: { pk: PK, code: code("20000001002"), permalink: PERMALINK } }),
  wrong_owner: () => Response.json({ status: "ok", media: { pk: PK, code: code(PK),
    permalink: PERMALINK.replace(OWNER.username, "other") } }),
};
test.each(Object.entries(unsupported))("%s configure evidence cannot be success or safe retry", async (_name, reply) => {
  const w = await fixture();
  w.wire.intercept = async step => step === "configure" ? reply() : undefined;
  const publisher = await createApiTextPublisher(w.options, w.settings);
  expect(await publisher.publish(TEXT)).toEqual({ status: "uncertain" });
  expect(await publisher.publish(TEXT)).toEqual({ status: "uncertain" });
  expect(w.wire.forms).toHaveLength(1);
  expect(w.wire.steps.includes("target")).toBe(false);
  await publisher.close();
});

test("backend owner is verified independently before dispatch and again before readback", async () => {
  const w = await fixture();
  // The fresh page viewer is the proof: another account on that page blocks before dispatch.
  w.wire.intercept = async step => { if (step === "bootstrap") w.wire.viewer = { ...OWNER, webId: "99999" }; return undefined; };
  const publisher = await createApiTextPublisher(w.options, w.settings);
  expect(await publisher.publish(TEXT)).toMatchObject({ status: "blocked", reason: "identity_mismatch" });
  expect(w.wire.forms).toEqual([]);
  await publisher.close();
  const fresh = await fixture();
  fresh.wire.intercept = async step => {
    if (step === "bootstrap" && fresh.wire.forms.length > 0) fresh.wire.viewer = { ...OWNER, webId: "99999" };
    return undefined;
  };
  const second = await createApiTextPublisher(fresh.options, fresh.settings);
  expect(await second.publish(TEXT)).toEqual({ status: "uncertain" });
  expect(fresh.wire.forms).toHaveLength(1);
  expect(fresh.wire.steps.includes("target")).toBe(false);
  expect([...w.wire.steps, ...fresh.wire.steps]).not.toContain("viewer");
  await second.close();
});

test("invalid input and closed publishers have no wire effects", async () => {
  const w = await fixture(), publisher = await createApiTextPublisher(w.options, w.settings);
  for (const text of [" ", "x".repeat(501), "\u{1f600}".repeat(501)]) {
    expect(await publisher.publish(text)).toMatchObject({ status: "blocked", reason: "invalid_input" });
  }
  expect(w.wire.steps).toEqual([]);
  await publisher.close();
  expect(await publisher.publish(TEXT)).toMatchObject({ status: "blocked" });
  expect(w.wire.steps).toEqual([]);
});

test("an in-flight send is consumed synchronously and cannot be closed or sent twice", async () => {
  const w = await fixture(), entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  w.wire.intercept = async step => {
    if (step !== "configure") return undefined;
    entered.resolve(); await release.promise;
    throw new Error("Synthetic possible-send loss");
  };
  const publisher = await createApiTextPublisher(w.options, w.settings), pending = publisher.publish(TEXT);
  try {
    await entered.promise;
    expect(await publisher.publish(TEXT)).toEqual({ status: "uncertain" });
    await expect(publisher.close()).rejects.toBeInstanceOf(TypeError);
  } finally { release.resolve(); }
  expect(await pending).toEqual({ status: "uncertain" });
  expect(w.wire.forms).toHaveLength(1);
  await publisher.close();
}, 5000);

test("loads a real protected session bound to both expected web identity fields", async () => {
  const w = await fixture();
  await expect(createApiTextPublisher({ ...w.options, browserUserId: "99999" }, w.settings)).rejects.toMatchObject({ reason: "account" });
  await expect(createApiTextPublisher({ ...w.options, expectedUsername: "other" }, w.settings)).rejects.toMatchObject({ reason: "account" });
  const raw: unknown = JSON.parse(await readFile(w.settings.sessionPath, "utf8"));
  if (typeof raw !== "object" || raw === null) throw new Error("Invalid synthetic fixture");
  await writeFile(w.settings.sessionPath, JSON.stringify({ ...raw, expiresAt: NOW }));
  await expect(createApiTextPublisher(w.options, w.settings)).rejects.toMatchObject({ reason: "expired" });
  await chmod(w.settings.sessionPath, 0o644);
  await expect(createApiTextPublisher(w.options, w.settings)).rejects.toMatchObject({ reason: "permissions" });
  expect(w.wire.steps).toEqual([]);
});
