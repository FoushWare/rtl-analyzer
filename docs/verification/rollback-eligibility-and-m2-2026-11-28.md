# Rollback eligibility fix (Part A) and zero-config Milestone 2 (Part B), 2026-11-28

Status: Part A fixed and verified in automated tests and in a disposable Atlas copy. Part B (M2) implemented, verified in unit and endpoint tests and in the browser against an Atlas copy without `rtl-preview.config.json`. Stopped for review after M2. Nothing committed, published or pushed. The real Atlas checkout was not applied or rolled back.

## Part A: rollback eligibility

### Root cause (verified in source)

Two rollback models coexist in the pinned implementation:

1. **Guided workflow** (`review-workflow.ts`, the Fix Studio "Prepare → Validate → Apply" flow). Accept sets the workflow entry to `Accepted`. Apply calls `applyAcceptedFiles`, which writes `APPLIED` audit events. Rollback is `POST /review/workflows/:id/rollback` with `ROLLBACK_CONFIRMED`, which does not check approval status.
2. **Legacy per-finding controlled apply** (`preview-companion.ts`, `/review/rollback/eligibility`). It required the review record to be `Approved` and an evidence snapshot with decision `Approved` or `Ready for Review`. The guided Accept never creates that record, so the legacy eligibility always answered `ROLLBACK_NOT_ELIGIBLE`.

The mismatch you reported is real, but it is in model 2's gate, not in the guided path. The rollback safety does not need approval status. It needs a verified receipt.

### Fix

- `controlled-apply.ts`: new `ControlledApplyService.rollbackEligibility(path)`. It reads the latest `APPLIED` or `ROLLED_BACK` audit event for the path. It is eligible only when the latest event is an `APPLIED` receipt that `recoverRollbackReceipt` verifies (current file digest equals the applied digest, and backup digest equals the original digest). Results: `NO_APPLIED_RECEIPT`, `ALREADY_ROLLED_BACK`, `RECEIPT_NOT_VERIFIED`, or eligible with the receipt. A path outside the reviewed boundary throws.
- `preview-companion.ts`: `/review/rollback/eligibility` uses it. The response shape is unchanged (`eligible`, `receipt`, `reason`), plus a `detail` on refusal.
- Apply is unchanged: it still requires an `Approved` record and validated evidence. `POST /review/rollback` still re-verifies the receipt before reversing.

### Regression tests

`implementation/tools/rtl-scanner/tests/rollback-eligibility.test.ts` (6 tests, written first and failing as expected):
- eligible after Apply, without requiring the record to remain `Approved`
- not eligible when nothing was applied (rejected or never applied)
- not eligible after rollback, and the source is restored byte for byte
- not eligible when the source changed after Apply (stale)
- not eligible when the backup digest no longer matches (tampered backup)
- a path outside the reviewed boundary is rejected, not reported as eligible

`policy.test.ts`: re-pinned the live Atlas `policyDigest` and recorded the approved `header-divider` `cssProposal` in the expected findings. The previous pin predated that approved change.

Implementation scanner suite: 586 passed (58 files), including the new tests. Typecheck: clean.

### Disposable Atlas Apply and Rollback (`/private/tmp/claude-501/scratch-repro/atlas6`)

Built the patched scanner from the implementation working tree plus the outer overlay modules, and ran it on a fresh copy of the current checkout. The Guided Fix Studio path was used.

| Step | Result | `styles.css` SHA-256 |
|---|---|---|
| Before | original | `b9982bdef6c9a8dfc36ca67a0b1fcf7df0c4155da723fed1ef916d3e6e78bc22` |
| Accept, Validate | "Validation passed" | unchanged |
| Apply | "Changes applied" (destination was the disposable copy) | `de0d787655c1377741058e4883cdd46d7b450fb8182656d5273ca95eb5c588b0` |
| Rollback (`POST /review/workflows/…/rollback`) | 200 OK; file restored | `b9982bdef6c9a8dfc36ca67a0b1fcf7df0c4155da723fed1ef916d3e6e78bc22` |

The real checkout stayed at `b9982bde…` throughout.

Notes:
- The browser tool auto-cancels native `window.confirm` prompts, which made the first rollback click appear to do nothing. For the verification click only, I set `window.confirm` to accept. This is a harness artifact, not a product change.
- The legacy eligibility endpoint is authenticated (`COMPANION_AUTH_REQUIRED` without the page session), so I could not call it from the shell. I did not bypass the auth. The eligible-true legacy case is covered by the unit tests, not in the browser.
- Known limitation: the audit store is per user (`~/.rtl-migration-analyzer/apply-audit-v1.json`), not per project. Eligibility is matched by path and digests, so a receipt from another copy with the same path and matching digests could be found. Rollback still re-verifies digests against the file and the backup. A repository binding in the audit event would close this; not changed in this task.

### Files changed (Part A)

- `implementation/tools/rtl-scanner/src/controlled-apply.ts`: `rollbackEligibility`, `RollbackEligibility` type.
- `implementation/tools/rtl-scanner/src/preview-companion.ts`: eligibility handler.
- `implementation/tools/rtl-scanner/tests/rollback-eligibility.test.ts` (new).
- `implementation/tools/rtl-scanner/tests/policy.test.ts`: re-pinned digest and approved proposal expectation.

## Part B: zero-config Milestone 2 (guided setup)

Behaviour:
- Shown only when a dashboard session starts for a project that cannot be previewed (`unsupported` state). It opens as a modal dialog.
- Lists every discovered application from the Milestone 1 `discoverProject` (no second discovery). Each entry shows framework, start command, declared port, and the blockers with plain explanations (for example Next.js, missing Vite config, missing dev script).
- Selection is required when more than one application is discovered. Applications with blockers cannot be selected.
- Asks for the LTR route, the RTL route and the ready selector. No value is inferred. Placeholders are generic (`/dashboard`, `#root main`), not Atlas values.
- Validation (`guided-setup.ts`): the application must be discovered and selectable; routes must be same-origin paths (no scheme, no `//`, no `..`, no whitespace, at most 200 characters); the selector must be a CSS selector using allowed characters only. Invalid answers are reported one per line.
- Saved answers are kept in memory for this session. Nothing is written to the project, and no project script starts. The message says live preview still needs a preview configuration.

Endpoints (`dashboard-session.ts`):
- `GET /guided/setup`: same-origin only (cross-site refused). Returns the view, saved answers, and `writesConfig: false`, `startsScripts: false`.
- `POST /guided/setup`: requires the page origin and the per-run session secret. Body capped at 8 KB. Returns 200 with saved answers, or 422 with errors.
- Not served when a session has no guided option (404).

Files:
- `tools/rtl-scanner/src/guided-setup.ts` (new): view model and validation.
- `tools/rtl-scanner/src/dashboard-session.ts`: endpoints, in-memory answers.
- `tools/rtl-scanner/src/dashboard-controls.ts`: the dialog and its script (text set with `textContent`).
- `tools/rtl-scanner/src/standalone-cli.ts`: passes the root and discovery to the session.
- `packages/rtl-analyzer/build.mjs`: added `preview-discovery.ts` and `guided-setup.ts` to the overlay list, so the package build includes them.
- Tests: `tools/rtl-scanner/tests/guided-setup.test.ts` (11 tests), `tools/rtl-scanner/tests/guided-setup-session.test.ts` (5 tests).

Results:
- Outer scanner suite: 529 passed (43 files). Typecheck: clean.
- Browser (no-config Atlas copy, Nx workspace with `invoicing` and `procurement`): the dialog listed both applications with framework, start command and port. Save with nothing entered returned all four explanations. With invoicing selected and LTR `/?demo=unmigrated-rtl&lang=en`, RTL `/?demo=unmigrated-rtl&lang=ar`, and selector `.brand` (entered by the user), Save reported "Saved for this session. Nothing was written to your project." `rtl-preview.config.json` was not created in that copy.
- Real checkout (has the approved `rtl-preview.config.json`): the setup does not appear, because the state is `ready`. That is the intended behaviour.

## Limitations

- M2 does not start a preview. Saved answers are used only in M3 (generated config, with approval). Until then, live preview still needs `rtl-preview.config.json`.
- Browser verification used the dialog with native `window.confirm` not involved. The dialog is rendered in the top layer, so the dashboard header cannot cover it.
- The implementation changes (rollback fix, policy pin) are uncommitted in the `implementation` submodule. `packages/rtl-analyzer/build.mjs` refuses to build while the submodule has tracked changes, so a publishable build needs those commits first. Not done, per instructions.
- The package build was not run for the same reason. Verification compiled the implementation working tree plus the overlay modules into a scratch directory instead.

## M3 readiness

Not started. Ready in principle: the view model, the validated answers, and the session that holds them exist. M3 still needs: a generated in-memory preview configuration built from those answers, an approval step before any write, per-application port planning, and the companion's fixed `applicationOrigin` (4200) made per-application.
