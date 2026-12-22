# Tooling

The toolchain is development-only. Node and npm are pinned by `.nvmrc`,
`package.json`, and `package-lock.json`.

Commands:

- `npm run build` transcribes every JavaScript entry referenced by the current
  `manifest.json` into `dist/toolchain-probe/`. It does not change the manifest
  or production entry points.
- `npm run build:check` builds twice in separate temporary directories and
  compares metadata and file digests.
- `npm run typecheck` and `npm run lint` are read-only checks.
- `npm test` runs offline unit tests with fake clocks, stores, requests, IDs,
  and random sources.
- `npm run test:regression` loads the unpacked extension in Chromium and checks
  the MV3 service-worker entry. It uses Playwright's bundled Chromium when
  installed, then falls back to a system Chrome or Edge channel. Override the
  browser with `PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH` or `PLAYWRIGHT_CHANNEL`.

No command in this directory requires a real translation key or calls a
translation provider.
