---
type: object
cluster: bridge
universe: live
status: verified
verified: 2026-12-18 @ b1e86f3
title: "Active browser"
description: "Browser registry: which linked browser is active and which browser each agent client is bound to"
entity: ../../../server/browser-registry.js
---

# Active browser

`createBrowserRegistry` in `server/browser-registry.js`: a pure state machine (no sockets, no timers;
the caller reports link, unlink and window changes and drives `tick()`) that decides which linked
browser is active and which browser each agent client is bound to.

## Why this shape

Several browsers can link to one bridge, but an agent call must land on exactly one. A browser that
drops its link usually comes straight back (service worker restart), so a drop is not acted on until a
`tick()` finds it gone after `TAKEOVER_GRACE_MS` (5 s). Clients stay on the browser they started on,
so a switch never moves work mid-flight; they only move when their browser is gone.

## Shape

"Present" = linked and has a window. Rules, all pinned by `tests/browser-registry.test.mjs`:

- No active and a present browser exists: it becomes active at once. A second browser linking
  changes nothing.
- `choose(id)` on a linked browser: active at once, `chosen()` is `id`, `saveChosen(id)` called once.
  `false` when not linked.
- Gone (found by `tick()`): unlinked for at least `graceMs`, or without a window for at least `graceMs`
  while another present browser exists. A lone windowless browser is never gone: it stays active and
  keeps its clients. Back within grace: nothing changes, `onChange` is not called, and the unlinked
  browser stays in `list()` unchanged until it is gone.
- Active browser gone: takeover among present browsers picks the chosen one, else the most recently
  active, else the one linked first. Nothing linked: `active()` is `null`.
- The chosen browser becoming present while another is active: it becomes active at once. With no
  chosen browser, a browser becoming present never switches.
- `bind(clientId)`: unbound binds to `active()`. Bound and its browser not gone: that browser, even if
  no longer active. Its browser gone (active or standby): `{ instanceId: null, closed: true }` exactly
  once, then the next call binds to `active()`. No active: `{ instanceId: null, closed: false }`.
- `bindTo(clientId, instanceId)`: binds the client to that browser (replacing any earlier binding,
  clearing a pending closed flag) and returns `true`; `false` and no change when the browser is not
  in the registry (or gone). Used for requests that start inside a browser (chat panel, scheduled
  script).
- `rename(fromId, toId)`: moves the entry to `toId` keeping label, window state, link order (its
  place in `list()`), active role, most-recently-active stamp and every bound client; `chosen()` is
  never rewritten. `false` and no change when `fromId` is unknown, `toId` exists, or they are equal.
  `onChange` fires (the id is part of `list()`).
- `list()` labels: a missing label is `"Browser"`; equal labels get ` 2`, ` 3` in link order.
- `loadChosen(file)` returns `null` for a missing or unreadable file; `saveChosenTo(file, id)` writes
  `{"instanceId": "..."}` and never throws.

Citations: `server/browser-registry.js` (`createBrowserRegistry`, `bindTo`, `rename`, `loadChosen`, `saveChosenTo`)

## Connected to

- **owns:** the active-browser decision and the client-to-browser binding.
- **owned-by:** the bridge process: one `browsers` registry in `server/index.js`, fed by
  `_linkExtensionSocket`, socket close, `BROWSER_WINDOWS` and `BROWSER_USE`; ticked every 1 s.
- **joins:** [bridge-roles](bridge-roles.md) (the process that owns one registry).
- **looks-like-but-is-not:** the lockfile ([lockfile](lockfile.md)), which names the bridge, not a browser.

## If you change this

- **Hits:** the grace constant or the gone rule changes when handover happens; the `bind` result shape
  is what bridge call routing reads ([tool-call](../../processes/tool-call.md) steps 3-4); the saved file shape (`{"instanceId"}`) is read back by
  `loadChosen`.
- **Does not hit:** the extension (it never sees the registry).

## Surfaces

| Surface | Role |
|---|---|
| bridge process | drives `link` / `unlink` / `tick` / `choose`; `bind` routes every `TOOL_CALL`; `bindTo` on chat and `RUN_SCRIPT`; `release` on `SESSION_RELEASED` / `CLIENT_GONE` |
| extension | none |

## See

- Source: `server/browser-registry.js`
- Test: `tests/browser-registry.test.mjs`
