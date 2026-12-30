# Security batch 4: design

Approved by the owner on 2026-12-30 ("start batch 4"), with one decision made that day: without a
proof the link is refused, and it repairs itself when one side is only older.

## Goal

The browser and the local AutoDOM server each know that the other one is AutoDOM and belongs to the
same user. The secret behind that has an end, and can be ended at once.

## What it protects against, and what not

- Another user of the same machine, and two users who both run AutoDOM on port 9876: a browser never
  links to somebody else's server, and a server never takes somebody else's browser.
- A program that only claims to be the extension by sending its Origin, or that sits on the port.
- **Not** a program that already runs as the same user: it can read what AutoDOM can read. No
  design that needs no password changes that, and SECURITY.md says so.

## Approaches considered

| Question | Picked | Not picked, and why |
|---|---|---|
| Who makes the browser's proof | The native helper, from the server's own token. The browser starts it for our extension only | A secret kept in the extension: a second long-lived copy to protect and to revoke. |
| Which proof | A one-time challenge each way, answered with an HMAC that names role, port and origin | Sending the token: whoever sits on the port would get it. |
| No proof possible | Refuse; an older side may only be updated or reloaded | A warning for one release: a fake only has to claim that it is old. A pairing code typed by hand: a screen and a long-lived secret for few browsers. |
| Ending the secret | The server's token changes every 12 hours and on `autodom revoke` | A token per client: every client reads it from the same file, so it would protect nothing more. |

The message names and the helper command are the ones `feat/firefox-support` already uses for Firefox
(`LINK_CHALLENGE`, `LINK_PROOF`, `link-token`), so there is one mechanism for all browsers when
that branch is merged.

## Decisions

1. **The link.** A socket with an allowed Origin starts as pending. The server sends
   `LINK_CHALLENGE {challenge}`. The extension asks the helper `link-token {port, challenge, mine}`
   and gets `{proof, expect}`. It sends `LINK_PROOF {proof, challenge: mine}`. The server checks it
   and answers `LINK_OK {proof}`, which must equal `expect`. Before that the server reads and
   sends nothing else, and the extension runs nothing.
2. **Limits.** Ten seconds, eight pending sockets, 1 KB per pending socket.
3. **The helper** answers `link-token` only when a browser started it for an extension, takes the
   origin from the browser and not from the request, and only while the server that wrote the
   token is running.
4. **Where the token lies.** In the lock file as before, and in `~/.autodom/run/bridge-<port>.json`
   (mode 0600), because the browser and an IDE may have different temporary folders. A file that is a link,
   belongs to someone else or can be written by others is not used.
5. **Host.** The WebSocket port accepts loopback names only.
6. **Programs** (workers, helper, setup) send the token in the `Authorization` header. A token in
   the URL is refused.
7. **Token life.** 12 hours. The token before it is accepted for one more minute. Open links stay.
   A token set with `AUTODOM_TOKEN` does not change by itself.
8. **Revoking.** `autodom revoke` (or `autodom setup --revoke`) changes the token of every running
   server and closes all its links. AutoDOM's own parts link again by themselves with the new one.
9. **Self-repair.**
   - Older server: it sends no challenge. The extension does not link, runs nothing it sends, and may
     only ask its version and tell it to update, under the same settings as today.
   - Older extension: its first message is no proof. The server tells it once to reload, which
     loads the new files where they are in place, and refuses it.
   - No helper: the status says "Set up AutoDOM" with the command.

## Limits that remain

- A browser in which the helper cannot run (some Snap and Flatpak builds, or a company policy
  against it) cannot link.
- A server in WSL or a container cannot link to a browser outside of it.
- Whoever holds the token can link, also as a browser. Tests rely on that.
