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
- After a restart (post-restart wait): the registry is created with `chosen` and `lastActive` from
  the state file, and `expected = chosen ?? lastActive`. While `expected` is set, no browser has been
  active yet and less than `graceMs` has passed since creation, another browser linking does not
  become active; `expected` linking becomes active at once; a `tick()` after `graceMs` elects by the
  normal rules. `choose()` always works. `saveActive(id)` is called whenever `active()` changes to a
  non-null id (including through `rename`).
- `choose(id)` on a linked browser: active at once, `chosen()` is `id`, `saveChosen(id)` called once.
  `false` when not linked.
- Gone (found by `tick()`): unlinked for at least `graceMs`, or without a window for at least `graceMs`
  while another present browser exists. A lone windowless browser is never gone: it stays active and
  keeps its clients. Back within grace: nothing changes, `onChange` is not called, and the unlinked
  browser stays in `list()` unchanged until it is gone.
- Active browser gone: takeover among present browsers picks the chosen one, else the most recently
  active, else the one linked first. No present browser left: the windowless fallback picks among the
  linked ones by the same order (that browser is not gone). Nothing linked: `active()` is `null`.
- The chosen browser becoming present while another is active: it becomes active at once. With no
  chosen browser, a browser becoming present never switches.
- `bind(clientId)`: unbound binds to `active()`. Bound and its browser not gone: that browser, even if
  no longer active. Its browser gone (active or standby): `{ instanceId: null, closed: true }` exactly
  once, then the next call binds to `active()`. No active: `{ instanceId: null, closed: false }`.
  Every `bind` that returns a browser stamps the client's last use.
- A browser id that links again (new entry, or relinking after an unlink) takes back the clients
  whose closed notice for that id has not been reported yet: they are bound to it again and
  `bind` returns it instead of `closed: true`.
- Idle expiry: `tick()` releases every binding whose last use is at least `bindingIdleMs` (default
  `BINDING_IDLE_MS`, 300000) ago, and drops closed-flag entries that old, unless `isBusy(clientId)`
  (the bridge: a call for that client is still in `pendingCalls`).
- `onClients(instanceId)` is called once whenever the set of clients bound to that browser changes: a
  new binding in `bind` or `bindTo`, `release`, clients flagged closed, a `rename` that moved clients,
  an idle expiry, a relink taking clients back. Not called when `bind` returns an existing binding.
- `bindTo(clientId, instanceId)`: binds the client to that browser (replacing any earlier binding,
  clearing a pending closed flag) and returns `true` whenever the browser is in the registry,
  including a linked browser that lost its window or is gone; `false` and no change when it is not.
  Used for requests that start inside a browser (chat panel, scheduled script).
- `rename(fromId, toId)`: moves the entry to `toId` keeping label, window state, link order (its
  place in `list()`), active role, most-recently-active stamp and every bound client; `chosen()` is
  never rewritten. `false` and no change when `fromId` is unknown, `toId` exists, or they are equal.
  `onChange` fires (the id is part of `list()`).
- `list()` labels: a missing label is `"Browser"`; equal labels get ` 2`, ` 3` in link order.
  The label is `KEEPALIVE.browser.name`, from the extension's `_browserName()`: "Firefox" in
  Firefox; else (`AutoDOMBrowser.name()`) the first
  `navigator.userAgentData.brands` entry that is not "Chromium" or "Not…"; else the name the native
  helper gave (`browser` request, remembered in `storage.local` as `helperBrowserName`); else
  "Chromium". Ulaa reports only "Chromium", so it is named by the helper
  ([native-host](native-host.md)). `KEEPALIVE.browser.engine` (`"chromium"` / `"gecko"`) is not in
  the registry: `server/index.js` keeps it on the socket (`_autodomEngine`) for `sendToolCall`.
- State file: `loadState(file)` returns `{ chosen, lastActive }` (both `null` for a missing or
  unreadable file, `lastActive` `null` for an older `{"instanceId"}` file); `saveStateTo(file,
  { chosen, lastActive })` writes `{"instanceId": <chosen or null>, "lastActive": <id or null>}` and
  never throws. `loadChosen(file)` returns the chosen id from either format; `saveChosenTo(file, id)`
  still writes the old `{"instanceId"}` format. The bridge keeps the file at
  `~/.autodom/active-browser.json` for port 9876 and `~/.autodom/active-browser-<port>.json` for any
  other port.

Citations: `server/browser-registry.js` (`createBrowserRegistry`, `bind`, `bindTo`, `rename`, `tick`, `loadState`, `saveStateTo`, `loadChosen`, `saveChosenTo`); `server/index.js` (`ACTIVE_BROWSER_FILE`, `pushBrowserStateTo`, `_syncBrowserTick`)

## Connected to

- **owns:** the active-browser decision and the client-to-browser binding.
- **owned-by:** the bridge process: one `browsers` registry in `server/index.js`, fed by
  `_linkExtensionSocket`, socket close, `BROWSER_WINDOWS`, a later `KEEPALIVE`'s `browser.hasWindow`
  and `BROWSER_USE`; ticked every 1 s by the process that owns the port only (`_syncBrowserTick`).
- **joins:** [bridge-roles](bridge-roles.md) (the process that owns one registry).
- **looks-like-but-is-not:** the lockfile ([lockfile](lockfile.md)), which names the bridge, not a browser.

## If you change this

- **Hits:** the grace constant or the gone rule changes when handover happens; the `bind` result shape
  is what bridge call routing reads ([tool-call](../../processes/tool-call.md) steps 3-4); the saved file shape (`{"instanceId", "lastActive"}`) is read back by
  `loadState` / `loadChosen`. `autodom setup` (`server/setup/cli.js`) also reads the file, and
  `list()`'s `instanceId`s and labels, to decide when a newly added extension has linked
  ([app-folder](app-folder.md)).
- **Hits the extension too:** `list()` and `clientsOn()` become `BROWSER_STATE` (`browsers`, `clients`),
  which the popup renders as the Browsers list and the In use word; `onChange` and `onClients` decide
  when it is sent.

## Surfaces

| Surface | Role |
|---|---|
| bridge process | drives `link` / `unlink` / `tick` / `choose`; `bind` routes every `TOOL_CALL`; `bindTo` on chat and `RUN_SCRIPT`; `release` on `SESSION_RELEASED` / `CLIENT_GONE` |
| extension | reads `BROWSER_STATE` (built from `list()` and `clientsOn()`) for the popup's word, button and Browsers list |

## See

- Source: `server/browser-registry.js`
- Test: `tests/browser-registry.test.mjs`
