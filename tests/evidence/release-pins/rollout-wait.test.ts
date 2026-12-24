import { afterEach, expect, test } from "bun:test";
import { chmod, mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createTempDir, removeTempDir } from "../shared/temp-dir";

const SCRIPT = new URL("../../../scripts/release/rollout-wait.sh", import.meta.url).pathname;
const W = "sha256:" + "a".repeat(64);
const B = "sha256:" + "b".repeat(64);
const R = "sha256:" + "e".repeat(64);
const OLD = "sha256:" + "c".repeat(64);
const roots: string[] = [];

afterEach(async () => { await Promise.all(roots.splice(0).map(root => removeTempDir(root))); });

async function harness(options: {
  pods: string;
  statefulsets: string;
  failOnce?: boolean;
  timeout?: number;
  renderDigest?: string;
}) {
  const root = await createTempDir("sns-rollout-wait-");
  roots.push(root);
  await mkdir(join(root, "bin"), { recursive: true });
  await writeFile(join(root, "pods.txt"), options.pods);
  await writeFile(join(root, "statefulsets.txt"), options.statefulsets);
  if (options.failOnce) await writeFile(join(root, "fail-once"), "1");
  const fakeKubectl = `#!/bin/sh
case "$4" in
  pods)
    if [ -f "${root}/fail-once" ]; then
      rm -f "${root}/fail-once"
      echo "apiserver temporarily unavailable" >&2
      exit 1
    fi
    cat "${root}/pods.txt"
    ;;
  statefulsets)
    cat "${root}/statefulsets.txt"
    ;;
  *)
    echo "unexpected kubectl args: $*" >&2
    exit 99
    ;;
esac
`;
  await writeFile(join(root, "bin/kubectl"), fakeKubectl);
  await chmod(join(root, "bin/kubectl"), 0o700);
  const argv = options.renderDigest ? ["sh", SCRIPT, W, B, options.renderDigest] : ["sh", SCRIPT, W, B];
  const child = Bun.spawn(argv, {
    env: {
      ...process.env,
      PATH: `${join(root, "bin")}:${process.env.PATH}`,
      ROLLOUT_INTERVAL_SECONDS: "1",
      ROLLOUT_TIMEOUT_SECONDS: String(options.timeout ?? 1),
    },
    stdin: "ignore", stdout: "pipe", stderr: "pipe",
  });
  const [code, stdout, stderr] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  return { code, stdout, stderr };
}

test("ignores Job-owned Succeeded pods and exits 0 once every worker StatefulSet pod runs the pinned digest", async () => {
  const result = await harness({
    statefulsets: [
      `1|ghcr.io/jclee941/sns/worker@${W},|ghcr.io/jclee941/sns/worker@${W},`,
      `1|ghcr.io/jclee941/sns/browser-worker@${B},|ghcr.io/jclee941/sns/browser-worker@${B},ghcr.io/jclee941/sns/browser-worker@${B},`,
      `1|ghcr.io/jclee941/sns/session-browser@sha256:${"d".repeat(64)},|`,
    ].join("\n") + "\n",
    pods: [
      `sns-deploy-samples-dfgfc|ghcr.io/jclee941/sns/worker@${OLD},||Succeeded|,|containerd://${OLD},||Job`,
      `threads-deploy-samples-tjk95|ghcr.io/jclee941/sns/worker@${OLD},||Succeeded|,|containerd://${OLD},||Job`,
      `sns-web-0|ghcr.io/jclee941/sns/worker@${W},|ghcr.io/jclee941/sns/worker@${W},|Running|true,|containerd://${W},|containerd://${W},||StatefulSet`,
      `sns-engage-comments-0|ghcr.io/jclee941/sns/browser-worker@${B},|ghcr.io/jclee941/sns/browser-worker@${B},ghcr.io/jclee941/sns/browser-worker@${B},|Running|true,|containerd://${B},|containerd://${B},containerd://${B},||StatefulSet`,
      `sns-session-browser-0|ghcr.io/jclee941/sns/session-browser@sha256:${"d".repeat(64)},||Running|true,|containerd://x,|||StatefulSet`,
    ].join("\n") + "\n",
  });
  expect(result).toEqual({ code: 0, stdout: "ROLLED_OUT 2/2\n", stderr: "" });
});

test("times out naming the lagging pods when a digest differs or a container is not ready", async () => {
  const result = await harness({
    statefulsets: [
      `1|ghcr.io/jclee941/sns/worker@${W},|`,
      `1|ghcr.io/jclee941/sns/browser-worker@${B},|`,
    ].join("\n") + "\n",
    pods: [
      `sns-web-0|ghcr.io/jclee941/sns/worker@${OLD},||Running|true,|containerd://${OLD},|||StatefulSet`,
      `sns-engage-comments-0|ghcr.io/jclee941/sns/browser-worker@${B},||Running|true,false,|containerd://${B},|||StatefulSet`,
    ].join("\n") + "\n",
  });
  expect(result.code).toBe(1);
  expect(result.stdout).toContain("ROLLOUT_WAIT 0/2 lagging: sns-web-0 sns-engage-comments-0\n");
  expect(result.stdout).toContain("ROLLOUT_TIMEOUT 0/2 lagging: sns-web-0 sns-engage-comments-0\n");
});

test("times out when a secondary container or init/sidecar container in a worker pod still runs an older digest", async () => {
  const result = await harness({
    statefulsets: [
      `1|ghcr.io/jclee941/sns/worker@${W},ghcr.io/jclee941/sns/worker@${W},|ghcr.io/jclee941/sns/worker@${W},`,
      `1|ghcr.io/jclee941/sns/browser-worker@${B},|ghcr.io/jclee941/sns/browser-worker@${B},`,
    ].join("\n") + "\n",
    pods: [
      `sns-review-generate-0|ghcr.io/jclee941/sns/worker@${W},ghcr.io/jclee941/sns/worker@${OLD},|ghcr.io/jclee941/sns/worker@${W},|Running|true,true,|containerd://${W},containerd://${OLD},|containerd://${W},||StatefulSet`,
      `sns-engage-comments-0|ghcr.io/jclee941/sns/browser-worker@${B},|ghcr.io/jclee941/sns/browser-worker@${OLD},|Running|true,|containerd://${B},|containerd://${OLD},||StatefulSet`,
    ].join("\n") + "\n",
  });
  expect(result.code).toBe(1);
  expect(result.stdout).toContain("ROLLOUT_TIMEOUT 0/2 lagging: sns-review-generate-0 sns-engage-comments-0\n");
});

test("keeps the wait open while a drained pod's replacement does not exist yet", async () => {
  const result = await harness({
    statefulsets: `1|ghcr.io/jclee941/sns/worker@${W},|\n1|ghcr.io/jclee941/sns/worker@${W},|\n`,
    pods: [
      `sns-web-0|ghcr.io/jclee941/sns/worker@${W},||Running|true,|containerd://${W},|||StatefulSet`,
      `sns-review-generate-0|ghcr.io/jclee941/sns/worker@${OLD},||Running|true,|containerd://${OLD},||2026-11-29T10:00:00Z|StatefulSet`,
      `sns-deploy-samples-dfgfc|ghcr.io/jclee941/sns/worker@${W},||Succeeded|,|containerd://${W},|||Job`,
    ].join("\n") + "\n",
  });
  expect(result.code).toBe(1);
  expect(result.stdout).toContain("ROLLOUT_TIMEOUT 1/2 lagging: missing:1\n");
});

test("retries after a transient kubectl error instead of treating 0/0 as rolled out", async () => {
  const result = await harness({
    failOnce: true,
    timeout: 2,
    statefulsets: `1|ghcr.io/jclee941/sns/worker@${W},|\n`,
    pods: `sns-web-0|ghcr.io/jclee941/sns/worker@${W},||Running|true,|containerd://${W},|||StatefulSet\n`,
  });
  expect(result.code).toBe(0);
  expect(result.stdout).toContain("ROLLED_OUT 1/1\n");
  expect(result.stderr).toContain("rollout-wait: kubectl failed: apiserver temporarily unavailable");
});

test("tracks render-worker StatefulSet pods when a third digest is passed and allows zero render-worker workloads", async () => {
  const withRender = await harness({
    renderDigest: R,
    statefulsets: [
      `1|ghcr.io/jclee941/sns/worker@${W},|`,
      `1|ghcr.io/jclee941/sns/browser-worker@${B},|`,
      `1|ghcr.io/jclee941/sns/render-worker@${R},|ghcr.io/jclee941/sns/render-worker@${R},`,
    ].join("\n") + "\n",
    pods: [
      `sns-web-0|ghcr.io/jclee941/sns/worker@${W},||Running|true,|containerd://${W},|||StatefulSet`,
      `sns-engage-comments-0|ghcr.io/jclee941/sns/browser-worker@${B},||Running|true,|containerd://${B},|||StatefulSet`,
      `sns-review-generate-0|ghcr.io/jclee941/sns/render-worker@${R},|ghcr.io/jclee941/sns/render-worker@${R},|Running|true,|containerd://${R},|containerd://${R},||StatefulSet`,
    ].join("\n") + "\n",
  });
  expect(withRender).toEqual({ code: 0, stdout: "ROLLED_OUT 3/3\n", stderr: "" });

  const laggingRender = await harness({
    renderDigest: R,
    statefulsets: [
      `1|ghcr.io/jclee941/sns/worker@${W},|`,
      `1|ghcr.io/jclee941/sns/render-worker@${R},|`,
    ].join("\n") + "\n",
    pods: [
      `sns-web-0|ghcr.io/jclee941/sns/worker@${W},||Running|true,|containerd://${W},|||StatefulSet`,
      `sns-review-generate-0|ghcr.io/jclee941/sns/render-worker@${OLD},||Running|true,|containerd://${OLD},|||StatefulSet`,
    ].join("\n") + "\n",
  });
  expect(laggingRender.code).toBe(1);
  expect(laggingRender.stdout).toContain("ROLLOUT_TIMEOUT 1/2 lagging: sns-review-generate-0\n");

  const zeroRender = await harness({
    renderDigest: R,
    statefulsets: [
      `1|ghcr.io/jclee941/sns/worker@${W},|`,
      `1|ghcr.io/jclee941/sns/browser-worker@${B},|`,
    ].join("\n") + "\n",
    pods: [
      `sns-web-0|ghcr.io/jclee941/sns/worker@${W},||Running|true,|containerd://${W},|||StatefulSet`,
      `sns-engage-comments-0|ghcr.io/jclee941/sns/browser-worker@${B},||Running|true,|containerd://${B},|||StatefulSet`,
    ].join("\n") + "\n",
  });
  expect(zeroRender).toEqual({ code: 0, stdout: "ROLLED_OUT 2/2\n", stderr: "" });
});
