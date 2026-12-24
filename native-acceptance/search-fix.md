# Search query module loading fix

Live evidence (raw-output-v2.log): identity, latestPost, plan and planRepost ok; `discover` failed before any provider request with `native_read_module_unavailable` on `/search`. The loader only had resource roots for `followers` and `menu`.

## Change
- `src/engagement/native-api-read-page.ts`: one added mapping, mode `search` -> `JSResourceForInteraction("BarcelonaSearchResultsColumn.react")`, the root declared by `__d("BarcelonaSearchResultsColumn.entrypoint")` (`.__setRef("BarcelonaSearchResultsColumn.entrypoint")`). Only `.load()` is called, then the existing `BarcelonaSearchResultsRefetchableQuery(.threads).graphql` aliases are resolved. No render, getPreloadProps or entrypoint call; request fields, native auth, runtime docIDs/provided variables, no TargetQuery/fallback are unchanged. A missing or failing loader still returns `module_unavailable`.
- `tests/evidence/native-api/read-fixture.ts`: loader fixture maps the search root to its query artifact (artifact is hidden until that exact `.load()`); any other root throws `unapproved_resource`.
- `tests/evidence/native-api/reads.test.ts`: new test "search loads its query artifact through the exact resource root, never without a loader": asserts `loaded == [["BarcelonaSearchResultsColumn.react"]]`, exactly one `BarcelonaSearchResultsRefetchableQuery` execution, canonical reread result, and that without a loader the search stays `native_read_module_unavailable` with zero executions.

## Evidence
- Red (new test, source change reverted): `bun test --isolate ./tests/evidence/native-api/reads.test.ts` -> 34 pass, 1 fail; discover returned `{status:"blocked", reason:"missing_data", detail:"native_read_module_unavailable"}`.
- Green (with change): reads.test.ts 35 pass / 0 fail; whole `tests/evidence/native-api` directory (incl. factory, cli, effects, mutations, replies) 137 pass / 0 fail.
- `tsc --project tsconfig.json --pretty false`: no output, exit 0.

## Not verified
No live provider run; the root name comes from the inertly verified static source, and the fixture only proves the loading path, not Meta's real behavior. Activity/DirectReplies untouched pending evidence.
