# Retired workflows

The 2026-11-15 removal uses source imports and checked-in deployment commands,
not production state inspection. No runtime, cluster, credentials, account state,
image, commit or deployment is changed by this cleanup.

## Proven removal boundary

| Removed path | Reachability evidence |
| --- | --- |
| `src/legacy/sns.ts` | No source importer, no scheduler `JOBS` command, no K3s command, and no operator or release caller. Its only executable callers were legacy CLI tests. |
| `src/integrations/coupang.ts` | The legacy CLI was its only source importer. |
| Advertising `writePost` branch in `src/content/writer.ts` | Only the legacy CLI called it in production; its request/output types, advertising prompt, assembler and validators had no other callers. Shared original, invitation, comment and reply writing remains. Mixed suites retain their live assertions and drop only advertising cases. |
| `src/review/native-schedule-cli.ts`, `native-schedule-publish.ts` | No K3s, scheduler, operator or release caller. The CLI was the publisher's only source importer. |
| `src/engagement/native-schedule.ts` | Only the retired native reservation CLI/publisher imported executable code. The shared store used one receipt type; that identical interface now belongs to `native-schedule-state.ts`. |
| NAS Compose definitions, reconciler, pin files and SQLite cutover launcher | K3s replaced the frozen deployment on 2026-11-13. The only live tooling dependency was release pin comparison/update, now owned solely by `deploy/k3s/kustomization.yaml`. |
| `docker/build-gitops.sh`, `docker/gitops.Dockerfile`, `scripts/release/compose-plugin.sh` | Only the retired NAS reconciler/deployment check used these. The release workflow retains type checks, regression discovery, image cold verification and image pin validation. |
| `src/storage/cutover-state.ts`, `cutover-inventory.ts` | Only the deleted NAS SQLite cutover launcher rooted these modules. Migration and core storage do not import them. |

| `deploy/operator/{activity-error-report,activity-topic-bridge,error-report-watchdog}.ts` and `deploy/operator/sns-*.{service,timer}` (2026-12-17) | NAS Compose SSH/journald reporting daemons replaced by in-cluster `sns-report-activity` (`activity-report`, `performance-report`, `health`). Only `export-web-session.ts` and `copy-private-stdin.ts` remain as manual workstation helpers; the 7 operator-only tests in `tests/evidence/activity-report/` were retired with them. |

Regression files deleted with these paths test only their removed execution:
`native-schedule/`, `nas-gitops/`, `sqlite/cutover*`,
`sqlite/legacy.test.ts`, and `autonomous-interop/legacy-api.test.ts`.
The remaining shared storage, admission, Graph, media and browser tests stay.

The graph was built from relative TypeScript imports, then checked against
`src/runtime/scheduler.ts` `JOBS`, every `deploy/k3s/*.yaml` command,
`approved-dispatch-cli.ts watch`, `threads-auth.ts`, `scripts/release/`
and `deploy/operator/`. Text searches for the removed module names and NAS paths
check references outside the TypeScript graph.

## Preserved read and effect contracts

- `normal-posts.ts` and `draft-storage.ts` still validate every stored record
  using the same rules. Historical ordinary records, ads, quarantined ambiguity,
  photo invitations, autonomous records and native reservations are not rewritten.
- `native-schedule-state.ts` retains validation and monotonic transitions.
  Reports retain their historical native source and target publication day;
  daily admission and immediate-publisher exclusions still read those records.
- `autonomous-photo-state.ts`, photo dispatch/asset/receipt validators and
  Graph dispatch remain unchanged. Historical source consumption, unknown
  attempts, duplicate wording and daily reservations retain their old effects.
- The reciprocity journal and retired native engagement history are unchanged.
- `historical-drafts/read.test.ts` writes representative old JSON directly,
  reads through both store projections, checks byte equality and tests quarantine,
  duplicate text, automatic source consumption and future native daily admission.

## Kept pending a narrower follow-up

`JOBS["auto-post"]` still directly launches `autonomous-photo-cli.ts`.
The automatic/photo execution modules therefore remain reachable from a named
live entrypoint, even though K3s has no auto-post workload and the owner policy
keeps originals off. Removing that scheduler contract and its implementation
requires treating it explicitly as a retired root rather than assuming it is
unreachable. The same applies to the retained private `review-generate` job.

`approved-dispatch-cli.ts` reaches `approved-publish-cli.ts`, which still uses
the browser/API photo publishers. `photo-dispatch.ts` also validates shared
historical state, and `graph-photo.ts` serves live card publication. None is
deleted based on the disabled ordinary-post policy.

`draft-storage.ts` and `reciprocity-journal.ts` directly import
`storage/core-storage.ts`. Its configured authority can select JSON, SQLite
or maintenance. Core storage, migration manifest and offline migration CLI
remain; deleting them would change an active storage contract. No production
authority file was inspected or assumed absent.

Only manual workstation utilities (`deploy/operator/export-web-session.ts`,
`deploy/operator/copy-private-stdin.ts`) remain; the NAS Compose SSH/systemd
reporting daemons were retired on 2026-12-17.
