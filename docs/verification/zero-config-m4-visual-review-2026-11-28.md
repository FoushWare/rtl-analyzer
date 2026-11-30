# Milestone 4: automatic CSS candidates and zero-config visual review (2026-11-28)

Status: the header-divider Before/After works end to end in a clean disposable Atlas copy with no manual `rtl-preview.config.json`, no `cssProposals`, and no digests. Both previews reached ready, LTR and RTL computed styles match the expected side change, and the source digest is unchanged. Stopped for review. Nothing committed, published or pushed. The real Atlas checkout was not started or applied.

## Part A: automatic CSS candidates

**Investigation.** The directional transform (`css-directional.ts`, `directional-properties.ts`) already maps `border-left/right` to `border-inline-start/end`, and it is selected automatically. It was rejected for the Atlas header divider by two over-broad checks:
1. Any `direction` or non-horizontal `writing-mode` declared anywhere in the stylesheet blocked the candidate. Atlas declares `direction: ltr` on unrelated rules (`.brand`, `.chart-wrap`, `.amount`), so the header divider was rejected.
2. Any `*` selector in the stylesheet caused a cascade conflict, even when it only sets `box-sizing`.

**Change.** Both checks are scoped to what can affect the target:
- Direction or writing-mode is blocked only when it applies to the same rule, to a selector containing the target class, or to a root-level subject (`html`, `body`, `:root`, `#root`, `*`). A subject such as `html[dir="rtl"] .chart-labels span` cannot contain the target and does not block.
- A universal rule blocks only when it declares the same property family (for example `border-*`). A `box-sizing` reset does not block.
- Unchanged: stale-range rejection, intentional-physical markers (`rtl-physical:`), duplicate and conflicting declarations, explicit position for positioning properties, and the manual `cssProposals` override.

Result on the real stylesheet: `border-left: 1px solid #e7eaf1;` → `border-inline-start: 1px solid #e7eaf1;` is generated automatically (verified by calling the shipped transform on the real `styles.css`).

**Categories.** The existing UI shows "After (Supported candidate)" for every automatic patch. The directional patch carries a reading-edge review reason, which I did not surface as a separate "Conditional" label. This is a remaining limitation (see below).

## Part B: target mappings

- The generated plan derives mappings only from scan findings: a CSS `RTL.CSS.PHYSICAL` finding whose context is a plain class rule (`stylesheet/.name`). The class is both the source selector and the target selector. Non-class contexts, non-CSS findings and other rule types get no mapping.
- Duplicate source and selector pairs are merged.
- The runtime verifies the rendered target count: the header divider reports "Verified targets: 1 · All 1 targets".
- Not done: a guided UI to pick the target element when the mapping is ambiguous. Ambiguity is detected by the runtime count only, not by a pre-check.

## Part C: candidate runtime

Candidate preparation, isolated candidate workspace (`rtl-review-*`), candidate Vite start on 4202, readiness (identity check reports `role: candidate` and the isolated project root), and cleanup (workspace removed on stop) were observed in the browser.

Problems found and their status:
- A clean checkout without `node_modules` (in my disposable copy, a dangling link) made the candidate fail with a raw `ENOENT realpath` message. This was my environment, not the product. The message itself is unhelpful; a clearer error is a follow-up.
- A restored review from an earlier run kept a removed candidate and showed the same raw `ENOENT`. "Start new review" did not clear it. Using isolated state (`RTL_APPLY_BACKUP_ROOT`, `RTL_AUDIT_STORE_PATH`) avoided it. This is a robustness gap: stale candidate references should give a specific "candidate missing, start a new review" message. Not fixed in this milestone.

## Part D: Atlas Invoice browser verification (clean copy `atlas-clean`)

Setup: current M4 build (staged from the implementation working tree plus the outer overlay modules), committed `rtl-scanner.config.json` (no `cssProposals`), no `rtl-preview.config.json`, isolated state directories. Real checkout untouched.

Steps:
1. Scan: 21 files, 44 findings.
2. Live setup dialog: selected `invoicing`; LTR `/?demo=unmigrated-rtl&lang=en`, RTL `/?demo=unmigrated-rtl&lang=ar`, selector `.brand`.
3. Approved plan: `npm run dev -- --host 127.0.0.1 --port 4200 --strictPort`. Companion ready on 4318; original ready on 4200. Dashboard "Live preview ready".
4. Review one by one → `libs/design-system/src/styles.css` → "Review physical border" at line 147.
5. Before/After (code): `border-left: 1px solid #e7eaf1;` → **After (Supported candidate)** `border-inline-start: 1px solid #e7eaf1;`, "Preview ready · Pending approval".
6. Component review: Original "Verified targets: 1 · 1 · Target 1 · All 1 targets"; After "Preview ready · Verified targets: 1".
7. Candidate identity: `role: candidate`, isolated root under the temporary review directory, not the clean copy.

Computed styles (`.header-divider`):

| Page | Direction | `border-left` | `border-right` | `border-inline-start` | `border-inline-end` |
|---|---|---|---|---|---|
| Original LTR (4200) | ltr | 1px | 0 | — | — |
| Candidate LTR (4202) | ltr | 1px | 0 | 1px | 0 |
| Original RTL (4200) | rtl | 1px | 0 | — | — |
| Candidate RTL (4202) | rtl | **0** | **1px** | 1px | 0 |

The candidate's applied rule: `.header-divider { height: 20px; border-inline-start: 1px solid rgb(231, 234, 241); margin-left: 6px; }`. The original rule keeps `border-left`. In LTR the two are identical; in RTL the candidate's border moves to the right side.

Orange target highlight: the expanded split view (LTR and RTL) shows the same orange outline at the header-divider position in both the original and the candidate panes. The outline is drawn by RTL Analyzer's bridge (`contextual-preview-bridge.ts`, `#e26b00` outline). This is a visual check, not a DOM measurement, because the preview iframes are cross-origin.

Cleanup: stopping the dashboard freed ports 4200, 4202, 4318 and 4320; the candidate workspace of this run was removed. Older `rtl-review-*` directories from earlier sessions remain (legacy, unmarked, reported by the existing sweep).

Source integrity: `libs/design-system/src/styles.css` SHA-256 `b9982bdef6c9a8dfc36ca67a0b1fcf7df0c4155da723fed1ef916d3e6e78bc22` before and after, in the clean copy and in the real checkout. No Apply was executed.

## Tests

- Outer scanner suite: 557 passed (46 files). Typecheck clean.
- Implementation scanner suite: 599 passed (60 files). Typecheck clean.
- New in M4: `css-border-candidates.test.ts` (7: header-divider candidate with unrelated direction, border-right mapping, same-rule direction refused, root-level direction refused, intentional physical kept out, stale range refused, margin/padding unchanged); `guided-plan.test.ts` derived mapping tests (3).
- Existing suites covering the touched code (directional expansion, spacing, configured CSS proposal, preview generated config, guided start, rollback ownership) pass.

Not added in this milestone (requested in Part E, not done): unit tests for candidate startup success and failure at the companion level, for original/candidate isolation as a unit, and for LTR/RTL comparison as a unit. The browser run covers startup success, isolation (identity) and LTR/RTL, but not the failure paths.

## Limitations

- "Conditional" vs "supported" is not surfaced in the UI. The directional patch is labelled "Supported candidate" like every automatic patch, even though it carries a reading-edge review reason.
- The directional rules still assume horizontal-tb and LTR-authored intent. An ancestor element that sets `direction` in another rule cannot be excluded statically; the runtime direction check is the backstop, and it was not separately exercised for ancestors.
- Target mappings are derived by class name, not by DOM evidence. The runtime count guards against zero or multiple targets, but a class shared by different elements in one page is not disambiguated. No guided target selection UI.
- Dataset equivalence is "unverified" for `dataAdapter: "none"` (the preview says so). The `atlas` adapter is not used here.
- Candidate failure recovery: no browser test of startup failure or retry. Stale restored candidates show a raw `ENOENT` message.
- Visual highlight location is verified by screenshot and by the overlay's source, not by DOM measurement.
- Apply and Rollback were not run in this milestone.
- The release build is still blocked by uncommitted submodule changes; verification used the scratch build.

## M5 readiness

Not started. Before M5, the candidate states should be made explicit in the UI (supported, conditional, manual, intentional), the stale-candidate error should name the cause, and a candidate start-failure test should exist.
