import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { REPO_ROOT, commentSyntax, formatHits, readRepoFile, repoFiles, stripComments, type SourceHit } from "../shared/source-scan";

type Allow = Readonly<Record<string, { readonly count: number; readonly reason: string }>>;

interface HygieneRule {
  readonly name: string;
  readonly guidance: string;
  readonly pattern: RegExp;
  readonly allow: Allow;
  readonly positiveControls: readonly string[];
  readonly negativeControls: readonly string[];
}

const RULES: readonly HygieneRule[] = [
  {
    name: "tests/timers",
    guidance: "Use deferreds, IPC events, or injected clocks instead of setTimeout/setInterval synchronization in tests. " +
      "If adding a legitimate process-kill or startup deadline timer, add its exact count and a 1-line reason to this allowlist.",
    pattern: /\b(?:setTimeout|setInterval)\s*\(/u,
    allow: {
      "tests/evidence/browser-login/browser-login.test.ts": { count: 1, reason: "Chrome startup deadline timer" },
      "tests/evidence/threads-webhook/routes.test.ts": { count: 1, reason: "Child auth server startup SIGKILL deadline" },
      "tests/evidence/scheduler/entrypoint.test.ts": { count: 1, reason: "Bun.cron preload stub keeping idle worker alive until SIGTERM" },
      "tests/evidence/sns-forum-review/immediate-approval.test.ts": { count: 1, reason: "Wakeup deadline guard preventing hang on lost event" },
      "tests/evidence/threads-session/browser-proxy.test.ts": { count: 3, reason: "Child auth server stop/startup SIGKILL deadlines and relay timeout" },
      "tests/evidence/threads-http/auth-lifecycle.test.ts": { count: 1, reason: "Child auth server startup SIGKILL deadline" },
      "tests/evidence/native-api/read-fixture.ts": { count: 2, reason: "Fake-clock page realm setTimeout stub and 0ms macrotask yield" },
    },
    positiveControls: [
      "await new Promise(resolve => setTimeout(resolve, 10));",
      "const id = setInterval(() => poll(), 20);",
    ],
    negativeControls: [
      "const timer = spyOn(globalThis, \"setTimeout\");",
      "await Promise.all([done.promise]);",
    ],
  },
  {
    name: "tests/sleep",
    guidance: "Never use Bun.sleep or sleepSync for test synchronization; use deferreds, IPC, or injected clocks.",
    pattern: /\b(?:Bun\.sleep(?:Sync)?|sleepSync)\s*\(/u,
    allow: {},
    positiveControls: [
      "await Bun.sleep(10);",
      "Bun.sleepSync(5);",
      "sleepSync(5);",
    ],
    negativeControls: [
      "sleep: async () => {},",
      "await clock.advance(10);",
    ],
  },
  {
    name: "tests/mock-module",
    guidance: "Never use mock.module in tests/evidence; pass fake ports instead.",
    pattern: /\bmock\.module\s*\(/u,
    allow: {},
    positiveControls: [
      "mock.module(\"../../../src/content/writer\", () => ({}));",
    ],
    negativeControls: [
      "const spy = spyOn(target, \"read\");",
    ],
  },
];

const SELF = "tests/evidence/architecture/test-hygiene.test.ts";

let scannedEvidence: readonly { readonly path: string; readonly rawLines: readonly string[]; readonly scannedLines: readonly string[] }[] | undefined;

function getScannedEvidence() {
  if (scannedEvidence !== undefined) return scannedEvidence;
  scannedEvidence = repoFiles("tests/evidence/**/*.ts")
    .filter(path => path !== SELF)
    .map(path => {
      const raw = readRepoFile(path);
      return {
        path,
        rawLines: raw.split("\n"),
        scannedLines: stripComments(raw, commentSyntax(path)).split("\n"),
      };
    });
  return scannedEvidence;
}

function scanEvidence(pattern: RegExp): SourceHit[] {
  const matcher = new RegExp(pattern.source, pattern.flags.replace("g", ""));
  const hits: SourceHit[] = [];
  for (const file of getScannedEvidence()) {
    file.scannedLines.forEach((line, index) => {
      if (matcher.test(line)) hits.push({ path: file.path, line: index + 1, text: file.rawLines[index]!.trim() });
    });
  }
  return hits;
}

for (const rule of RULES) {
  test(`test hygiene guard (${rule.name})`, () => {
    const hits = scanEvidence(rule.pattern);
    const outside = hits.filter(hit => !Object.hasOwn(rule.allow, hit.path));
    expect(formatHits(outside), rule.guidance).toEqual([]);

    for (const [path, entry] of Object.entries(rule.allow)) {
      const count = hits.filter(hit => hit.path === path).length;
      expect({ path, count }, `${rule.name}: allowlist count mismatch for ${path}`).toEqual({ path, count: entry.count });
    }
  });
}

test("test hygiene allowlist entries exist and have non-empty reasons", () => {
  for (const rule of RULES) {
    for (const [path, entry] of Object.entries(rule.allow)) {
      expect(existsSync(join(REPO_ROOT, path)), `${rule.name}: missing allowlist path ${path}`).toBe(true);
      expect(entry.reason.trim().length, `${rule.name}: empty reason for ${path}`).toBeGreaterThan(0);
    }
  }
});

test("test hygiene regex controls classify positive and negative samples", () => {
  for (const rule of RULES) {
    for (const sample of rule.positiveControls) {
      expect(rule.pattern.test(sample), `${rule.name}: expected positive match for ${sample}`).toBe(true);
    }
    for (const sample of rule.negativeControls) {
      expect(rule.pattern.test(sample), `${rule.name}: expected negative match for ${sample}`).toBe(false);
    }
  }
});
