import { expect, test } from "bun:test";
import { lstat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { readEnv, readEnvText, replaceEnvFile } from "../../../src/config/env";
import { createOAuthHandlers } from "../../../src/integrations/threads-oauth";
import { runThreadsTokenRefresh, tokenRefreshExitCode } from "../../../src/integrations/threads-token-refresh";
import {
  accountBinding, CANDIDATE, CANDIDATE_EXPIRY, credentialRevision, DAY,
  renewalState, STATE, type RenewalState,
} from "../../../src/integrations/threads-token-refresh-state";
import { ACCOUNT, accountWorld, fakeGraph, json, SECRET, T0 } from "../threads-mcp/fixture";
import type { AccountWorld } from "../threads-mcp/fixture";

const REFRESHED = "SYNTHETIC_REFRESHED_TOKEN_DO_NOT_EXPOSE";
const OAUTH_NEW = "SYNTHETIC_OAUTH_LOGIN_TOKEN_DO_NOT_EXPOSE";
const JIEUN_NEW = "SYNTHETIC_JIEUN_OAUTH_TOKEN_DO_NOT_EXPOSE";
const REDIRECT_URI = "https://sns.example.invalid/threads/callback";

const run = (world: AccountWorld, force = false) => runThreadsTokenRefresh({ command: "run", force }, world.ports);
const status = (world: AccountWorld, force = false) => runThreadsTokenRefresh({ command: "status", force }, world.ports);

function oauthFetcher(user: { readonly id: string; readonly username: string }, token: string, expiresIn = 60 * 86_400,
  onExchange?: () => Promise<void>) {
  return async (url: string): Promise<Response> => {
    const parsed = new URL(url);
    if (parsed.pathname === "/oauth/access_token") {
      await onExchange?.();
      return json({ access_token: "SYNTHETIC_SHORT_LIVED_CODE_TOKEN" });
    }
    if (parsed.pathname === "/access_token") return json({ access_token: token, expires_in: expiresIn });
    if (parsed.pathname === "/v1.0/me") return json(user);
    return json({ error: { code: 100, message: "unexpected" } }, 400);
  };
}

async function performOAuth(world: AccountWorld, persona: "eunji" | "jieun",
  options: { readonly token?: string; readonly user?: { readonly id: string; readonly username: string };
    readonly onBeforeReplace?: () => Promise<void>; readonly expiresIn?: number } = {}) {
  const paths = {
    primary: world.envPath,
    jieunBrowser: join(world.root, "jieun.env"),
    jieunApi: join(world.root, "jieun-api.env"),
  };
  const handlers = createOAuthHandlers(paths, {
    clock: () => world.clock.now,
    randomState: () => `oauth-state-${persona}-1234567890`,
    files: {
      read: readEnvText,
      replace: async (path, text, expectedText) => {
        await options.onBeforeReplace?.();
        await replaceEnvFile(path, text, { expectedText });
      },
    },
    fetch: oauthFetcher(
      options.user ?? { id: ACCOUNT.id, username: ACCOUNT.username },
      options.token ?? OAUTH_NEW,
      options.expiresIn ?? 60 * 86_400,
    ),
  });
  const login = await handlers.login(new Request(`https://sns.example.invalid/threads/login?persona=${persona}`));
  expect(login.status).toBe(302);
  const state = new URL(login.headers.get("location") ?? "").searchParams.get("state");
  expect(state).toBeString();
  const callback = await handlers.callback(new Request(`https://sns.example.invalid/threads/callback?code=auth-code&state=${state}`));
  return { callback, paths };
}

test("Eunji OAuth re-login after committed refresh resets SNS_THREADS_REFRESH_STATE to observed and unblocks token-refresh", async () => {
  let activeToken = SECRET;
  const fallback = fakeGraph();
  const world = await accountWorld({ graph: { respond: async request => {
    const path = new URL(request.url).pathname;
    if (path === "/refresh_access_token") {
      activeToken = REFRESHED;
      return json({ access_token: REFRESHED, expires_in: 60 * 86_400 });
    }
    if ((path === "/v1.0/me" || path === "/v1.0/debug_token") && request.headers.get("authorization") !== `Bearer ${activeToken}`) {
      return json({ error: { code: 190, message: "unexpected token" } }, 401);
    }
    return fallback.fetch(request);
  } } });
  await world.update({
    THREADS_APP_SECRET: "SYNTHETIC_APP_SECRET",
    THREADS_REDIRECT_URI: REDIRECT_URI,
    THREADS_TOKEN_EXPIRES_AT: new Date(T0 + 10 * DAY).toISOString(),
    UNRELATED: "retain",
  });
  expect(await run(world)).toMatchObject({ status: "too_young", refreshed: false });
  world.clock.now += DAY;
  expect(await run(world)).toMatchObject({ status: "committed", refreshed: true, verified: true });
  expect(renewalState(await readEnv(world.envPath))?.phase).toBe("committed");

  world.clock.now += 5 * DAY;
  const issuedAt = world.clock.now;
  const { callback } = await performOAuth(world, "eunji", { token: OAUTH_NEW });
  expect(callback.status).toBe(200);

  const env = await readEnv(world.envPath);
  expect(env.UNRELATED).toBe("retain");
  expect(env.THREADS_ACCESS_TOKEN).toBe(OAUTH_NEW);
  expect(env.THREADS_TOKEN_EXPIRES_AT).toBe(new Date(issuedAt + 60 * 86_400 * 1000).toISOString());
  expect(env[CANDIDATE]).toBe("");
  expect(env[CANDIDATE_EXPIRY]).toBe("");
  expect(renewalState(env)).toEqual({
    version: 1,
    binding: accountBinding(env),
    revision: credentialRevision(env),
    observedAt: issuedAt,
    phase: "observed",
  });
  expect((await lstat(world.envPath)).mode & 0o777).toBe(0o600);

  const statusResult = await status(world);
  expect(statusResult).toMatchObject({ status: "not_due", refreshed: false, verified: false });
  expect(tokenRefreshExitCode(statusResult)).toBe(0);
  const runResult = await run(world);
  expect(runResult).toMatchObject({ status: "not_due", refreshed: false, verified: false });
  expect(tokenRefreshExitCode(runResult)).toBe(0);
});

test.each(["received", "rejected"] as const)("Eunji OAuth re-login clears stale %s state and candidate escrow while honoring 24h minimum age", async prior => {
  let tokenForVerify = OAUTH_NEW;
  let refreshCount = 0;
  const fallback = fakeGraph();
  const world = await accountWorld({ graph: { respond: async request => {
    const path = new URL(request.url).pathname;
    if (path === "/refresh_access_token") {
      refreshCount++;
      if (prior === "rejected" && refreshCount === 1) return json({ error: { code: 4, message: "limit" } }, 429, { "retry-after": "60" });
      return json({ access_token: REFRESHED, expires_in: 60 * 86_400 });
    }
    if (prior === "received" && refreshCount === 1 && request.headers.get("authorization") === `Bearer ${REFRESHED}` && path === "/v1.0/me") {
      return json({ id: "9999", username: ACCOUNT.username });
    }
    if (path === "/v1.0/me" && request.headers.get("authorization") === `Bearer ${REFRESHED}`) {
      expect(tokenForVerify).toBe(OAUTH_NEW);
    }
    return fallback.fetch(request);
  } } });
  await world.update({
    THREADS_APP_SECRET: "SYNTHETIC_APP_SECRET",
    THREADS_REDIRECT_URI: REDIRECT_URI,
    THREADS_TOKEN_EXPIRES_AT: new Date(T0 + 10 * DAY).toISOString(),
  });
  expect(await run(world)).toMatchObject({ status: "too_young" });
  world.clock.now += DAY;
  if (prior === "received") {
    expect(await run(world)).toMatchObject({ status: "blocked", reason: "account_mismatch" });
    const escrow = await readEnv(world.envPath);
    expect(renewalState(escrow)?.phase).toBe("received");
    expect(escrow[CANDIDATE]).toBe(REFRESHED);
  } else {
    expect(await run(world)).toMatchObject({ status: "blocked", reason: "provider_wait" });
    expect(renewalState(await readEnv(world.envPath))?.phase).toBe("rejected");
    world.clock.now += 2 * 60_000;
  }

  const { callback } = await performOAuth(world, "eunji", { token: OAUTH_NEW });
  expect(callback.status).toBe(200);
  const afterOAuth = await readEnv(world.envPath);
  expect(afterOAuth.THREADS_ACCESS_TOKEN).toBe(OAUTH_NEW);
  if (prior === "received") {
    expect(afterOAuth[CANDIDATE]).toBe("");
    expect(afterOAuth[CANDIDATE_EXPIRY]).toBe("");
  } else {
    expect(Object.hasOwn(afterOAuth, CANDIDATE)).toBe(false);
    expect(Object.hasOwn(afterOAuth, CANDIDATE_EXPIRY)).toBe(false);
  }
  expect(renewalState(afterOAuth)).toEqual({
    version: 1,
    binding: accountBinding(afterOAuth),
    revision: credentialRevision(afterOAuth),
    observedAt: world.clock.now,
    phase: "observed",
  });

  expect(await run(world, true)).toMatchObject({ status: "too_young", refreshed: false });
  world.clock.now += DAY;
  expect(await run(world, true)).toMatchObject({ status: "committed", refreshed: true, verified: true });
  expect((await readEnv(world.envPath)).THREADS_ACCESS_TOKEN).toBe(REFRESHED);
});

test("Jieun OAuth callback writes only jieunApi without injecting Eunji refresh state", async () => {
  const world = await accountWorld();
  await world.update({ THREADS_APP_SECRET: "SYNTHETIC_APP_SECRET", THREADS_REDIRECT_URI: REDIRECT_URI });
  const primaryBefore = await readEnvText(world.envPath);
  await writeFile(join(world.root, "jieun.env"),
    "SNS_PERSONA=jieun\nSNS_JIEUN_THREADS_USERNAME=jieun_user\nSNS_ACCOUNT_NAMESPACE=browser\nTHREADS_USERNAME=jieun_user\nSNS_BROWSER_ACCOUNT_ID=8888\n",
    { mode: 0o600 });

  const { callback, paths } = await performOAuth(world, "jieun", {
    token: JIEUN_NEW,
    user: { id: "7002", username: "jieun_user" },
  });
  expect(callback.status).toBe(200);
  expect(await readEnvText(world.envPath)).toBe(primaryBefore);
  const jieunApi = await readEnv(paths.jieunApi);
  expect(jieunApi.THREADS_ACCESS_TOKEN).toBe(JIEUN_NEW);
  expect(jieunApi.SNS_PERSONA).toBe("jieun");
  expect(Object.hasOwn(jieunApi, STATE)).toBe(false);
  expect(Object.hasOwn(jieunApi, CANDIDATE)).toBe(false);
  expect(Object.hasOwn(jieunApi, CANDIDATE_EXPIRY)).toBe(false);
});

test("Eunji OAuth callback refuses concurrent runtime.env modification without overwriting newer state", async () => {
  const world = await accountWorld();
  await world.update({ THREADS_APP_SECRET: "SYNTHETIC_APP_SECRET", THREADS_REDIRECT_URI: REDIRECT_URI });
  const prepared: RenewalState = {
    version: 1,
    binding: accountBinding(await readEnv(world.envPath)),
    revision: credentialRevision(await readEnv(world.envPath)),
    observedAt: T0,
    phase: "prepared",
    attempt: "11111111-1111-4111-8111-111111111111",
    startedAt: T0 + 1000,
  };
  const { callback } = await performOAuth(world, "eunji", {
    token: OAUTH_NEW,
    onBeforeReplace: async () => {
      await world.update({ [STATE]: JSON.stringify(prepared) });
    },
  });
  expect(callback.status).toBe(500);
  expect(await callback.text()).toContain("credential_write/storage");
  const env = await readEnv(world.envPath);
  expect(env.THREADS_ACCESS_TOKEN).toBe(SECRET);
  expect(renewalState(env)).toEqual(prepared);
});
