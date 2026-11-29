# Crosstalk parity implementation plan

Goal: close verified feature gaps against Crosstalk main `8dcb8ea2` and dev `11dc9dd1` while preserving the Mac distribution and prior product decisions.

Architecture: adapt upstream behavior to the existing fork services. Country downloads reuse the pinned ARM64 PMTiles tool and guarded map storage. API documentation describes actual fork routes and serves its browser bundle locally. Connectivity settings use the current validated settings path. Separate isolated worktrees own these changes; the lead integrates and gates the final tree.

Stack: AdonisJS, React/Inertia, BullMQ, VineJS, TypeScript, PMTiles; existing macOS native inference remains unchanged.

- [x] Fetch both upstream branches; compare patches rather than ancestry counts. Net change from the November 24 dev snapshot is only release notes and root version.
- [x] Repair the retired Hundred Rabbits URL separately (PR #89). Old URL returned 404; replacement and all 117 catalog URLs passed. Seven catalog tests, TypeScript and build passed.
- [x] Country maps: add CountriesService, extraction job, picker, validation, routes, worker integration and tests. Preserve cancelled work and existing map files. Verify actual PMTiles extraction on a tiny fixture.
- [x] API reference: add the documented route registry, generator, controller and offline browser bundle; register only actual fork endpoints. Retain schema, route and offline-asset tests.
- [x] Connectivity: adapt `SystemService.getInternetStatus`, `SettingsController.advanced`, `types/kv_store.ts`, `constants/kv_store.ts`, `setting_value.ts` and `settings/advanced.tsx`. Test fallback hosts, non-200 responses, override precedence, clearing, validation and failed saves before implementation.
- [x] Evaluate remaining concrete gaps from source: KB grouped view/rebuild (both approved), retrieval evaluation, update previews, service diagnostics and Creator Packs. The full evaluation harness is #90; upstream Creator Packs require an app key, tracked in #91.
- [x] Independently review patches and integrate. Verify callers, schema compatibility, request boundaries and cancellation.
- [x] Run complete regression and coverage gate, actual worker and rendered UI checks. Report existing lint/frontend failures separately and do not claim they pass.
- [x] Update parity ledger, retain evidence and record remaining work in issues. Publication and CI results are tracked in the weekly upstream issue #4.

User decisions retained: no admin password, native Mac inference, ARM64 offline translation, terminal stalled embeddings with stable IDs, and local experimental Mac Score v2.

## Review findings

- Retained red/green tests cover map deletion during publication and startup reconciliation during installs/deletes. Reconciliation now respects the extraction locks and only removes unchanged, missing snapshot rows.
- Update previews use the same scheduler decisions without changing stored history. A map and library item with the same ID have separate offers, cool-off clocks and visible labels.
- Recovery review found incomplete replacements becoming searchable and stale workers overwriting successor state. The candidate stages immutable generations, publishes through a durable SQL pointer, filters Qdrant before ranking and rejects stale worker completions. The integrated gate passed; see the verification report.
- UI checks exercised the actual components with fixture HTTP responses. The captured API reference rendered with all external traffic blocked. Country controls were reachable at a 390 px viewport. These are isolated checks; installed-device acceptance remains #56.
- Existing implementation issues #48, #55, #81 and #82 were reconciled with merged code and closed. Dependency #63, lint #66, coverage #68 and frontend types #87 remain open.

## Final review

The final admin gate passed 606 Japa cases, 92 standalone suites, four runner checks and five compiled worker checks. The retained actual-Qdrant test passed separately. Line coverage is 36.42%. Whole-tree lint and frontend types still fail on documented existing debt; no new diff-line lint finding or frontend diagnostic remains. Details and repeatable optional gates are in [the verification report](2026-11-28-deep-parity-verification.md).
