# Private persona evidence

Before enabling this implementation, verify deployment: the core migration must
pass exclusive admission, and deployed source and images must match the verified
release. Environment fences, unresolved actions and provider holds remain
separate recovery gates.

## Ownership and storage

`src/content/persona-evidence.ts` owns the private store and bounded generation
view. `src/review/persona-input.ts` owns explicit local and Telegram inputs.
`src/engagement/persona-evidence-collector.ts` and
`src/engagement/persona-collect-cli.ts` own account-bound native collection.
`src/content/persona-generation-context.ts` reads local evidence for generation.

The canonical store is:

```text
<SNS_DATA_DIR>/persona-private/persona-evidence/<persona>-<namespace>-<account>/manifest.json
```

Immutable source blobs live under the account directory's `blobs/`. Explicit
generation selections have separate immutable receipts under `selections/`.
Directories are process-owned mode 0700 and files mode 0600. The existing shared
data parent can remain mode 0777; creating the private child does not change its
permissions. Unsafe children, symlink aliases and foreign bindings refuse.
Do not repair permissions by changing shared production mounts.

Source content and selection receipts are private data. Do not put them in Git,
image build contexts, ordinary command logs or activity notifications. Do not
supply tokens, cookies, passwords or other credentials as persona input.
The input/store boundaries reject known credential formats, but that is not a
reason to submit secrets.

## Explicit local input

Run from the repository root inside the trusted account runtime. `SNS_ENV_PATH`
and `SNS_DATA_DIR` must match the fixed runtime row and protected account binding.
An ambient account identifier cannot replace the protected binding.

```bash
printf '%s' 'Use plain conversational language.' |
  bun src/review/persona-cli.ts set --stdin --field voice-preference --import-id voice-v1

printf '%s' 'Coffee preference is still undecided.' |
  bun src/review/persona-cli.ts input --stdin --import-id coffee-note-v1

bun src/review/persona-cli.ts inputs
bun src/review/persona-cli.ts show --question coffee
```

`set` records an explicit fictional-persona declaration. Allowed fields are
`background`, `occupation`, `commute`, `preferences`, `voice-preference` and
`background-note`. Plain text is an uncertain background note, not an asserted
biographical fact. `background-note` accepts note intent only.

Local input records the actual operator UID/GID and import ID, with unknown
authored time. It never fabricates a Telegram message or owner approval.
A supplied import ID makes identical replay deduplicate; conflicting content
under the same ID refuses. Use a new ID for a new declaration or correction.
Input is bounded to 65,536 UTF-8 bytes. Invalid UTF-8, unsupported structured
fields and recognized secret shapes refuse.

For structured input, `input` or `import` accepts `--stdin --format json`.
The envelope has `version: 1`, `text` and optional `declarations`. Each declaration
has an allowed `field` and a `value` present in that text. Optional `intent` is
`set`, `correct` or `note`; optional `speech` is `assertion`, `negation`, `quote`,
`joke` or `uncertain`. Use `effectiveFrom` and `effectiveUntil` for epoch
milliseconds, with an exclusive end. Optional spans use Unicode code points
and an exclusive end, not UTF-16 offsets. Repeated values require an exact span.
Unsupported control/model/approval/binding fields are not persona declarations.

An explicit assertion with `set` or `correct` replaces that field during its
validity interval while retaining earlier source revisions. A later unrelated
note does not replace an assertion merely because it is newer. Quotes, jokes,
negation and uncertain observations do not become asserted identity.

`show` prints a bounded private view; `inputs` prints private input/coverage
metadata. Both open the input store and may initialize private storage. They
are not write-free installation probes. The existing `persona-cli.ts status`
describes configured personas, not archive completeness.

## Dedicated bot input

Use the existing dedicated review bot and its one durable poller:

```text
/persona Coffee preference is still undecided.
/persona {"version":1,"text":"Prefer mild coffee.","declarations":[{"field":"preferences","value":"Prefer mild coffee.","intent":"correct"}]}
```

Only the verified bot's received updates from an allowed owner in the exact
configured supergroup forum/topic and bound account enter this route. Direct
messages, bare rooms, foreign topics, bots, anonymous/forwarded messages and
attachments are excluded. The CLI callback relay `review-buttons-cli.ts apply`
does not ingest persona messages.

The poller retains the numeric offset. Its v1-to-v2 migration binds that offset
to the actual `getMe` bot identity and account/forum route without resetting it.
Do not create another poller, reuse a bridge cursor/token or synthesize historical
messages. Received edits create source revisions; an edit removing a declaration
invalidates that message's active rows. Historical chat, deleted messages and
attachments are unavailable.

## Native collection

These commands describe metadata or a plan without provider access or writes:

```bash
bun src/engagement/persona-collect-cli.ts status
bun src/engagement/persona-collect-cli.ts plan
```

They still require the trusted runtime/data topology. An absent corpus reports
revision zero, not proof that the account has no authored content.
`providerIdentity: unchecked` means no live identity was checked.

Actual collection requires explicit `collect --execute`, the browser image with
the pinned native SDK, the trusted account CDP route and an inherited exclusive
WRITE flock on the exact configured publish-lock inode. For Eunji that path is
`/state/publish.lock`. The CLI checks ownership; it does not acquire a lease or
retire native claims. Use the existing authorized operator/orchestration path
that supplies this lease. Do not remove locks, impersonate an owner or run an
effect command to manufacture a collection opportunity.

Optional collection arguments are `--max-pages`, `--max-ms`, `--refresh` and
repeatable `--root` canonical post permalinks. Defaults are five pages and
15,000 milliseconds per invocation. Budgets are resumable work limits, not a
total-history cap. The executing generation orchestration uses its smaller
one-page/1,000-millisecond refresh budget, closes the reader before constructing
the effect adapter and rechecks admission/deadlines.

Before each provider page, collection rechecks binding, inherited lease, native
journal, provider waits and operator pause. Identity or read failures do not
become empty history. Credential refresh does not clear a restriction or shorten
a hold. Jieun collection remains disabled and its state/binding stays separate.

Collected sources include verified own original pages, supported direct replies
under known owned roots and proven known receipt locators. Provider cursor
evidence is committed atomically with accepted source rows. `partial`,
`unavailable` and `endpoint-exhausted` describe a particular source/scope/scan.
Endpoint exhaustion does not mean complete account history.

Global authored replies, provider-deleted/invisible content, unsupported nested
continuations and historical Telegram content remain explicit gaps. Repost
wrappers and foreign authors are excluded. Quotes/replies retain their proven
classification. Missing text/time/identity or contradictory cursors refuse.

Exact account, locator, text, parent and attempt-time evidence can mark a source
as generated. Absence of a managed receipt leaves origin unknown; it does not
prove a human manually wrote the content.

## Generation and operational evidence

Generation reads local evidence only. Missing installation/manifest adds no
context; an incomplete existing corpus refuses without repair. The
`initialize: false` opener cannot create corpus directories. Plain reads/plans
save no selections. Actual generation can explicitly record its exact selected
view in a private receipt without changing approved draft bytes.

Current verified parent/comment and the current question remain primary.
Configured fiction, explicit declarations and dated unknown-origin observations
keep distinct labels. Generated sources and operator controls are excluded from
persona context. The view is bounded to five excerpts and 4,000 code points.
It supplies no transport permission, real identity verification or publication
approval and does not change visual identity or independent model/length rules.

Deployment verification still needs matching commit/image/source, actual
account-bound collection and a generation selection from that same private
corpus. Temporary-store tests and source manifests do not supply those runtime
receipts. Do not dispatch public test interactions or approve a post to prove
persona readiness. New originals retain exact per-post approval, daily
admission and all provider/unknown-effect protections.
