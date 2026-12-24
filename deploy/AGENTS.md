# DEPLOYMENT AND HOST OPERATOR TOOLING

## OVERVIEW

K3s manifests (Argo CD source) plus host-only operator utilities (`export-web-session.ts`, `copy-private-stdin.ts`); distinct ops domain. Full runbook: `k3s/README.md`.

## Code Review Rules

- **Stateful workload and manifest invariants:** Keep every stateful worker as a single-pod StatefulSet (`replicas: 0` in Git, `podManagementPolicy: Parallel`, never >1 stateful copy or two browsers on one profile) with `terminationGracePeriodSeconds >= JOBS[job].timeout + 60` for scheduled jobs and matching `manifests.test.ts` argv/lock checks. Rollouts must not generate or send sample previews.
- **Secrets, network, and image pins:** Reject any change that stores Threads runtime credentials, provider holds, or web sessions in Git, ConfigMaps, Kubernetes Secrets, or build contexts, exposes DevTools or `/browser` publicly or via NodePort, mounts retired `/var/lib/sns`, or replaces immutable `@sha256:` image digests with mutable tags.

## WHERE TO LOOK

| Task | Location | Notes |
| --- | --- | --- |
| Image digests, process env | `k3s/kustomization.yaml` | Four digests (`worker`, `render-worker`, `browser-worker`, `session-browser`); `worker-env`/`browser-env` ConfigMaps are non-secret only (`browser-env` points `SNS_CDP_URL` directly at `http://sns-session-browser:9223`) |
| Engagement workloads | `k3s/engagement.yaml` | `sns-engage-{exchange,invitations,followers,comments,growth}`; scheduler jobs of the same names, `growth` runs `growth-browser`; reach DevTools directly via `http://sns-session-browser:9223` (no `cdp-relay` sidecar) |
| Card news / deals | `k3s/card-news.yaml`, `k3s/deal-collect.yaml` | `sns-review-generate` (`render-worker` image with Chromium + Nanum fonts: `card-news`, `daily-life`, `webtoon`, `text-story`, `deal-generate` behind `/locks/deal-generate.enabled`; the card scheduler alone maps the optional `data-go-kr-api` Secret key for data cards), `sns-review-buttons` (`review-buttons`, slim `worker`), `sns-review-publish` (`approved-dispatch-cli.ts watch`, slim `worker`); `sns-deal-collect` (`deal-collect` + `deal-confirm`, slim `worker`, Partners Secret env, no DevTools) |
| Background jobs | `k3s/workers.yaml` | `sns-session-token` (`token-refresh`), `sns-growth-collect` (`growth` + `deal-revenue`, the only other Partners Secret holder), `sns-report-activity` (`activity-report`, `performance-report`, `health`), `sns-session-refresh` |
| Eunji webtoon | `k3s/card-news.yaml`, `../docs/webtoon.md` | Uses review-generation mount and `/data/review-reference/webtoon-eunji.png`; both grants default off |
| Browser, web, tunnel | `k3s/session-browser.yaml`, `k3s/web.yaml`, `k3s/cloudflared.yaml`, `k3s/web-tunnel.ts` | Tunnel `sns` serves only `sns.example.com` |
| Network, storage, namespace | `k3s/networkpolicy.yaml`, `k3s/storage.yaml`, `k3s/namespace.yaml` | Default deny; one static `local` PV at `/var/lib/sns-k3s` |
| Operator pod, release runner | `k3s/operator.yaml`, `k3s/runner.yaml`, `k3s/preflight.sh` | Runner is the only privileged pod |
| State proof | `k3s/state-manifest.sh` | Directory tree checksum proof |
| Argo CD | `k3s/argocd/application.yaml` | Applied once by hand; AppProject `sns` limited to namespace `sns`, no resources finalizer, no image-updater, `ignoreDifferences` on `/spec/replicas` so the operator's scale switch sticks |
| Release rollout gate | `../scripts/release/rollout-wait.sh`, `../scripts/release/pin.sh` | Release workflow waits for pod image IDs of the pinned digests on desired-replica worker StatefulSets |
| Session export | `operator/export-web-session.ts`, `operator/copy-private-stdin.ts` | `export-web-session` re-exports `src/integrations/chrome-session`; workstation Compose error/topic daemons retired 2026-12-17 |
| Engagement operating notes | `engagement.md` | Provider holds, uncertain-write handling |

## CONVENTIONS

- Every manifest change must keep `tests/evidence/k3s-manifests/manifests.test.ts` green: it cross-checks manifest job argv against `JOBS` in `src/runtime/scheduler.ts`, requires `terminationGracePeriodSeconds >= JOBS[job].timeout + 60`, StatefulSet workloads including `sns-cloudflared` with `podManagementPolicy: Parallel`, `baseline`-compatible pods and the job lock paths (e.g. `/locks/deal-generation.lock`).
- New workloads: a StatefulSet (its pod is `<name>-0`) with `serviceName` equal to its name, `replicas: 0` and `podManagementPolicy: Parallel`, no resource requests/limits for worker pods (owner decision 2026-11-16; `sns-session-browser` keeps explicit `100m`/`512Mi` requests and `2`/`3Gi` limits to cap Chromium memory growth), `imagePullSecrets: [{name: sns-registry-auth}]` for the private `ghcr.io/jclee941` images (checked for every pod template), seal init container unless the pod mounts no state, mount only the needed `/var/lib/sns-k3s` sub-directories, add to `kustomization.yaml` `resources` and to the README file table.
- DevTools clients carry label `sns.example.com/devtools-client: "true"` so `networkpolicy.yaml` admits them directly to `sns-session-browser:9223`.
- Owner 2026-12-17 "게시예정만전송". Rollouts must not send content samples or replay previews. Keep the real candidate delivery in `sns-review-generate` and leave past sample receipts untouched.
- `scripts/release/pin.sh` is the only tool that rewrites worker digests; `check-pins.sh` rejects anything but one `@sha256:` digest per image. The session-browser pin changes by hand.

## ANTI-PATTERNS

- Never scale anything above 1, and never run two copies of a service or two browsers on one profile. The one exception is the stateless release runner (`sns-runner`, 2 replicas since 2026-11-21): it mounts no state, each pod has its own work directory, and releases stay serial through their concurrency group.
- Never put credentials, provider holds or the web session into a Secret, ConfigMap, Git or an image build context; they live only in `/state/runtime.env` on the node.
- Never mount `/var/lib/sns` (previous deployment history) or start the frozen retired Compose copy.
- Never add a NodePort or public route for DevTools or the desktop; `/browser` is LAN-only through `web`.
- `web-tunnel.ts` never touches the owner's other tunnels or connectors and never prints a token; `switch` refuses unless the target connector is healthy.

## COMMANDS

```bash
sh deploy/k3s/check-pins.sh
bun test --isolate ./tests/evidence/k3s-manifests/manifests.test.ts
bun deploy/k3s/web-tunnel.ts status
```
