# M5 completion: companion connection, setup UX, stabilization, release gate (2026-11-28)

Status: partially complete. The companion connection fix, candidate failure tests, dependency message, guided setup layout, and a second full Atlas browser run are verified. Startup progress stages, route/selector detection, the stale-review browser check, legacy temp cleanup and the npm release are **not** done. Nothing committed, published, tagged or pushed. The real Atlas checkout was not started or modified. Issue: https://github.com/FoushWare/rtl-analyzer/issues/48

## Root causes

1. **Repeated `409` on `/preview/companion-session`.** The page guard (`tools/rtl-scanner/src/dashboard-session.ts`) requested a new session token for every companion-origin fetch while it held none. A 409 (companion not ready) returned no token, and the next fetch asked again. With the companion down, one dashboard refresh produced dozens of token requests. This was a retry-loop problem, not expected startup behaviour.
2. **`ERR_CONNECTION_REFUSED` while the companion was down.** Expected: the companion is not running. The dashboard heartbeat (every 10 s, one in flight at a time) is the only steady-state companion request; measured 3 requests per 30 s. The initial burst of review-panel requests is a render-time cost, not a loop.
3. **Raw `ENOENT realpath` for a project without `node_modules`.** A candidate linked to the project's `node_modules`. When that folder did not exist, the link dangled and `startRuntime` failed with a raw filesystem error.
4. **Hundreds of `rtl-review-*` directories.** All 611 are **legacy**: none carries the owner marker that current code writes (`.rtl-review-owner.json`). The sweep removes marked workspaces only after their owner exits, and keeps unmarked ones by design. Current code creates marked workspaces and removes them on dispose; this run added none (count stayed at 611). The accumulation came from earlier versions, not from the current lifecycle.
5. **Regression I introduced and fixed in this milestone.** My first cooldown version made requests that arrived during the cooldown go out without a token, producing `COMPANION_AUTH_REQUIRED` in the source-context panel. Caught in the browser run and fixed (see below).

## Changes

### Phase 2: companion connection
- `tools/rtl-scanner/src/dashboard-session.ts` (page guard): one token request at a time (single-flight). After a failed request, requests wait for one shared attempt after a cooldown (500 ms, doubling to 8 s, reset on success). They are not sent without a token and do not multiply.
- No change to the heartbeat (bounded at 10 s). Not changed: this would touch the pinned `implementation/.../dashboard-client.ts`.

### Phase 3B: candidate runtime
- `implementation/tools/rtl-scanner/src/review-session.ts`: `startRuntime` checks that the project's `node_modules` is a directory before creating the link. A missing folder raises `CANDIDATE_DEPENDENCIES_MISSING: node_modules is not installed in this project. Install the project dependencies (for example npm install), then start a new review or Retry preview.` Nothing is installed automatically.

### Phase 1: Live Preview Setup layout (`tools/rtl-scanner/src/dashboard-controls.ts`)
- Application selection: cards (name, relative path, framework, start command, declared port, Supported/Unsupported badge) with native radios, so arrow-key navigation and focus work. Nothing is pre-selected when more than one application is supported.
- Three numbered steps: 1 Select application, 2 Configure preview, 3 Review and start.
- Step 2 helper text states that routes and selectors are not inferred and stay unverified until the preview starts. No placeholder is presented as a value.
- Inline validation: missing application or route/selector values show a field error; focus moves to the first problem; the save button shows a saving state.
- Step 3 facts: application, exact startup command, allocated port, original address, LTR and RTL routes, ready selector, temporary configuration (generated for this run; no `rtl-preview.config.json` written), project scripts ("run only after you approve"), and the files written.
- The project-root application shows "Project root" instead of ".".
- Not done: smart route/selector detection (C), and the startup stage list (E). The overlay still shows the single "Starting live preview…" status.

## Tests

| Suite | Result |
| --- | --- |
| Implementation scanner (`implementation/tools/rtl-scanner`) | 63 files, **615 tests passed** (was 62 / 609) |
| Outer scanner (`tools/rtl-scanner`) | 47 files, **558 tests passed** (was 46 / 556) |
| Outer typecheck | clean |
| Implementation typecheck | clean |

New tests:
- `tools/rtl-scanner/tests/companion-token-backoff.test.ts` (2): 50 companion requests during an outage produce **one** token request (the old guard produced 50; verified by temporarily restoring it). A request made during the cooldown waits and carries the token once the companion is ready.
- `implementation/tools/rtl-scanner/tests/candidate-runtime-failures.test.ts` (6): missing dependencies (no spawn), startup failure with the process's own error, retry starts a fresh process, occupied port falls back to the next port and reports the second failure, port pool exhaustion throws a named error after trying each port once, and an exited process is never signalled. The spawner and signaller are mocked, so no real process starts and no unrelated process can be signalled.
- Readiness timeout and real process ownership under SIGKILL: **not covered** (needs a timeout seam; not added).

## Browser verification

Local dev build from the working tree (`scratchpad/pkg/dist`, built from implementation HEAD `d1ba8c3` plus 11 tracked changes and the overlay). Published `rtl-analyzer@0.6.3` was checked earlier: it has no `guided-setup.js`.

**Atlas Invoice, fresh disposable copy (`git archive HEAD`, no `rtl-preview.config.json`, no `cssProposals`):**
1. Dashboard opens on the Fix Studio entry screen; Guided Setup opens because no preview config exists.
2. Application cards: `invoicing` and `procurement` are distinct; nothing pre-selected.
3. Empty save: application and all three fields show inline errors; focus moves to the first problem.
4. Select `invoicing`; enter LTR `/?demo=unmigrated-rtl&lang=en`, RTL `…&lang=ar`, selector `.brand`; save ("Nothing was written to your project").
5. Step 3 shows the exact command `npm run dev -- --host 127.0.0.1 --port 4200 --strictPort`, port 4200, routes, selector, the temporary-configuration note, and "project scripts run only after you approve".
6. Approve: original 4200 HTTP 200; companion 4318 healthy (`activeOriginalLeases: 1`).
7. Review One by One → `libs/design-system/src/styles.css` → "Review physical border" (line 147 highlighted).
8. Component review: Original "Verified targets: 1"; After "Preview ready · Pending approval · Verified targets: 1", with both screenshots in the panes. No auth error.
9. Accept ("Proposed change approved", no file written) → Validate "Validation passed" (1 change validated).
10. Apply to the disposable copy only (confirmation named the copy path and one file). Digest `b9982bd…` → `de0d787…`. Real checkout `b9982bd…` throughout.
11. Rollback from the applied review. The dashboard's rollback uses a native `window.confirm`, which the automation pane does not accept; it was confirmed in the page for this step only. Digest restored: `b9982bd…` (matches the real checkout).
12. Stop with SIGINT: ports 4200, 4202, 4318, 4320 freed; no owned process left. Temporary `rtl-review-*` count unchanged at 611 (this run added none).

Not re-verified in this run: LTR pane screenshots and the orange target outline (both verified in the M4 run; RTL computed styles were verified in the earlier run, `borderLeft 1px / borderRight 0` on the restored original).

**Clean Vite fixture (`scratchpad/fixture-vite`, outside Atlas):** discovery reports framework `vite`, declared port 5173, and lists the missing LTR/RTL routes and ready selector. Guided Setup opens with the application card, and it is not auto-approved. The card shows the start command as `vite` (the package script body); it should read `npm run dev`. Not fixed here.

**Next.js fixture (`scratchpad/fixture-next`):** discovery reports `next` and "the framework is not supported for live preview". Static scan works. No live-preview claim is made.

Static scan on both fixtures: `scan` completes and writes `rtl-report.json` and `rtl-report.md`.

## Remaining blockers and gaps

1. **Release build blocked.** `packages/rtl-analyzer/build.mjs` refuses while the implementation submodule has tracked changes (11 tracked, plus untracked files, including `review-session.ts` changed in this milestone). Committing those changes needs explicit approval (AGENTS.md: no commits without approval).
2. **npm not authenticated.** `npm whoami` returns `E401 Unauthorized`. Publishing is blocked until someone logs in on this machine. I did not attempt to publish or bypass it.
3. **Version decision (recommendation):** `0.7.0`. The Guided Setup and card layout are new user-facing features on the 0.6 line; pre-1.0 minor bump. Not applied; no version has been bumped.
4. **Startup progress stages (Phase 1E)** not implemented.
5. **Smart route/selector detection (Phase 1C)** not implemented. Routes and selectors remain entered by the user and are labelled unverified.
6. **Stale review browser recovery (Phase 3A)** not browser-tested. `CANDIDATE_WORKSPACE_MISSING` remains unit-tested only.
7. **Legacy temp directories.** 611 unmarked `rtl-review-*` directories remain. They are never removed automatically by design. Cleanup needs an explicit list and approval (for example a dry-run listing by age and size, then deletion of the approved set). Not done.
8. **Heartbeat** still retries every 10 s while the companion is down (bounded; no backoff).
9. **Independent fixtures:** Vite discovery and guided setup verified; no live Vite preview run; Next.js verified as unsupported (discovery only).
10. **Native `window.confirm` for rollback.** Real users see the dialog; automated browsers must accept it.
11. **Start command display** for the Vite fixture shows `vite` instead of `npm run dev`.
12. **Project memory** (`docs/project-memory/`) not updated for this milestone.

## Recording gate (Scenes 07 and 08)

- **Conditional GO** remains for recording **with the local dev build** (the same build as this run), using the disposable Atlas copy and the header-divider finding. The browser run above covers Guided Setup, Before/After, Validate, Apply and Rollback.
- **NO-GO for the public `npx rtl-analyzer` route** until a new version with Guided Setup is published. Published `0.6.3` has no Guided Setup.
