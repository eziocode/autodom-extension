# Security batch 3: design

Approved by the owner on 2026-12-30 ("start batch 3"), with one decision made that day:
Ctrl/Cmd+Shift+L opens the side panel with the cursor in the prompt box; the bar it used to open on
top of the page goes.

## Goal

A web page can neither see nor use AutoDOM's own interface, and what a user typed into a password
field does not reach an agent.

## Approaches considered

| Question | Picked | Not picked, and why |
|---|---|---|
| Where the chat lives | The browser's side panel only | An extension frame inside the page: the page can still cover or move it, and one extension page must stay embeddable. |
| What stays in a page | A small indicator with Stop, in a closed shadow root | Nothing: a user looking at the page must be able to stop a run. |
| Who may send which message | One table of message types per kind of sender, checked before any handler | A check in each handler: the next handler forgets it. |
| Password values | One pass over every tool result, comparing with what the page's secret fields hold | A helper at each of the 15 places that read a value: page functions cannot share code, so it would be copied 15 times. |

## Decisions

1. **Chat.** `chat-panel.js` runs in the side panel only. The worker no longer injects it, and
   Ctrl/Cmd+Shift+K and L both use the side panel. Prompts and plans go to the side panel. With
   none open a prompt waits for the user like any other approval; a plan that cannot be shown stops
   the run.
2. **Indicator.** `content/run-indicator.js` shows "Automation running" and Stop while a chat run is
   active, under the same setting as before. It can ask for one thing, to stop the run, and only on
   a real click.
3. **Chat history** stays in the extension's own storage. A page's `sessionStorage` is cleaned of
   what older versions left there.
4. **Framing.** No AutoDOM page is web-accessible, and the extension's CSP allows only its own
   pages as ancestors.
5. **Messages.** Three kinds of sender: the side panel and the settings page inside it, the offscreen
   document, and a script in a web page. A page script may report recorder steps and user actions,
   take over its own tab, and stop a run. Everything else is refused, and so is a type nobody listed.
6. **Passwords.** A field is secret by its type, its `autocomplete`, or its name (password, card
   number, security code, one-time code). A result value equal to what such a field holds becomes
   `[hidden, N characters]`, and so does a `value="…"` attribute in returned HTML. This covers every
   tool and every caller.

## Limits that remain

- JavaScript an agent runs in a page can change a value before returning it.
- A page can hide or remove the indicator; Stop is also in the side panel.
- A password shown as text elsewhere on the page is not recognised.
