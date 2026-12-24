import { afterEach, expect, test } from "bun:test";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createModelSettingsHandler } from "../../../src/integrations/model-settings-http";

const roots: string[] = [];
afterEach(async () => { for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true }); });

const credentials = async () => ({ username: "owner", passwordHash: await Bun.password.hash("secret") });
const basic = (password = "secret") => ({ authorization: `Basic ${Buffer.from(`owner:${password}`).toString("base64")}` });
const served = ["w2c-gemini-app-4-hydrogen", "w2c-gemini-app-4-neon"];

async function stateDir() {
  const root = await mkdtemp(join(tmpdir(), "model-settings-"));
  roots.push(root);
  await mkdir(join(root, "review-generation"));
  await mkdir(join(root, "model-config"));
  await writeFile(join(root, "runtime.env"), "SNS_OPERATION_MODE=review\nCLIPROXY_API_KEY=fixture\nSNS_LLM_BASE_URL=http://cpa.invalid/v1\nSNS_LLM_MODEL=gemini-app-4-hydrogen\n");
  await writeFile(join(root, "review-generation/runtime.env"), "SNS_LLM_MODEL=gemini-app-4-hydrogen\nSNS_POST_LLM_MODEL=gemini-app-4-neon\nSNS_CARD_LLM_MODEL=gemini-app-4-neon\n");
  await writeFile(join(root, "model-config/review-eunji.env"), "SNS_LLM_MODEL=gemini-app-4-hydrogen\n");
  return root;
}

function cpa(list: string[] | null) {
  const requests: string[] = [];
  const fetcher = (async (url: string | URL | Request, init?: RequestInit) => {
    requests.push(`${String(url)} ${new Headers(init?.headers).get("authorization")}`);
    return list === null ? new Response("down", { status: 503 }) : Response.json({ data: list.map(id => ({ id })) });
  }) as unknown as typeof fetch;
  return { requests, fetcher };
}

const post = (body: unknown, headers: Record<string, string> = basic()) =>
  new Request("http://lan/models", { method: "POST", headers: { ...headers, "content-type": "application/json" }, body: JSON.stringify(body) });

test("one request moves every role's existing key to a model CPA serves, and GET reports it", async () => {
  const root = await stateDir(), { requests, fetcher } = cpa(served);
  const handler = createModelSettingsHandler(root, credentials, fetcher);
  const response = await handler(post({ model: "w2c-gemini-app-4-hydrogen" }));
  expect(response.status).toBe(200);
  expect(await readFile(join(root, "runtime.env"), "utf8")).toBe(
    "SNS_OPERATION_MODE=review\nCLIPROXY_API_KEY=fixture\nSNS_LLM_BASE_URL=http://cpa.invalid/v1\nSNS_LLM_MODEL=w2c-gemini-app-4-hydrogen\n");
  expect(await readFile(join(root, "review-generation/runtime.env"), "utf8")).toBe(
    "SNS_LLM_MODEL=w2c-gemini-app-4-hydrogen\nSNS_POST_LLM_MODEL=w2c-gemini-app-4-hydrogen\nSNS_CARD_LLM_MODEL=w2c-gemini-app-4-hydrogen\nSNS_CARD_JUDGE_MODEL=w2c-gemini-app-4-hydrogen\n");
  expect(requests).toEqual(["http://cpa.invalid/v1/models Bearer fixture"]);
  const shown = await (await handler(new Request("http://lan/models", { headers: basic() }))).json() as Record<string, any>;
  expect(shown.roles.comment).toEqual({ "runtime.env": "w2c-gemini-app-4-hydrogen", "review-generation/runtime.env": "w2c-gemini-app-4-hydrogen",
    "model-config/review-eunji.env": "w2c-gemini-app-4-hydrogen", "model-config/review-jieun.env": null, "jieun.env": null });
  expect(shown.served).toEqual(served);
  expect(await Bun.file(join(root, "jieun.env")).exists()).toBe(false);
});

test("selected roles change alone", async () => {
  const root = await stateDir(), handler = createModelSettingsHandler(root, credentials, cpa(served).fetcher);
  expect((await handler(post({ model: "w2c-gemini-app-4-neon", roles: ["post"] }))).status).toBe(200);
  expect(await readFile(join(root, "review-generation/runtime.env"), "utf8")).toBe(
    "SNS_LLM_MODEL=gemini-app-4-hydrogen\nSNS_POST_LLM_MODEL=w2c-gemini-app-4-neon\nSNS_CARD_LLM_MODEL=gemini-app-4-neon\n");
  expect(await readFile(join(root, "runtime.env"), "utf8")).toContain("SNS_LLM_MODEL=gemini-app-4-hydrogen\n");
});

test("nothing is written without the desktop password, through the tunnel, or for a model CPA does not serve", async () => {
  const root = await stateDir(), before = await readFile(join(root, "review-generation/runtime.env"), "utf8");
  const down = createModelSettingsHandler(root, credentials, cpa(null).fetcher), up = createModelSettingsHandler(root, credentials, cpa(served).fetcher);
  expect((await up(post({ model: "w2c-gemini-app-4-neon" }, {}))).status).toBe(401);
  expect((await up(post({ model: "w2c-gemini-app-4-neon" }, basic("wrong")))).status).toBe(401);
  expect((await up(post({ model: "w2c-gemini-app-4-neon" }, { ...basic(), "cf-connecting-ip": "203.0.113.9" }))).status).toBe(404);
  const unserved = await up(post({ model: "gemini-app-4-neon" }));
  expect(unserved.status).toBe(422);
  expect((await unserved.json() as { error: string }).error).toBe("model_not_served");
  expect((await down(post({ model: "w2c-gemini-app-4-neon" }))).status).toBe(502);
  expect((await up(post({ model: "x y" }))).status).toBe(400);
  expect((await up(post({ model: "w2c-gemini-app-4-neon", roles: ["everything"] }))).status).toBe(400);
  expect(await readFile(join(root, "review-generation/runtime.env"), "utf8")).toBe(before);
});
