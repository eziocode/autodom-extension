---
type: object
cluster: storage
universe: live
status: verified
verified: 2026-12-07 @ working tree
title: "Site memory"
description: "Per-origin notes, fixes and misses under ~/.autodom/sites, handed back as one site_notes line"
entity: ../../../server/site-memory.js
---

# Site memory

What AutoDOM has learned about a site, kept on this machine and added to a result as one
`site_notes` line when it helps. Tool: `site_notes` (read / write / forget).

## Why this shape

An agent that failed on a site last week should not fail the same way today. The store learns
without a model: a miss followed by a success of the same tool is a fix. It keeps the origin
only (never a path or query), tool names, selectors and visible labels; typed text, form values
and page content are never kept (`server/site-memory.js:1-17`). One file per origin so a site
can be read, diffed or deleted by hand.

## Shape

- Path `<AUTODOM_HOME or ~/.autodom>/sites/<scheme>_<host>_<port>.json`; whole-file replace
  through a temp file, since several AutoDOM processes may write the same site.
- `SITE_LIMITS` (`server/site-memory.js:22`): 10 notes of 200 chars, 20 fixes, 40 misses, 32 KB a
  file, 200 files (oldest removed), hint at most 200 chars, fix window 3 calls.
- `originOf` (`:39`) http(s) origin or null; `targetOf` (`:75`) what a call named, or null when
  it must not be kept (`text` is a target for click only, never for type_text; a selector that
  quotes a `value` is dropped).
- `createSiteMemory` (`:118`): `observe` (`:185`) learns visits, settle time, misses and fixes;
  `hintFor` (`:234`) picks the one line; `read`, `addNote`, `forget`, `flush`.
- Server wiring: every extension result passes `_siteAfter` (`server/index.js:846`, called at
  `:5069`). The site a client is on comes from results that carry a URL (navigate,
  take_snapshot, get_page_info, get_dom_state, open_new_tab, switch_tab) and from
  `page_changes.navigation`. A hint is added on a failed call, and once per session on the
  first navigate to a site.
- Private windows: the extension marks results `__private`
  (`extension/background/service-worker.js:13343`, `:13465`); the server strips the marker, learns
  nothing and forgets which site the client was on.
- `AUTODOM_SITE_MEMORY=off` (`siteMemoryEnabled`, `server/site-memory.js:34`) turns it all off.
- Tool `site_notes`: `server/index.js:10150`; not in the lean list, reached through `use_tool`.

## Connected to

- **owns:** `~/.autodom/sites/*.json`.
- **owned-by:** the bridge process that answered the call.
- **joins:** [tool-registry](../tools/tool-registry.md) (`site_notes`, `use_tool`);
  [sw-tool-handlers](../browser-runtime/sw-tool-handlers.md) (`__private` marker,
  `page_changes.waited_ms`); [audit-log](audit-log.md) (the other per-call record under
  `AUTODOM_HOME`).
- **looks-like-but-is-not:** [atk-recall](../tools/atk-recall.md) (trimmed output kept in RAM for
  30 minutes); approval rules (per-site policy set by the user, in the extension).

## If you change this

- **Hits:** `tests/site-memory.test.mjs` (what is kept, caps, redaction), `tests/site-hints.test.mjs`
  (through the real server); `SECURITY.md` "Site memory"; the guide's `tools` topic
  (`server/guide.js`) and `skills/autodom/SKILL.md`.
- **Hits — a new field in the file:** check it against the redaction test before it ships; bump
  `v` if old files cannot be read as the new shape.
- **Does not hit:** the extension's storage; approval gating; ATK output shaping.

## Surfaces

| Surface | Role |
|---|---|
| MCP agents | read `site_notes` lines; call `site_notes` |
| the user | may read or delete files under `~/.autodom/sites` |

## See

- Source: `server/site-memory.js`
