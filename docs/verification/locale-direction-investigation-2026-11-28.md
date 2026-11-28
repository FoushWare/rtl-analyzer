# Locale and direction switching: why Guided Setup asks for separate LTR and RTL routes (2026-11-28)

Scope: investigation only. No code was changed. Tracked under GitHub Issue #49 (multi-application milestone), separate from the 0.7.0 release. Atlas evidence is from `implementation/` (committed HEAD `d1ba8c3`; the working tree was not modified).

## Short answer

Separate routes exist because the scanner's verification model is **route-driven**. It has no direction switch of its own, and it does not detect how an application changes direction. For each mapping it loads one URL per mode and checks `html[dir]` after load. Atlas is only switchable by URL (plus a React effect), so the scanner needs two URLs to exercise both directions.

## Implemented today (verified in code)

| Capability | Status | Evidence |
| --- | --- | --- |
| Route pairs per mapping (`ltr`, `rtl` paths) | **Implemented** | `implementation/tools/rtl-scanner/src/preview-configuration.ts:13,40` (`ConfiguredRoute {id, path, ltr, rtl}`) |
| Per-mode route loading | **Implemented** | `implementation/tools/rtl-scanner/src/review-workflow.ts:455` (`page.goto(routeUrl(route, mode, origin))` for `ltr` and `rtl`) |
| Direction check after load | **Implemented** | `review-workflow.ts:457` (`waitForFunction(mode => document.documentElement.dir === mode)`) |
| Ready-selector wait | **Implemented** | `review-workflow.ts:456`, `scoped-direction-evidence.ts:52` |
| Route not inferred from source | **Implemented as a rule** | `tools/rtl-scanner/src/preview-discovery.ts:192` (`RTL_ROUTE_UNKNOWN`: "routes are not inferred from source") |
| Static `dir`/`lang` attributes read from HTML | **Implemented (static only)** | `implementation/tools/rtl-scanner/src/html.ts:11` |
| Direction-dependent CSS treated as a blocker or not | **Implemented (static)** | `implementation/tools/rtl-scanner/src/css-directional.ts:25` |

## Atlas Invoice behaviour (committed HEAD)

| Question | Answer | Evidence |
| --- | --- | --- |
| 1. Locale path routes (`/en`, `/ar`) | **Not implemented.** No such routes exist in `apps/` or `libs/shared/`. | grep found none |
| 2. Query locale (`?lang=ar`) | **Implemented, but only with the demo gate.** `lang` is read only when `demo=unmigrated-rtl`; otherwise language is `en`. | `implementation/libs/shared/src/i18n.tsx:29-30` |
| 3. Runtime switch without URL change | **No.** The language control calls `navigate` with new query params, so the URL changes. | `libs/shared/src/i18n.tsx:42-50` |
| 4. `document.dir` switching LTR/RTL | **Implemented.** A React effect sets `documentElement.lang` and `dir` from the language, and the emotion cache and theme switch with it. Static `index.html` is `dir="ltr"`. | `libs/design-system/src/runtime.tsx:83-89`; `apps/invoicing/index.html:2`, `apps/procurement/index.html:2` |
| 5a. Language switcher | **Implemented** in demo controls only (a `<select>` labelled "Language / اللغة", rendered only when `demo` is set). | `libs/shared/src/i18n.tsx:57-66` |
| 5b. Persisted locale | **No.** Settings stores form data in `localStorage` (`atlas-settings`) but not the language. Invoice data uses another key. | `apps/invoicing/src/pages/Settings.tsx:9,28`; `libs/shared/src/index.ts:127,134` |

Consequence: a single URL with `?lang=ar` changes direction only when `demo=unmigrated-rtl` is also present. A probe that only varies `lang` would see no change for Atlas.

## Proposed (not implemented)

- One Preview URL per application with automatic detection of how direction changes.
- Probe-based detection (read-only): load the URL, record `html[dir]`, then try known mechanisms (query params such as `lang`, `locale`, `dir`) and check whether `dir` flips while the ready selector still matches.
- Language-switcher detection by clicking a language control: **not recommended** for automatic use (see risks).

## Can Step 2 be simplified?

**Yes, in the UI. Not yet in the backend, and not for 0.7.0.**

- The internal model can stay as-is. A single URL becomes a derived `ltr`/`rtl` pair only after a probe reports a verified mechanism. The derived pair is shown as "Detected" and is still checked by the runtime (`review-workflow.ts:457`) before any candidate is shown as verified.
- The UI would show: one Preview URL, one ready selector, a detection result (Detected and verified, Suggested but unverified, or Not detected), and an Advanced section with the two routes only when detection fails.
- Keep the existing two-route configuration as the compatibility path. Existing `rtl-preview.config.json` files with explicit `ltr` and `rtl` must keep working unchanged.

## Compatibility and safety risks

1. **False positive direction.** `dir` can flip while the layout or the mapped target does not change. The probe must treat `dir` as necessary, not sufficient; the existing per-target runtime check remains the real gate.
2. **Demo gates and mode flags.** Atlas needs `demo=unmigrated-rtl`. A probe that changes only `lang` will not detect Atlas and must fall back to Advanced. This is safe but makes detection look "failed" for real demo apps.
3. **Side effects of probing.** Loading URLs with other parameters is read-only. Clicking a language control can submit forms, write `localStorage`, or change persisted application state. Automatic clicking must be excluded.
4. **Persisted locale.** If an application stores its language, a probe that changes it leaves state behind for the user's next session. The probe must restore it or run in an isolated profile.
5. **Locale path routes** (`/en`, `/ar`) cannot be detected from source (routes are not inferred, `RTL_ROUTE_UNKNOWN`). They require explicit configuration.
6. **Hard-coded Atlas route in the generic runner.** `implementation/tools/rtl-scanner/src/review-workflow.ts:486` navigates to `/invoices?demo=unmigrated-rtl&lang=ar` in a runtime DOM check. A generic detection path must not depend on it; this line should be reviewed before any generalisation.
7. **Server-side or cookie-based direction.** Not investigated in this pass; a probe would report it as "not detected" unless `dir` changes in the browser.
8. **Existing configurations.** The two-route schema is the only verified path today. Replacing it changes the compatibility surface; the derived pair must be written only to the temporary generated configuration, never silently to `rtl-preview.config.json`.

## Recommended next steps (for Issue #49)

1. Keep Step 2 as two route fields in 0.7.0 (no change).
2. For 0.8.0, implement a read-only detection probe that reports one of the three states above, with unit tests against a fixture that flips `dir` by query parameter, one that never flips, and one that flips only with `demo`.
3. Do not automate clicking of language switchers. Offer it as an explicit, approved action.
4. Review `review-workflow.ts:486` before generalising any runtime DOM check.
5. Verify Atlas with the probe: expected result is "Detected only with demo gate" or "Advanced", with `demo=unmigrated-rtl&lang=ar` as the known mechanism.
