# Direct replies parent ID regression

`reads.test.ts` now checks that the native direct-replies query is rejected
with `native_read_replies_parent` when its media result has either a missing
or wrong `id`, even when the ID-only result has an otherwise valid empty
`direct_replies` connection. The existing positive case verifies that a valid
query result omitting `pk` remains accepted.

Verification on November 4, 2026:

- `bun test --isolate ./tests/evidence/native-api/reads.test.ts` — exit 0;
  48 tests passed, 0 failed, 498 expectations.
- `tsc --project tsconfig.json --pretty false` — exit 0; no diagnostics.
- `tsc --project tests/evidence/native-api/tsconfig.json --pretty false` —
  exit 0; no diagnostics.

No pre-PK-removal red run was retained, so that historical result is
unverified.
