import { readdir, readFile, stat } from "node:fs/promises";
import assert from "node:assert/strict";
import { writeSync } from "node:fs";
import { createConnection, createServer, type Socket } from "node:net";
import { join } from "node:path";
import { startScheduler } from "../../../src/runtime/scheduler";
import { createTempDir, removeTempDir } from "../shared/temp-dir";

export type Scenario = "held" | "admitted75" | "success" | "timeout" | "unknown" | "malformed" | "spawn-error" | "split" | "exit-first";
export type Event = Readonly<Record<string, unknown>>;
export interface FixtureResult {
  readonly events: readonly Event[];
  readonly handshakes: readonly Event[];
  readonly launches: number;
  readonly deadlineMs: number;
  readonly stoppedBeforeRelease: boolean;
  readonly closed: number;
  readonly protocolContent: string;
  readonly stdout: string;
  readonly stderr: string;
}
export const OUTPUT = "W\nWA\nA\nstdout:\uD55C\uAE00 \uD83D\uDE42\n";
export const DIAGNOSTIC = "WA\nstderr:\uD55C\uAE00 \uD83D\uDE42\n";

class LockFixtureError extends Error {
  constructor(readonly reason: "spawn_failure") { super(`Lock fixture: ${reason}`); }
}

function isEvent(value: unknown): value is Event {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isEvents(value: unknown): value is readonly Event[] {
  return Array.isArray(value) && value.every(isEvent);
}

function isScenario(value: unknown): value is Scenario {
  return value === "held" || value === "admitted75" || value === "success" || value === "timeout" ||
    value === "unknown" || value === "malformed" || value === "spawn-error" || value === "split" || value === "exit-first";
}

/** Each scenario owns a separate process, temporary kernel lock and socket.
 * Only OS launch paths/short test wait are substituted; the default production
 * scheduler adapter, marker handling, logging and group kill all run unchanged. */
export async function runLockScenario(scenario: Scenario): Promise<FixtureResult> {
  const child = Bun.spawn([process.execPath, import.meta.path, "fixture", scenario], {
    env: process.env, stdin: "ignore", stdout: "pipe", stderr: "pipe",
  });
  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited,
  ]);
  assert.equal(code, 0, `fixture ${scenario} exit=${code}\n${stdout}\n${stderr}`);
  const summary = stdout.split("\n").find(line => line.startsWith("@@FIXTURE "));
  assert(summary !== undefined, `fixture missing result\n${stdout}\n${stderr}`);
  const result: unknown = JSON.parse(summary.slice(10));
  assert(isEvent(result), "fixture result must be an object");
  const { events, handshakes, launches, deadlineMs, stoppedBeforeRelease, closed, protocolContent } = result;
  assert(isEvents(events), "fixture events must be records");
  assert(isEvents(handshakes), "fixture handshakes must be records");
  assert(typeof launches === "number", "fixture launches must be a number");
  assert(typeof deadlineMs === "number", "fixture deadline must be a number");
  assert(typeof stoppedBeforeRelease === "boolean", "fixture drain observation must be a boolean");
  assert(typeof closed === "number", "fixture closed count must be a number");
  assert(typeof protocolContent === "string", "fixture protocol content must be a string");
  return { events, handshakes, launches, deadlineMs, stoppedBeforeRelease, closed, protocolContent,
    stdout: stdout.replace(`${summary}\n`, ""), stderr };
}

async function childMain(root: string, scenario: Scenario, role: "child" | "grandchild") {
  const connection = createConnection(join(root, "handshake.sock"));
  const release = new Promise<void>((resolve, reject) => {
    connection.once("data", () => resolve());
    connection.once("error", reject);
  });
  await new Promise<void>((resolve, reject) => { connection.once("connect", resolve); connection.once("error", reject); });
  let inherited = false;
  if (scenario !== "unknown" && role === "child") {
    const expected = await stat(join(root, "publish.lock"));
    for (const fd of await readdir("/proc/self/fd")) {
      try {
        const actual = await stat(`/proc/self/fd/${fd}`);
        if (actual.dev === expected.dev && actual.ino === expected.ino &&
          /^lock:\s+\d+: FLOCK\s+ADVISORY\s+WRITE\s+/m.test(await readFile(`/proc/self/fdinfo/${fd}`, "utf8"))) inherited = true;
      } catch (error) {
        if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
      }
    }
  }
  connection.write(JSON.stringify({ role, inherited, pid: process.pid, argv: process.argv.slice(6),
    deadlineAt: process.env["SNS_COMMENTS_DEADLINE_AT"] }) + "\n");
  if (scenario === "timeout" && role === "child") {
    Bun.spawn([process.execPath, import.meta.path, "child", root, scenario, "grandchild"], {
      env: process.env, stdin: "ignore", stdout: "inherit", stderr: "inherit",
    });
  }
  await release;
  connection.end();
  if (role === "child") {
    // Split every UTF-8 sequence across writes; neither stream contains protocol.
    for (const [fd, text] of [[1, OUTPUT], [2, DIAGNOSTIC]] as const) {
      for (const byte of new TextEncoder().encode(text)) writeSync(fd, new Uint8Array([byte]));
      // Exact per-run protocol-looking content belongs to the CLI, not admission.
      writeSync(fd, process.env["SNS_FIXTURE_MARKER"] ?? "");
    }
    if (scenario === "admitted75" || scenario === "unknown") process.exitCode = 75;
  }
}

async function fixtureMain(scenario: Scenario) {
  const root = await createTempDir("scheduler-admission-"), lock = join(root, "publish.lock");
  const events: Event[] = [], handshakes: Event[] = [], sockets: Socket[] = [];
  const ready = Promise.withResolvers<void>(), allClosed = Promise.withResolvers<void>();
  let closed = 0;
  const server = createServer(socket => {
    sockets.push(socket);
    let text = "";
    socket.on("data", chunk => {
      text += chunk.toString();
      if (!text.endsWith("\n")) return;
      const handshake: unknown = JSON.parse(text);
      assert(isEvent(handshake), "child handshake must be an object");
      handshakes.push(handshake);
      if (handshakes.length === (scenario === "timeout" ? 2 : 1)) ready.resolve();
    });
    socket.once("close", () => { closed++; if (closed === (scenario === "timeout" ? 2 : 1)) allClosed.resolve(); });
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(join(root, "handshake.sock"), resolve);
  });
  const spawn = Bun.spawn, cron = Object.getOwnPropertyDescriptor(Bun, "cron"), log = console.log, timeout = globalThis.setTimeout;
  assert(cron !== undefined, "Bun must expose its cron descriptor");
  // This isolated fixture controls only the signatures used by the scheduler.
  // Structural views do not claim implementations of Bun's other overloads.
  const launchBoundary: {
    spawn: (argv: string[], options: Bun.SpawnOptions.OptionsObject<"ignore", "inherit", "inherit" | "pipe">) =>
      Bun.Subprocess<"ignore", "inherit", "inherit" | "pipe">;
  } = Bun;
  const timerBoundary: {
    setTimeout: (callback: () => void, milliseconds: number) => ReturnType<typeof setTimeout>;
  } = globalThis;
  let tick = () => {}, expire = () => {}, launches = 0, deadlineMs = 0, stoppedBeforeRelease = false, protocolContent = "";
  let holder: Bun.Subprocess<"pipe", "pipe", "pipe"> | undefined;
  let scheduler: ReturnType<typeof startScheduler> | undefined;
  try {
    if (scenario === "held") {
      holder = spawn(["/usr/bin/flock", lock, "/bin/sh", "-c", "printf H; read release"], {
        env: process.env, stdin: "pipe", stdout: "pipe", stderr: "pipe",
      });
      const reader = holder.stdout.getReader();
      const signal = await reader.read();
      reader.releaseLock();
      assert.equal(new TextDecoder().decode(signal.value), "H", "holder handshake missing");
    }
    Object.defineProperty(Bun, "cron", { ...cron, value: (_schedule: string, callback: () => void) => {
      tick = callback;
      return { stop() {} };
    } });
    // Forward all options from the real adapter, including detached and stdio.
    launchBoundary.spawn = (argv, options) => {
      launches++;
      if (scenario === "spawn-error") throw new LockFixtureError("spawn_failure");
      const cliAt = argv.lastIndexOf("/usr/local/bin/bun");
      assert(cliAt >= 0, "unexpected scheduler argv");
      protocolContent = argv.find(arg => arg.startsWith("\x1eSNS_FLOCK:") && arg.endsWith(":entered\n")) ?? "";
      const mapped = argv.slice(0, cliAt).map(arg => ["/state/publish.lock", "/state/review-buttons.lock"].includes(arg) ? lock :
        arg === "/usr/local/bin/bun" ? process.execPath : scenario === "malformed" ? arg.replace(":entered\n", ":damaged\n") : arg);
      const child = spawn([...mapped, process.execPath, import.meta.path, "child", root, scenario, "child", ...argv.slice(cliAt + 2)],
        { ...options, env: { ...options.env, SNS_FIXTURE_MARKER: protocolContent } });
      if (scenario === "split" || scenario === "exit-first") {
        assert(child.stderr instanceof ReadableStream, "tracked scheduler child must pipe stderr");
        const stderr = child.stderr.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
          async transform(chunk, controller) {
            if (scenario === "exit-first") await child.exited;
            if (scenario === "split") for (const byte of chunk) controller.enqueue(new Uint8Array([byte]));
            else controller.enqueue(chunk);
          },
        }));
        return new Proxy(child, { get: (target, key) => key === "stderr" ? stderr : Reflect.get(target, key, target) });
      }
      return child;
    };
    console.log = (...args: unknown[]) => {
      const event: unknown = JSON.parse(String(args[0]));
      assert(isEvent(event), "scheduler log must be an object");
      events.push(event);
      log(...args);
    };
    timerBoundary.setTimeout = (callback, milliseconds) => {
      deadlineMs = milliseconds;
      expire = callback;
      return timeout(callback, milliseconds);
    };
    scheduler = startScheduler(scenario === "unknown" ? "activity-report" : scenario === "held" ? "review-buttons" : "comments");
    tick();
    if (scenario !== "spawn-error") tick();
    if (!["held", "spawn-error"].includes(scenario)) {
      await ready.promise;
      if (scenario === "timeout") {
        expire();
      } else {
        // The real inherited lock excludes an independent, non-inheriting opener.
        if (scenario !== "unknown") {
          const contender = spawn(["/usr/bin/flock", "-n", "-E", "75", lock, "/bin/true"], {
            env: process.env, stdin: "ignore", stdout: "pipe", stderr: "pipe",
          });
          assert.equal(await contender.exited, 75, "lock released during CLI");
        }
        let drained = false;
        const drain = scheduler.stop().then(() => { drained = true; });
        await Promise.resolve();
        stoppedBeforeRelease = drained;
        tick();
        for (const socket of sockets) socket.write("release");
        await drain;
      }
      await allClosed.promise;
    }
    await scheduler.stop();
    tick();
    log("@@FIXTURE " + JSON.stringify({ events, handshakes, launches, deadlineMs, stoppedBeforeRelease, closed, protocolContent }));
  } finally {
    Bun.spawn = spawn; Object.defineProperty(Bun, "cron", cron); console.log = log; globalThis.setTimeout = timeout;
    if (holder !== undefined) { holder.stdin.write("release\n"); holder.stdin.end(); await holder.exited; }
    for (const socket of sockets) socket.destroy();
    server.close();
    await removeTempDir(root);
  }
}

if (import.meta.main) {
  const [, , mode, argument, scenario, role] = process.argv;
  if (mode === "child") {
    assert(argument !== undefined, "child requires its temporary root");
    assert(isScenario(scenario), "child requires a known scenario");
    assert(role === "child" || role === "grandchild", "child requires a known role");
    await childMain(argument, scenario, role);
  } else {
    assert.equal(mode, "fixture", "expected fixture mode");
    assert(isScenario(argument), "fixture requires a known scenario");
    await fixtureMain(argument);
  }
}
