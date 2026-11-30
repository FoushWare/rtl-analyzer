# Atlas Nx example: provenance

This directory is a self-contained copy of the Atlas Nx demo used to exercise RTL Analyzer Live Preview. It is not part of the `rtl-analyzer` npm package.

- Source repository: `https://github.com/FoushWare/enterprise-rtl-migration-lab` (MIT)
- Pinned commit: `a1e169c`
- Licence: see `LICENSE` (MIT, copyright 2026 Ahmed Fouad)

## Differences from the pinned commit

- `apps/invoicing/src/components/InvoiceTable.tsx` is copied from the RTL Analyzer repository working tree. It carries an uncommitted `<bdi dir="auto">` wrapper around `{i.id}` that is not in `a1e169c`. This copy keeps that change and does not change the pinned file.
- `apps/procurement/vite.config.ts` is copied from `a1e169c`; the RTL Analyzer repository does not contain it.
- `tsconfig.json` narrows `include` to `apps` and `libs`.
- `package.json` is new: its scripts are the Atlas scripts moved out of the RTL Analyzer root manifest.
- Excluded: Storybook stories, Playwright and Storybook configuration, tests, generated state (`.nx`, `.vitest`, `dist`, `node_modules`), project memory (`docs`), and `rtl-preview.config.json`.

## Files

| File | SHA-256 (first 12) | Source |
|---|---|---|
| `.nvmrc` | f14b4987904b | pinned implementation a1e169c |
| `apps/invoicing/index.html` | 3127e0319c8e | main repository working tree (tracked, unmodified) |
| `apps/invoicing/project.json` | 8e193558712d | main repository working tree (tracked, unmodified) |
| `apps/invoicing/src/App.tsx` | 4d264ee85caa | main repository working tree (tracked, unmodified) |
| `apps/invoicing/src/components/InvoiceTable.tsx` | 8839c8b52b8a | main repository working tree (modified or uncommitted) |
| `apps/invoicing/src/components/InvoiceUi.tsx` | 20986e80bf20 | main repository working tree (tracked, unmodified) |
| `apps/invoicing/src/main.tsx` | 06400e0ec7ce | main repository working tree (tracked, unmodified) |
| `apps/invoicing/src/pages/CreateInvoice.tsx` | 4820f8011552 | main repository working tree (tracked, unmodified) |
| `apps/invoicing/src/pages/Customers.tsx` | 8e66b4fba4cc | main repository working tree (tracked, unmodified) |
| `apps/invoicing/src/pages/Dashboard.tsx` | 7253ee7538e8 | main repository working tree (tracked, unmodified) |
| `apps/invoicing/src/pages/InvoiceDetails.tsx` | 4c51f058f74d | main repository working tree (tracked, unmodified) |
| `apps/invoicing/src/pages/Invoices.tsx` | 9dcaf2021f45 | main repository working tree (tracked, unmodified) |
| `apps/invoicing/src/pages/Settings.tsx` | 1b448343a97d | main repository working tree (tracked, unmodified) |
| `apps/invoicing/vite.config.ts` | f3acde6df33a | main repository working tree (tracked, unmodified) |
| `apps/procurement/index.html` | 9eaef33d2809 | main repository working tree (tracked, unmodified) |
| `apps/procurement/project.json` | 377558096273 | main repository working tree (tracked, unmodified) |
| `apps/procurement/src/App.tsx` | 75f4321735af | main repository working tree (tracked, unmodified) |
| `apps/procurement/src/main.tsx` | 06400e0ec7ce | main repository working tree (tracked, unmodified) |
| `apps/procurement/vite.config.ts` | 152bf8b413a8 | pinned implementation a1e169c (absent from the main repository) |
| `eslint.config.mjs` | 53098b91c355 | main repository working tree (tracked, unmodified) |
| `libs/design-system/project.json` | 241c4c9f7457 | main repository working tree (tracked, unmodified) |
| `libs/design-system/src/index.tsx` | 6493f544a785 | main repository working tree (tracked, unmodified) |
| `libs/design-system/src/runtime.tsx` | f8838d854547 | main repository working tree (tracked, unmodified) |
| `libs/design-system/src/styles.css` | b9982bdef6c9 | main repository working tree (tracked, unmodified) |
| `libs/shared/project.json` | d2444098636e | main repository working tree (tracked, unmodified) |
| `libs/shared/src/demo.css` | 475b42c07839 | main repository working tree (tracked, unmodified) |
| `libs/shared/src/i18n.tsx` | 903090f24c00 | main repository working tree (tracked, unmodified) |
| `libs/shared/src/index.ts` | 6e91187771e9 | main repository working tree (tracked, unmodified) |
| `libs/shared/src/translations.ts` | d9aab5a982ea | main repository working tree (tracked, unmodified) |
| `LICENSE` | f16befce387e | submodule working tree LICENSE (MIT) |
| `nx.json` | 5326c318ad26 | main repository working tree (tracked, unmodified) |
| `package.json` | be172eacc708 | written: scripts moved from the main repository root manifest; dependency versions copied from it |
| `rtl-scanner.config.json` | ebe336e46472 | main repository working tree (tracked, unmodified) |
| `tsconfig.json` | fb763c67a646 | derived from the main repository tsconfig.json (include narrowed) |

Verify the copy against the source with `shasum -a 256` after checking out `a1e169c` in the source repository.
