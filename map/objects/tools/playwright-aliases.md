---
type: object
cluster: tools
universe: live
status: verified
verified: 2026-12-05 @ 97d8275
title: "Playwright-compatible aliases"
description: "browser_* names mapped onto AutoDOM tools; callable by name, unlisted unless AUTODOM_PLAYWRIGHT_COMPAT=1"
entity: ../../../server/index.js
---

# Playwright-compatible aliases

`PLAYWRIGHT_COMPAT_TOOLS` in `server/index.js`: tools named like Playwright MCP's
(`browser_snapshot`, `browser_click`, …) that route to AutoDOM's own handlers.

## Why this shape

Agents trained on Playwright MCP call `browser_*` names. Keeping them callable avoids failed
turns; hiding them from `tools/list` saves ~6 KB of schema per session
(`server/index.js:8484-8486`).

## Shape

- Catalog: `PLAYWRIGHT_COMPAT_TOOLS`, 20 entries, `server/index.js:8973-9297`; registered by
  `_registerPlaywrightCompatTool` (`:8942`), loop at `:9299`.
- Alias test: any `browser_*` except `browser_fetch_raw`, plus `fetch_page_source`
  (`_isPlaywrightAlias`, `:8938-8940`). `browser_fetch_raw` is a real tool, always listed.
- Dispatch: `_callPlaywrightCompatTool`, `:8836`; snapshot, screenshot, console, network and
  evaluate results go through ATK `compactResult`.

## Connected to

- **owned-by:** [tool-registry](tool-registry.md).
- **joins:** [server-tiers](../permissions/server-tiers.md) (parameter-aware tiers for
  `browser_tabs`, `browser_fetch_raw`, `fetch_page_source`); [atk-recall](atk-recall.md).
- **looks-like-but-is-not:** [tool-args](tool-args.md) (argument-level leniency).

## If you change this

- **Hits:** clients that call `browser_*`; listing budget when `AUTODOM_PLAYWRIGHT_COMPAT=1`;
  ActionGate `classify` special cases for `browser_tabs` / fetch tools.
- **Does not hit:** core tool names or schemas.

## Surfaces

| Surface | Role |
|---|---|
| Playwright-habit agents | call |

## See

- Source: `server/index.js:8973`
