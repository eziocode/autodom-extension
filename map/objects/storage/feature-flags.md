---
type: object
cluster: storage
universe: live
status: verified
verified: 2026-12-05 @ 97d8275
title: "Feature flags"
description: "One chrome.storage.local key autodom.features: normalized user switches with frozen defaults"
entity: ../../../extension/background/feature-flags.js
---

# Feature flags

`AutoDOMFeatures` (`extension/background/feature-flags.js`): the popup Features tab's switches,
stored under one key.

## Why this shape

One key, one normalizer, loadable as a plain script in SW, popup and content scripts, so every
reader gets the same defaults and clamped values. Content scripts that don't load the file read
the key directly with the same defaults (`extension/background/feature-flags.js:1-20`).

## Shape

- Key `autodom.features` (`:25`); `DEFAULTS` (`:27-64`): `visionHeal`, `defaultRunMode`,
  `undoTracking`, `parallelConcurrency`, `runHistoryLimit`, `compactSnapshotsDefault`, `webmcp`,
  `perfMode`, `toolLanes`, `dialogWatch`, `stepCapture*`, overlay and toolbar switches.
- `ENUMS` (`:66`), `RANGES` (`:73`); `normalize`, `get` (cached until `storage.onChanged`), `set`.

## Connected to

- **owned-by:** popup Features tab (writes).
- **joins:** [webmcp](../tools/webmcp.md), [tool-lanes](../bridge/tool-lanes.md),
  [step-trail](step-trail.md), [workflows-runs](workflows-runs.md).
- **looks-like-but-is-not:** server env vars (`AUTODOM_*`) — operator settings, not these;
  ActionGate settings (`autodomActionGateSettings`, separate key).

## If you change this

- **Hits:** every reader that copies defaults (content scripts); `tests/feature-flags.test.mjs`,
  `tests/sw-feature-readers.test.mjs`, `tests/workflow-flags.test.mjs`.
- **Does not hit:** server behaviour.

## Surfaces

| Surface | Role |
|---|---|
| popup Features | writes |
| SW, workflow engine, content scripts | read |

## See

- Source: `extension/background/feature-flags.js:26`
