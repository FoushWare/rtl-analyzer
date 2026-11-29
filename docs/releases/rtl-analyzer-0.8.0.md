# RTL Analyzer 0.8.0 — release notes

## Highlights

- **Guided Setup (no configuration file).** In an interactive terminal, a project without `rtl-preview.config.json` opens Guided Setup in the dashboard. It lists the Vite applications it finds, shows the exact command, port, routes and ready selector, and starts nothing until you approve that plan. `--no-project-scripts` turns it off too.
- **Multi-application Live Preview.** Select several applications and start them together with one approval. Each application has its own status, address, Stop and Retry; one failing application does not change another. Each gets its own isolated candidate when you review.
- **Shared-library Apply.** A change to a file outside every application folder can affect all of them. Apply asks you to acknowledge each affected application, and the server refuses it otherwise. The acknowledgement is bound to the approved preview configuration and is stored with the review.
- **Auto Detect.** Verifies the language/direction switch and ready selector of an application that is already running. If it is not running, or cannot be verified, enter the settings manually under Advanced Options.
- **Standalone repository.** The package builds from `tools/rtl-scanner` alone; the Atlas submodule is gone. `examples/atlas-nx` is a self-contained runnable example.

## Fixes

- Ending a dashboard session no longer waits on a browser tab that holds a connection open (it could ignore SIGTERM for longer than 8 seconds).
- After Apply, the review shows "No active review" with a route to History instead of a permanent "Loading".
- Rollback from History reloads the authoritative review.

## Behavior to know

- Live Preview from Guided Setup covers plain CSS class findings. Other findings stay reviewable in code, with no live preview, and cannot be approved there.
- Start runs the approved script on the port shown in the plan (the declared port if free, otherwise the next free one). A running application is not reused.
- Previews leave `.rtl-preview/` and `.rtl-vite-cache/` in the project; they are safe to delete.
- Windows is not supported in this release.
- A review has one isolated candidate workspace, with one candidate runtime per application.

## Verification

Run on the release commit: scanner typechecks, the scanner suite (113 files, 1130 tests), the regression, workflow-lifecycle and lifecycle-node suites, the Guided Setup, multi-application and real Auto Detect browser suites, the companion API lifecycle tests, a clean-clone build without submodules, and the clean-room package smoke. The records are under `docs/verification/`.
