# Atlas Invoice Live Before/After: demo setup and verification (2026-11-28)

Status: **verified in the real Atlas checkout** for one finding (`header-divider` border) with published `rtl-analyzer@0.6.3`. Accept/Validate/Apply/Rollback were exercised only in disposable copies. This note records what was observed; it is not an approval record.

## Atlas Invoice changes (uncommitted, in the `implementation` submodule)

| File | Change | Approval |
| --- | --- | --- |
| `rtl-preview.config.json` (new, untracked) | Preview config: `dataAdapter: "atlas"`, `readySelector: ".brand"`, `startupScript: "dev"`, routes `/?demo=unmigrated-rtl&lang=en` and `…&lang=ar`, mappings for `.brand` and `.header-divider` in `libs/design-system/src/styles.css` | Approved 2026-11-27 |
| `rtl-scanner.config.json` | Adds one `cssProposals` entry: `libs/design-system/src/styles.css`, context `stylesheet/.header-divider`, property `border-left`, value `1px solid #e7eaf1`, kind `inline-edge`, `sourceDigest` `b9982bdef6c9a8dfc36ca67a0b1fcf7df0c4155da723fed1ef916d3e6e78bc22` | Approved 2026-11-28 (this scope only) |

No application or library source was modified. `libs/design-system/src/styles.css` still has SHA-256 `b9982bdef6c9a8dfc36ca67a0b1fcf7df0c4155da723fed1ef916d3e6e78bc22`, which is the `sourceDigest` above. The proposal is bound to that exact file content: any edit to `styles.css` invalidates it (`CSS_INTENT_STALE_SOURCE`).

The `dataAdapter: "atlas"` choice is required by the 0.6.3 runtime, not just preferred. The runtime rewrites `libs/shared/src/index.ts` (preview only) and throws `PREVIEW_STORAGE_BINDING_UNAVAILABLE` unless that file contains `const storageKey = "atlas-invoices-v1";`. Atlas has this on line 124.

## Reproduce

Run from the Atlas checkout root (`implementation/`), with ports 4200, 4202, 4318 and 4320 free:

```bash
cd /path/to/rtl-analyzer-0.3.0-prep/implementation
NX_DAEMON=false npx -y rtl-analyzer@0.6.3 --approve-project-scripts
```

- `NX_DAEMON=false` matters for disposable copies. In one copy with a symlinked `node_modules`, the Nx daemon start failed with "dev server exited (exit code 1)". The real checkout started without it, so treat it as a precaution.
- `--approve-project-scripts` allows the configured `npm run dev` to start. Without it, the preview asks for consent.
- The CLI prints the dashboard URL (`http://127.0.0.1:4320/rtl-report-dashboard.html`) and waits. Stop with Ctrl-C (SIGINT). Owned runtimes stop with it.

### Startup sequence and readiness

1. Scan completes; the terminal prints `RTL scan: complete; files=21; findings=44`.
2. The CLI starts `npm run dev -- --host 127.0.0.1 --port 4200 --strictPort` (original).
3. `Preview companion ready on port 4318.`
4. `Live preview ready: http://127.0.0.1:4320/rtl-report-dashboard.html`.

Wait for step 4 before opening the finding. In the dashboard, the preview badges read `Preview ready` only after the candidate runtime (port 4202) is up, which happens when the finding is selected.

### Open the verified finding

1. In the dashboard, choose **Review one by one**, then **Start manual review**.
2. In the file list, open `libs/design-system/src/styles.css` (7 physical findings).
3. Select **Review physical border** at line 147 (`.header-divider { border-left: … }`).
4. The After panel shows `border-inline-start: 1px solid #e7eaf1;` with `Supported candidate`. Both Before and After preview panes read `Preview ready`, one verified target each.

Do not expand the split view or switch direction until both panes report ready. Earlier attempts produced a transient `PREVIEW_SESSION_IDENTITY_MISMATCH`.

### LTR and RTL comparison

- LTR: `…/?demo=unmigrated-rtl&lang=en` on 4200 and 4202. Both: `borderLeft 1px`, `borderRight 0px`.
- RTL: `…/?demo=unmigrated-rtl&lang=ar` on 4200 and 4202. Original: `borderLeft 1px`, `borderRight 0px`. Candidate: `borderLeft 0px`, `borderRight 1px`.
- The element is 1px wide, so its bounding box is the same in both directions (x=140 in RTL). The verifiable change is the computed border side.

## Visual highlights

Three separate behaviours:

1. **Highlighted source lines**: the dashboard's code pane highlights line 147. This is the static report, independent of the preview.
2. **Target outlines**: the orange outline (`outline: 3px solid #e26b00`, `rgba(255,163,40,.07)` fill) is drawn by RTL Analyzer's preview bridge (`contextual-preview-bridge.js`, `boxes()`). The bridge is served inside the original (4200) and candidate (4202) pages, with `role` and `dashboardOrigin` set by the analyzer. It draws only when the dashboard requests highlights. A direct page visit has the bridge script but zero `[data-rtl-context-overlay]` layers.
3. **Actual CSS border movement**: computed styles on the preview pages (listed above). Independent of the outline.

## Finding counts

- Default discovery (no `rtl-project.config.json`): 21 files; the CLI prints `findings=44` (actionable).
- With `rtl-project.config.json` (`scanRoots: ["apps","libs"]`): 23 files; still 44 actionable.
- The report array has 47 entries: 44 actionable plus 2 `INTENTIONAL_LTR` and 1 `INFORMATIONAL`. Do not compare the 47 with the 44.
- A reported total of 39 was not reproduced under any configuration tried here.

## Before/After availability

Not every finding has a suggested fix. Observed:

- `RTL.BIDI.ISOLATION`, `RTL.ICON.PROGRESSION`: "No verified suggested fix" in the static report.
- `RTL.CSS.PHYSICAL` margin and padding in `styles.css` without a proposal: "Manual review required" (for example `CSS_SPACING_CASCADE_SELECTOR_CONFLICT`).
- `RTL.CSS.PHYSICAL` border on `.header-divider` with the proposal above: supported candidate.

The remaining findings were not surveyed. Only the `header-divider` finding is verified end to end.

## Apply and rollback (disposable copies only)

Tested in a copy made from the real checkout (not the real checkout):

- Approve proposed change: sets the item to Accepted. It does not write files.
- Validate changes: `Validation passed` (the run's project validation reports typecheck, build and test as passed).
- Apply: `Changes applied`. Only the copy's `styles.css` changed, to `border-inline-start`. Digest became `de0d787655c1377741058e4883cdd46d7b450fb8182656d5273ca95eb5c588b0`. The real checkout was unchanged.
- Rollback: **not verified**. The companion reported `ROLLBACK_NOT_ELIGIBLE` both before and immediately after Apply. Per the companion code, rollback needs a review record with status `Approved` plus an evidence entry whose decision is `Approved` or `Ready for Review`, with a patch. The one-by-one Accept flow sets `Accepted`, not `Approved`. Scene 08 needs the Approved path (reviewer notes and evidence references) to be exercised and verified before recording rollback.

## Reset

```bash
# Stop the dashboard session (Ctrl-C in its terminal), then confirm the ports are free:
lsof -nP -iTCP:4200,4202,4318,4320 -sTCP:LISTEN
# Remove generated preview state in the Atlas checkout (not tracked):
rm -rf .rtl-preview .rtl-vite-cache
```

`.rtl-preview/` and `.rtl-vite-cache/` are created by each run. They are not ignored by Atlas's `.gitignore`. Add them to ignore rules only with approval.

## Tests run

- `npx vitest run --config tools/rtl-scanner/vitest.config.ts` (scanner suite): 40 files, 504 tests passed.
- Earlier, the two preview-specific files (`preview-orchestrator`, `standalone-cli`): 36 passed.

Not run: the full Atlas test and build suites; the scanner `typecheck` target; the browser e2e suites in the submodule.

## Scene readiness

- Scene 07 (live Before/After, LTR and RTL): ready for the `header-divider` finding, pending the Approved-path rules above only if rollback is shown.
- Scene 08 (Approve, Validate, Apply, Rollback): Approve, Validate and Apply are verified in a disposable copy. **Rollback is not yet verified end to end** and should not be recorded until the Approved path is run and checked.
