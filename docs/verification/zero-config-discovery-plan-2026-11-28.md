# Zero-config discovery: architecture audit, plan and Milestone 1 (2026-11-28)

Status: Phase 1 audit done. **Milestone 1 implemented and verified in unit tests and against the real Atlas checkout.** Stopped for review before Milestone 2. Nothing is committed.

## 1. Architecture audit (verified from source)

| Area | Where | What it does today | Reuse |
| --- | --- | --- | --- |
| Project root | `tools/rtl-scanner/src/project-root.ts` | Requires `RTL_PROJECT_ROOT` (absolute) for the preview path. `cli` scan defaults to the working directory. | Reuse. |
| Discovery (scan) | `src/discovery.ts` | Walks `apps/`, `libs/` from `project.json` `sourceRoot` for **scan files only**. It does not report scripts, frameworks or ports. | Reuse for files; do not extend for preview metadata. |
| Preview eligibility | `src/preview-orchestrator.ts` `inspectPreviewProject` | Requires `rtl-preview.config.json` (schema 1). No file → `PREVIEW_CONFIGURATION_MISSING`. Checks Vite config imports `vite`, `readySelector`, loopback `originalOrigin`, script or local `vite.js`. | This is the single gate. Discovery must feed it, not replace it. |
| Dependency preflight | `src/preview-dependencies.ts` | Read-only; detects package manager from lockfiles; reports install command. | Reuse its package-manager logic in a later milestone (currently duplicated in discovery). |
| Companion / runtimes | `src/preview-services.ts`, `preview-companion.ts`, `preview-runtime.ts` | Fixed companion port 4318, dashboard 4320, original 4200 (companion hard-codes `applicationOrigin` 4200), candidates 4202+. Runtime config is generated from the manifest. | Reuse. Port constants are the main product gap for multi-app. |
| CSS proposals | `src/css-transformer.ts` | Built-in logical conversion covers **only** `margin-left → margin-inline-start` and `padding-right → padding-inline-end`. `border-left` is not mapped, so it needs `cssProposals`. Classified `ASSISTED` (semantic intent review), never automatic. | Extend the mapping table in a later milestone, behind the same eligibility rules. |
| Config override | `src/policy.ts`, `policy-validation.ts` | `cssProposals` schema requires `path, context, property, value, kind, sourceDigest`. | Keep as optional override. |
| Review / apply | `src/review-session.ts`, `controlled-apply.ts`, `generic-*` | Accept → Validate (isolated copy) → Apply with receipts; Rollback needs an `Approved` record. | Unchanged in this milestone. |
| Dashboard | `src/dashboard-client.ts`, `dashboard-contextual-preview.ts`, `dashboard-controls.ts` | Shows "Live preview unavailable for this report" for unsupported; contextual overlay draws `#e26b00` outlines via the bridge. | Later milestone: guided setup panel. |
| Tests | `tools/rtl-scanner/tests/*` (97 suites, 513 tests before this milestone) | Strong coverage of preview orchestrator, policy validation, CSS eligibility, dashboard. | Add fixtures in the same style. |

## 2. Root causes of setup friction

1. **No discovery of preview metadata.** The scanner knows files, not scripts, ports, frameworks or routes. Every preview needs a hand-written file (`rtl-preview.config.json`).
2. **Route and selector are unknowable from source.** Routes such as `?demo=unmigrated-rtl&lang=ar` and a ready selector such as `.brand` are product facts. They must be asked of the user (guided) or declared. They must not be inferred.
3. **Only two CSS properties have a built-in logical conversion.** `border-left` (and `border-right`, `padding-left`, `margin-right`, and so on) need a manual proposal with a file digest. The digest also makes every CSS edit invalidate the proposal.
4. **Generic unavailable message.** "No rtl-preview.config.json" does not say what the project lacks, nor what to do.
5. **Port constants are global.** Companion 4318, dashboard 4320 and original 4200 are fixed; the companion hard-codes its application origin. Multi-app workspaces therefore cannot run two previews at once.
6. **Nx multi-app.** The workspace `dev` script can start one app only. The per-app script (`dev:<name>`) must be found, and no default is safe.

## 3. Proposed zero-config design

- **Discovery (read-only):** workspace kind, package manager, applications, framework, own or workspace dev script (attributed only to the app it names), declared Vite port, and the list of missing requirements. Never runs a script or writes a file.
- **Candidate generation:** extend the existing CSS mapping table with physical→logical pairs that have clear reading-direction meaning (for example `border-left → border-inline-start`), classified `ASSISTED` by default, with the same stale-source protection. Keep `cssProposals` as an override. Do not map intentional positioning (for example `left: 0`).
- **Preview setup:** when discovery finds the app and its script, the dashboard asks only for what is still missing (route, ready selector, selection among apps) and then writes nothing unless the user approves a generated config. Existing `rtl-preview.config.json` remains authoritative when present.
- **Readiness:** "Live Preview ready" only when both original and candidate runtimes answer and the ready selector matches.

## 4. Milestone breakdown

| # | Scope | Acceptance | Status |
| --- | --- | --- | --- |
| **M1** | Read-only discovery report (workspace, package manager, apps, framework, dev script attribution, declared port, missing requirements). Shown in the CLI when preview is unavailable. | Unit tests on Vite single, Nx multi, Next, missing script, ambiguous selection, lockfile detection. Real Atlas output matches. Existing messages preserved. | **Done** |
| M2 | Guided setup in the dashboard: "Multiple applications detected", "Select or enter an RTL route", "Enter ready selector". Answers are written only with approval. | Dashboard e2e test; no config written without approval; manual config still wins. | Not started |
| M3 | Generated preview config (in memory, then approved write) for Vite apps with user-supplied route and selector. Per-app port planning to remove the fixed 4200 coupling. | Original and candidate both reach ready on a fixture; collision test. | Not started |
| M4 | Logical CSS candidates for border/padding/margin sides with reading-direction semantics; `cssProposals` kept as override. | Safe, conditional and manual categories tested; stale source rejected. | Not started |
| M5 | Atlas clean-checkout verification without Atlas-specific config, plus Next.js discovery-only fixture. | Browser verification steps recorded. | Not started |

## 5. Milestone 1: what was implemented

Files:
- `tools/rtl-scanner/src/preview-discovery.ts` (new): `discoverProject(root)`, `describeMissing(app)`.
- `tools/rtl-scanner/tests/preview-discovery.test.ts` (new): 9 tests.
- `tools/rtl-scanner/src/standalone-cli.ts`: after the unchanged `Live Preview Unavailable:` line, prints a read-only discovery summary (uses an injectable `preview.discover`). Interactive runs are untouched.

Behaviour:
- Lockfile → package manager (`pnpm-lock.yaml`, `yarn.lock`, `bun.lock[b]`, `package-lock.json`); otherwise `npm` flagged as assumed.
- Nx: `nx.json` or root `project.json`; applications are `apps/*/project.json` with `projectType: application`.
- Single app: root `package.json`.
- Vite config counts only if its content imports `vite`. Port is read from `server.port` when declared.
- Dev script: application `dev` first; otherwise `dev:<name>` at root; otherwise root `dev` only if it names `<name>:dev` (so a root `dev` for invoicing is not attributed to procurement).
- Routes and ready selectors are always reported as missing.

## 6. Verification

- `npx vitest run --config tools/rtl-scanner/vitest.config.ts` (full scanner suite): **513 passed, 0 failed** (504 before this milestone; +9 discovery tests).
- `tsc -p tools/rtl-scanner/tsconfig.json --noEmit`: no errors.
- Real Atlas checkout (read-only `discoverProject`): two Nx applications, `invoicing` (port 4200, `nx run invoicing:dev`) and `procurement` (port 4201, `nx run procurement:dev`), `needsSelection: true`, both missing route and selector.
- Built CLI on a copy of Atlas without `rtl-preview.config.json` (`/private/tmp/claude-501/scratch-repro/nocfg`): the original unavailable line, then the discovery summary, and the static report still produced.

Not run: browser e2e; M1 adds no UI, so it is not a browser change. The full Atlas test suite and build were not run (Atlas source unchanged).

## 7. Remaining limitations (M1)

- No guided UI yet; users still write `rtl-preview.config.json` to get a live preview.
- Discovery does not yet select an app; it only reports that selection is needed.
- The `incomplete` scan status seen when the Atlas copy lacked `rtl-scanner.config.json` (43 findings) is existing scanner behaviour, not changed here.
- Duplicated lockfile detection (`preview-dependencies.ts` has its own); unify in a later milestone.
- Framework detection covers Vite and Next.js config presence only; CRA, Remix and others are reported as `unknown` and are not verified.

## 8. Commands to verify

```bash
cd /path/to/rtl-analyzer-0.3.0-prep
npx vitest run --config tools/rtl-scanner/vitest.config.ts tools/rtl-scanner/tests/preview-discovery.test.ts
cd tools/rtl-scanner && npx tsc -p tsconfig.json --noEmit
```

Without a preview config, the CLI shows the discovery summary:

```bash
cd /path/to/atlas-checkout-without-rtl-preview.config.json
npx -y rtl-analyzer@0.6.3 </dev/null   # published build: prints only the unavailable line
```

The discovery summary requires the new build (not yet published). Build it locally with the scanner's `tsc` output and run `node <out>/standalone-cli.js`.

## 9. Readiness

- Atlas Invoice: M1 gives accurate diagnostics for a clean checkout. A live preview still needs a route and selector from the user (M2/M3). The current demo continues to use the approved `rtl-preview.config.json`.
- Coffee Break recording: not affected by M1 (the published 0.6.3 demo path is unchanged). Ready to record the existing demo; the zero-config demo is not ready until M2–M3.
