---
type: object
cluster: tools
universe: live
status: verified
verified: 2026-12-19 @ 2f1ae7b
title: "ATK output compaction and recall"
description: "Compacts heavy tool results; parks the full text in an in-memory recall store"
entity: ../../../server/atk/index.js
---

# ATK output compaction and recall

ATK ("AutoDOM Token Killer") in `server/atk/`: shrinks tool results before they reach the model;
`recall` returns what was cut.

## Why this shape

Snapshots, HTML, console and network dumps are huge. Compact by default, but never lossy: cut
text goes to a recall store and the output says how to fetch it. The store is memory-only
because it holds page content (`server/atk/recall-store.js:1-5`).

## Shape

- `compactResult(tool, raw, params)` for heavy tools (`server/atk/index.js:91`);
  `finalizeResult` generic cap + stats for every tool (`:108`), applied in the registration
  wrapper (`server/index.js:9275`).
- Off per call `verbose: true`, globally `AUTODOM_OUTPUT=full` (`server/atk/index.js:39-41`).
- A cut reply is no use when it is a file: `print_to_pdf` asks `_replyIsCut` first and writes a larger PDF
  with `writeArtifact` (default `~/Downloads/autodom-pdf/`). A `run_code` script gets every reply whole.
- Filters and budgets: `server/atk/filters.js` (`BUDGETS` `:11`).
- Recall store: 64 entries, 32 MB, 30 min TTL (`server/atk/recall-store.js:8-12`).
- User rules: `~/.autodom/filters.json`; project `.autodom/filters.json` only with
  `AUTODOM_TRUST_PROJECT_FILTERS=1` (`server/atk/rules.js:1-15`).
- Tools `recall` (`server/index.js:11706`), `token_stats` (`:11719`).

## Connected to

- **owns:** recall entries, savings stats, snapshot baselines (`snapshot_after: diff`).
- **owned-by:** the bridge process (lost on restart).
- **joins:** [tool-registry](tool-registry.md); [code-mode](code-mode.md) (`AtkOutput`).
- **looks-like-but-is-not:** RTK (the user's CLI token proxy) — same idea, separate tool.

## If you change this

- **Hits:** what every agent sees from heavy tools; `tests/atk.test.mjs`.
- **Does not hit:** raw extension results or stored data.
- **Outside the tree:** users' `~/.autodom/filters.json` rules. See [effects](../../effects/CONTEXT.md).

## Surfaces

| Surface | Role |
|---|---|
| MCP clients | read compact output; call `recall` |
| user | writes `~/.autodom/filters.json` |

## See

- Source: `server/atk/index.js`
