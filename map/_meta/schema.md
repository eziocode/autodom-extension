# Schema - card types and frontmatter for the AutoDOM map

Closed set. A new type needs a reason written here first.

## Types

| `type:` | Folder | Template | Is |
|---|---|---|---|
| `object` | `objects/<cluster>/` | `_templates/object.md` | a noun: module, store, type, policy |
| `process` | `processes/` | `_templates/process.md` | a verb: a movement that actually runs |

## Object frontmatter

| Field | Values |
|---|---|
| `type` | `object` |
| `cluster` | `tools`, `browser-runtime`, `storage`, `permissions`, `bridge` |
| `universe` | `live`, `leftover`, `ghost` |
| `status` | `stub` (frontmatter only), `verified`, `stale` |
| `title` | product name; code name goes in the card's first sentence if different |
| `description` | one line, shown in `_index.md` |
| `entity` | relative path from the card to the owning source file |
| `verified` | `YYYY-MM-DD @ <short sha>`; required when `status: verified` |

## Process frontmatter

`type: process`, `status`, `verified`, `description`, `consumes: []` / `produces: []` as
relative links to object cards. Title is the card's first heading (the verb).

## Naming

Kebab-case slugs (`action-gate.md`). Clusters are by how an editor asks, not by folder layout.
`_index.md` in each cluster is generated: `python3 -I map/_tools/index.py objects/<cluster>`.
