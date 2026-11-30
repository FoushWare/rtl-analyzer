# Atlas Nx example

A self-contained copy of the Atlas Nx demo (applications `invoicing` and `procurement`, libraries `design-system` and `shared`) used to exercise RTL Analyzer Live Preview. It is MIT licensed (see `LICENSE`) and is not part of the `rtl-analyzer` npm package. See `PROVENANCE.md` for the source commit and every copied file.

```bash
npm install
npm run typecheck
npm run dev            # invoicing on 127.0.0.1:4200
npm run dev:procurement
```

`rtl-scanner.config.json` holds the scanner ownership and approval settings for this example. Live Preview needs an `rtl-preview.config.json` in the project root that maps applications to their dev servers; this example does not ship one, so create it for your own run.
