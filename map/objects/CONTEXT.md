# Objects - the nouns of AutoDOM, one card each

One job: hold one card per noun, grouped by the question an editor asks.

## Clusters

| Cluster | Question | Index |
|---|---|---|
| tools | what can an agent call? | [tools/_index.md](tools/_index.md) |
| browser-runtime | what runs inside the browser? | [browser-runtime/_index.md](browser-runtime/_index.md) |
| storage | where is X stored? | [storage/_index.md](storage/_index.md) |
| permissions | who may do what? | [permissions/_index.md](permissions/_index.md) |
| bridge | how does the bridge stay up and update? | [bridge/_index.md](bridge/_index.md) |

## Inputs
- Reference (every run): `_templates/object.md`
- Reference (every run): `_meta/schema.md`

Do NOT load: other clusters' cards, whole source files when a cited line range answers it.

## Process
1. New card: copy `_templates/object.md` into the cluster; fill every section; cite `path:line`.
2. Mark `status: verified` only with `verified: <date> @ <sha>` and citations; else `stale`.
3. Run `python3 -I map/_tools/index.py objects/<cluster>`.

## Outputs
- `<slug>.md` -> `objects/<cluster>/`; regenerated `_index.md`

## Check
`python3 -I map/_tools/links.py map` passes, and a person (or a cold agent) opens the card's
cited lines and confirms they say what the card says. Code wins over a comment or a card.

Note: one fact, two live homes. Tool risk tiers are defined in `server/index.js` (`TOOL_TIERS`)
and `extension/background/action-gate.js` (`classify` / `tierOf`); a new tool goes in both. A
third copy, `TIERS` in `extension/background/workflow-engine.js`, has no reader (ghost). See
[server-tiers](permissions/server-tiers.md).
