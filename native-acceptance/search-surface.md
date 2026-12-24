# Native search request parity: search_surface

Actual v3 probe: identity ok, search query artifact loaded, provider answered `provider_rejected`; run stopped. The metadata-only probe (`search-metadata.log`, no query executed) confirmed the correct runtime doc `29139420025698668` / `is_distillery:true` on both aliases and the correct `query` / `recent`, but `search_surface: null`.

Verified source difference: the shipped `BarcelonaSearchResultsColumn.entrypoint` sets `search_surface: routeParams.serp_type`; the existing `browser-search.ts` search URL uses `serp_type=default` with the recent filter (`recent1`). So the default surface is `"default"`.

## Change
- `src/engagement/native-api-read-page.ts`: the fixed `search` variables gain `search_surface: "default"` (now `query, first: 10, recent: 1, search_surface: "default", after`). No other operation, no `requested_subtab`/session/ranking fields, no fallback, retry or query-variant loop, and no provider/hold/expiry/auth change.
- `tests/evidence/native-api/read-fixture.ts`: the search operation's declared argument definitions include `search_surface`, mirroring the real descriptor (the reader rejects variables not declared by the artifact).
- `tests/evidence/native-api/reads.test.ts`: the search test now asserts exactly one execution of `BarcelonaSearchResultsRefetchableQuery` with `search_surface: "default"`, `query: "hello"`, `recent: 1`, `first: 10`.

## Evidence
- Red (new assertion, source reverted to the old variables): `reads.test.ts` 34 pass / 1 fail; the search test fails on the missing `"search_surface": "default"`.
- Green: whole `tests/evidence/native-api` directory (reads, factory, cli, effects, mutations, replies) 137 pass / 0 fail, including the no-UI, loading and provider-failure tests. `tsc --project tsconfig.json --pretty false`: exit 0.

## Not verified
This is a verified request difference, not proof of the denial cause. No live provider run and no runtime or public effect. Live recovery is not claimed.
