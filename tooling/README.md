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
- `npm run test:node` runs the Node integration and live regressions, including
  YouTube track selection, large/paginated captions, transcript-panel
  virtualisation, duplicate suppression, playback-time sync, and gap cleanup.
- `npm run test:regression` loads the unpacked extension in Chromium and checks
  the MV3 service-worker entry plus an offline YouTube scenario: chat-track
  rejection, full virtualised transcript capture, duplicate-free right-side
  rows, visible translations, scroll following, and gap cleanup. It uses
  Playwright's bundled Chromium when installed, then falls back to a system
  Chrome or Edge channel. Override the browser with
  `PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH` or `PLAYWRIGHT_CHANNEL`.
- `npm run verify` is the default pre-push gate and includes build, typecheck,
  lint, Vitest, Node regressions, and the real Chromium extension regression.
- GitHub Actions runs the same `npm run verify` gate for every push to `master`
  and every pull request via `.github/workflows/verify.yml`.

When changing YouTube caption acquisition, track selection, transcript-panel
extraction, translation scheduling, or playback/scroll UI, add a regression
assertion at the user-visible level and keep the Chromium scenario in
`extension-regression.mjs` representative of the real DOM and playback path.

No command in this directory requires a real translation key or calls a
translation provider.
