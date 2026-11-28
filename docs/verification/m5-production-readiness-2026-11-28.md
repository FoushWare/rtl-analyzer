# M5 production readiness: Coffee Break video gate (2026-11-28)

Status: Atlas end-to-end run executed in a disposable copy with a local working-tree dev build. Decision: **CONDITIONAL GO** for Scenes 07 and 08, with the conditions below. Nothing committed, published, pushed or released. The real Atlas checkout (`implementation/`) was not started or modified.

## Builds used

| Build | What it is | Result |
| --- | --- | --- |
| Published `rtl-analyzer@0.6.3` (npm, `npx rtl-analyzer`) | Registry tarball | Contains the Fix Studio UI and the dashboard (`dashboard-controls.js`), but **no `guided-setup.js`**. Guided Setup is not in the published package. |
| Local dev build (`scratchpad/pkg/dist`) | Compiled from the implementation working tree (pinned HEAD `d1ba8c3` plus 11 tracked changes) and the outer overlay modules; output under scratch | Contains Guided Setup, Fix Studio, Code Explorer, the review and apply workflow. Used for all browser checks here. Not reproducible from a pinned commit. |
| `packages/rtl-analyzer/dist` (repo `rtl:scan`) | Packaged output, built 11-26 13:28 | **Stale**: it lacks `guided-setup.js` and predates later changes. Do not use it for recording. |

`packages/rtl-analyzer/build.mjs` still refuses to build while the implementation has tracked changes, so there is no reproducible package build (see blockers).

## Phase 1: entry points and dashboard (browser)

Verified in the built-in browser against the local dev build, on a clean disposable copy of Atlas (`git archive` of the implementation HEAD, no `rtl-preview.config.json`, no `cssProposals`):

- Default flow (`standalone-cli.js` in a terminal): scan 21 files, 44 findings; dashboard served on 4320; the "RTL Migration Analyzer — Fix Studio" entry screen renders.
- Guided Setup opened because no preview config existed. Applications, LTR/RTL routes and ready selector were entered in the dialog. Startup was approved in the dialog.
- Startup: `npm run dev -- --host 127.0.0.1 --port 4200 --strictPort` (original), companion on 4318, candidate on 4202 when a finding was selected.
- Code Explorer: file tree, findings list, and code pane. `styles.css` line 147 is highlighted for the header-divider finding.
- Operations: one `.app`; `details.operations` collapsed by default; Durable Rescan inside it; no "Analysis Scope" text. The legacy "Findings: search and filters" block exists in the DOM outside Operations but is `display: none`, so it is not visible.
- Review one by one: works (Start manual review, file list, finding selection, Accept, Validate, Apply, Rollback).
- Before/After (code): BEFORE `border-left: 1px solid #e7eaf1;` → AFTER (Supported candidate) `border-inline-start: 1px solid #e7eaf1;`.
- Preview: "Preview ready", "Verified targets: 1 · All 1 targets" for the candidate.
- Not checked live in this run: the LTR candidate pane and the orange target outline. The M4 record covers them.

Old renderer: the stale renderer is retired (see `dashboard-presentation-regression-2026-11-28.md`). The outer `dashboard` format now refuses with a pointer to the packaged build.

## Phase 2: stale review recovery

- Implemented earlier (M5): `CANDIDATE_WORKSPACE_MISSING` with an actionable message, instead of raw `ENOENT`; `review-workspace-recovery.test.ts` (5 tests); dependency message for a broken `node_modules` link.
- Not verified in the browser in this run: a removed candidate workspace, "Start new review" recovery, and fresh-review start after a restore.
- Not verified: that valid review decisions are preserved on recovery.

## Phase 3: candidate failure handling

Code reviewed (`review-session.ts`, `startRuntime`): startup failure returns `status: 'failed'` with the captured stderr; `EADDRINUSE` moves to the next candidate port; an exhausted pool throws `CANDIDATE_PORT_POOL_EXHAUSTED`; the owned process is stopped on failure; `stopAllCandidateRuntimes` and `signalAllCandidateRuntimes` clean up owned processes only.

- Existing tests: port validation (`review-session.test.ts`), retry after a failed original runtime (`original-preview-runtime.test.ts`), dashboard retry after `startup_failed` (`dashboard-readiness.test.ts`).
- Missing: no automated test of candidate startup failure, port-conflict fallback, pool exhaustion, or owned-process cleanup. The start function spawns Vite directly with no injection point, so a test needs a small seam first. Not added here.
- Not verified in the browser: candidate startup failure, retry, and port conflict.
- Isolation verified: original 4200 and candidate 4202 serve different identities; the candidate workspace is separate from the copy.

## Phase 4: Atlas end-to-end (disposable copy, local dev build)

| Step | Result |
| --- | --- |
| 1–2 Start, scan | Done: 21 files, 44 findings |
| 3 Select invoicing app | Done (Guided Setup) |
| 4 Complete Guided Setup | Done: LTR `/?demo=unmigrated-rtl&lang=en`, RTL `…&lang=ar`, selector `.brand` entered in the dialog |
| 5 Approve startup | Done: original 4200 (HTTP 200), companion 4318 healthy |
| 6 Open Code Explorer | Done |
| 7 Select header-divider finding | Done: `libs/design-system/src/styles.css` line 147, "Review physical border" |
| 8 Generate automatic candidate | Done: automatic candidate, no manual config |
| 9 Before/After code | Done |
| 10 Original and candidate previews | Done: "Preview ready", candidate 4202 HTTP 200 |
| 11 LTR and RTL | RTL checked by computed style (original and candidate). LTR not re-checked live this run |
| 12 Target highlighting | "Verified targets: 1" shown; outline not re-checked this run |
| 13 Accept | Done: "Proposed change approved", 1 accepted, no file written |
| 14 Validate | Done: "Validation passed" (1 change validated) |
| 15 Apply in the disposable copy | Done: digest `b9982bd…` → `de0d787…`. Real checkout unchanged at `b9982bd…` |
| 16 Roll back and verify digest | Done: digest restored to `b9982bd…`. Original RTL computed style `borderLeft 1px / borderRight 0` (baseline) |

Rollback note: the rollback first appeared not to run. The cause is the dashboard's native `window.confirm` ("Rollback this applied review?"), which the automation pane did not accept. The rollback was confirmed in-page for this step only, in the disposable copy. A person clicking the real dialog is not affected.

Cleanup: the dashboard was stopped with SIGINT; ports 4200, 4202, 4318 and 4320 freed; no owned process left.

Atlas source integrity: `libs/design-system/src/styles.css` in the real checkout is `b9982bdef6c9a8dfc36ca67a0b1fcf7df0c4155da723fed1ef916d3e6e78bc22` before and after this run.

## Phase 5: independent Vite or Next.js fixture

Not run. No independent fixture was located in this environment, and none was created.

## Phase 6: release and video readiness

### Product verification

- Tests (from the dashboard regression step, unchanged here): implementation 62 files / 609 passed; outer 46 files / 556 passed; typechecks clean. No test was added or run for the Phase 2 and 3 gaps in this step.
- Browser E2E: Phase 4 above, one finding, one disposable copy.
- Published `0.6.3` lacks Guided Setup (see Builds used).

### Remaining blockers and limitations

1. Published `rtl-analyzer@0.6.3` does not include Guided Setup, so `npx rtl-analyzer` cannot demonstrate the zero-config flow. Record with the local dev build, or publish a new version (needs approval).
2. The release build is blocked by 11 tracked implementation changes. No reproducible package build exists.
3. Candidate startup failure, port conflict, retry and owned-process cleanup have no automated tests and no browser verification.
4. Stale-review recovery (`CANDIDATE_WORKSPACE_MISSING`) is unit-tested only; not verified in the browser.
5. The dashboard polls the companion endpoints repeatedly while the companion is down (hundreds of `ERR_CONNECTION_REFUSED` and `409` responses in one session). Noisy, not a functional failure.
6. The "Source context blocked: Failed to fetch" message appears before the companion starts. Expected, but it reads like an error.
7. Temporary `rtl-review-*` directories accumulate (613 in `$TMPDIR` during this run). Disk and clutter risk.
8. Only one finding is verified end to end (header-divider border). Other findings have no verified Before/After.
9. Rollback needs a confirmation dialog. Expected for a person; automation must accept it.

### Video production readiness

- Scene 06 (current preview): retainable from the M4/M5 evidence (header-divider, LTR and RTL). Re-record with the local dev build because the published package has no Guided Setup.
- Scene 07 (real Before/After): **can be recorded** for the header-divider finding in `libs/design-system/src/styles.css`, using the Atlas copy with the committed config. Show Before and After code, Preview ready, Verified targets 1.
- Scene 08 (Validate, Apply, Rollback): **can be recorded** in the disposable copy. Show Accept → Validate passed → Apply → Rollback. Accept the native confirmation. Show the digest before and after if the audience needs it.
- Exact application and finding: `invoicing` (apps/invoicing), finding "Review physical border", `libs/design-system/src/styles.css` line 147 (`.header-divider`).
- Build to record: local dev build from the implementation working tree (commit `d1ba8c3`, 11 tracked changes), built with `scratchpad/dev-build.mjs` (or equivalent). Record the build's `DEV-BUILD.json` alongside the footage.
- Reproduce:

```bash
# 1. Disposable copy of the committed Atlas state (never the real checkout)
git -C implementation archive HEAD | tar -x -C <scratch>/atlas-e2e
ln -s <repo>/implementation/node_modules <scratch>/atlas-e2e/node_modules
# 2. Start the dashboard from the copy (interactive terminal, not piped)
cd <scratch>/atlas-e2e && NX_DAEMON=false node <scratch>/pkg/dist/standalone-cli.js
# 3. In the dashboard: Guided Setup → invoicing → routes and .brand → Approve startup
# 4. Review one by one → libs/design-system/src/styles.css → Review physical border
```

- Required captures: Fix Studio entry; Guided Setup with the approved plan; Code Explorer with line 147 highlighted; Before/After (code); Preview ready with Verified targets 1; Accepted; Validation passed; Applied (digest changed); Rolled back (digest restored).

## Decision

**CONDITIONAL GO** for Scenes 07 and 08.

Conditions:
1. Record with the local dev build from the working tree, not `npx rtl-analyzer@0.6.3`, which has no Guided Setup. State the build in the captions.
2. Use only the disposable copy of the committed Atlas state. Never record in the real checkout.
3. Do not claim candidate startup-failure, port-conflict or stale-review recovery in the video.
4. Re-check the LTR pane and the target outline during recording. They were not re-verified in this run.

NO-GO would apply if the conditions cannot be met, for example if the local dev build cannot be reproduced for the recording.

## Not done

- Phase 2 and 3 browser and automated tests for the failure paths.
- Phase 5 independent fixture.
- Release build and package publication (blocked; needs approval).
