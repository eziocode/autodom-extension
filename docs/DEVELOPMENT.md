# Development

- [Repository layout](#repository-layout)
- [Tests](#tests)
- [Builds](#builds)
- [Trying the Firefox add-on](#trying-the-firefox-add-on)
- [Benchmarks](#benchmarks)
- [Adding a tool](#adding-a-tool)
- [Releases](#releases)

## Repository layout

```
extension/
  background/    service worker, tool handlers, workflow engine, action gate, sessions and
                 tab groups (tab-isolation.js, tab-guard.js), tool lanes, debug capture,
                 HAR recorder, scheduler, pointer gestures, step snapshots
  content/       session border and run indicator on pages; the chat, which the side panel loads
  popup/         settings and connection status
  sidepanel/     side panel (Firefox: sidebar)
  common/        shared helpers
  firefox/       what only the Firefox add-on loads
  offscreen.js   keepalive of the service worker, and the tab video recorder (Chromium)
  manifest.json  the Chromium manifest; the Firefox one is made from it
server/
  index.js       MCP server, WebSocket bridge, tool registry
  sessions.js, browser-registry.js, approvals.js, tool-tiers.js, domain-policy.js, link-auth.js
  atk/           output compaction, recall store, snapshot diff, statistics, rules
  codemode/      run_code sandbox and the autodom.* API
  setup/         autodom setup, status, uninstall and revoke (start at map/objects/bridge/setup.md)
  self-restart.js, update-utils.js, bridge-reaper.js, native-host.js
  automation-store.js, har-export.js, viewer-app.js, step-trail.js, dialog-notes.js
  test/          tests that start real server processes
launcher/        the npm `autodom` command (autodom.mjs, bootstrap.mjs)
enterprise/      managed-policy templates (macOS plist, Windows registry, Linux JSON)
scripts/         builds, version bump, signing, update manifests, self-test, benchmarks
skills/          the guide for agents as a skill file, made from server/guide.js
tests/           unit tests (node:test); e2e/ runs the tools in a real Chrome or Firefox
docs/            the pages linked from the README, and plans and designs in superpowers/
map/             map of the code for agents and editors (start at map/AGENTS.md)
setup.sh, setup.ps1, update.sh
```

Tools are registered in `server/index.js` with `server.addTool`. Their handlers in the extension are in the
`TOOL_HANDLERS` map in `extension/background/service-worker.js`.

## Tests

```bash
cd server && npm ci && cd ..

# unit tests, from the repository root
node --test tests/*.test.mjs server/test/test-update-utils.mjs

# tests with real server processes, one file at a time
node server/test/test-reconnect.cjs
node server/test/test-concurrency.cjs
node server/test/e2e.cjs

# before a release or any change of a dependency
(cd server && npm audit --audit-level=high)
```

The full list of the process tests is in [`.github/workflows/build.yml`](../.github/workflows/build.yml), which
runs them for every pull request.

Tests write only to a temporary folder. Load `tests/helpers/isolate.cjs` first in every test that writes files
or starts a process.

The end-to-end suite runs the tools in a real browser with a throwaway profile. It is not part of CI:

```bash
node tests/e2e/run.mjs --browser chrome     # or firefox
```

`CHROME_BIN` and `FIREFOX_BIN` choose the browser; the head of the file lists the other options.
`--compare tests/e2e/baseline-chrome.json` fails only for cases that got worse. Four more scripts check one
subject each: `sessions.mjs` (several conversations at once), `size.mjs` (tabs keep their size), `har.mjs`
(secrets in recordings) and `link.mjs` (who may link to the server); the last three are for Chrome.

Some pages in `tests/fixtures/` are opened by hand, from a local web server at the repository root: they run the
extension's page functions in a real page and show the result.

## Builds

One command builds both packages, `dist/chrome` and `dist/firefox`, each also as a zip:

```bash
node scripts/build-extensions.mjs      # needs bash, rsync and zip
```

The Firefox `manifest.json` is made from `extension/manifest.json` by `scripts/firefox-manifest.mjs`; there is
no second one to edit. `scripts/pack-release.sh` packs the share bundle, and
`scripts/build-npm-package.mjs` the npm package ([NPM-PUBLISH.md](NPM-PUBLISH.md)).

## Trying the Firefox add-on

```bash
node scripts/dev-firefox.mjs
```

This builds the Firefox add-on and starts Firefox with it in a throwaway profile, for that session only. See
[INSTALL.md](../INSTALL.md#install-for-development-the-temporary-add-on). To keep it, in Firefox ESR, Developer Edition
or Nightly: [`--firefox-mode dev-persistent`](../INSTALL.md#install-for-testers-for-good-in-firefox-esr-developer-edition-or-nightly).

`node tests/e2e/firefox-modes.mjs` tries both with a real Firefox in a throwaway home; `FIREFOX_ESR_BIN` names the second one.

## Benchmarks

Both need Playwright and a Chromium browser that loads extensions. Set `CHROME_BIN` to the browser, and
`PLAYWRIGHT_PATH` if Playwright is installed outside Node's module search path.

- `node scripts/action-bench.mjs` times action tools (click, type, a click that opens a dialog, a target that
  renders late) against a local page. `--extension <dir>` measures another build, `--write` records the run in
  [action-bench.json](action-bench.json).
- `node scripts/playback-bench.mjs` checks `media_verify_playback`: a marker of one frame in clips of 30 and
  60 frames per second. It reads every chunk of each observation, compares the timestamps with pixel
  signatures, and checks that every detailed thumbnail is there. It reports playback pace, decoder drops and
  probe cost. It also needs FFmpeg with libx264.

The Code Mode benchmark needs no browser, see [CODE_MODE.md](CODE_MODE.md#rerun).

## Adding a tool

1. Define it in `server/index.js`.
2. Give it a risk level in `server/tool-tiers.js` and the same line in `extension/background/action-gate.js`.
3. Add its handler to `TOOL_HANDLERS` in the service worker.
4. Update the count in `tests/tool-contract.test.mjs`, and the table in [TOOLS.md](TOOLS.md).

[map/objects/tools/tool-registry.md](../map/objects/tools/tool-registry.md) has the complete checklist.

## Releases

`scripts/bump-version.sh` sets the version in all files that hold it. The Prepare Release workflow does that,
commits and tags. A pushed `vX.Y.Z` tag runs [`release.yml`](../.github/workflows/release.yml), which builds
the CRX, the Chrome zip and the share bundle, attaches them to a GitHub release, updates the update channel
and publishes the npm package. Unpacked installs take the release only after the maintainer has signed it:
[RELEASE-SIGNING.md](RELEASE-SIGNING.md).

The Firefox add-on is not part of that. The maintainer has Mozilla sign a released version for our own distribution, with
`scripts/sign-firefox.mjs` or by starting the workflow with `sign_firefox` turned on: [RELEASE-SIGNING.md](RELEASE-SIGNING.md#5-the-firefox-add-on).
