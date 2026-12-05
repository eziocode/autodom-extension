---
type: object
cluster: tools
universe: live
status: verified
verified: 2026-12-05 @ 97d8275
title: "Tool argument normalizer"
description: "Rewrites near-miss arguments (types, case, aliases) before zod validates; notes what it dropped"
entity: ../../../server/tool-args.js
---

# Tool argument normalizer

`normalizeToolArgs` in `server/tool-args.js`, wired as a zod `preprocess` around every tool's
input schema.

## Why this shape

Every rejected call costs the agent a turn, and weaker models often never recover. Many errors
are unambiguous given the schema (`"80"` for 80, `null` for omitted, `source_selector` for
`sourceSelector`, `from/to` for a drag), so they are fixed instead of rejected. Nothing is
guessed; unknown params are dropped with a "did you mean" note. The schema `tools/list` shows is
unchanged (`server/tool-args.js:1-21`).

## Shape

- `buildArgSpec(jsonSchema)` (`server/tool-args.js:89`), `normalizeToolArgs(tool, args, spec)`
  (`:425`), `suggestParam` (`:220`), `argNotesText` (`:488`).
- Wiring: `_lenientInputSchema` wraps each schema in `z.preprocess` and carries `_argNotes`;
  falls back to plain validation if the schema cannot be extended: `server/index.js:8507-8522`.
- Notes appended to the result as one text line: `_withArgNotes`, `:8524-8528`.

## Connected to

- **owned-by:** [tool-registry](tool-registry.md).
- **joins:** every tool schema.
- **looks-like-but-is-not:** [playwright-aliases](playwright-aliases.md) (whole alternate tools,
  not argument fixes).

## If you change this

- **Hits:** what every client's malformed calls become; `tests/tool-args.test.mjs`.
- **Does not hit:** listed schemas; tool behaviour once args are valid.

## Surfaces

| Surface | Role |
|---|---|
| MCP clients | send args; see notes |

## See

- Source: `server/tool-args.js:425`
