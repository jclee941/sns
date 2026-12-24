# SNS on K3s

Every SNS service runs in namespace `sns` on the single node `k3s-node-1`, delivered by
Argo CD from this directory. This directory is the deployment authority for
services, commands, mounts and image digests. The frozen Compose deployment
and its reconciler are retired; its frozen state must remain untouched.

## Files

| File | Purpose |
| --- | --- |
| `kustomization.yaml` | Entry point. Holds the four image digests (`worker`, `render-worker`, `browser-worker`, `session-browser`; the worker digests are the only lines a release edits) and the non-secret process environment. |
| `namespace.yaml` | Namespace `sns`. Pod Security enforces `privileged` (for the runner only) and warns/audits at `baseline`; the manifest tests keep every worker pod at `baseline`. |
| `storage.yaml` | One static `local` volume on the node's disk, `/var/lib/sns-k3s`, and its claim. |
| `networkpolicy.yaml` | Default deny. `web` accepts 8790; the browser accepts DevTools only from workers and the desktop only from `web`; the cookie exporter has no network. |
| `session-browser.yaml` | The persistent logged-in browser and its cluster-internal Service. |
| `web.yaml` | Public origin (`sns.example.com`) and the authenticated `/browser` desktop proxy; NodePort 30790 for the LAN. |
| `cloudflared.yaml` | Connector of the SNS-only Cloudflare tunnel; reaches `sns-web` through its Service. |
| `engagement.yaml` | `exchange`, `invitations`, `followers`, `comments`, `growth`, connecting directly to `http://sns-session-browser:9223` (no `cdp-relay` sidecar). |
| `workers.yaml` | `token-refresh`, `growth`, `activity-report`, `session-refresh`. |
| `card-news.yaml` | `review-generate` (on the Chromium `render-worker` image), `review-buttons` and `review-publish` (on the slim `worker` image). |
| `deal-collect.yaml` | `sns-deal-collect` on the API image: deal discovery and the official Coupang Partners Open API (search, Goldbox and deeplinks); no browser or DevTools relay. Reads the operator-created Secret `coupang-partners-api`. A second container, `confirm`, runs `deal-confirm` (Coupang's own price for deals about to publish) with the same Secret. |
| `operator.yaml` | Idle pod with a worker's mounts, for checks and manual CLIs. |
| `preflight.sh` | Read-only checks of the state and of the logged-in account, run in the operator pod. |
| `state-manifest.sh` | Identifies a directory tree exactly; used to prove a copy. |
| `check-pins.sh` | Requires one immutable digest for each worker and the persistent browser in `kustomization.yaml`. |
| `web-tunnel.ts` | Creates the SNS-only tunnel, delivers its token, moves `sns.example.com` onto it, and is the way back. |
| `argocd/application.yaml` | The Argo CD project and Application. Applied once by hand. |
| `runner.yaml` | The privileged release runner (StatefulSet `sns-runner`, label `sns`) and its read-only pod/StatefulSet view for `rollout-wait.sh`. Egress only; its two Secrets and the shared image pull Secret `sns-registry-auth` are created by the operator. |

## State

All state is one directory on the node, preserving the existing account layout:

```text
/var/lib/sns-k3s/data             mounted at /data
/var/lib/sns-k3s/runtime          mounted at /state (runtime.env, locks, web session)
/var/lib/sns-k3s/config           reporter configuration
/var/lib/sns-k3s/secrets          reporter credential
/var/lib/sns-k3s/session-browser  the browser profile, mounted at /profile
/var/lib/sns-k3s/seal             cutover.sealed
```

Pods mount only their required sub-directories. Every lock taker
is on this node and uses these lock files, so there is one lock domain, as on the
original deployment. `/var/lib/sns` on the same node is the previous cluster deployment's data: it is
history and is never mounted.

Credentials live in `runtime/runtime.env` inside that state. They are never a Secret
or a ConfigMap, and nothing secret is in Git: jobs rewrite that file (tokens,
provider holds, pause reasons), so a copy restored from anywhere else would be stale.

One owner-directed exception (2026-11-19, "k3s 시크릿에넣고 활용"): the static Coupang
Partners Open API keys, which no job rewrites, live only in the Secret
`coupang-partners-api` (keys `COUPANG_PARTNERS_ACCESS_KEY`, `COUPANG_PARTNERS_SECRET_KEY`).
The operator creates it outside Git; `deal-collect.yaml` maps both keys into the scheduler
and `confirm` containers with `secretKeyRef`, so the pod does not start without it. They are never copied
into `runtime.env`, Git, logs or a ConfigMap. Rotate by replacing the Secret, then restarting
`sns-deal-collect`:

```sh
# Prompts keep the values out of shell history and process listings.
read -rs AK && read -rs SK && kubectl -n sns create secret generic coupang-partners-api \
  --from-literal=COUPANG_PARTNERS_ACCESS_KEY="$AK" --from-literal=COUPANG_PARTNERS_SECRET_KEY="$SK" \
  --dry-run=client -o yaml | kubectl apply -f - ; unset AK SK
```

A second static key (owner 2026-11-30, "openapi 공공데이터 활용해서 카드뉴스같은정보고도화해줘"): the public data
portal (data.go.kr) service key for the data cards lives only in the Secret `data-go-kr-api` (key
`DATA_GO_KR_SERVICE_KEY`), created outside Git the same way. `card-news.yaml` maps it into the card scheduler
as an optional `secretKeyRef`: without the Secret the pod starts as before and a data card falls back to the
news card. The key opens only the datasets the owner has applied for on the portal.

```sh
read -rs DK && kubectl -n sns create secret generic data-go-kr-api \
  --from-literal=DATA_GO_KR_SERVICE_KEY="$DK" --dry-run=client -o yaml | kubectl apply -f - ; unset DK
```

## What starts, and when

- **Replicas are `0` in Git and Argo CD ignores the field.** Git says how a service
  runs; the operator says whether it runs. A commit can never start a stopped
  service, and a stop stays in force. Never scale anything above 1.
- **No worker starts without the seal.** An init container exits 78 unless
  `seal/cutover.sealed` exists. It is written once, after the state was copied with
  the retired deployment stopped and the copy was proven exact. Only `operator` and `cloudflared`
  have no gate: the first is where the copy is checked, the second mounts no state.
- **`cloudflared` publishes `sns.example.com`.** With it at 0 the hostname is off the
  Internet while everything else keeps running.
- **The browser also refuses to start while the retired deployment's browser or web server
  answers.** Never start the frozen retired copy.
- **Card news starts only while the owner's `runtime/locks/review-posts.enabled` exists.**
  Nothing here creates it.
- `auto-post` and Jieun have no workload here.

Every workload (including the tunnel connector `sns-cloudflared`) is a StatefulSet with one pod, so its pod always has the same name, `<name>-0` (owner
2026-11-30, "파드네임 유튜브 처럼 표준화해줘", extended to `sns-cloudflared` on 2026-12-05 "sns파드네임표준화진행": like the YouTube workloads' `ytauto-<role>-0`), and the
old pod drains completely before its replacement is created. Git creates a
new, renamed or re-kinded workload at 0: once the old pod is gone, scale it back to the count it had.

Worker pods set no resource requests or limits (owner decision,
2026-11-16): there are no limits because a throttled or killed job would leave an
uncertain effect, and no requests, so worker pods run as BestEffort and are the first
candidates for eviction if the node runs out of memory. The sole explicit exception
is `sns-session-browser` (`session-browser.yaml`: requests `100m`/`512Mi`, limits
`2`/`3Gi`, plus `1Gi` `/dev/shm`), which bounds persistent Chromium memory growth so
browser leaks cannot destabilize the node.

## Operating

```sh
K='sudo -n /usr/local/bin/kubectl --kubeconfig /etc/rancher/k3s/k3s.yaml --context default'   # on the node

$K -n sns get pods -o wide
$K -n sns logs sns-engage-comments-0 -c scheduler --tail 20

# Stop engagement only, or everything. Either stays in force until someone scales up again.
$K -n sns scale statefulset sns-engage-exchange sns-engage-invitations sns-engage-followers sns-engage-comments --replicas=0
$K -n sns scale statefulset -l 'app.kubernetes.io/component!=sns-runner' --replicas=0   # all but the release runner

# Checks, and manual CLIs under the same lock as the workers
$K -n sns scale statefulset sns-operator --replicas=1
$K -n sns exec sns-operator-0 -c shell -- sh /preflight/preflight.sh state BROWSER_USER_ID USERNAME
$K -n sns exec sns-operator-0 -c shell -- sh /preflight/preflight.sh browser BROWSER_USER_ID USERNAME
$K -n sns exec sns-operator-0 -c shell -- bun src/runtime/publish-queue-cli.ts /state/publish.lock - /usr/local/bin/bun src/engagement/reciprocity-cli.ts status
$K -n sns scale statefulset sns-operator --replicas=0
```

Publish/session workers and each selected approval child take FIFO tickets in the shared
`/state/publish.queue/` directory. Queued jobs have no wait timeout. The oldest live ticket
acquires `/state/publish.lock`; job and CLI budgets start there. Repeated ticks for a waiting
or running job are logged as `coalesced`, not failures. Never remove an active ticket or
the allocator, sequence or publish-lock file. A killed waiter releases its ticket automatically.
Other scheduler lock families still use nonblocking flock and can return busy (75).

When starting from nothing, start `session-browser` first, pass the `browser`
preflight, then start the rest.

The desktop is reachable only from the LAN, through `web`:
`http://192.0.2.10:30790/browser`, with the existing desktop password. DevTools
and the desktop have no NodePort and no public route.

## Public route

`sns.example.com` has its own Cloudflare tunnel, `sns`, with one rule: the hostname goes
to `http://sns-web.sns.svc.cluster.local:8790` (while retaining compatibility ClusterIP Service `threads-web` until `web-tunnel.ts retarget` runs). Its connector is the `sns-cloudflared`
StatefulSet here. The owner's other hostnames stay on their own tunnel and connector,
which this deployment never touches.

`web-tunnel.ts` talks to the Cloudflare API. Run it from the workstation through
1Password `op run` with `CF_ACCOUNT_ID`, `CF_ZONE_ID` and either `CF_API_TOKEN` or
`CF_API_KEY` with `CF_EMAIL`. It prints no credential.

```sh
K='sudo -n /usr/local/bin/kubectl --kubeconfig /etc/rancher/k3s/k3s.yaml --context default'

bun deploy/k3s/web-tunnel.ts status
bun deploy/k3s/web-tunnel.ts create     # only when the tunnel does not exist yet
# The connector token goes straight into the Secret and is never printed.
bun deploy/k3s/web-tunnel.ts token -- ssh <k3s-node> "$K -n sns create secret generic cloudflared-token \
  --from-file=token=/dev/stdin --dry-run=client -o yaml | $K apply -f - >/dev/null"
ssh <k3s-node> "$K -n sns scale statefulset sns-cloudflared --replicas=1"
```

`switch --shared ID` points the hostname's CNAME at this tunnel; it refuses unless the
CNAME names tunnel `ID` now and this tunnel's connector is healthy.
`detach --shared ID --expect-service URL` then removes the hostname's old rule from
tunnel `ID`. The way back, with the origin that rule had:

```sh
bun deploy/k3s/web-tunnel.ts rollback --shared ID --origin URL
```

## Releases

1. Changes land through a pull request: commit on a feature branch and run `scripts/release/pr.sh`. The `ci`
   workflow's `verify` check (`.github/actions/verify`, shared with the release) must pass; auto-merge then
   squashes the PR into `main`. A merge touching the release paths starts the `release` workflow
   (`.github/workflows/release.yml`) with publishing on; it can also be run by hand with `publish` ticked.
   It runs on the `sns` runner: tests, type check, image pin validation, build of the three worker
   images (`worker`, `render-worker`, `browser-worker`), the browser-driving suites inside the built render image, cold verification,
   push. Scripts are in `scripts/release/`.
2. `scripts/release/pin.sh` writes the three new worker digests only to
   `kustomization.yaml` here. With `--commit`, the existing workflow commits and
   pushes that file after proving `main` still names the built commit.
   `check-pins.sh` rejects missing, duplicate or malformed image digests before
   and after pinning. Built-image cold verification remains the release's source proof.
3. Argo CD syncs within three minutes; each service drains and restarts. After pinning, the release waits up to
   20 minutes (`scripts/release/rollout-wait.sh`) for every `sns` worker pod to run the new digests and fails otherwise.

PRs also have the advisory `pr-review` workflow (`DEFAULT_PR_REVIEW_MODEL` via CPA, secret `CPA_API_KEY`; see `scripts/AGENTS.md`): 차단 findings fail the advisory `ai-review` check (merging requires only `verify`), 주의/참고 findings become one follow-up issue per PR; model or transport failures do not block.

Images live in private GitHub Container Registry packages under `ghcr.io/jclee941` (owner 2026-12-04: "이미지저장소
ghcr전환"); the NAS registry `registry.example.com` is no longer pulled from or pushed to. Every pod template names the
operator-created pull Secret `sns-registry-auth` in `imagePullSecrets`, so a new workload needs that entry too. The
runner's Docker configuration (Secret `sns-runner-registry-auth`, mounted at `/root/.docker/config.json`) lets
`sdk.sh` and `release.mjs` pull the digest-pinned base and browser images and push each release tag.

Every outside deploy dependency is mirrored under `ghcr.io/jclee941/mirror/` by digest: the release's skopeo, the two
Debian bases and cloudflared, so no build, release or restart pulls from quay.io or Docker Hub. A new outside image is
copied there by digest before it is pinned.

To roll a release back, revert the digest commit through a PR.

Deployments no longer generate or send sample messages (owner, December 17, 2026).
The review generator sends a preview only for an actual publication candidate through its existing
delivery reservation. Restarts do not re-offer sent or uncertain previews. The collector only updates
the candidate batch. Local `card-news-sample --out` renders stay on disk. Leave historical
`/data/deploy-samples-<account>/` receipts and private inspection copies intact.

A manual run with `publish` unticked builds and verifies and publishes nothing. The `main` ruleset
("main: PR + verify") requires a PR and the `verify` check and lets only deploy keys bypass it, so the digest
commit is pushed with the write deploy key in the `SNS_PIN_DEPLOY_KEY` secret over `ssh.github.com:443`. It
carries `[skip ci]` and touches no release path, so it cannot start another release.

The browser image (`session-browser`) is not built by the workflow. Its digest
changes only by hand in `kustomization.yaml`, and a
new browser image restarts the logged-in browser.

The browser's Chromium launch flags live in `docker/session-browser/entrypoint.sh`. `--disable-gpu`,
`--disable-gpu-compositing`, `--disable-gpu-rasterization`, `--disable-software-rasterizer` and starting on
`about:blank` avoid SwiftShader software-GPU CPU burn under Xvfb, while `--no-zygote`, `--mute-audio` and
`--log-level=3` cut OOM-score and ALSA log noise; the profile, login and DevTools port are unchanged. They take
effect once a rebuilt image is pinned by hand.

## Argo CD

`argocd/application.yaml` is applied once by the operator; Argo CD does not manage
it. It needs the repository credential `repo-sns` in namespace `argocd`, which is
created outside Git.

- `sns`: this directory, including the release runner. Automated sync with prune and
  self-heal; Deployment and StatefulSet replicas are ignored, so scaling the runner to 0
  stops CI. Prune never touches the operator-created Secrets (the runner's two and the
  shared pull Secret `sns-registry-auth`) because Git does not track them.

The former separate `sns-ci` namespace and Application were folded into `sns` on
2026-11-18. The Application has no resources finalizer: deleting it removes nothing else.
The volume uses `Retain`; deleting it never deletes the directory.

## Automatic error issues and fix PRs

The existing five-minute `health` job is the sole detector and issue writer.
`src/runtime/error-issues.ts` sends outbound HTTPS requests to the fixed repository
`jclee941/sns`. No findings endpoint, public route, ingress exception, runner access
to production state, or new Kubernetes credential mount is needed. This is the
direct-token alternative to a scheduled Actions findings pull: it avoids making
the publicly tunneled auth server another health-data boundary and avoids
suppression of issue events created by `GITHUB_TOKEN`.

The optional grant and an **Issues: read/write only**, repository-selected
fine-grained PAT live in the existing protected reporter credential file:

```text
Node:      /var/lib/sns-k3s/secrets/activity-telegram
Container: /run/secrets/activity-telegram/config
SNS_ERROR_ISSUES_ENABLED=true
SNS_ERROR_ISSUES_TOKEN=<issue-only fine-grained PAT>
```

Preserve its existing Telegram keys. The health container gets only
`SNS_ERROR_ISSUES_ENV_PATH=/run/secrets/activity-telegram/config` from Git; an
ambient `SNS_ERROR_ISSUES_ENABLED=false` may disable the grant but cannot enable
it. The reporter containers already share this protected file; this choice does
not give them Threads credentials or give the runner any production credentials.
No new key is required in the publisher's `runtime/runtime.env`.

Issue identity is SHA-256 over kind, job and a normalized public reason. Numeric
detail, counts, run/request/account IDs, times, user text, cookies and URLs do not
define identity. Known scheduler error codes and numeric observations remain in
the redacted body; an unknown error is represented
by a hash of its normalized/redacted value, never its prose. Each issue includes a
hidden `sns-auto-error:v1` fingerprint and a structured `sns-finding` marker.
The writer exhaustively pages `labels=auto-error&state=all` through the REST list
endpoint; it never uses GitHub search. Open issues of every age remain visible;
the seven-day recurrence window applies only to closed issues. Before creating,
it lists again immediately before reserving the POST. A newly appeared match is
reused and commented on. Multiple matching issues select the oldest open one,
never another creation. A confirmed issue number is read directly if a later
list omits it, so even a stale REST list cannot duplicate a known creation.
Within one health result, matching fingerprints collapse to one observation.
It reuses an open issue, comments
at most every six hours with the health-observation count, or reopens a recent
closure with a comment. Counts are observations, not separate failed executions.

The issue ledger is `<health.json ledgerPath>.issues.json`, beside the existing
Telegram ledger in the writable `/state/activity-report` mount. It uses flock
and atomic synced replacement. Creation and comments are reserved before dispatch;
an uncertain issue creation is reconciled by marker and is never blindly retried.
An absent finding closes after 24 hours of complete health observations, with one
`resolved` comment. An observation gap over 15 minutes or any unavailable evidence
resets recovery evidence. Missing/invalid health configuration never closes issues.
The Telegram alert ledger and its topic-only delivery remain independent.

The `error-issues` workflow handles `issues: opened/reopened` and discovers
unattempted managed issues every 15 minutes. Its `error-issues` concurrency group
has `cancel-in-progress: false`; it invokes the reusable `autofix` workflow
sequentially, whose `autofix-N` group also never cancels an active attempt.
Periodic discovery retains work displaced from GitHub's pending concurrency slot
without retrying an already reserved attempt. Detection and issue creation remain
in the single flock-protected health worker; the runner gets no runtime-state mount.

Autofix accepts only the configured issue author with label `auto-error`. It
checks every open, closed and merged PR page, matching both the issue number and
fingerprint (including earlier issue numbers), and the exact `autofix/issue-N`
branch. It reserves a single attempt comment before contacting
CPA (`AUTOFIX_MODEL`, streaming chat completions, `DEFAULT_LLM_BASE_URL`).
The comment or `autofix-attempted`/`autofix-failed` label permanently excludes a
second automatic attempt, including after reopening or branch deletion.
It also atomically creates `refs/heads/autofix/fingerprint-<sha256>` using the
existing Contents-write PAT. Only the successful creator may continue; competing
issue numbers cannot both reserve the same fingerprint. This permanent ref is
never removed or updated by automation, even after failure, merge or deletion
of the PR's head branch. PR bodies carry the same fingerprint marker. Consequently
a reopened or recreated issue cannot generate a second PR for that fingerprint.

Only supplied source files and new regression tests may change. Existing tests,
workflows, policy, configuration, dependencies, file modes and type/test
suppressions are rejected. Trusted orchestration applies the diff to a fresh
temporary clone. It runs TypeScript 5.9.3 and related baseline Bun suites plus new
tests in a temporary COPY-only image based on the existing digest-pinned render
worker, with the verified browser SDK staged by the existing release helper.
The test container has no network, secrets,
host mounts or Docker socket, a read-only root filesystem and an unprivileged
UID. Only verified source is committed and pushed. A new PR is titled
`Fix #N: ...`; **auto-merge is never enabled**. A missing diagnosis, no diff,
invalid patch, failed checks or transport error updates that one comment with a
fixed reason and labels the issue `autofix-failed`; raw logs are not published.
If a notification itself is unavailable, it is not repeatedly posted.

### One-time operator setup

Perform these steps after this change is reviewed and merged through the normal
release path. They are not performed by the implementation or its test suite.

1. Create two fine-grained PATs restricted to **jclee941/sns**:
   - Runtime issue token: **Issues read/write**, implicit Metadata read.
   - Actions `SNS_AUTOFIX_TOKEN`: **Contents read/write**, **Pull requests
     read/write**, implicit Metadata read. Do not grant workflow administration
     or bypass permissions. Keep this token only in GitHub Actions.
2. Set repository labels, the runtime token owner's GitHub login, and secrets
   from the workstation. `gh secret set` prompts securely for the value.

   ```sh
   gh label create auto-error --repo jclee941/sns --color D73A4A --description 'SNS health finding' --force
   gh label create autofix-attempted --repo jclee941/sns --color FBCA04 --description 'One automatic fix attempt reserved' --force
   gh label create autofix-failed --repo jclee941/sns --color B60205 --description 'Automatic fix stopped; manual review required' --force
   printf 'GitHub login owning the runtime issue token: '
   IFS= read -r issue_login
   gh variable set SNS_ERROR_ISSUES_LOGIN --repo jclee941/sns --body "$issue_login"
   unset issue_login
   gh secret set SNS_AUTOFIX_TOKEN --repo jclee941/sns
   # CPA_API_KEY is shared with the advisory pr-review workflow; only set it if missing.
   gh secret list --repo jclee941/sns
   ```

   Use a PAT for branch/PR publication rather than `GITHUB_TOKEN` so required CI (`verify`)
   starts automatically without a workflow-approval prompt. Keep the
   existing required checks and review policy; do not call `scripts/release/pr.sh`
   for generated PRs because that helper enables auto-merge.
3. On `k3s-node-1`, use `sudoedit /var/lib/sns-k3s/secrets/activity-telegram` to
   add or replace only `SNS_ERROR_ISSUES_ENABLED` and `SNS_ERROR_ISSUES_TOKEN`
   above. Do not print or source the credential file. Preserve all other keys.
   Keep root ownership and mode `0600`:

   ```sh
   sudo chown root:root /var/lib/sns-k3s/secrets/activity-telegram
   sudo chmod 0600 /var/lib/sns-k3s/secrets/activity-telegram
   ```

4. Confirm `/var/lib/sns-k3s/config/health.json` already names the intended enabled
   jobs, their `/data/scheduler-outcomes` directory and a `ledgerPath` under
   `/state/activity-report`. Keep the existing account binding, thresholds and
   Telegram topic (57). Ensure the normal source release and Argo CD rollout
   have completed. The reporter workload must already be enabled; this feature
   does not change replica counts. After a credential replacement, restart the
   existing workload because its credential file uses a Kubernetes subPath:

   ```sh
   K='sudo -n /usr/local/bin/kubectl --kubeconfig /etc/rancher/k3s/k3s.yaml --context default'
   $K -n sns rollout restart statefulset/sns-report-activity
   $K -n sns rollout status statefulset/sns-report-activity
   $K -n sns logs sns-report-activity-0 -c health --tail=20
   ```

   On the next health tick, `issues: "synced"` is the issue-sync result; a
   Telegram `no_action` may simply mean its existing incident was already sent.
   Do not fabricate an error or reopen a live incident just to test publication.

To disable issue writes, set the protected `SNS_ERROR_ISSUES_ENABLED=false` and
restart the reporter workload. Disabling `error-issues` stops future fix
attempts without deleting issues. Preserve attempt markers, labels and ledgers.
Preserve `autofix/fingerprint-*` reservation refs as well.
An uncertain creation reservation or interrupted attempt requires manual
inspection of GitHub and the workflow run; do not delete its reservation to retry.

These guarantees cover this automation while its ledger, lock and fingerprint
reservations are preserved. GitHub does not make an issue-body marker unique:
an unrelated writer can still manually create a matching issue after the final
REST read. Such an external race cannot be eliminated by an issue POST; the
next observation reuses the oldest open match and never creates a further one.

## Slack notification migration

All SNS notifications, reports, health alerts, review previews and owner inputs
(`approve`/`reject`, `/card`, `/deal`, `/persona`, and free-text card/deal requests)
support Slack Bot + Socket Mode (`provider: "slack"`) alongside existing
Telegram configurations.

### Credentials and mounts

- Review pods (`sns-review-generate`, `sns-review-buttons`, `sns-review-publish`,
  `sns-approved-post`) mount the sanitized credential file
  `/var/lib/sns-k3s/runtime/review-telegram.env` at `/run/secrets/review-telegram/config`.
- Reporting pods (`sns-report-activity`) mount `/var/lib/sns-k3s/secrets/activity-telegram`
  at `/run/secrets/activity-telegram/config`.
- Keep writing Slack keys (`SNS_SLACK_BOT_TOKEN=xoxb-...`, `SNS_SLACK_BOT_USER=U...`,
  `SNS_SLACK_APP_TOKEN=xapp-...`, `SNS_CARD_REVIEW_CHANNEL_ID=C...`) into those
  existing files (or set `SNS_*_SLACK_PATH` if you add a separate mounted Secret);
  never introduce a new host `subPath` mount before creating the host file.
- Keep `SNS_SLACK_BOT_USER` aligned with `auth.test` (`user_id`), and set
  `SNS_SLACK_APP_TOKEN` (connections:write) for `sns-review-buttons`, which runs
  `bun src/review/review-buttons-cli.ts watch` for Socket Mode interaction.

### Configs and route migration

1. Recommended 4-channel layout (or set a single channel across all configs if desired):
   - `#sns-review`: review previews, approve/reject buttons, `/card`, `/deal`, `/persona` (`SNS_REVIEW_CHAT_ID` & `SNS_CARD_REVIEW_CHANNEL_ID`; or split `#sns-review` and `#sns-card` into 2 channels).
   - `#sns-daily`: daily performance report (`/var/lib/sns-k3s/config/performance-report.json`) with `"provider": "slack"`, `"channelId": "C..."`, and dedicated ledger path `/state/activity-report/slack-daily-performance-ledger.json`.
   - `#sns-ops`: health watchdog alerts and recovery notices (`/var/lib/sns-k3s/config/health.json`) with `"provider": "slack"`, `"channelId": "C..."`, and dedicated ledger path `/state/activity-report/slack-health-ledger.json`.
   - `#sns-activity`: activity report (`/var/lib/sns-k3s/config/activity-report.json`) with `"provider": "slack"`. To avoid channel spam, point `"topics"` (`"스하리"`, `"반하리"`, `"게시기록"`, `"팔로우기록"`, `"좋아요기록"`, or a subset of topics) at the same channel (or 3–5 channels) and set `"collapseBundleSubEvents": true`, `"batchWindowMinutes": 30`, `"batchMaxEvents": 20`, and optional `"since"` (epoch ms) so engagement logs arrive as compact 1-line-per-event periodic digests while post records flush immediately.
3. Card/deal request stores: run the route migration helper with `SNS_ENV_PATH` and
   `SNS_DATA_DIR` pointed at `/var/lib/sns-k3s/runtime/runtime.env` and `/var/lib/sns-k3s/data`
   before switching `SNS_REVIEW_CHAT_ID` / `SNS_CARD_REVIEW_CHANNEL_ID` (it backs up existing
   stores to `*.pre-slack.bak.json` with mode `0600`, updates `binding`, clears `control` on
   card requests, and preserves all requests):

   ```sh
   SNS_ENV_PATH=/var/lib/sns-k3s/runtime/runtime.env SNS_DATA_DIR=/var/lib/sns-k3s/data \
     bun src/review/review-route-migrate-cli.ts plan
   SNS_ENV_PATH=/var/lib/sns-k3s/runtime/runtime.env SNS_DATA_DIR=/var/lib/sns-k3s/data \
     bun src/review/review-route-migrate-cli.ts execute
   ```

4. Restart updated workloads after editing files mounted via `subPath`:

   ```sh
   K='sudo -n /usr/local/bin/kubectl --kubeconfig /etc/rancher/k3s/k3s.yaml --context default'
   $K -n sns rollout restart statefulset/sns-review-buttons statefulset/sns-review-generate statefulset/sns-review-publish statefulset/sns-approved-post statefulset/sns-report-activity
   ```
