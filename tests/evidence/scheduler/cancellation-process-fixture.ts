import type { NativeRoutingSdk } from "../../../src/engagement/native-api-request-filter";
import assert from "node:assert/strict";
import { onTestFinished } from "bun:test";
import { existsSync } from "node:fs";
import { mkdir, readFile } from "node:fs/promises";
import { createConnection, createServer, type Socket } from "node:net";
import { join } from "node:path";
import { startScheduler } from "../../../src/runtime/scheduler";
import { runReciprocityCli } from "../../../src/engagement/reciprocity-cli";
import type { Page, Sdk } from "../../../src/engagement/browser";
import { setRuntime } from "../shared/fixture-loader";
import { connection, harness, now, user } from "../native-api/read-fixture";
import { createTempDir, removeTempDir } from "../shared/temp-dir";

type Scenario = "preflight" | "dispatched" | "unhealthy" | "stuck";
type Event = Readonly<Record<string, unknown>>;
function scenario(value: unknown): asserts value is Scenario {
  assert(value === "preflight" || value === "dispatched" || value === "unhealthy" || value === "stuck");
}
function event(value: unknown): asserts value is Event {
  assert(value !== null && typeof value === "object" && !Array.isArray(value));
}
export async function runCancellationScenario(mode: Scenario) {
  const child = Bun.spawn([process.execPath, import.meta.path, "supervisor", mode], {
    env: process.env, stdin: "ignore", stdout: "pipe", stderr: "pipe",
  });
  onTestFinished(async () => {
    if (child.exitCode === null) { child.kill("SIGTERM"); await child.exited; }
  });
  const [stdout, stderr, exit] = await Promise.all([
    new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited,
  ]);
  assert.equal(exit, 0, `${stdout}\n${stderr}`);
  const summary = stdout.split("\n").find(line => line.startsWith("@@CANCEL "));
  assert(summary, `${stdout}\n${stderr}`);
  const result: unknown = JSON.parse(summary.slice(9));
  event(result);
  return result;
}

async function worker(root: string, mode: Scenario) {
  const socket = createConnection(join(root, "events.sock"));
  const release = Promise.withResolvers<void>();
  socket.on("data", () => release.resolve());
  await new Promise<void>((resolve, reject) => {
    socket.once("connect", resolve); socket.once("error", reject);
  });
  const send = (value: Event) => socket.write(JSON.stringify(value) + "\n");
  const owner = "demo_acct", lock = join(root, "reciprocity-7001.json.lock");
  const pending = Promise.withResolvers<never>();
  const h = harness({ viewer: { id: "100", username: owner }, scripts: [user()],
    payloads: { BarcelonaProfilePageDirectQuery: [{ data: { user: user() } }, { data: { user: user() } }],
      BarcelonaFriendshipsFollowersTabQuery: [
      { data: { user: { id: "100", followers: connection([user()]) } } },
    ] } });
  let blocked = false, dispatches = 0, interruptMutation: (() => void) | undefined;
  const forbidden = (): never => { throw new TypeError("Forbidden fixture transport"); };
  const page: Page = {
    goto: async url => h.context.navigate(new URL(url).pathname),
    evaluate: async (fn, arg) => {
      const mutation = fn.name === "executeNativeMutation";
      if (!blocked && existsSync(lock) && ((mode === "preflight" || mode === "stuck") || mutation)) {
        blocked = true;
        if (mode === "unhealthy") {
          // Real open(wx) failure after the durable intent, without changing its bytes.
          const uuid = "00000000-0000-4000-8000-000000000000";
          await mkdir(join(root, `reciprocity-7001.json.${uuid}.tmp`));
          crypto.randomUUID = () => uuid;
        }
        if (!mutation) {
          send({ event: "pending", mutation, dispatches, lock: existsSync(lock) });
          return pending.promise;
        }
        // Execute the real serialized mutation through its subscription boundary.
        // Only the provider transport is local; cancellation interrupts the
        // subscribed operation and its real timer/subscription cleanup.
        const name = "useTHFollowMutationFollowMutation";
        const scalar = (name: string) => ({ kind: "ScalarField", name });
        const linked = (name: string, selections: unknown[], alias?: string) => ({ kind: "LinkedField", name, selections, alias });
        const modules: Record<string, unknown> = {
          BarcelonaSharedData: { viewer: { id: "100", username: owner } },
          barcelonaEntityToContainerModuleMap: () => "ig_text_feed_profile",
          BarcelonaTopicTagSuppNavChain: { getSuppNavChainWithTopicTagMediaID: () => null },
          RelayRuntime: { getRequest: (value: unknown) => value,
            createOperationDescriptor: (request: unknown, variables: unknown) => ({ request, variables }) },
          BarcelonaRelayEnvironment: { executeMutation: () => ({
            subscribe: (observer: { error(value: unknown): void }) => {
              dispatches++;
              interruptMutation = () => observer.error(new TypeError("Owned target closed after subscription"));
              send({ event: "pending", mutation: true, dispatches, lock: existsSync(lock) });
              return { unsubscribe: () => { send({ event: "mutation_disposed" }); } };
            },
          }) },
          [`${name}.threads.graphql`]: { kind: "Request",
            params: { id: "29524342280587077", name, operationKind: "mutation" },
            operation: {
              argumentDefinitions: ["target_user_id", "media_id_attribution", "container_module", "ranking_info_token",
                "barcelona_source_quote_post_id", "barcelona_source_reply_id", "canonical_supp_nav_chain_with_topic_tag_media_id"]
                .map(name => ({ kind: "LocalArgument", name })),
              selections: [linked("xdt_text_app_follow_user", [linked("user", [scalar("id"),
                linked("friendship_status", [scalar("following"), scalar("outgoing_request")])])], "data")],
            },
          },
        };
        Object.defineProperty(globalThis, "window", { configurable: true, value: { require: (name: string) => modules[name] } });
        Object.defineProperty(globalThis, "location", { configurable: true,
          value: { origin: "https://www.threads.com", pathname: "/@actor" } });
        return fn(arg);
      }
      return h.context.page.evaluate(fn, arg);
    },
    locator: forbidden, resolveSessionId: forbidden, cdp: { send: forbidden },
  };
  const sdk: Sdk & NativeRoutingSdk = {
    connect: async () => ({ cdp: { close: async () => { send({ event: "connection_closed" }); } } }),
    // The native factory routes its owned page; these cases never send a filtered query.
    createRoutes: () => ({ route: async () => {}, dispose: async () => {} }),
    createAgentTabs: () => ({
      create: async () => ({ targetId: "owned-cancellation", page }),
      close: async id => {
        assert.equal(id, "owned-cancellation");
        send({ event: "closing", lock: existsSync(lock) });
        await release.promise;
        if (interruptMutation) interruptMutation();
        else pending.reject(new TypeError("Owned target closed"));
        send({ event: "closed", dispatches });
      },
      dispose: async settings => {
        assert.deepEqual(settings, { closeOwned: false }); send({ event: "disposed" });
      },
    }),
    createNetworkSnoop: forbidden,
  };
  setRuntime(sdk);
  process.env["SNS_OMOWRIGHT_LOADER"] = new URL("../shared/fixture-loader.ts", import.meta.url).pathname;
  // Align publish-queue's real-clock deadline to this fixture's synthetic `now` clock while keeping its exact budget.
  const inheritedEntered = Number(process.env["SNS_PUBLISH_ENTERED_AT"]);
  const inheritedDeadline = Number(process.env["SNS_FOLLOWERS_DEADLINE_AT"]);
  if (Number.isSafeInteger(inheritedEntered) && Number.isSafeInteger(inheritedDeadline) && inheritedDeadline > inheritedEntered) {
    process.env["SNS_FOLLOWERS_DEADLINE_AT"] = String(now + (inheritedDeadline - inheritedEntered));
  }
  try {
    const code = await runReciprocityCli(["run", "--execute", "--native-api", "--followers-only"], {
      environment: async () => ({ SNS_PERSONA: "eunji", THREADS_USERNAME: owner, THREADS_USER_ID: "7001",
        SNS_BROWSER_ACCOUNT_ID: "100", SNS_REACTOR_RETURNS_ENABLED: "true", SNS_OPERATION_MODE: "review" }),
      dataDir: root, envPath: join(root, "runtime.env"), now: () => now, browser: forbidden,
    });
    send({ event: "returned", code, dispatches });
    process.exitCode = code;
  } finally { setRuntime(null); socket.end(); }
}

async function supervisor(mode: Scenario) {
  const root = await createTempDir("scheduler-cancellation-");
  const events: Event[] = [], workerEvents: Event[] = [], sockets: Socket[] = [];
  const pending = Promise.withResolvers<void>();
  const closed = Promise.withResolvers<void>();
  const checks: Promise<void>[] = [];
  const spawn = Bun.spawn, cron = Object.getOwnPropertyDescriptor(Bun, "cron");
  const timeout = globalThis.setTimeout, log = console.log;
  assert(cron);
  const timers: { milliseconds: number; fire(): void }[] = [];
  let tick = () => {}, group: number | undefined, scheduler: ReturnType<typeof startScheduler> | undefined;
  const cancel = () => {
    pending.reject(new TypeError("Cancellation fixture interrupted"));
    if (group !== undefined) {
      try { process.kill(-group, "SIGKILL"); }
      catch (error) { if (!(error instanceof Error && "code" in error && error.code === "ESRCH")) throw error; }
    }
  };
  process.once("SIGTERM", cancel);
  const contender = async () => {
    const child = spawn(["/usr/bin/flock", "-n", "-E", "75", join(root, "publish.lock"), "/bin/true"],
      { env: process.env, stdin: "ignore", stdout: "ignore", stderr: "ignore" });
    return child.exited;
  };
  const server = createServer(socket => {
    sockets.push(socket);
    let buffer = "";
    socket.on("data", chunk => {
      buffer += chunk.toString();
      let newline: number;
      while ((newline = buffer.indexOf("\n")) >= 0) {
        const value: unknown = JSON.parse(buffer.slice(0, newline)); buffer = buffer.slice(newline + 1);
        event(value); workerEvents.push(value);
        if (value.event === "pending") pending.resolve();
        if (value.event === "closing") checks.push((async () => {
          if (!workerEvents.some(row => row.event === "pending")) {
            pending.reject(new TypeError("Worker closed before the requested native barrier"));
            return;
          }
          // Even after TERM killed flock's waiting parent, the CLI still owns its descriptor.
          assert.equal(await contender(), 75);
          assert(existsSync(join(root, "reciprocity-7001.json.lock")));
          if (mode === "stuck") {
            const escalation = timers[1]; assert(escalation, "missing bounded escalation");
            escalation.fire();
          } else socket.write("finish target close");
        })());
      }
    });
    socket.once("close", () => {
      pending.reject(new TypeError("Worker exited before the requested native barrier")); closed.resolve();
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject); server.listen(join(root, "events.sock"), resolve);
  });
  const launch: { spawn: (argv: string[], options: Bun.SpawnOptions.OptionsObject<"ignore", "inherit", "inherit" | "pipe">) =>
    Bun.Subprocess<"ignore", "inherit", "inherit" | "pipe"> } = Bun;
  const clock: { setTimeout: (callback: () => void, milliseconds: number) => ReturnType<typeof setTimeout> } = globalThis;
  try {
    Object.defineProperty(Bun, "cron", { ...cron, value: (_: string, callback: () => void) => {
      tick = callback; return { stop() {} };
    } });
    launch.spawn = (argv, options) => {
      const at = argv.lastIndexOf("/usr/local/bin/bun"); assert(at >= 0);
      const child = spawn([...argv.slice(0, at).map(arg => arg === "/state/publish.lock" ? join(root, "publish.lock") : arg === "/usr/local/bin/bun" ? process.execPath : arg),
        process.execPath, import.meta.path, "worker", mode, root], options);
      group = child.pid;
      return child;
    };
    clock.setTimeout = (fire, milliseconds) => {
      timers.push({ fire, milliseconds }); return timeout(fire, milliseconds);
    };
    console.log = (...args: unknown[]) => {
      const value: unknown = JSON.parse(String(args[0])); event(value); events.push(value);
    };
    scheduler = startScheduler("followers");
    tick();
    await pending.promise;
    assert.equal(await contender(), 75);
    const deadline = timers[0]; assert(deadline); deadline.fire();
    await scheduler.stop();
    await closed.promise;
    await Promise.all(checks);
    assert.equal(await contender(), 0);
    const path = join(root, "reciprocity-7001.json");
    const journal: unknown = existsSync(path) ? JSON.parse(await readFile(path, "utf8")) : null;
    log("@@CANCEL " + JSON.stringify({ events, workerEvents, journal,
      lockRetained: existsSync(join(root, "reciprocity-7001.json.lock")),
      deadlines: timers.map(timer => timer.milliseconds) }));
  } finally {
    Bun.spawn = spawn; Object.defineProperty(Bun, "cron", cron); console.log = log; globalThis.setTimeout = timeout;
    if (group !== undefined) {
      try { process.kill(-group, "SIGKILL"); }
      catch (error) { if (!(error instanceof Error && "code" in error && error.code === "ESRCH")) throw error; }
    }
    await scheduler?.stop();
    for (const socket of sockets) socket.destroy();
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    await removeTempDir(root);
    process.off("SIGTERM", cancel);
  }
}

if (import.meta.main) {
  const mode = process.argv[3]; scenario(mode);
  if (process.argv[2] === "supervisor") await supervisor(mode);
  else { const root = process.argv[4]; assert(root); await worker(root, mode); }
}
