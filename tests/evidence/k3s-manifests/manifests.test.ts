import { expect, test } from "bun:test";
import { resolve } from "node:path";
import { JOBS } from "../../../src/runtime/scheduler";
import { parsePartnersChannelId } from "../../../src/integrations/coupang-partners-api";
import { readPublicDataKey } from "../../../src/integrations/public-data";

type Labels = Record<string, string>;
type Selector = { matchLabels?: Labels; matchExpressions?: {
  key: string; operator: string; values?: string[];
}[] };
type Container = { name: string; command?: string[]; args?: string[];
  env?: { name: string; value?: string }[]; envFrom?: { configMapRef?: { name: string } }[] };
type Resource = {
  kind: string;
  metadata: { name: string; labels?: Labels };
  spec?: {
    type?: string;
    podManagementPolicy?: string;
    selector?: Labels | Selector;
    template?: { metadata: { labels: Labels }; spec: { containers: Container[]; initContainers?: Container[] } };
    podSelector?: Selector;
    ports?: { name?: string; port: number; targetPort?: string | number; nodePort?: number }[];
  };
};
const root = resolve(import.meta.dir, "../../..");
const resources: Resource[] = [];
for (const path of new Bun.Glob("deploy/k3s/*.yaml").scanSync({ cwd: root, onlyFiles: true })) {
  // Kubernetes YAML streams use document separators at column zero; block scalars stay intact.
  for (const document of (await Bun.file(resolve(root, path)).text()).split(/^---\s*$/m)) {
    const parsed = Bun.YAML.parse(document) as Resource | null;
    if (parsed) resources.push(parsed);
  }
}
const RUNNER = "sns-runner";
// Every long-running service. The release runner is the one workload with host access and has its own tests below.
const workers = resources.filter(resource =>
  (resource.kind === "StatefulSet" || resource.kind === "Deployment") && resource.metadata.name !== RUNNER);
const services = resources.filter(resource => resource.kind === "Service");
const pods = workers.map(worker => worker.spec!.template!.metadata.labels);
const component = "app.kubernetes.io/component";
function matches(selector: Selector, labels: Labels): boolean {
  return Object.entries(selector.matchLabels ?? {}).every(([key, value]) => labels[key] === value) &&
    (selector.matchExpressions ?? []).every(({ key, operator, values = [] }) =>
      operator === "In" ? values.includes(labels[key]!) :
      operator === "NotIn" ? !values.includes(labels[key]!) :
      operator === "Exists" ? key in labels :
      operator === "DoesNotExist" ? !(key in labels) : false);
}
function selectors(value: unknown): Selector[] {
  if (Array.isArray(value)) return value.flatMap(selectors);
  if (value === null || typeof value !== "object") return [];
  return Object.entries(value).flatMap(([key, child]) =>
    key === "podSelector" ? [child as Selector] : selectors(child));
}

test("every worker uses its sns name for metadata, selector and pod component labels", () => {
  expect(workers.length).toBeGreaterThan(0);
  expect(new Set(workers.map(worker => worker.metadata.name)).size).toBe(workers.length);
  for (const worker of workers) {
    const name = worker.metadata.name;
    expect(name).toMatch(/^sns-.+/);
    expect(worker.metadata.labels?.[component]).toBe(name);
    expect((worker.spec!.selector as Selector).matchLabels?.[component]).toBe(name);
    expect(worker.spec!.template!.metadata.labels[component]).toBe(name);
  }
});

test("every worker is a StatefulSet whose pod is always <name>-0 and can be replaced before it is Ready", () => {
  expect(workers.filter(worker => worker.kind === "Deployment")).toEqual([]);
  for (const worker of workers) {
    expect(worker.kind).toBe("StatefulSet");
    // OrderedReady never replaces a pod that failed to become Ready, even after its template is corrected.
    expect(worker.spec!.podManagementPolicy).toBe("Parallel");
  }
});

test("every scheduler command names a real scheduler job", () => {
  let schedulers = 0;
  for (const worker of workers) {
    for (const container of worker.spec!.template!.spec.containers) {
      const argv = [...container.command ?? [], ...container.args ?? []];
      const at = argv.indexOf("src/runtime/scheduler.ts");
      if (container.name !== "scheduler" && at === -1) continue;
      schedulers++;
      expect(at).toBeGreaterThanOrEqual(0);
      expect(Object.hasOwn(JOBS, argv[at + 1]!)).toBe(true);
    }
  }
  expect(schedulers).toBeGreaterThan(0);
});

test("deal collection runs on the API image with the Partners Secret and no browser, and remains an operator switch", async () => {
  const collector = Bun.YAML.parse(await Bun.file(resolve(root, "deploy/k3s/deal-collect.yaml")).text()) as {
    spec: { replicas: number; template: { metadata: { labels: Labels }; spec: {
      containers: (Container & { image: string; volumeMounts: { name: string; mountPath: string; subPath?: string }[];
        envFrom?: { configMapRef?: { name: string } }[];
        env?: { name: string; value?: string; valueFrom?: { secretKeyRef?: { name: string; key: string } } }[] })[];
      initContainers: (Container & { image: string; restartPolicy?: string })[];
    } } };
  };
  expect(collector.spec.replicas).toBe(0);
  expect(collector.spec.template.metadata.labels["sns.example.com/devtools-client"]).toBeUndefined();
  const { containers, initContainers } = collector.spec.template.spec;
  expect(containers[0]!.command).toEqual(["bun", "src/runtime/scheduler.ts", "deal-collect"]);
  expect([...containers, ...initContainers].every(container => container.image === "ghcr.io/jclee941/sns/worker")).toBe(true);
  expect(initContainers.map(container => container.name)).toEqual(["gate"]);
  expect(containers[0]!.envFrom).toEqual([{ configMapRef: { name: "worker-env" } }]);
  // The keys come only from the operator-created Secret; no literal value is ever in Git.
  expect(containers[0]!.env!.filter(entry => entry.name !== "SNS_DEAL_CHANNEL_ID")).toEqual(["COUPANG_PARTNERS_ACCESS_KEY", "COUPANG_PARTNERS_SECRET_KEY"].map(key =>
    ({ name: key, valueFrom: { secretKeyRef: { name: "coupang-partners-api", key } } })));
  // The collector's deeplinks and the revenue job's channel reports must name one and the same well-formed channel ID.
  const channel = containers[0]!.env!.find(entry => entry.name === "SNS_DEAL_CHANNEL_ID")?.value;
  expect(parsePartnersChannelId(channel)).toBe(channel!);
  const revenue = /- name: SNS_DEAL_CHANNEL_ID\n\s+value: (\S+)/u.exec(await Bun.file(resolve(root, "deploy/k3s/workers.yaml")).text())?.[1];
  expect(revenue).toBe(channel!);
  expect(containers[0]!.volumeMounts).toContainEqual({ name: "state", mountPath: "/state", subPath: "runtime" });
  expect(containers[0]!.volumeMounts).toContainEqual({ name: "state", mountPath: "/data", subPath: "data" });
  const kustomization = Bun.YAML.parse(await Bun.file(resolve(root, "deploy/k3s/kustomization.yaml")).text()) as { resources: string[] };
  expect(kustomization.resources).toContain("deal-collect.yaml");
});

test("only the card scheduler receives the public data key, from an optional Secret under the name the client reads", () => {
  type SecretEnv = { name: string; valueFrom?: { secretKeyRef?: { name: string; key: string; optional?: boolean } } };
  const holders = resources.flatMap(resource => (resource.spec?.template?.spec.containers ?? []).flatMap(container =>
    ((container.env ?? []) as SecretEnv[]).filter(entry => entry.valueFrom?.secretKeyRef?.name === "data-go-kr-api")
      .map(entry => ({ workload: resource.metadata.name, container: container.name, entry }))));
  // Optional: without the Secret the pod still starts and the day's card is a news card.
  expect(holders).toEqual([{ workload: "sns-review-generate", container: "scheduler", entry: {
    name: "DATA_GO_KR_SERVICE_KEY", valueFrom: { secretKeyRef: { name: "data-go-kr-api", key: "DATA_GO_KR_SERVICE_KEY", optional: true } },
  } }]);
  // A renamed variable would not fail anything at runtime: the client would read no key and every data card would fall back.
  const name = holders[0]!.entry.name, before = process.env[name], sample = "0123456789abcdef".repeat(4);
  process.env[name] = sample;
  try {
    expect(readPublicDataKey()).toBe(sample);
  } finally {
    if (before === undefined) delete process.env[name];
    else process.env[name] = before;
  }
});

type Mount = { name: string; mountPath: string; subPath?: string; readOnly?: boolean };
type PodSpec = { terminationGracePeriodSeconds?: number; containers: (Container & { volumeMounts?: Mount[] })[] };
const podSpec = (name: string) => workers.find(worker => worker.metadata.name === name)!.spec!.template!.spec as unknown as PodSpec;
const scheduledJob = (container: Container): string | undefined => {
  // Exec-form commands and inline shell scripts both name the job right after the entry file.
  return [...container.command ?? [], ...container.args ?? []].join(" ").match(/src\/runtime\/scheduler\.ts\s+([\w-]+)/)?.[1];
};

test("every pod's grace outlasts its longest scheduled job, and the rollout wait outlasts every grace", async () => {
  let longest = 0;
  for (const worker of workers) {
    const spec = worker.spec!.template!.spec as unknown as PodSpec;
    longest = Math.max(longest, spec.terminationGracePeriodSeconds ?? 30);
    for (const container of spec.containers) {
      const job = scheduledJob(container);
      if (job === undefined || !Object.hasOwn(JOBS, job)) continue;
      expect(spec.terminationGracePeriodSeconds!).toBeGreaterThanOrEqual(JOBS[job as keyof typeof JOBS].timeout + 60);
    }
  }
  const script = await Bun.file(resolve(root, "scripts/release/rollout-wait.sh")).text();
  const wait = Number(/^timeout=\$\{ROLLOUT_TIMEOUT_SECONDS:-(\d+)\}$/m.exec(script)![1]);
  expect(wait).toBeGreaterThan(longest);
});

test("the generator pod runs a separately locked deal lane that idles behind its operator marker", () => {
  const spec = podSpec("sns-review-generate");
  expect(spec.containers.map(container => container.name)).toEqual(["scheduler", "daily-life", "webtoon", "text-story", "deal"]);
  const deal = spec.containers.find(container => container.name === "deal")!;
  const script = deal.command!.join("\n");
  expect(scheduledJob(deal)).toBe("deal-generate");
  expect(script).toContain("test -f /locks/deal-generate.enabled && exec bun src/runtime/scheduler.ts deal-generate");
  // The idle branch must stop on SIGTERM; a bare `exec sleep` as PID 1 held every rollout for the full grace period.
  expect(script).toContain("trap 'exit 0' TERM INT");
  expect(script).not.toContain("exec sleep");
  expect(deal.volumeMounts).toContainEqual({ name: "state", mountPath: "/locks", subPath: "runtime/locks" });
  expect(JOBS["deal-generate"].argv).toContain("/locks/deal-generation.lock");
  expect(JOBS["deal-generate"].argv.slice(-2)).toEqual(["src/review/review-cli.ts", "deal-tick"]);
  // The card lane must see the marker to leave deal requests to this lane, but only read-only.
  const card = spec.containers[0]!;
  expect(card.volumeMounts).toContainEqual({ name: "state", mountPath: "/locks", subPath: "runtime/locks", readOnly: true });
  // Same sanitized runtime and topic secret as the card lane; never the credentialed runtime directory.
  expect(deal.volumeMounts!.filter(mount => mount.mountPath !== "/locks"))
    .toEqual(card.volumeMounts!.filter(mount => mount.mountPath !== "/locks"));
  // The daily-life generator shares the card lane's lock, sanitized runtime and topic secret, and needs no lane marker.
  const daily = spec.containers.find(container => container.name === "daily-life")!;
  expect(scheduledJob(daily)).toBe("daily-life");
  expect(JOBS["daily-life"].argv).toContain("/state/review-generation.lock");
  expect(JOBS["daily-life"].argv.slice(-2)).toEqual(["src/review/review-cli.ts", "daily-tick"]);
  expect(daily.volumeMounts).toEqual(card.volumeMounts!.filter(mount => mount.mountPath !== "/locks"));
  const story = spec.containers.find(container => container.name === "text-story")!;
  expect(scheduledJob(story)).toBe("text-story");
  expect(JOBS["text-story"].argv).toContain("/state/review-generation.lock");
  expect(JOBS["text-story"].argv.slice(-2)).toEqual(["src/review/review-cli.ts", "story-tick"]);
  expect(story.volumeMounts).toEqual(card.volumeMounts!.filter(mount => mount.mountPath !== "/locks"));
});

test("only sns-review-generate uses render-worker while non-browser API pods run the slim worker image", () => {
  const imagesOf = (name: string) => {
    const spec = templateSpec(workers.find(worker => worker.metadata.name === name)!);
    return [...spec.containers, ...(spec.initContainers ?? [])].map(container => container.image);
  };
  expect(new Set(imagesOf("sns-review-generate"))).toEqual(new Set(["ghcr.io/jclee941/sns/render-worker"]));
  for (const name of [
    "sns-review-buttons", "sns-review-publish", "sns-deal-collect", "sns-web",
    "sns-session-token", "sns-growth-collect", "sns-report-activity", "sns-session-refresh",
  ] as const) {
    expect(new Set(imagesOf(name)), name).toEqual(new Set(["ghcr.io/jclee941/sns/worker"]));
  }
});

test("the UI growth measurement runs in its own engagement pod with the session browser DevTools endpoint and the growth lock", () => {
  const spec = podSpec("sns-engage-growth");
  const scheduler = spec.containers.find(container => scheduledJob(container) === "growth-browser")!;
  expect(scheduler.command).toEqual(["bun", "src/runtime/scheduler.ts", "growth-browser"]);
  expect(JOBS["growth-browser"].argv).toContain("/state/growth.lock");
  expect(JOBS["growth-browser"].argv.slice(-2)).toEqual(["src/growth/growth-browser-cli.ts", "collect"]);
  const comments = podSpec("sns-engage-comments");
  expect(scheduler.volumeMounts).toEqual(comments.containers.find(container => scheduledJob(container) === "comments")!.volumeMounts);
});

test("a rollout cannot render or send release samples, scheduled preview jobs stay wired", async () => {
  const config = await Bun.file(resolve(root, "deploy/k3s/kustomization.yaml")).text();
  expect(config).not.toMatch(/deploy-samples|SNS_RELEASE\b/u);
  for (const resource of resources) {
    expect(resource.metadata?.name).not.toBe("sns-deploy-samples");
    expect(JSON.stringify(resource)).not.toMatch(/deploy-samples|SNS_RELEASE\b/u);
  }
  const generators = podSpec("sns-review-generate").containers.map(scheduledJob);
  for (const job of ["card-news", "deal-generate", "webtoon", "text-story"] as const) {
    expect(generators).toContain(job);
    expect(JOBS[job].argv.at(-1)).toMatch(/-tick$/u);
  }
});

test("the health watchdog runs beside the reports with read-only content and every scheduler writes the shared outcomes", () => {
  const spec = podSpec("sns-report-activity");
  const health = spec.containers.find(container => container.name === "health")!;
  expect(health.command).toEqual(["bun", "src/runtime/scheduler.ts", "health"]);
  const env = Object.fromEntries((health.env ?? []).map(entry => [entry.name, entry.value]));
  expect(env).toMatchObject({ SNS_JOB_OUTCOMES_DIR: "/data/scheduler-outcomes", SNS_HEALTH_CONFIG: "/run/config/sns/health.json",
    SNS_HEALTH_TELEGRAM_PATH: "/run/secrets/activity-telegram/config" });
  expect(health.volumeMounts).toContainEqual({ name: "state", mountPath: "/data", subPath: "data", readOnly: true });
  expect(health.volumeMounts).toContainEqual({ name: "state", mountPath: "/run/config/sns", subPath: "config", readOnly: true });
  for (const name of ["sns-report-activity", "sns-session-refresh"]) {
    for (const container of podSpec(name).containers) {
      const values = Object.fromEntries((container.env ?? []).map(entry => [entry.name, entry.value]));
      expect(values["SNS_JOB_OUTCOMES_DIR"]).toBe("/data/scheduler-outcomes");
      expect(container.volumeMounts).toContainEqual({ name: "state", mountPath: "/data/scheduler-outcomes", subPath: "data/scheduler-outcomes" });
    }
  }
});

test("the review-buttons pod runs watch directly with worker-env outcomes and sanitized topic credentials", () => {
  const spec = podSpec("sns-review-buttons");
  expect(spec.terminationGracePeriodSeconds).toBe(180);
  expect(spec.containers.map(container => container.name)).toEqual(["buttons"]);
  const buttons = spec.containers[0]!;
  expect(buttons.command).toEqual(["bun", "src/review/review-buttons-cli.ts", "watch"]);
  expect(buttons.envFrom).toContainEqual({ configMapRef: { name: "worker-env" } });
  expect(buttons.volumeMounts).toContainEqual({
    name: "state", mountPath: "/run/secrets/review-telegram/config", subPath: "runtime/review-telegram.env", readOnly: true,
  });
  expect(buttons.volumeMounts!.some(mount => mount.mountPath === "/state/runtime.env" || mount.subPath === "runtime/runtime.env")).toBe(false);
});

test("sanitized review pods never mount subPath runtime in any container or initContainer", () => {
  for (const name of ["sns-review-generate", "sns-review-buttons"] as const) {
    const spec = podSpec(name) as PodSpec & { initContainers?: (Container & { volumeMounts?: Mount[] })[] };
    for (const container of [...spec.containers, ...(spec.initContainers ?? [])]) {
      expect((container.volumeMounts ?? []).some(mount => mount.subPath === "runtime" || mount.subPath === "runtime/runtime.env")).toBe(false);
    }
    const gate = (spec.initContainers ?? []).find(container => container.name === "gate")!;
    expect(gate.command!.join("\n")).toContain("/run/sns-locks/review-posts.enabled");
    expect(gate.volumeMounts).toContainEqual({ name: "state", mountPath: "/run/sns-locks", subPath: "runtime/locks", readOnly: true });
    for (const container of spec.containers) {
      const env = Object.fromEntries((container.env ?? []).map(entry => [entry.name, entry.value]));
      expect(env["SNS_PERSONAS_FILE"]).toBe("/run/config/sns/personas.json");
      expect(container.volumeMounts ?? []).toContainEqual({
        name: "state",
        mountPath: "/run/config/sns/personas.json",
        subPath: "runtime/personas.json",
        readOnly: true,
      });
    }
  }
});

test("only the health container mounts the optional t3-defect-webhook Secret", () => {
  const report = workers.find(worker => worker.metadata.name === "sns-report-activity")!;
  const spec = templateSpec(report) as PodTemplateSpec & {
    volumes?: { name: string; secret?: { secretName: string; optional?: boolean; defaultMode?: number } }[];
    containers: (Container & { volumeMounts?: Mount[] })[];
  };
  expect(spec.volumes ?? []).toContainEqual({
    name: "t3-defect-webhook",
    secret: { secretName: "t3-defect-webhook", optional: true, defaultMode: 0o400 },
  });
  for (const container of spec.containers) {
    const env = Object.fromEntries((container.env ?? []).map(entry => [entry.name, entry.value]));
    const mounted = (container.volumeMounts ?? []).some(mount => mount.name === "t3-defect-webhook");
    if (container.name === "health") {
      expect(env["SNS_T3_DEFECT_WEBHOOK_ENV_PATH"]).toBe("/run/secrets/t3-defect/config");
      expect(mounted).toBe(true);
    } else {
      expect(env["SNS_T3_DEFECT_WEBHOOK_ENV_PATH"]).toBeUndefined();
      expect(mounted).toBe(false);
    }
  }
});

test("Service and all NetworkPolicy pod selectors select existing worker pods", () => {
  expect(services.length).toBeGreaterThan(0);
  for (const service of services) {
    const labels = service.spec!.selector as Labels;
    expect(Object.keys(labels).length).toBeGreaterThan(0);
    expect(pods.some(pod => matches({ matchLabels: labels }, pod))).toBe(true);
  }
  const policies = resources.filter(resource => resource.kind === "NetworkPolicy");
  expect(policies.length).toBeGreaterThan(0);
  for (const policy of policies) {
    const selected = selectors(policy);
    expect(selected.length).toBeGreaterThan(0);
    for (const selector of selected) expect(pods.some(pod => matches(selector, pod))).toBe(true);
  }
});

test("README commands name existing workloads by the kind they use, without pinning its prose", async () => {
  const readme = await Bun.file(resolve(root, "deploy/k3s/README.md")).text();
  const names = new Map(["Deployment", "StatefulSet"].map((kind): [string, Set<string>] =>
    [kind.toLowerCase(), new Set(workers.filter(worker => worker.kind === kind).map(worker => worker.metadata.name))]));
  const commands = readme.split("\n").filter(line => line.startsWith("$K ") || line.startsWith("ssh ")).join("\n");
  // "scale statefulset a b", "statefulset/a" and a StatefulSet's fixed pod "a-0".
  const references = [...commands.matchAll(/\b(deployment|statefulset)(?:\/|\s+)((?!-)[\w-]+(?:\s+sns-[\w-]+)*)|\b(sns-[\w-]+)-0\b/g)]
    .flatMap(match => match[3] !== undefined ? [{ kind: "statefulset", name: match[3] }]
      : match[2]!.split(/\s+/).map(name => ({ kind: match[1]!, name })));
  expect(references.length).toBeGreaterThan(0);
  expect(references.filter(({ kind, name }) => !names.get(kind)?.has(name))).toEqual([]);
});

test("web, desktop and DevTools endpoints resolve to declared Services and ports without cdp-relay sidecars", async () => {
  expect(services.map(service => service.metadata.name).sort()).toEqual(["sns-session-browser", "sns-web", "threads-web"]);
  expect(services.find(service => service.metadata.name === "sns-web")!.spec!.ports)
    .toContainEqual({ name: "http", port: 8790, targetPort: "http", nodePort: 30790 });
  const compatWeb = services.find(service => service.metadata.name === "threads-web")!.spec!;
  expect(compatWeb.type).toBe("ClusterIP");
  expect(compatWeb.ports).toEqual([{ name: "http", port: 8790, targetPort: "http" }]);
  const endpoints: { host: string; port: number }[] = [];
  const endpointVariables = new Set<string>();
  const kustomization = Bun.YAML.parse(await Bun.file(resolve(root, "deploy/k3s/kustomization.yaml")).text()) as {
    configMapGenerator?: { name: string; literals?: string[] }[];
  };
  expect((kustomization.configMapGenerator ?? []).some(entry => entry.name === "cdp-relay")).toBe(false);
  const browserEnv = (kustomization.configMapGenerator ?? []).find(entry => entry.name === "browser-env");
  const cdpLiteral = (browserEnv?.literals ?? []).find(entry => entry.startsWith("SNS_CDP_URL="));
  expect(cdpLiteral).toBeDefined();
  endpointVariables.add("SNS_CDP_URL");
  const cdpUrl = new URL(cdpLiteral!.slice("SNS_CDP_URL=".length));
  endpoints.push({ host: cdpUrl.hostname, port: Number(cdpUrl.port || 80) });
  for (const worker of workers) {
    const spec = worker.spec!.template!.spec;
    for (const container of [...spec.containers, ...spec.initContainers ?? []]) {
      expect(container.name).not.toBe("cdp-relay");
      const env = Object.fromEntries((container.env ?? []).map(entry => [entry.name, entry.value]));
      expect(env.RELAY_TARGET_HOST).toBeUndefined();
      if (env.SNS_SESSION_DESKTOP_URL) {
        endpointVariables.add("SNS_SESSION_DESKTOP_URL");
        const url = new URL(env.SNS_SESSION_DESKTOP_URL);
        endpoints.push({ host: url.hostname, port: Number(url.port || 80) });
      }
    }
  }
  expect([...endpointVariables].sort()).toEqual(["SNS_CDP_URL", "SNS_SESSION_DESKTOP_URL"]);
  const tunnel = await Bun.file(resolve(root, "deploy/k3s/web-tunnel.ts")).text();
  const origin = /^const ORIGIN = "([^"]+)";$/m.exec(tunnel);
  expect(origin).not.toBeNull();
  const url = new URL(origin![1]!);
  endpoints.push({ host: url.hostname, port: Number(url.port || 80) });
  expect(endpoints.length).toBeGreaterThan(2);
  for (const endpoint of endpoints) {
    const service = services.find(service => service.metadata.name === endpoint.host.split(".")[0]);
    expect(service).toBeDefined();
    expect(service!.spec!.ports!.some(port => port.port === endpoint.port)).toBe(true);
  }
});

type PodTemplateSpec = {
  hostNetwork?: boolean; hostPID?: boolean; hostIPC?: boolean; serviceAccountName?: string;
  imagePullSecrets?: { name: string }[];
  volumes?: { name: string; hostPath?: unknown; secret?: { secretName: string } }[];
  containers: (Container & { image: string; securityContext?: { privileged?: boolean; capabilities?: { add?: string[] } };
    ports?: { hostPort?: number }[] })[];
  initContainers?: PodTemplateSpec["containers"];
};
type Rbac = { kind: string; metadata: { name: string; namespace?: string };
  rules?: { apiGroups: string[]; resources: string[]; verbs: string[] }[];
  subjects?: { kind: string; name: string; namespace?: string }[]; roleRef?: { apiGroup: string; kind: string; name: string } };
const templateSpec = (resource: Resource) => resource.spec!.template!.spec as unknown as PodTemplateSpec;
const runner = resources.find(resource => resource.kind === "StatefulSet" && resource.metadata.name === RUNNER)!;

test("everything deploys into namespace sns through the single sns Application", async () => {
  const kustomization = Bun.YAML.parse(await Bun.file(resolve(root, "deploy/k3s/kustomization.yaml")).text()) as {
    namespace: string; resources: string[] };
  expect(kustomization.namespace).toBe("sns");
  expect(kustomization.resources).toContain("runner.yaml");
  // No second kustomization (the former deploy/k3s/ci) that another Application could deploy elsewhere.
  expect([...new Bun.Glob("deploy/k3s/**/kustomization.yaml").scanSync({ cwd: root })]).toEqual(["deploy/k3s/kustomization.yaml"]);
  expect(resources.filter(resource => resource.kind === "Namespace").map(resource => resource.metadata.name)).toEqual(["sns"]);
  // kustomization.yaml itself is in the glob and has no metadata.
  for (const resource of (resources as unknown as Rbac[]).filter(resource => resource.kind !== "Kustomization")) {
    expect([undefined, "sns"]).toContain(resource.metadata.namespace);
    for (const subject of resource.subjects ?? []) expect(subject.namespace).toBe("sns");
  }
  const argo = (await Bun.file(resolve(root, "deploy/k3s/argocd/application.yaml")).text()).split(/^---\s*$/m)
    .map(document => Bun.YAML.parse(document) as { kind: string; metadata: { name: string }; spec: {
      sourceRepos?: string[];
      destinations?: { namespace: string }[]; destination?: { namespace: string }; source?: { path: string; repoURL?: string };
      ignoreDifferences?: { group: string; kind: string; jsonPointers: string[] }[] } } | null)
    .filter(document => document !== null);
  expect(argo.map(document => `${document.kind}/${document.metadata.name}`)).toEqual(["AppProject/sns", "Application/sns"]);
  const [project, application] = argo;
  expect(project!.spec.sourceRepos).toEqual(["https://github.com/jclee941/sns.git"]);
  expect(project!.spec.destinations!.map(destination => destination.namespace)).toEqual(["sns"]);
  expect(application!.spec.destination!.namespace).toBe("sns");
  expect(application!.spec.source!.repoURL).toBe("https://github.com/jclee941/sns.git");
  expect(application!.spec.source!.path).toBe("deploy/k3s");
  // A worker, the tunnel connector or the runner scaled to 0 must survive self-heal.
  for (const kind of ["Deployment", "StatefulSet"]) {
    expect(application!.spec.ignoreDifferences).toContainEqual({ group: "apps", kind, jsonPointers: ["/spec/replicas"] });
  }
});

test("only the runner has host access and every worker stays within Pod Security baseline", async () => {
  const namespace = resources.find(resource => resource.kind === "Namespace")!.metadata.labels!;
  expect(namespace["pod-security.kubernetes.io/warn"]).toBe("baseline");
  expect(namespace["pod-security.kubernetes.io/audit"]).toBe("baseline");
  const baselineCapabilities = new Set(["AUDIT_WRITE", "CHOWN", "DAC_OVERRIDE", "FOWNER", "FSETID", "KILL", "MKNOD",
    "NET_BIND_SERVICE", "SETFCAP", "SETGID", "SETPCAP", "SETUID", "SYS_CHROOT"]);
  const workloads = resources.filter(resource => resource.spec?.template !== undefined);
  // The runner is the only exception among pod templates.
  expect(workloads.filter(resource => !workers.includes(resource)).map(resource => resource.metadata.name).sort())
    .toEqual([RUNNER]);
  for (const workload of workers) {
    const spec = templateSpec(workload);
    expect(spec.hostNetwork ?? false).toBe(false);
    expect(spec.hostPID ?? false).toBe(false);
    expect(spec.hostIPC ?? false).toBe(false);
    expect((spec.volumes ?? []).filter(volume => volume.hostPath !== undefined)).toEqual([]);
    expect(spec.serviceAccountName).toBeUndefined();
    for (const container of [...spec.containers, ...spec.initContainers ?? []]) {
      expect(container.securityContext?.privileged ?? false).toBe(false);
      for (const capability of container.securityContext?.capabilities?.add ?? []) expect(baselineCapabilities.has(capability)).toBe(true);
      expect((container.ports ?? []).filter(port => port.hostPort !== undefined)).toEqual([]);
    }
  }
});

test("every pod pulls its images from the private ghcr.io/jclee941 packages with the operator's pull Secret", () => {
  const workloads = resources.filter(resource => resource.spec?.template !== undefined);
  expect(workloads.filter(workload => !Bun.deepEquals(templateSpec(workload).imagePullSecrets, [{ name: "sns-registry-auth" }]))
    .map(workload => workload.metadata.name)).toEqual([]);
  const containers = workloads.flatMap(workload => [...templateSpec(workload).containers, ...templateSpec(workload).initContainers ?? []]);
  expect(containers.map(container => container.image).filter(image => !image.startsWith("ghcr.io/jclee941/"))).toEqual([]);
});

test("the runner keeps its label and operator Secrets and can only read pods and StatefulSets", () => {
  const spec = templateSpec(runner);
  const env = Object.fromEntries((spec.containers[0]!.env ?? []).map(entry => [entry.name, entry.value]));
  expect(env.RUNNER_LABELS!.split(",")).toEqual(expect.arrayContaining(["self-hosted", "sns"]));
  expect(env.GITHUB_REPOSITORY).toBe("jclee941/sns");
  expect(spec.serviceAccountName).toBe("sns-runner");
  // Only its own two Secrets and the Docker socket; never the state volume or a runtime Secret.
  expect((spec.volumes ?? []).flatMap(volume => volume.secret ? [volume.secret.secretName] : []).sort())
    .toEqual(["sns-runner-github-pat", "sns-runner-registry-auth"]);
  expect((spec.volumes ?? []).map(volume => volume.name).sort()).toEqual(["docker-socket", "github-pat", "registry-auth", "work"]);
  const rbac = resources as unknown as Rbac[];
  const bindings = rbac.filter(resource => resource.kind === "RoleBinding" || resource.kind === "ClusterRoleBinding");
  expect(rbac.filter(resource => resource.kind.startsWith("Cluster"))).toEqual([]);
  const bound = bindings.filter(binding => binding.subjects!.some(subject => subject.kind === "ServiceAccount" && subject.name === "sns-runner"));
  expect(bound.map(binding => binding.roleRef)).toEqual([{ apiGroup: "rbac.authorization.k8s.io", kind: "Role", name: "sns-runner-rollout" }]);
  const role = rbac.find(resource => resource.kind === "Role" && resource.metadata.name === "sns-runner-rollout")!;
  expect(role.rules).toEqual([
    { apiGroups: [""], resources: ["pods"], verbs: ["get", "list", "watch"] },
    { apiGroups: ["apps"], resources: ["statefulsets"], verbs: ["get", "list", "watch"] },
  ]);
});
