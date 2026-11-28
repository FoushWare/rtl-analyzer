# Draft: v0.6.0 follow-up — Windows support (not created as a GitHub issue yet)

**Title:** RTL Analyzer v0.6.0: secure Windows report publication, source snippets, NTFS verification, and Windows end-to-end testing

## Background

v0.5.0 ships macOS and Linux as full platforms. On Windows, the dashboard and report output are refused with `unsupported platform/filesystem profile` (exit code 2), and source snippets fail closed (`UNSUPPORTED_NOFOLLOW`). Both are deliberate. See the v0.5.0 release notes.

## Scope

1. **Secure Windows report publication.** Design review first. Requirements:
   - Capability probe per output directory: exclusive create, hard link, same-volume and link-count checks. Refuse on any failure, with no copy or rename fallback.
   - No-overwrite publication through exclusive creation and hard links.
   - Ancestor checks that refuse symbolic links and junctions, with the residual check-then-act race documented.
   - Rollback that removes only files created by the publisher, identified by device and inode.
2. **Windows source snippets.** A secure no-follow read on Windows, or an explicit, reviewed alternative. Native Windows APIs are an option that needs review. Until then the fail-closed behavior remains.
3. **NTFS verification on the Windows CI runner.** Hard-link behavior, junction reporting by `lstat`, inode stability, reparse points, and sharing violations. Each assumption needs a test.
4. **End-to-end Windows testing on a real Windows machine.** Full consumer workflow: dashboard, live preview, review, Apply and rollback. Include nvm-windows and the GitHub Actions tool cache layouts.
5. **Windows validation commands.** Decide whether pnpm and yarn get Windows entry points, or stay refused.

## Acceptance

- Windows smoke test runs the full consumer workflow, not only the refusal contract.
- Snippet and publication security tests run on Windows with real NTFS behavior.
- Security review sign-off on publication and snippet design.
- Linux and macOS behavior unchanged.

## Labels (suggested)

`windows`, `security`, `release: v0.6.0`
