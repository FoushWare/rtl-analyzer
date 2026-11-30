# Rollback ownership (Part A) and zero-config Milestone 3 (Part B), 2026-11-28

Status: Part A implemented and tested. Part B implemented and verified in a disposable Atlas copy without `rtl-preview.config.json` or `cssProposals`. The original application reaches ready; the candidate does not, because no finding maps to a supported candidate without a proposal. Stopped for review. Nothing committed, published or pushed. The real Atlas checkout was not started or applied.

## Part A: rollback receipt ownership

### Root cause
- Audit events and backups are per user (`~/.rtl-migration-analyzer/apply-audit-v1.json`, `apply-backups`). Events were keyed only by path and digests, so a receipt written by one project copy with identical paths and bytes could match another copy.
- Two rollback paths trusted more than they should:
  - Guided rollback (`rollbackAcceptedFiles`) matched an `APPLY_PREPARED` event without checking the project.
  - The single-receipt `rollback(receipt)` trusted the caller-supplied receipt (including `backupPath`) without any audit check. This is the path behind `POST /review/rollback`.

### Ownership model
- Every `APPLY_PREPARED`, `APPLIED` and `ROLLED_BACK` event now records `projectRoot`, the realpath of the project the service was constructed for.
- Eligibility (`rollbackEligibility`, `recoverRollbackReceipt`) considers only events for this project. Events for other projects are ignored.
- Legacy events without `projectRoot` are never trusted. If one is the latest history for the path, eligibility returns `LEGACY_RECEIPT_UNBOUND` instead of falling back to an older receipt.
- Rollback (both paths) requires a matching `APPLIED` event for this project with the same auditId, path, backup, original digest and applied digest. Otherwise it throws `ROLLBACK_RECEIPT_UNTRUSTED` and writes nothing.
- Digest checks (current source equals applied digest; backup equals original digest) are unchanged.
- Re-using a prepared operation requires the same project, otherwise `APPLY_OPERATION_MISMATCH`.

### Files changed (Part A)
- `implementation/tools/rtl-scanner/src/controlled-apply.ts`
- `implementation/tools/rtl-scanner/tests/rollback-ownership.test.ts` (new, 6 tests)

### Tests
- Ownership suite: 6 passed. It covers two copies with identical relative paths and bytes sharing one audit store and backup root: A's receipt is not eligible in B (`NO_APPLIED_RECEIPT`); single rollback and guided rollback of A's receipt are refused in B with B untouched; a later apply in B does not change A's history; a legacy unbound receipt is refused (`LEGACY_RECEIPT_UNBOUND`, `ROLLBACK_RECEIPT_UNTRUSTED`); a forged receipt pointing at another backup is refused and the source is not written.
- Earlier rollback suites (`controlled-apply`, `rollback-recovery`, `rollback-eligibility`): all pass.
- Implementation scanner suite: 592 passed (59 files). Typecheck clean.

## Part B: zero-config Milestone 3

### Generated configuration and approval flow
1. Discovery (M1) finds the application. Discovery now also reads the module entry from `index.html` (`<script type="module" src>`).
2. Guided answers (M2) supply the application, LTR route, RTL route and ready selector.
3. `planGuidedStart` (`guided-setup.ts`) builds a configuration in memory and checks it with the same `inspectPreviewProject` rules used for a hand-written `rtl-preview.config.json` (the function now accepts configuration text). It refuses, with reasons:
   - a package manager other than npm
   - a non-Vite application or Next.js
   - no `index.html` module entry
   - no development script, or a script inside the application folder (single-app root scripts are allowed)
   - LTR and RTL routes with different page paths
   - a path with characters the preview cannot use
   - no free port
   The generated configuration uses `dataAdapter: "none"`, no mappings, and the route id `page`.
4. The dashboard shows the plan: application, exact startup command (`npm run <script> -- --host 127.0.0.1 --port <port> --strictPort`), original address, page, ready selector and what gets written.
5. **Approval:** `POST /guided/start` runs only when the request carries the page origin, the session secret, `confirm: START_APPROVED`, and the digest of the exact plan shown. A changed plan returns 409 with the new plan. Nothing starts without approval. A second start while running returns 409.
6. The start uses the existing services. The companion receives the configuration through the `RTL_PREVIEW_CONFIG_JSON` environment variable (never written to the project). The companion's health reports `previewConfigDigest`; an existing companion is reused only if that digest matches, otherwise the start is refused with `PREVIEW_CONFIG_MISMATCH` and nothing is stopped.
7. The original application is started through a new companion endpoint, `POST /preview/application/start?application=<id>`, which does not need a finding. It uses the same readiness wait and lease model as the finding-driven start. Release and stop are unchanged.

### Port allocation
- The declared Vite port is used if it is free and not reserved. Otherwise the first free port in 4220–4299 is used.
- Reserved: 4318 (companion), 4320 (dashboard), 4202–4212 (candidate range).
- Ports are probed; an occupied port is never stopped. Another process on the port is reported, not killed.

### Files changed (Part B)
Implementation (uncommitted submodule changes):
- `tools/rtl-scanner/src/preview-configuration.ts`: `RTL_PREVIEW_CONFIG_JSON` replaces the file when set; validated by the same loader.
- `tools/rtl-scanner/src/preview-companion.ts`: health reports `previewConfigDigest`; new `POST /preview/application/start` (session-gated, configured applications only).

Outer overlay modules:
- `tools/rtl-scanner/src/guided-setup.ts`: `planGuidedStart`, `applicationId`, port allocation, reserved ports.
- `tools/rtl-scanner/src/preview-discovery.ts`: module entry from `index.html`.
- `tools/rtl-scanner/src/preview-orchestrator.ts`: `inspectPreviewProject(root, configText?)`.
- `tools/rtl-scanner/src/preview-services.ts`: generated-configuration start (no finding needed), companion environment, digest checks.
- `tools/rtl-scanner/src/dashboard-session.ts`: `GET` returns the plan; `POST /guided/start` approval gate; `begin()` uses the approved plan.
- `tools/rtl-scanner/src/dashboard-controls.ts`: plan display, approval button, follow-up to the real ready or failed state.
- `tools/rtl-scanner/src/standalone-cli.ts`: wires plan and run; one owned companion handle for the run, stopped at the end.

Tests (new): `guided-plan.test.ts` (10), `guided-start-session.test.ts` (8), `preview-generated-config.test.ts` (7).

### Test results
- Outer scanner suite: 554 passed (46 files). Typecheck clean.
- Implementation scanner suite: 592 passed (59 files). Typecheck clean.

Coverage against the Part D list:
- Single-app setup: `guided-plan` (fake and real on-disk project through the shared eligibility rules).
- Nx multi-app selection: `guided-plan`, and the browser run below.
- Missing routes or selectors, invalid input: `guided-plan`, `guided-setup`.
- User declining approval: `guided-start-session` (nothing runs; run not called).
- Port conflicts: `guided-plan` (occupied declared port moves to 4220; reserved ports skipped; no free port reported).
- Companion startup failure: `preview-generated-config` (exit before ready → `COMPANION_START_FAILED`).
- Candidate startup failure: **not unit-tested for M3**. The candidate is started by the companion during review, and there is no candidate for this project (see limitations).
- Session cleanup: `guided-start-session` (ready services stopped when the session ends), and the browser check below.
- Existing manual configuration: `preview-generated-config` (no digest or environment when no generated config), plus the unchanged `preview-configuration`, `preview-services` and `preview-startup-timeout` suites.
- Cross-project rollback isolation: `rollback-ownership`.

## Atlas browser verification (disposable copy, `atlas-clean`)
The copy has no `rtl-preview.config.json` and the committed `rtl-scanner.config.json` (no `cssProposals`). The real checkout is unchanged.

Steps and observations:
1. `NX_DAEMON=false` run of the built M3 scanner under a pseudo-terminal: scan complete (21 files, 44 findings).
2. Dashboard opened: "Live preview setup" dialog lists `invoicing` and `procurement` (both Vite, both with start commands and declared ports 4200 and 4201).
3. The user selected `invoicing` and entered LTR `/?demo=unmigrated-rtl&lang=en`, RTL `/?demo=unmigrated-rtl&lang=ar`, and selector `.brand`. Save: "Answers saved for this session. Nothing was written to your project."
4. The plan showed: `npm run dev -- --host 127.0.0.1 --port 4200 --strictPort`, origin `http://127.0.0.1:4200`, page `/`, selector `.brand`, and the runtime configuration write.
5. Approval: the "Approve and start preview" button was clicked (in this disposable copy). The companion reported ready on 4318 with a matching digest. The original dev server answered on 4200.
6. Original LTR page (`lang=en`): origin 4200, `dir=ltr`, `.brand` present, header divider `border-left` 1px.
7. Original RTL page (`lang=ar`): origin 4200, `dir=rtl`, `lang=ar-EG`, `.brand` present, computed `border-left` 1px and `border-right` 0.
8. Dashboard status bar changed from "Starting live preview…" to "Live preview ready" without reloading.
9. Cleanup: SIGINT on the dashboard stopped the owned services; ports 4200, 4202, 4318 and 4320 were freed in about 2 seconds.
10. Source: `libs/design-system/src/styles.css` SHA-256 `b9982bdef6c9a8dfc36ca67a0b1fcf7df0c4155da723fed1ef916d3e6e78bc22` before and after, in both the disposable copy and the real checkout.

Not done in the browser: the decline path (covered by unit tests), and the candidate preview (see limitations).

## Limitations
- **Candidate preview is not available for this finding.** Without a supported candidate (for example the `cssProposals` entry), the header-divider finding has no candidate, so the candidate runtime never starts. The original is ready; "Preview ready" for both panes is not achieved in this project without the proposal. M3 does not generate candidates (that is M4). This is the limitation you asked me to report.
- Findings are not mapped by the generated plan (`mappings: []`). Before/After and target highlighting need a verified mapping, which M3 does not infer.
- `.rtl-preview/` and `.rtl-vite-cache/` are still created in the project by the runtime and are not removed when the preview stops (existing behaviour). They are generated runtime state, not persistent configuration.
- Only npm projects are started. Other package managers are refused with a reason.
- Only projects whose dev script runs from the project root are supported. Scripts inside an application folder are refused.
- The approval is per dashboard session; a plan is re-checked on every start.
- The companion on port 4318 is shared: a companion running a different configuration blocks the start with `PREVIEW_CONFIG_MISMATCH` until the user stops it. RTL Analyzer does not stop it.
- Release build: `packages/rtl-analyzer/build.mjs` refuses to build while the submodule has tracked changes. The changes in this turn (companion, configuration loader, rollback ownership) are uncommitted in the submodule. Verification compiled the implementation working tree plus the overlay modules to a scratch directory. A publishable build needs these commits first. Not done, per instructions.
- The decline path and the candidate startup failure are not browser-verified.

## M4 readiness
Not started. M4 needs: CSS logical candidates for `border-*` (currently only margin and padding have built-in conversion), applied to the same plan flow, with the candidate runtime start and mappings. Until M4, this Atlas header-divider finding cannot produce a candidate without the existing `cssProposals` override.
