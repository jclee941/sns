# Unfollow and back-delete

The native followers job reuses its full account-bound follower scan to keep a
compact snapshot of follower IDs, first-seen/last-seen times and first
disappearance times in `reciprocity-<account>-follower-snapshot.json`, separate
from the effect journal. Empty, partial, failed or malformed scans cannot
establish a disappearance and are never persisted. The first complete,
nonempty snapshot is a baseline. Reappearance clears
the disappearance episode. Snapshot and relationship observations are local
state; collecting them does not publish a Threads effect. Snapshot persistence
runs only after a successful executing follower workflow; dry, status,
deferred and blocked workflows leave it untouched.

Both removal kinds require `SNS_UNFOLLOW_ENABLED=true` in the trusted runtime
file, the proven native contract and an executing follower job. The flag is
off when absent. Ambient configuration can disable it but cannot grant it.
Releasing the contract does not enable removals.

The policies use named constants in `unfollow-planning.ts` and `back-delete.ts`:

| Rule | Constant / value |
| --- | --- |
| Likely automated non-returner age | `automatedAge`: 24 hours |
| Human or unknown non-returner age | `humanAge`: 72 hours |
| Incoming comment/reply/like/repost grace | `incomingGrace`: 7 days |
| Last confirmed own engagement grace | `ownEngagementGrace`: 48 hours |
| Back-delete disappearance grace | `disappearanceGrace`: 24 hours |
| Independent negative relationship reads | `BACK_DELETE_OBSERVATION_GAP`: at least 6 hours |
| Minimum time between reservations | `minimumSpacing`: 2 seconds |
| Full follower scans when enabled | `fullFollowerScanDue`: >= `FULL_FOLLOWER_SCAN_INTERVAL_MS` (72 min; `6 h` under holds; `30m -> 60m -> 120m` `followerScanPacing` backoff after incomplete scans), `MAX_FOLLOWER_PAGES`: 1000 |
| Relationship probes per run | `MAX_UNFOLLOW_CHECKS_PER_RUN`: 20 (`MAX_UNFOLLOW_PROBE_MS`: 90 s, fast-tick `FAST_TICK_UNFOLLOW_PROBE_MS`: 60 s; `unfollowSkips`: 24 h missing, 7 d not following / renamed / mutual) |
| Per-run ceiling | `perRun`: 5 |
| Shared rolling daily ceiling | `daily`: 200 per 24 hours |

The strongest applicable grace wins. In particular, a 24-hour automated-age
threshold does not bypass the 48-hour pause after our own follow/engagement.
Quality uses fresh account-bound cached evidence; missing, expired or
unavailable evidence uses the conservative unknown threshold. Quality does
not substitute for a fresh relationship read.

Non-returners require our confirmed discovery `follow: done` (for accounts never seen in the follower snapshot); the owner-approved
legacy records qualify without fabricating pre-follow observations.
Back-delete requires our confirmed automation follow (`follow-return` or confirmed bundle `follow: done`) and either:
- journal-backed `followedBy` provenance whose target disappeared from `reciprocity-<account>-follower-snapshot.json` or is absent from a complete snapshot with `snapshot.observedAt > followedByAt` (hit-and-run / outage absence), or
- snapshot-backed provenance (`followedBySource: "snapshot"`) when a confirmed bundle `follow: done` target was observed in a complete follower snapshot (`lastSeen`) and later disappeared (`disappearedAt`).

Only those disappeared/absent former followers receive back-delete profile confirmation reads. Two successful reads, separated by at least six hours (`BACK_DELETE_OBSERVATION_GAP`), must both show that we still follow the account and it no longer follows us, and 24 hours must pass after `disappearedAt`. Failed reads add no proof. Both non-returner and back-delete probes record `profile_unavailable` (24 h) and `handle_changed` (7 d) skips in `unfollowSkips` to avoid dead-head starvation (`followed_back` skips from earlier non-returner checks do not suppress back-delete probes). A later positive relationship or snapshot reappearance resets the loss episode (and upgrades snapshot-proven targets to journal provenance).

Confirmed incoming comments/replies/likes/reposts in the journal, and signed
recent inbox interactions (including acknowledged receipts), extend the
seven-day protection. Publication/event times are used for canonical journal
evidence; rereading an old comment does not make it a new interaction.

Back-delete candidates precede non-returners; each group is oldest-first.
The controller does not sleep between effects. It stops when the next
reservation would violate spacing, and fast 10-minute follower ticks reuse a
fresh complete snapshot (`< 72 min` old) between full scans when no hold
applies, so each tick can execute up to `perRun` (5) removals. Both kinds
consume the same durable reservation history, daily
cap, spacing budget, provider holds and 1675030 cooldown. Valid complete
follower snapshots are saved before unfollow execution so a mid-run hold never
discards a full scan, and `useTHFollowMutationUnfollowMutation` accepts rotated
strict numeric persisted IDs while logging `native_mutation_id_rotated` when the
arguments and response selections remain intact.

The journal is reserved before dispatch and success requires fresh exact
readback. Uncertain and rejected removal attempts are never replayed. Manual,
requested, quarantined and uncertain follow histories do not authorize a
removal. Existing history is retained.

Review the ranked local report before enabling:

```sh
bun src/engagement/reciprocity-cli.ts unfollow plan
# Equivalent feature-local entrypoint:
bun src/engagement/unfollow-cli.ts plan
```

The report includes summary counts, reasons, eligibility times, cached quality, snapshot time,
holds and constants. It never opens a browser, refreshes a snapshot, acquires
the account lock, reserves an effect or acknowledges inbox receipts.
`plan --execute` is rejected.

Deploy parser support to every journal reader before enabling either removal
kind: this release adds `unfollowObservations` and `origin: "back-delete"`
records. Follower snapshots never enter the journal. The earlier
contract-check receipt remains valid without new fields.
