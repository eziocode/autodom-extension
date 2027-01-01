# Code Mode

With Code Mode the model writes one script against a typed `autodom.*` API instead of making one MCP call per
browser step. `run_code` runs the script in a QuickJS (wasm) sandbox. Intermediate results stay in the
sandbox; only the script's return value and its `console.log` output come back. Code Mode is experimental.

```js
await autodom.navigate({ url: "https://example.com" });
const links = await page.eval(() => [...document.links].map((a) => a.href));
return links.filter((h) => h.includes("/docs/")).slice(0, 10);
```

- [What a script can use](#what-a-script-can-use)
- [Which tools are listed](#which-tools-are-listed)
- [Approvals](#approvals)
- [Saved and scheduled scripts](#saved-and-scheduled-scripts)
- [Sessions](#sessions)
- [Measured cost](#measured-cost)

## What a script can use

- `autodom.<tool>(params)` for browser tools, `page.eval(fn, ...args)` (runs `fn` in the active tab through
  `execute_code`), `emitImage(ref)`, `sleep(ms)` and `console`. There is no `fetch`, `require`, timer or file
  access.
- `code_api` returns the API. Without arguments it gives one line per tool, grouped by area (observe, act,
  navigate, tabs, script, debug, storage, workflow, audit; about 15 KB). `{tools: [...]}`, `{area}` or
  `{query}` gives exact TypeScript declarations. The most used tools (`get_dom_state`, `navigate`, `click`,
  `list_tabs`, `query_elements`, ...) declare their result type; the index marks the rest `(returns any)`.
  A script can look tools up itself with `codemode.search` and `codemode.describe`.
- Every inner call is the same tool an MCP client would call: its arguments are checked, then domain limits,
  confirm mode, approval rules and the audit log apply. Meta tools (`batch_actions`, `confirm_action`,
  `approval_rules`, ...) cannot be reached from a script.
- `allow: "read" | "write" | "destructive"` caps the risk level a script may use.
- Limits per run: 60 s by default (`timeoutMs` up to 300 s), 32 MB heap, 200 tool calls.

## Which tools are listed

| `AUTODOM_CODE_MODE` | `tools/list` |
|---|---|
| not set | `run_code` and `code_api` are in the short default list; with `AUTODOM_TOOLS=full` also the four `script_*` tools |
| `0` or `off` | none of the six |
| `only` | 14 tools in about 11 KB: the six, `confirm_action`, `cancel_action`, `recall`, `finish_session` and the `schedule_*` tools |

Every other tool stays callable by name. Unless Code Mode is off, the server's instructions tell the model to
use `run_code` for work of several steps.

## Approvals

- A call held for approval pauses the script, and `run_code` returns the hold. Once you approve it (inline or
  in AutoDOM's side panel), the call runs and the script goes on, and the client gets the script's result or
  its next hold. Declining (`cancel_action`) makes the call throw `ApprovalDenied` inside the script. The time
  spent waiting does not count toward `timeoutMs`. A paused script is discarded after 5 minutes, together with
  its hold; at most 8 scripts can be paused at once.
- A script that opens an incognito window by `incognito: true` is kept in the server's memory while it runs. If it
  stayed in normal windows after all, its record is written at its end. So `run_code {resume}` cannot go on with
  it after the server has stopped or the approval has expired.
- `page.eval` and `autodom.execute_code` run JavaScript in the page, with the page's full network and cookie
  access, which the sandbox itself never has. They have a gate of their own, next to `allow`: set
  `pageEval: "deny"` on a run or a saved script to refuse them (the script gets `PageEvalDenied`), or `"ask"`
  to hold each call for your approval. In confirm mode every call is held, like `execute_code`.
  `AUTODOM_CODE_PAGE_EVAL=allow|ask|deny` sets it for the whole server; a run or script can only make it
  stricter, and an unknown value denies.
- `AUTODOM_SCRIPT_SAVE=ask` holds every `script_save` for your approval. The hold carries the script's code
  and says when it replaces a saved script. `deny` refuses saves, and so does an unknown value. A saved script
  runs again without a model and can be scheduled, so a person may want to read what a model keeps. Scripts
  already in `~/.autodom/scripts` keep running.

## Saved and scheduled scripts

- `script_save {name, code}` stores a script that worked in `~/.autodom/scripts/<id>.json`. Its syntax is
  checked; it is not run. `run_code {script: id, input}` runs it again; the script reads `input`.
  `script_list`, `script_get` and `script_delete` manage them. Each script records its last finished run.
- `schedule_create {scriptId, every | daily | weekly, variables}` schedules one; `variables` become `input`.
  The extension's scheduler asks the connected server to run it. Each run gets tabs of its own and closes them
  afterwards (unless `keepTab`).
- Nobody is there to answer in a scheduled run: a call that needs approval stops it (status `held`, with a
  notification).
- A scheduled script runs only while a server is connected, that is while an MCP client has AutoDOM running.
  Otherwise the run is `skipped`, with a notification.

## Sessions

A script runs in the session of its `run_code` call. Pass `task` or `session`
next to `code`; inside the script there is nothing to pass:

```js
run_code {
  task: "Docs dashboard",   // first call; later calls: session: "<id from the reply>"
  code: `await autodom.navigate({ url: "https://example.com/docs" });
         return (await autodom.extract_text({ selector: "h1" })).text;`
}
```

- Every `autodom.*` call acts on that session's tabs only.
- If the session's tab is closed or taken by the user, or the user opens a page
  in it, the script ends at its next call with `TAB_CLOSED`, `TAB_MOVED` or
  `TAB_NAVIGATED`. `try`/`catch` does not keep it going. The error says what
  changed. A tab with a page the user opened is theirs: run a script for the
  rest in a new tab.
- `TAB_IN_USE` ends it too: the script named a tab of another session or of the
  user.
- A paused script goes on in the session that started it.

## Measured cost

`scripts/codemode-bench/bench.mjs` replays three tasks through a real AutoDOM
server, with [output compaction](TOOLS.md#output-compaction-atk) on as shipped. The browser side is a fake
extension that answers from recordings of real pages, made on 2026-10-23 with
`scripts/codemode-bench/capture.mjs` (Hacker News, the Wikipedia article
"WebAssembly", and a Wikipedia search):

| Task | Goal |
|---|---|
| `hn_top5` | Top 5 Hacker News stories with points and comment counts |
| `wiki_outline` | Title, intro and section headings of a Wikipedia article |
| `search_open_first` | Search Wikipedia, open the first hit, report its title and URL |

Each task runs four ways:

| Approach | Tools listed | Transcript |
|---|---|---|
| classic | 22 (`AUTODOM_CODE_MODE=0`) | The standard tools the usual way: `navigate`, `take_snapshot` or `get_dom_state`, `extract_text`, `click_by_index`, ... |
| classic+exec | 22 (`AUTODOM_CODE_MODE=0`) | The standard tools, using `execute_code` wherever it helps. The strongest baseline without Code Mode. For `hn_top5` the classic run already does this. |
| code (hybrid) | 22 (the default) | `code_api` once, then one `run_code` script |
| code | 14 (`AUTODOM_CODE_MODE=only`) | The same `code_api` and `run_code` calls |

It counts the bytes the model would read. Every request carries the tool list
plus the conversation so far (each call's arguments and result), and a task
takes one request per call plus one for the answer. Tokens are estimated as
bytes / 4. All approaches must return the same answer, which the script checks
(`--check`).

### Results

Measured with version 10.0.0:

| Task | Approach | Calls | Tool list B (x turns) | Results B | Args B | Input B | ~Tokens | vs classic | Input excl. tool list B | vs classic |
|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| hn_top5 | classic | 3 | 24,079 (x4) | 6,888 | 505 | 110,477 | 27,619 |  | 14,161 |  |
| hn_top5 | code (hybrid) | 2 | 23,843 (x3) | 1,546 | 543 | 74,670 | 18,668 | 32% less | 3,141 | 78% less |
| hn_top5 | code | 2 | 11,358 (x3) | 1,546 | 543 | 37,215 | 9,304 | 66% less | 3,141 | 78% less |
| wiki_outline | classic | 2 | 24,079 (x3) | 5,991 | 121 | 78,582 | 19,646 |  | 6,345 |  |
| wiki_outline | classic+exec | 2 | 24,079 (x3) | 641 | 417 | 73,528 | 18,382 | 6% less | 1,291 | 80% less |
| wiki_outline | code (hybrid) | 2 | 23,843 (x3) | 1,567 | 494 | 74,642 | 18,661 | 5% less | 3,113 | 51% less |
| wiki_outline | code | 2 | 11,358 (x3) | 1,567 | 494 | 37,187 | 9,297 | 53% less | 3,113 | 51% less |
| search_open_first | classic | 4 | 24,079 (x5) | 5,649 | 250 | 136,762 | 34,191 |  | 16,367 |  |
| search_open_first | classic+exec | 4 | 24,079 (x5) | 1,234 | 436 | 123,964 | 30,991 | 9% less | 3,569 | 78% less |
| search_open_first | code (hybrid) | 2 | 23,843 (x3) | 1,555 | 589 | 75,037 | 18,759 | 45% less | 3,508 | 79% less |
| search_open_first | code | 2 | 11,358 (x3) | 1,555 | 589 | 37,582 | 9,396 | 73% less | 3,508 | 79% less |

The raw numbers are in [codemode-bench.json](codemode-bench.json).

### What the numbers say

1. **In the default setup a script reads 5-45% less than the standard tools
   used the usual way**, and with `AUTODOM_CODE_MODE=only` 53-73% less. About
   half of the second saving is the shorter tool list. Most MCP clients cache
   the tool list, so that part is billed as cheap cache reads rather than full
   input, but it still fills the context window.
2. **Leaving the tool list out, Code Mode reads 51-79% less than the standard
   tools used the usual way** (9.8 KB against 36.9 KB over the three tasks),
   because page snapshots and page text never reach the model.
3. **Against an agent that already uses `execute_code` well, Code Mode is about
   even.** On the single-page task it reads more (3.1 KB against 1.3 KB). On the
   task of several steps it is level (3.5 KB against 3.6 KB) and needs 2 calls
   instead of 4. About 70% of what the tools return here comes from
   `code_api`, which a session needs once and not per task.
4. **Fewer turns.** Code Mode needed 2 calls where the classic runs needed 2-4.
   Each saved turn is a model round trip (latency and output tokens), which
   this benchmark does not measure.

### Limits

- No model runs. The transcripts are hand-written and minimal, so they show
  no retries, extra snapshots or wrong turns. Real classic runs usually take
  more steps than these, and real scripts sometimes fail and are rewritten.
  The benchmark measures what each approach costs when it goes right, not
  which one a model uses better.
- Three tasks on three sites. Tasks with more steps per page favour Code
  Mode more; single lookups favour a well-used `execute_code`.
- The classic transcripts call some tools by name that the default list does not
  show, such as `get_dom_state`, `click_by_index` and `execute_code`. Finding them
  first would add a call.
- `click_by_index` was not recorded, because recording it would have meant
  clicking on the live page. The replay uses the extension's documented
  result shape, about 100 B.
- Tokens are bytes / 4, not a tokenizer count.
- The benchmark runs with `AUTODOM_SESSIONS=single`, so no call passes a `session`.

### Rerun

```bash
node scripts/codemode-bench/bench.mjs --check
```

CI runs this: it fails if the approaches disagree on an answer, or if Code
Mode reads more than the best classic approach on any task. To refresh the
recordings, with the extension connected to a running bridge:

```bash
node scripts/codemode-bench/capture.mjs
```

The capture script starts its own server, which joins the running bridge as a
proxy. It visits the pages in its own background tab group, only reads them,
and closes the group when it is done.
