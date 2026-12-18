---
type: object
cluster: storage
universe: live
status: verified
verified: 2026-12-18 @ a31c06f
title: "Active browser state file"
description: "~/.autodom/active-browser.json (port 9876) or active-browser-<port>.json: the remembered choice and the last active browser"
entity: ../../../server/browser-registry.js
---

# Active browser state file

`~/.autodom/active-browser.json` for the default port 9876, `~/.autodom/active-browser-<port>.json`
for any other port (`ACTIVE_BROWSER_FILE` in `server/index.js`), read and written through
`loadState` / `saveStateTo` in `server/browser-registry.js`.

## Why this shape

A bridge restart (in-place update, Fix, crash) must not let whichever browser relinks first become
active: the file remembers the user's choice and the last active browser, so the registry waits for
that browser briefly after a restart. One file per port keeps bridges on different ports apart.

## Shape

- `{"instanceId": <chosen id or null>, "lastActive": <id or null>}`. An older file holds only
  `{"instanceId"}`; `loadState` reads it with `lastActive: null`.
- Written on `choose()` (`saveChosen`) and on every change of the active browser (`saveActive`);
  best effort, never throws.

Citations: `server/browser-registry.js` (`loadState`, `saveStateTo`, `loadChosen`); `server/index.js` (`ACTIVE_BROWSER_FILE`, `_saveActiveBrowserState`)

## Connected to

- **owns:** nothing beyond the file.
- **owned-by:** [active-browser](../bridge/active-browser.md) (the registry decides what is written).
- **joins:** the other `~/.autodom` files ([audit-log](audit-log.md), [site-memory](site-memory.md),
  [scripts-coderuns](scripts-coderuns.md)).
- **looks-like-but-is-not:** the bridge lockfile in the temp folder ([lockfile](../bridge/lockfile.md)).

## If you change this

- **Hits:** the post-restart wait and the remembered choice; `tests/browser-registry.test.mjs`
  ("the state file keeps the choice and the last active browser"); `server/test/test-multi-browser.cjs`
  check 4.
- **Does not hit:** the extension (it never reads the file).

## Surfaces

| Surface | Role |
|---|---|
| bridge process | reads at start, writes on choose and on active changes |
| user | may delete it to forget the choice |

## See

- Source: `server/browser-registry.js`
- Test: `tests/browser-registry.test.mjs`
