# Eunji daily photo posts

## Approval-free automatic operation

The autonomous workflow publishes one Eunji everyday-photo invitation at most
per KST calendar day, without an owner approval button. It requires
`SNS_EUNJI_AUTO_POSTS_ENABLED=true` in Eunji's trusted runtime file. An ambient
value cannot grant the workflow, and a process override may only stop it.
Global review mode remains in force for legacy commands.

`src/content/autonomous-photo-cli.ts run` plans read-only; `run --execute`
performs one eligible attempt, and `status` reads its current state. The
The scheduler's `auto-post` job runs every ten minutes between 17:00 and
00:50 KST (`*/10 0,17-23 * * *`), with a 1500-second timeout under
`/state/publish.lock`. K3s has no `auto-post` workload. There is no morning
publication or daily-volume refill.

The workflow uses the existing normal draft store and account lock. A ready,
undecided Flow photo invitation may supply prepared content, but its original
review draft, delivery and approval records stay unchanged. A separate automatic
draft binds the source, exact image hash and generation provenance. A reserved
or published derivative prevents later publication of that source again.
New images use Flow Nano Banana 2 only, with captions grounded in the rendered
scene. Missing images, provider waits and generation failures never become
text-only posts.

Successful manual, approved and automatic publications, as well as unresolved
attempts, consume the same KST day. The legacy manual browser path also honors
that limit while the trusted automatic policy is enabled. Admission is checked
under the account lock and again before reserving a publication. An ambiguous
submission remains reserved and is never automatically retried.

Selected image bytes are verified before staging in the existing shared
`browser-stage` directory. The native photo transport records configure-response
evidence and canonical readback for that exact asset and provider post. A Job
exit code or `no_action` is not publication proof.

Jieun, advertisements and the old scheduled approval workflow remain off in
this operation. Existing manual approval commands and their exact owner,
route, content and photo checks remain available; no approval is synthesized
for the autonomous route.

## Exact approved publication

The approved-next selector accepts `plan --photo-invitation` and
`execute --photo-invitation`. This option selects only Eunji candidates marked
as photo invitations with a valid owner approval and the approved image. It
does not generate candidates. Without the option the selector remains generic.
The exact executor still checks the approved media bytes and requires the
existing photo receipt binding; a missing or changed image is blocked.

Eunji's known main publications and unresolved attempts reserve their KST
calendar day. A new exact approved execution checks this limit under the
existing account lock, including immediately before reserving an intent.
An already-published approved draft returns its cached receipt, and an
unresolved attempt is not retried. The selector retains its existing posting
window and spacing rules. Jieun's exact publisher is not subject to this
Eunji-specific quota.

The option and limit do not deploy or enable a job, grant approval, reconcile
an unresolved attempt, or establish that a public post was made. Configure any
automatic job separately only after its runtime and owner route are verified.

## SNS forum review

The SNS records bot is separate from the Telegram bridge bot. Its dedicated
callback receiver accepts only the configured reviewer's approve/reject
press on the active photo message in the configured forum topic, with the
candidate's unchanged content hash. It keeps an independent durable cursor
at `/state/review-buttons-sns-records-offset.json`; the bridge is never polled.

An explicitly requested room transition may adopt a separately verified sent
preview of the same candidate. `adoptReviewDelivery` retains the complete
displaced receipt in append-only `deliveryHistory` and makes the confirmed
new preview active. It cannot migrate an unknown delivery, discard a decision,
change the photo/text/account, or grant approval. The ordinary callback and
publisher checks still require the new exact room and message.
