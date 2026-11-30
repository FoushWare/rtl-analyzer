# Multi-application live preview: assessment and milestone plan (2026-11-28)

Status: assessment only. No multi-application code was written. Recommendation: **not release-ready; ship in a separate version (proposed 0.8.0)**. The current stabilization release (0.7.0 candidate) stays on the verified single-application workflow.

## Current single-application assumptions (evidence)

| Area | File | What assumes one application |
| --- | --- | --- |
| Session state | `tools/rtl-scanner/src/dashboard-session.ts` | One `state`, one `plan`, one `begin()`/`run` cycle, one lease and one stop path (`private state`, plan kept for Retry). |
| Guided answers | `tools/rtl-scanner/src/guided-setup.ts` (`GuidedAnswers`) | One `application`, one `ltrRoute`, one `rtlRoute`, one `readySelector`. |
| Guided plan | `tools/rtl-scanner/src/guided-setup.ts` (`GuidedPlan`) | One `application`, `port`, `origin`, `configText`, `configDigest`, `path`. |
| Approval | `dashboard-controls.ts` (`showPlan`, `/guided/start`) | Approval is bound to one plan digest (`START_APPROVED` with `plan.configDigest`). |
| Dashboard UI | `tools/rtl-scanner/src/dashboard-controls.ts` | One status bar, one plan panel, one approve button, one Retry, one Stop. |
| Companion health | `preview-companion` `/health` | Reports one `application` and one `applicationOrigin` (observed: `"application":"invoicing","applications":["invoicing"]`). |
| Original runtime | `implementation/.../original-preview-runtime.ts` | One port from the configured origin per run; one lease set. |

## Existing groundwork (usable)

- **Configuration schema is multi-application:** `implementation/tools/rtl-scanner/src/preview-configuration.ts` defines `applications: Record<string, ConfiguredApplication>`.
- **Candidate runtimes are keyed per application:** `implementation/tools/rtl-scanner/src/review-session.ts` (`runtimeKey(session, application)`, `runtimePorts` per application, port pool `CANDIDATE_PORTS`).
- **Findings are attributed to applications:** the dashboard shows per-application counts and states that they "are not additive and may overlap". Shared-library findings already appear under more than one application.
- **Owned-process manifest exists:** `owned-processes.ts` records owned processes (not yet tested for N concurrent runtimes).

## Risks

1. **Regression of the single-application flow.** The session state machine, approval digest, Retry, Cancel, End and lease release are covered by about 20 tests and were verified in the Atlas browser run. Changing them to per-application state touches all of these.
2. **Port collisions.** The original origin and companion port are fixed (`4200`, `4318`). Concurrent applications need allocation that avoids the companion, dashboard and candidate pools, with `--strictPort` per dev server.
3. **Candidate workspace sharing.** Each review copies the whole project into one candidate workspace. Sharing one candidate across applications is not verified safe; separate candidates per application cost more disk and processes and need the temp-directory policy from 0.7.0.
4. **Shared libraries.** A change in `libs/design-system/src/styles.css` changes the rendered output of every application that imports it. Apply and rollback would need an impact list per application before approval.
5. **Approval scope.** The user must approve the whole multi-application plan. A change to one application's routes must invalidate the approval for all of them (the digest must cover every entry).
6. **Partial failure semantics.** One application failing to start must not stop the others, and Retry must not restart successful applications. This is new behaviour; the single-application retry path does not cover it.

## Cost estimate

About 8 to 10 modules, roughly 40 to 60 new tests, a new UI state model, and a two-application browser acceptance. This is a multi-session change. It is too large to add to the stabilization release without reopening the verified single-application path.

## Milestone plan (0.8.0)

- **M-A Plan model:** `GuidedPlan[]` with per-application entries and one digest over the whole set. Single-application answers become a one-element array; existing `rtl-preview.config.json` files keep working unchanged.
- **M-B Session per application:** independent state (starting, ready, failed, stopped) per application; shared companion; port allocation from a reserved set with collision tests.
- **M-C UI:** multi-select application cards with checkboxes, Select All and Clear Selection for eligible applications, selected count, per-application LTR/RTL/selector fields, per-application plan and status, Retry per application, Stop per application and Stop all.
- **M-D Candidate isolation:** decide between one candidate per application and a shared candidate, and verify isolation before choosing shared.
- **M-E Cleanup and ownership:** owned-process manifest for N runtimes; cleanup test that stopping one application leaves the others running.
- **M-F Acceptance:** disposable Atlas copy with `invoicing` and `procurement`; both selected, configured, approved and started concurrently; partial failure, port conflict, per-application retry, stop one, stop all, full cleanup; single-application flow re-run.

## Release recommendation

- **0.7.0 (current stabilization):** single-application Guided Setup with the verified cards, companion token backoff, candidate dependency message, candidate failure tests. Keep the single-select UI.
- **0.8.0:** multi-application milestone above, with its own GitHub issue. Do not merge multi-select UI before M-B is verified.
