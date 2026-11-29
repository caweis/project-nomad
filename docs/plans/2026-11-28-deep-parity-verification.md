# November 28 deep parity verification

The implementation is commit `b87aa8a9`, based on fork main `31d55fa5`. It ports country maps, grouped knowledge-base files and confirmed recovery controls, offline API documentation, connectivity settings, service diagnostics, retrieval evaluation settings and update previews. The source comparison is recorded in the [parity ledger](../superpowers/audits/2026-09-26-upstream-v1.35-parity.md).

## Final local gate

Run on macOS ARM64 with Node 24.22.3, fresh `npm ci`, disposable SQLite databases and Redis on a separate test port. The installed appliance and its data were not upgraded or reset.

| Check | Result |
| --- | --- |
| Backend TypeScript | Passed |
| Production build | Passed; existing bundle-size warning remains |
| Japa application tests | 606 passed, 0 failed, including the native PMTiles fixture |
| Standalone suites | 92 passed, 0 failed |
| Runner discovery/failure checks | 4 passed |
| Compiled queue worker checks | 5 passed, including country extraction |
| Actual Qdrant 1.16.3 | Passed the retained generation migration, ranking, facets, publication and retirement test |
| Translation Python tests | 19 passed; 69% line coverage |
| Mesh Python tests | 77 passed; 94% line coverage |
| oMLX Python tests | 75 passed; 30% line coverage |
| Shell regression scripts | All 15 passed; one absent-drive assertion skipped because a real NOMAD drive was mounted |
| Catalog URLs | All 117 passed for merged PR #89; this branch does not change the catalog |
| Browser checks | Actual components exercised with fixture responses; offline API reference rendered with external requests blocked |

Python and shell sources are unchanged from the earlier same-session checks. Their results were reused after verifying the diff; the integrated admin gate was rerun after the final changes.

Admin coverage includes all configured application files, including frontend files that are not exercised by Japa:

| Metric | Final result | November 24 baseline |
| --- | --- | --- |
| Lines/statements | 36.42% (27,773/76,239) | 32.30% |
| Branches | 76.12% (3,422/4,495) | 74.49% |
| Functions | 40.45% (672/1,661) | 30.05% |

This is measured coverage, not a claim that every path is tested.

## Retained regressions

Tests reproduce failed probes, precedence and proxy handling, failed UI saves, retrieval judge failures, map cancellation and publication, concurrent map deletion and startup reconciliation, and overlapping map/library update IDs. These failed against the corresponding earlier implementations and passed with their fixes.

Knowledge-base tests reproduce a partially failed replacement, an expired worker completing after its successor, a late terminal failure listener, an active pre-upgrade continuation and a concurrent upload with a selected collection. Replacement passages have immutable run IDs. A durable SQL publication pointer determines which generation Qdrant searches before selecting its top results. Existing legacy passages remain visible until a replacement publishes successfully. The new migration is exercised in temporary databases.

The real-Qdrant check starts its own loopback server and removes its data directory. To rerun it, use the repo's Node version and an absolute path to a Qdrant 1.16 binary:

```sh
cd admin
NOMAD_QDRANT_TEST_BINARY=/absolute/path/to/qdrant node --import ts-node-maintained/register/esm tests/integration/qdrant_generations.mjs
```

The native extraction case can be included in the ordinary test run with `NOMAD_TEST_PMTILES=/absolute/path/to/pmtiles`. The binary used here was the pinned PMTiles 1.30.2 Darwin ARM64 release. It extracted a real 21-tile fixture.

Browser checks covered collapsed collection groups, filtering, typed RESET confirmation, cancelling a re-embed request, country selection and download estimates, statistics polling, refreshable escaped logs, saved connectivity failures and the environment override. Country download controls remained reachable at a 390 px viewport. The local API reference made no external requests or browser errors during the check. These checks do not replace installed-device acceptance.

## Gates that still fail

- Frontend TypeScript: 12 existing diagnostics, tracked in #87. No newly introduced diagnostic remained.
- Whole-tree ESLint: 2,983 errors and 5 warnings, tracked in #66. A diff-line check found no diagnostics on newly added lines. The full lint gate is still failed.
- Dependency audit: 38 advisories (6 high, 31 moderate, 1 low), unchanged from the baseline and tracked in #63. The API reference adds 192 development packages, no production packages, and changes no existing locked package version.

Installed Mac acceptance remains #56, including the full native benchmark run. The full corpus/generation evaluation harness remains #90; upstream Creator Packs access remains #91. This report does not certify those deferred features or the installed appliance.
