# Directory structure

Source files live under `src/` by feature. A feature owns its CLI, implementation and types; retain the existing filenames and use relative imports. Deployment and image tooling stay outside the runtime source tree.

## Ownership

| Directory | Owns | Main entrypoints |
| --- | --- | --- |
| `src/config/` | Environment files and persona bindings | - |
| `src/content/` | Draft storage, writing, invitation photos and ordinary posting | `normal-browser-cli.ts`, `invitation-photo-cli.ts` |
| `src/review/` | Private generation, Telegram previews/buttons, owner decisions and selected publication | `review-cli.ts`, `review-buttons-cli.ts`, `approved-dispatch-cli.ts`, `approved-publish-cli.ts`, `approved-next-cli.ts` |
| `src/engagement/` | Reciprocity controllers, HTTP/Graph adapters, effect evidence, journals and private own-content collection | `reciprocity-cli.ts`, `persona-collect-cli.ts` |
| `src/growth/` | Graph, authenticated web API and UI measurements with source/time labels | `growth-cli.ts`, `growth-browser-cli.ts`, `threads-browser-api-cli.ts` |
| `src/reporting/` | Activity reports and their delivery ledger | `activity-report-cli.ts` |
| `src/integrations/` | Threads Graph/OAuth, callback/media server, read-only MCP and token renewal | `threads-auth.ts`, `threads-mcp.ts`, `threads-token-refresh.ts` |
| `src/storage/` | Shared SQLite byte persistence, authority selection and explicit offline migration | `migrate-cli.ts` |
| `src/runtime/` | Shared schedules, serialized children and graceful shutdown | `scheduler.ts` |
| `deploy/` | K3s manifests and protected operator tooling | `k3s/kustomization.yaml`, `k3s/web-tunnel.ts` |
| `docker/` | API, render, browser worker and persistent browser images | `build-api-worker.sh`, `build-render-worker.sh`, `browser-worker-build.sh`, `build-session-browser.sh` |
| `tests/evidence/` | Regression suites and shared test fixtures | Explicit `*.test.ts` suite paths |
| `docs/` | Cross-feature structure and path contracts | This document |

The root keeps `package.json`, `bun.lock`, `tsconfig.json`, `.gitignore` and `AGENTS.md`. Feature-specific instructions live in `src/AGENTS.md`, `src/engagement/AGENTS.md`, `src/review/AGENTS.md` and `src/content/AGENTS.md`; regression suite guidance lives in `tests/evidence/AGENTS.md`.

## Running commands

Run from the repository root and use the full source path:

```bash
bun src/review/review-cli.ts status
bun src/engagement/reciprocity-cli.ts status
bun src/content/normal-browser-cli.ts status
bun src/growth/growth-cli.ts status
bun src/review/persona-cli.ts status
```

Status commands still need their configured account environment and data paths. `src/engagement/engagement-cli.ts` is guarded by `import.meta.main`; run it as a command, not a utility module.

### Eunji's fictional story preview

In Eunji's configured review environment, run the following to generate a short story:

```bash
bun src/review/review-cli.ts story-preview --topic "중고 거래하러 갔는데 둘 다 판매자였던 날"
```

Omit `--topic` to let the writer invent a premise. The fictional narrator tells
the story in first person, remembering something that once happened to them.
In either mode, Eunji's conversational tone guides the writing. Her profile, occupation and everyday
habits stay out of the model request. The command prints the fictional episode in
`main`. An `inspiration` value of `archive` means the writer also used storytelling
patterns from earlier account posts. The value `persona` means it used the tone alone.
The preview appears on stdout.

The scheduled **은지의 썰 만화** series uses this writer to create an original
episode for the webtoon slot on Mondays, Wednesdays and Fridays. Its four-panel
adaptation follows the preview and publication schedule in [webtoon.md](webtoon.md).

## Runtime paths

`SNS_DATA_DIR` and `SNS_ENV_PATH` retain their existing meanings. `DEFAULT_DATA_DIR` in `src/config/env.ts` resolves to the repository root locally and `/app` in the worker, preserving the old root-file fallback. Moving source files does not move drafts, journals, media, account configuration, browser profiles or locks.

The selected publisher retains its per-persona `/state` and `/data` paths. Worker defaults are `/data` and `/state/runtime.env`; the protected HTTP session lives under `/state`. The API image has no browser SDK. The separate browser image runs engagement jobs through `src/engagement/reciprocity-cli.ts --native-api`, using the cluster-internal `sns-session-browser:9223` DevTools Service and one SDK-owned page.

The scheduled comments worker polls the inventory every ten minutes. Signed replies take precedence.
A native turn can carry its unvisited recent activity cards (up to one hour old) and signed reply hints
into the next minute ticks, within the remaining five-card budget. `incoming-poll-<account>.json`
stores the original poll time and temporary account-bound hints without bodies. Old clocks remain readable.
A continuation consumes its hints before acting, skips the inventory scan and verifies each comment,
parent, author and depth afresh. The account journal remains the authority for all attempts.
Graph and web inventory cursors keep separate pending rows. The Graph checkpoint reserves only whole
50-row pages, up to two per scan. A changed handle cannot requeue a fully settled reply ID.

`src/content/conversation.ts` supplies everyday-topic hints for ordering and writing. An invitation still
requires its own eligibility and action proofs. A writer's last 20 phrases prioritize the same actor,
conversation and writing route. They serve only to avoid repetition. The full duplicate check at reservation
still applies. The existing performance report measures unique newly dispatched replies from the provider's
comment timestamp to confirmed completion. Topic keywords and opening phrases are descriptive counts.
These changes leave daily-life publishing paused.

`src/storage/` selects JSON, maintenance or `.storage/core.sqlite` under that
same data root. Domain validation and account-directory ownership stay in the
existing journal/draft stores. Growth/reporting projections
read the same selected collection. Original JSON, private media, credentials and
browser state are retained separately; conversion never happens at worker startup.
The maintenance launcher specific to the retired deployment is retired. Storage authority and offline
migration remain because live stores import them; they are not removed based on
an assumption about production configuration.

`src/integrations/threads-token-refresh.ts` owns scheduled official-token renewal
under the existing publish/account leases and atomic environment writer. Its
durable reservation and candidate phases prevent replay of an unknown refresh.
Its `status` command observes eligibility without changing credentials. Official
token renewal and the existing browser-cookie exporter have separate lifecycles.

`src/integrations/threads-mcp.ts` is a Bun stdio MCP entrypoint backed by the protocol state machine in `src/integrations/threads-mcp-server.ts`, with four
account-bound, read-only official Graph tools: `whoami`, `get_posts`,
`get_post` and `get_replies`. Its account runtime owns trusted-account
resolution, journal admission, provider holds, existing locks and cancellation
cleanup. It does not publish, refresh the official token, connect to CDP or
read browser cookies. It is a manual stdio entrypoint in the API image with the
existing `/data` and `/state` mounts; K3s has no MCP workload.
The API source-only image needs no MCP SDK or test files.
The existing session browser, cookie exporter and web identity remain separate
lifecycles. MCP registration is not deployment or runtime proof.

`src/review/approved-dispatch-cli.ts watch` replaces the publisher cron for fresh exact callback approvals. It watches shared durable drafts and account-lock release, then executes the selected ID under the shared publish flock. The bot mounts its sanitized binding runtime and separate Telegram secret; the publisher mounts the credentialed runtime. Historical native schedules retain validation, reporting and daily admission but have no reservation executor.

## Owner-approved card news

Card-news copy and HTML rendering live in `src/content/card-news.ts`
and `card-news-render.ts`. They use the existing review CLI, account-local
draft store, dedicated topic callbacks and approved Graph publisher.
`review-cli.ts card-news-sample --out DIR` produces local quality samples
without account or delivery effects. See [the card-news guide](card-news.md)
for the disabled scheduler, separate topic and required
Chromium/Korean-font image prerequisites.

## Private persona evidence

`src/content/persona-evidence.ts` owns the account-bound archive under
`<SNS_DATA_DIR>/persona-private`. Explicit local input uses `persona-cli.ts`;
the existing dedicated review-bot poller accepts `/persona` only from the exact
owner/forum/topic route. `persona-collect-cli.ts status` and `plan` inspect
metadata without provider access or writes. Explicit native collection retains
the trusted account, host-loopback route, inherited publish lease and holds.

Generation reads bounded local evidence through `persona-generation-context.ts`;
it does not collect provider history inside a model helper. Missing installation
adds no context, while an incomplete existing corpus refuses without repair.
Declarations, configured fiction and dated unknown-origin observations retain
their labels and never grant permissions or approval. Global authored replies
and historical Telegram content remain unavailable. See
[the private persona guide](persona-evidence.md) for commands, private storage,
correction semantics and exact coverage limits.

## Build and deployment paths

`docker/build-api-worker.sh` stages the installed Bun binary, `package.json` and the complete `src/` tree into `/app` on a slim `debian:12` base (no Chromium or browser SDK); `docker/build-render-worker.sh` builds the Chromium + Nanum-font `render-worker` image used by `sns-review-generate` and autofix verification. `deploy/k3s/` selects scheduled jobs and the approval watcher across separate slim API, render and browser images, using immutable `ghcr.io/jclee941` image pins in `deploy/k3s/kustomization.yaml`.

Since 2026-11-13 the services run on K3s as single-pod StatefulSets in namespace `sns`, delivered by Argo CD, with the state on the node's disk. `deploy/k3s/README.md` covers operation, the public route and the nightly state archive. `scripts/release/pin.sh` updates the three worker pins there; `deploy/k3s/check-pins.sh` rejects missing, duplicate or malformed digests for all four runtime images.

When an entrypoint moves, update its imports, image command, scheduler, K3s manifests and operator references together. Keep workloads disabled until the operator enables them and preserve account state across updates. The frozen Compose deployment, its GitOps image and its SQLite cutover launcher are retired; no runtime files are removed. See [retirement evidence](retired-workflows.md) for the deletion boundary.

## Verification

```bash
tsc --project tsconfig.json --pretty false
bash -n docker/build-api-worker.sh
bun test --isolate ./tests/evidence/scheduler
sh deploy/k3s/check-pins.sh
bash docker/build-api-worker.sh IMAGE
```

Tracked regression fixtures live in `tests/evidence/`; `.omo/` contains only ignored agent state. The worker image stages neither directory. Run explicit `*.test.ts` paths; the other evidence scripts can perform account operations and are not test entrypoints. The root TypeScript project checks production source and operator tooling, while suite-local projects check their tests. Validate module resolution, K3s mounts, scheduler commands and packaged entrypoints when changing this layout.
