# RELEASE PIPELINE AND CI SCRIPTS

## OVERVIEW

CI gate, image release, pin and rollout tooling run by `.github/workflows` on the self-hosted `sns` runners, plus the AI PR reviewer. It has its own file because it is a separate release/CI domain (score ~10: 19 files, all code, `.mjs` exports imported by the gate and tests).

## Code Review Rules

- **Release integrity:** Images are built and published only by `release/release.mjs`; deployment files are rewritten only by `release/pin.sh`, and only to one `@sha256:` digest per worker image. Reject mutable tags, a release that reads account state or runtime secrets, and any change that lets a moved `main` end green but undeployed.
- **Gate coverage:** Changes to `release/suites*.{mjs,txt}` or `verified-tree.mjs` must not silently drop suites from the host gate. They must also not let a release reuse a `verify` run for a different tree.

## WHERE TO LOOK

| Task | Location | Notes |
| --- | --- | --- |
| Host test gate | `release/run-suites.mjs`, `release/suites.mjs` | `discoverHostSuites` finds exact files; `distributeShards` runs isolated Bun shards |
| Browser-only suites | `release/suites-browser.txt`, `release/suites-excluded.txt` | The runner has no browser. Excluded paths stay off the host gate, and `suites-browser.txt` (`card-news`, `autonomous-photo`, plus the 6 real-Chrome suites) runs inside the built render image with `SNS_ENV_PATH`/`SNS_DATA_DIR` unset; `release.mjs --publish` also runs `threads-mcp/packaging.test.ts` before pinning |
| Type check | `release/typecheck.sh` | Pinned `typescript@5.9.3` (prefers workspace `node_modules` from `package.json`/`bun.lock`); root project isolated, identical suite tsconfigs merged into one temporary `tsconfig.suites.json` |
| Build, cold verify, publish | `release/release.mjs`, `release/cold-probe.mjs`, `release/cold-verify.Dockerfile`, `release/browser-suites.Dockerfile` | `--publish` pushes; cold probe runs offline in the image against the frozen input at `/frozen` |
| Pinned Bun, browser SDK | `release/toolchain.sh`, `release/sdk.sh` | Bun 1.4.2 must match the images; the SDK is copied from the pinned browser-worker image and checked against `docker/browser-worker-sdk.sha256` |
| Reuse PR verification | `release/verified-tree.mjs` | `reuse=true` only when the merge tree equals the PR head except for pin lines, the PR was not docs-only, and `verify` succeeded |
| Pin and rollout | `release/pin.sh`, `release/rollout-wait.sh` | `pin.sh --commit` exits 3 when `main` moved through build inputs; rollout waits for desired-replica worker StatefulSets (default timeout 1920 s > 1860 s longest grace) |
| Release lag | `release/release-lag.sh` | Prints `RELEASE_CURRENT` / `RELEASE_BEHIND`; reads only the newest `Release <sha12>: pin worker images` commit |
| PR and branch hygiene | `release/pr.sh`, `release/prune-merged.sh` | `pr.sh` enables squash auto-merge behind `verify` |
| AI PR review | `ci/pr-review.mjs` | Advisory only (merging requires only `verify`): `차단` findings exit 1 on the advisory `ai-review` check, and `주의`/`참고` findings go to one issue per PR. Model failures exit 0; `DRY_RUN=1` prints only |

## CONVENTIONS

- Scripts are POSIX `sh` or Bun `.mjs`, and each documents its contract in its header comment. Read the header before changing behaviour.
- `pin.sh` still pushes an empty `Release <sha>` commit for byte-identical images, because `release-lag.sh` reads only that commit.
- Only `src/` (except Markdown), `package.json`, `docker/` and the pinned Bun toolchain count as image source for release lag.
- Third-party build images come by digest from `ghcr.io/jclee941/mirror`, never from upstream tags (quay.io rebuilds tags in place).
- `rollout-wait.sh` tests override timing through `ROLLOUT_TIMEOUT_SECONDS` / `ROLLOUT_INTERVAL_SECONDS`.

## ANTI-PATTERNS

- Never let a newer host Bun reach an image. `toolchain.sh` proves the exact binary.
- Never remove a shared Docker image that this run did not pull (`sdk.sh`).
- Never make `pr-review.mjs` fail on infrastructure errors. Only `차단` findings fail the advisory `ai-review` check (not a required ruleset check, never a merge gate).
- Never rename the CI job `verify`, which is the required check for the main ruleset (docs-only PRs skip full suites but still run the architecture model guards).

## COMMANDS

```bash
bun scripts/release/run-suites.mjs --log /tmp/host-suites.log
sh scripts/release/typecheck.sh
bun scripts/release/release.mjs            # build + verify; --publish pushes
sh scripts/release/release-lag.sh --grace-minutes 60
DRY_RUN=1 bun scripts/ci/pr-review.mjs
```
