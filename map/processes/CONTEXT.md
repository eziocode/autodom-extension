# Processes - the movements of AutoDOM, one card each

One job: hold one card per movement that actually runs, citing each hop.

## Cards

See [_index.md](_index.md) (generated). Each card: Input → Movement → Output, numbered cited
steps, `consumes` / `produces` linking object cards, Hits / Does not hit.

## Inputs
- Reference (every run): `_templates/process.md`
- Reference (every run): `_meta/schema.md`

Do NOT load: every object card a process touches; open only the ones its `consumes` names.

## Process
1. Only movements that run in code or CI. No aspirational flows.
2. Copy `_templates/process.md`; cite `path:line` for every step.
3. Run `python3 -I map/_tools/index.py processes`.

## Outputs
- `<verb>.md` -> `processes/`; regenerated `_index.md`

## Check
`python3 -I map/_tools/links.py map` passes, and a person follows one card's steps in source and
finds each hop at the cited line.
