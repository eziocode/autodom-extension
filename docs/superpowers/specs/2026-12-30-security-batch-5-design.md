# Security batch 5: design

Approved by the owner on 2026-12-30 ("start batch 5"), with one decision made that day: updates are
signed with a key that stays on the maintainer's computer.

## Goal

What a web page says cannot make an agent act, less data leaves the machine, and an install accepts only
updates that the maintainer signed.

## Decisions

| Area | Decision | Not picked, and why |
|---|---|---|
| Chat through a CLI | The CLI gets AutoDOM's tools and none of its own. Copilot is attached like Claude, with `--allow-tool autodom` and shell, file and URL tools denied; Codex runs in its read-only sandbox. Flags the user typed into "extra arguments" win. | A judge that reviews each call: its own help says it is no security boundary. |
| Prompts | On stdin, not on the command line, where every user of the machine can read them. | A temporary file: not every CLI reads one. |
| Logs | A chat request is logged by its size and provider. Broker log and wire log are readable by their user only, and the wire log moves to `~/.autodom/logs`. | |
| Page text for MCP clients | The server says once that page text is data. Results that carry page text say so too: one more field in a JSON object, a last line in plain text. Not a block of its own: clients that join all blocks and parse them would break. MCP takes a tool for one that reaches the open world unless it says otherwise, so nothing is added there. | A wrapper around each result: breaks clients that parse it, and costs more tokens. |
| Site notes | Shown as what they are: a note from an earlier session, not an instruction. | |
| Tabs sent to the AI provider | The current tab only, without query string and fragment. `list_tabs` is there when the model needs more. | |
| Addresses | `navigate` and `open_new_tab` take http, https and `about:blank`; `file:` only when the user switched on "Allow access to file URLs" for the extension, and never hidden files or keys. | A setting of our own: Chrome has that switch. |
| AI provider address | https; http only for this machine, and for Ollama in a private network, since it takes no key. | |
| Session recording | Listeners in the extension's isolated world, real events only. | |
| Update signature | Ed25519 over version, commit and checksums. The public key ships in `server/update-keys.json`. | A key in GitHub: does not help against somebody who controls the account. |
| CRX packing | A small packer of our own on `node:crypto`, in a job that installs nothing. | A pinned npm package: still other people's code next to the key. |

## Signed updates

1. The release workflow builds and publishes as before.
2. The maintainer runs `node scripts/sign-release.mjs <version>`. It compares the published archives file by
   file with the tag in the local checkout, shows the commit, asks, signs, and publishes
   `updates-signed.json` beside `updates.json`.
3. An install reads `updates-signed.json`. It takes an update only if the signature is from a key it
   ships with, and then only the files, or for a clone the commit, that were signed. A release that is not
   signed yet is no update.
4. `node scripts/release-key.mjs` makes the key: the private half goes to `~/.autodom-release/`, protected by a
   passphrase, the public half into `server/update-keys.json`. That file is a list, so a new key can be
   added before an old one goes.

Chrome's own update of a managed install stays as it is: the browser checks the CRX signature.

## Limits that remain

- A model can still be fooled by text it was told not to trust. Approvals and limits are the boundary.
- An install from before this accepts updates by checksum until it has taken this version.
