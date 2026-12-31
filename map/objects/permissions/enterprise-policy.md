---
type: object
cluster: permissions
universe: live
status: verified
verified: 2026-12-19 @ 2f1ae7b
title: "Enterprise policy"
description: "Managed blockedUrlPatterns (beats every user setting) plus force-install templates"
entity: ../../../extension/managed_schema.json
---

# Enterprise policy

Two admin-controlled things: the managed-storage key `blockedUrlPatterns` (schema
`extension/managed_schema.json`) that AutoDOM enforces, and the force-install policy templates in
`enterprise/` that browsers enforce.

## Why this shape

An administrator must be able to fence sites off regardless of what the user or agent toggles,
so the blocklist is read from `chrome.storage.managed` (user cannot write it) and checked first,
for every caller, even with "Ask before act" switched off.

## Shape

- Schema: one property, `blockedUrlPatterns: string[]`: `extension/managed_schema.json`;
  wired by `"storage": {"managed_schema": ...}`, `extension/manifest.json:32-33`.
- Pattern rules (scheme and `www.` ignored, bare domain = `<domain>/*`, `*` wildcard, matched
  on host+path): `compileBlockPattern` / `matchBlockedPattern`,
  `extension/background/action-gate.js:168-198`.
- Read and cached: `getPolicyBlocklist`, `:202-215`; cache cleared on `storage.onChanged`.
- Enforced: chat-agent path step 1 (`:474-482`); bridge path via `_adminPolicyBlock`,
  `extension/background/service-worker.js:14087-14099`, which checks the page URL and a
  navigation target; panel batch steps get only this check (`:14093`).
- Force-install: `enterprise/common/extension-settings.json` (`force_installed`,
  `update_url` = gh-pages `updates.xml`), per-OS templates in `enterprise/{macos,windows,linux}`,
  installers `enterprise/install.sh` / `install.ps1`. Docs: `enterprise/README.md`, `UPDATES.md`.
- Firefox: no installer. `enterprise/README.md` shows the `policies.json` entries: `ExtensionSettings` with the
  add-on's link, `3rdparty` for `blockedUrlPatterns`. The Firefox manifest has no `storage` key, since Firefox
  has no schema for it; `chrome.storage.managed` throws there without a policy, which counts as no blocklist.
  Not tried yet.

## Connected to

- **owns:** the admin blocklist.
- **owned-by:** browser policy (outside the repo).
- **joins:** [action-gate](action-gate.md) (enforces it);
  [update-manifest](../bridge/update-manifest.md) (force-install points at its `update_url`).
- **looks-like-but-is-not:** server `AUTODOM_BLOCKED_DOMAINS` ([server-tiers](server-tiers.md)):
  operator env var, domain-only, only for `navigate` / raw fetch.

## If you change this

- **Hits:** schema keys (browsers validate policy against it); `action-gate.js` pattern
  matcher; every caller path in the SW; `enterprise/` templates and
  `tests/policy-installers.test.mjs`; the extension ID placeholder `__AUTODOM_EXTENSION_ID__`
  must stay in step with the manifest `key` (`extension/manifest.json:4`).
- **Does not hit:** user approval rules or site permissions (they are consulted after, never
  override it); server-side gating.
- **Outside the tree:** deployed browser policies carry the extension ID, `update_url` and `blockedUrlPatterns`. See [effects](../../effects/CONTEXT.md).

## Surfaces

| Surface | Role |
|---|---|
| IT admin (browser policy) | writes |
| service worker | reads, enforces |
| user, IDE agent | none (blocked results only) |

## See

- Source: `extension/managed_schema.json`
