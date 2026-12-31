# Security batch 1: design

Approved by the owner on 2026-12-30 ("Start batch 1"). Five contained fixes; each protection lives
in one shared place and has a test that fails without it.

## Goal

Close five gaps without changing how a normal IDE setup works.

## Approaches considered

| Question | Picked | Not picked, and why |
|---|---|---|
| HTTP ports without a token | Listen, but answer 401 until `AUTODOM_HTTP_TOKEN` is set | Generate a token: the user has to find it, and it is one more secret on disk. Do not listen: the cause is invisible to the script that calls it. |
| Where domain limits are enforced | In the extension's bridge gate, which knows the real tab; the server sends its limits on each call and still checks explicit targets | Server only: it never knows which page a click lands on. |
| Masking | By tool and field, everything typed is masked unless the field is known to be a label | By key name only (today): `text` and `value` say nothing about being secret. |

## Decisions

1. **HTTP (REST and `/mcp`).** One guard for both: loopback Host, then Origin (none, the extension,
   or a loopback page; anything else is 403), then `Authorization: Bearer`. No `*` CORS, no token in
   the URL. `/health` needs no token. REST validates arguments like `use_tool`, only runs listed
   tools, and refuses bodies over 4 MiB.
2. **Logs.** `server/redact.js` masks typed text, form values, cookie, storage and attribute values,
   request bodies and headers, workflow variables, dialog text, and secret URL parameters. A masked
   value is also removed from the error text of the same call. The tool error log moves from `/tmp`
   to `<AUTODOM_HOME>/logs/tool-errors.log`, `0600`, rotated at 1 MiB. The old `/tmp` file is made
   private and is emptied by the popup's Clear button, not deleted.
   Audit files are `0600` in a `0700` folder. Lines already written are not rewritten.
3. **Domain limits.** Read tools stay allowed everywhere, as documented. For every other call the
   page in the tab is checked, or the target when the tool names one (`navigate`, `open_new_tab`,
   cookie and fetch tools). Going back, closing and switching tabs stay possible, so an agent can
   leave a blocked page. Batch and workflow steps are checked one by one. Each client's own limits
   apply to its calls, whichever process owns the port. An extension too old to check is refused.
   With an allowlist, `file:` and other non-web pages are not allowed.
4. **Plans.** A plan runs only when the user approves it. No panel, a card that fails to render, or
   no answer in 2 minutes means not approved. Scheduled prompts have nobody to ask, so the plan tool
   is not offered to them.

## Limits that remain

- The page in the tab decides, not frames embedded in it.
- Workflows the browser runs on a schedule do not pass through a server, so its limits do not apply.
- JavaScript run in an allowed page can still send requests elsewhere.
