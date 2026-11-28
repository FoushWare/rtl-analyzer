# Milestone 5: stabilization and release readiness (2026-11-28)

Status: partially complete. Review recovery, the clean Atlas run, and test suites are verified. Candidate failure and retry paths, the independent fixture, and the release build are not verified. Nothing committed, published, or pushed. The real Atlas checkout was not started or applied.

## Stabilization changes

- `implementation/tools/rtl-scanner/src/review-session.ts`: a removed candidate workspace now fails with `CANDIDATE_WORKSPACE_MISSING` and an actionable message ("Start a new review, or use Retry preview"), not a raw `ENOENT`/`realpath`. Checked by `applyReviewPatch`, `reviewSessionComparison`, and `startCandidateRuntime`. Port-pool validation runs before the workspace check.
- `tools/rtl-scanner/src/preview-dependencies.ts`: a `node_modules` link to a missing folder is reported as missing dependencies. Installation is not attempted.
- `implementation/tools/rtl-scanner/src/dashboard-contextual-preview.ts`: a selector matching several rendered targets is labelled "Ambiguous: N rendered targets match this selector. Not verified as one target", not "verified".
- New tests: `review-workspace-recovery.test.ts` (5), `preview-dependencies-broken-link.test.ts` (3).

## Tests and typechecks

- Implementation scanner suite: 61 files, 604 tests passed. The first run had one failure, a test I broke by ordering the workspace check before port validation. Fixed in `startCandidateRuntime`, then rerun clean.
- Implementation typecheck (`tools/rtl-scanner`): no errors.
- Outer scanner suite: 47 files, 560 tests passed.
- Outer typecheck: no errors.

## Clean Atlas run (disposable copy, real checkout untouched)

- Preview ready: original on 4200, candidate on 4202, companion on 4318, dashboard on 4320.
- Before/After shown for the header divider. Accept → Validate ("Validation passed") → Apply → Rollback ran in the disposable copy only.
- `libs/design-system/src/styles.css` SHA-256: `b9982bde…` before Apply, `de0d787…` after Apply, `b9982bde…` after Rollback. The real checkout file is also `b9982bde…`.
- Audit trail: APPLY_PREPARED, APPLIED, ROLLED_BACK.
- Post-rollback computed styles (`.header-divider`, RTL `lang=ar`):
  - Original 4200: `borderLeft 1px`, `borderRight 0px`.
  - Candidate 4202: `borderLeft 0px`, `borderRight 1px`, `borderInlineStart 1px`.
- Dashboard stopped with SIGINT to its owning process (PID verified via `lsof`). Ports 4200, 4202, 4318, 4320 freed; no session processes remain.

## Not verified in M5

- Candidate startup failure, port conflict, process exit, and retry paths: no browser test and no unit test for the failure path. Still open.
- "Start new review" recovery for a restored review in the browser: covered by the unit tests only.
- Independent Vite or Next.js fixture: none found in the local environment. Not run.
- Package build: blocked. `packages/rtl-analyzer/build.mjs` refuses to build while the implementation submodule has tracked changes (11 files currently). Release sequence not run.
- Conditional vs supported labelling: not surfaced in the UI.
- Legacy `rtl-review-*` temp directories from earlier sessions still accumulate; the existing sweep does not remove unmarked ones.

## Limitations (user-facing)

- Guided setup is needed when a project has no `rtl-preview.config.json`, or when discovery cannot determine the route, ready selector, or port.
- Automatic candidates cover CSS physical border and spacing classes with a single class target. Ambiguous or multi-target matches need manual review.
- `dataAdapter: "none"` keeps dataset equivalence "unverified". `atlas` is a per-project adapter, not a generic claim.
- Apply and Rollback are project-bound; they refuse receipts from another project and legacy unbound receipts.
- Startup failures and retries must be checked in the app before relying on them.

## Release checklist (not executed)

1. Commit or set aside the 11 tracked implementation changes, with the user's approval.
2. Rerun both suites and both typechecks on the committed tree.
3. Run `packages/rtl-analyzer/build.mjs` and confirm it builds.
4. Run candidate failure and retry checks in the browser, and an independent Vite or Next.js fixture.
5. Obtain explicit approval before any publish step.
