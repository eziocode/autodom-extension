# AutoDOM map - where to look before you change AutoDOM

AutoDOM is an MV3 extension for Chromium browsers and Firefox (`extension/`) plus a Node MCP bridge (`server/`) that lets
AI agents drive the browser. This map names the nouns and what moves when you touch one.
It cites source; source wins when they disagree.

## Where things live

| Folder | What it holds |
|---|---|
| [objects/](objects/CONTEXT.md) | one card per noun, in 5 clusters |
| [processes/](processes/CONTEXT.md) | one card per movement (tool call, approval, update, release…) |
| [effects/](effects/CONTEXT.md) | change-impact index, incl. consumers outside the repo |
| [_meta/schema.md](_meta/schema.md) | card types and frontmatter fields |
| `_templates/` | blank cards: a new card is a copy |
| `_tools/` | `index.py` rebuilds `_index.md`; `links.py` checks every link |
| [CONTEXT.md](CONTEXT.md) | how to walk, universes, name collisions, leftovers |

## Route by question

| If you ask | Open | Then stop at |
|---|---|---|
| what can an agent call? | [objects/tools](objects/tools/_index.md) | the card |
| what runs inside the browser? | [objects/browser-runtime](objects/browser-runtime/_index.md) | the card |
| where is X stored? | [objects/storage](objects/storage/_index.md) | the card |
| who may do what / approvals? | [objects/permissions](objects/permissions/_index.md) | the card |
| how does the bridge stay up / update? | [objects/bridge](objects/bridge/_index.md) | the card |
| how does X move end to end? | [processes](processes/_index.md) | the card's Steps |
| I am about to change X | [effects/CONTEXT.md](effects/CONTEXT.md) | the cards it names |
| a UI word doesn't match the code | [CONTEXT.md](CONTEXT.md), Name collisions | the table |

## Outside the map

| Need | Go to |
|---|---|
| tests | `tests/*.test.mjs` (`node --test tests/*.test.mjs`), process tests in `server/test/` (list in `.github/workflows/build.yml`), real Chrome and Firefox in `tests/e2e/` (`node tests/e2e/run.mjs --browser chrome\|firefox`, not in CI) |
| build / release | `scripts/build-extensions.mjs` (Chrome + Firefox packages), `scripts/dev-firefox.mjs` (try the Firefox one), `scripts/sign-firefox.mjs` (Mozilla's signature, maintainer only), `scripts/build-chrome.sh`, `scripts/bump-version.sh`, `.github/workflows/release.yml` |
| user docs | `README.md`, `INSTALL.md`, `UPDATES.md`, `SECURITY.md`; `docs/`: `TOOLS.md`, `SESSIONS.md`, `CONFIGURATION.md`, `CODE_MODE.md`, `WORKFLOWS.md`, `DEVELOPMENT.md` |

## Test isolation

- Tests and trial runs write only to a unique temp folder, never to real user or
  system locations such as ~/Library, ~/.config, browser profiles, app data or
  installed app folders.
- Paths must be injectable. If code has a hardcoded real path, make it
  configurable before testing it.
- Clean up in teardown, even on failure. Delete only what the test created.
- If a test can't avoid a real location, stop and ask me first.

Here: load `tests/helpers/isolate.cjs` first in every test that writes files or starts a process.
`server/native-host-install.js` refuses to touch anything outside its folder under test.

## The one rule

Changing code a card cites? Update the card in the same change, then run
`python3 -I map/_tools/index.py objects/<cluster>` and `python3 -I map/_tools/links.py map`.
