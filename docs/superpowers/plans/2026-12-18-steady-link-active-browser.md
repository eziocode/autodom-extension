# Steady Link and One Active Browser Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** The extension links to the bridge by itself and stays linked while the browser is open, any number of agent tools share it without status flapping, and with several browsers linked exactly one is active and the user can switch it.

**Architecture:** The bridge keeps a list of linked browsers instead of one socket. A pure state machine (`server/browser-registry.js`) decides which browser is active and which browser each client is bound to; `server/index.js` only maps its answers to sockets. The extension always tries to link, starts the bridge through the native helper, reports whether it has a window, and renders one of five status words from a pure function.

**Tech Stack:** Node 20.19+/22.12+/23+ ESM (`server/`), `ws`, Chrome MV3 service worker (`extension/background/`), `node --test` unit tests (`tests/*.test.mjs`), process tests (`server/test/*.cjs`).

**Spec:** `docs/superpowers/specs/2026-12-18-zero-setup-local-install-design.md` — this plan implements sections 3, 4, 5, 6 and the old-bridge part of 9.

**Scope:** The spec is three separable pieces. This is plan 1 of 3; each ships alone.

| Plan | Spec sections | Written |
|---|---|---|
| 1. Steady link and one active browser (this file) | 3, 4, 5, 6, 9 (old bridge) | now |
| 2. npm package, `~/AutoDOM`, `autodom setup`, updater | 1, 2, 8, 9 (helper ownership) | after plan 1 lands, because it builds on names created here |
| 3. Config tab and migration banner | 7, 10 | after plan 2 |

Work on branch `feat/steady-link-active-browser`, cut from `main`.

## Global Constraints

- Tool names, schemas and behaviour do not change.
- `extension/manifest.json` keeps its `key`; the extension ID stays `kpjdffgogiajnkajnjneiboaincnaokf`.
- Status words are exactly: `Ready`, `In use`, `Standby`, `Set up AutoDOM`, `Problem: …`.
- Button labels are exactly: `Active` (disabled) and `Use this browser`.
- The bridge still exits 2 minutes after the last browser and the last agent are gone (`BROKER_ORPHAN_EXIT_MS`, 120 000 ms). The 10-minute no-agent exit does not apply while a browser is linked.
- The extension keeps handling an older bridge's `PORT_BUSY_OTHER_BROWSER` and `SESSION_TIMEOUT` frames.
- An older extension (no `browser` field, possibly no `instanceId`) keeps working against the new bridge.
- A map card that cites changed code is updated in the same task; then run `python3 -I map/_tools/index.py objects/<cluster>` and `python3 -I map/_tools/links.py map`.
- Line numbers below are from `main` at `33e6610`; they drift as tasks land. Find by name.
- Every process test that starts a bridge sets `AUTODOM_HOME` to a fresh temporary folder, so no test reads or writes the developer's real `~/.autodom/active-browser.json`.
- A browser that is unlinked but not yet gone stays in `list()` unchanged, and no `BROWSER_STATE` is pushed for the drop or the relink.

## Review Focus

1. An older extension links (KEEPALIVE without `browser`, or without `instanceId`): it is one browser, active when alone, and tools work as before. → Task 2.
2. The same browser links again while its old socket is still open (service-worker restart): one entry in the list, no Standby flip, calls go to the new socket. → Tasks 1 and 2.
3. The saved choice names a browser that never links again, or `active-browser.json` is unreadable: ignored, the linked browser is active. → Task 1.
4. The user switches the active browser while a call is running in the old one: that call finishes there and its result reaches the client. → Task 3.
5. The new extension meets an older bridge that refuses it (`PORT_BUSY_OTHER_BROWSER`): it shows `Problem: …` naming the fix and retries slowly instead of looping. → Task 5.

---

### Task 1: Browser registry (pure state machine)

**Files:**
- Create: `server/browser-registry.js`
- Test: `tests/browser-registry.test.mjs`
- Create: `map/objects/bridge/active-browser.md` (copy `map/_templates/` object card)

**Interfaces:**
- Consumes: nothing.
- Produces:

```js
export const TAKEOVER_GRACE_MS = 5000;

// chosen: instanceId the user picked earlier, or null.
// saveChosen(instanceId): called when the user picks. onChange(): called after any change to active() or list().
export function createBrowserRegistry({ now = Date.now, graceMs = TAKEOVER_GRACE_MS,
  chosen = null, saveChosen = () => {}, onChange = () => {} } = {})
// returns:
//   link(instanceId: string, { label?: string, hasWindow?: boolean }): void   // idempotent per instanceId
//   unlink(instanceId: string): void
//   setHasWindow(instanceId: string, hasWindow: boolean): void
//   choose(instanceId: string): boolean          // false when not linked
//   tick(): void                                  // applies takeovers whose grace has passed
//   active(): string | null
//   chosen(): string | null
//   list(): Array<{ instanceId, label, state: "active" | "standby", hasWindow: boolean }>
//   bind(clientId: string): { instanceId: string | null, closed: boolean }
//   boundTo(clientId: string): string | null
//   release(clientId: string): void
//   clientsOn(instanceId: string): string[]

export function loadChosen(file: string): string | null      // null on missing or unreadable file
export function saveChosenTo(file: string, instanceId: string): void   // writes {"instanceId": "..."}; never throws
```

Rules the tests pin ("present" = linked and `hasWindow`):

- No active and a present browser exists → it becomes active at once.
- A second browser linking changes nothing.
- `choose(id)` on a linked browser → active at once, `chosen()` is `id`, `saveChosen(id)` called once.
- A browser is "gone" when a `tick()` finds it either unlinked for at least `graceMs`, or without a window for at least `graceMs` while another present browser exists. A lone browser with no window is never gone: it stays active and keeps its clients. Back within grace → nothing changes at all.
- The active browser gone → takeover. Takeover picks, among present browsers: the chosen one; else the one that was active most recently; else the one linked first. Nothing linked → `active()` is `null`.
- The chosen browser becoming present while another is active → it becomes active at once. With no chosen browser, a browser becoming present never switches.
- `bind(clientId)`: unbound → binds to `active()` and returns it. Bound and its browser not gone → returns that browser even when it is no longer active. Its browser gone (active or standby) → returns `{ instanceId: null, closed: true }` exactly once, then binds to `active()` on the next call. No active browser → `{ instanceId: null, closed: false }`.
- `list()` labels: a missing label is `"Browser"`; equal labels get ` 2`, ` 3` appended in link order.

- [ ] **Step 1: Write the failing tests**

```js
// tests/browser-registry.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createBrowserRegistry, loadChosen, saveChosenTo, TAKEOVER_GRACE_MS } from "../server/browser-registry.js";

function make(opts = {}) {
  let t = 1000; const saved = []; let changes = 0;
  const r = createBrowserRegistry({ now: () => t, saveChosen: (id) => saved.push(id), onChange: () => changes++, ...opts });
  return { r, saved, changes: () => changes, advance: (ms) => { t += ms; r.tick(); } };
}

test("one browser linked is active", () => {
  const { r } = make(); r.link("A", { label: "Chrome" });
  assert.equal(r.active(), "A");
  assert.deepEqual(r.list(), [{ instanceId: "A", label: "Chrome", state: "active", hasWindow: true }]);
});
test("a second browser stays standby", () => {
  const { r } = make(); r.link("A", {}); r.link("B", {});
  assert.equal(r.active(), "A");
  assert.equal(r.list().find((b) => b.instanceId === "B").state, "standby");
});
test("choose switches at once and is remembered", () => {
  const { r, saved } = make(); r.link("A", {}); r.link("B", {});
  assert.equal(r.choose("B"), true);
  assert.equal(r.active(), "B"); assert.equal(r.chosen(), "B"); assert.deepEqual(saved, ["B"]);
  assert.equal(r.choose("Z"), false);
});
test("active closing hands over only after the grace period", () => {
  const { r, advance } = make(); r.link("A", {}); r.link("B", {});
  r.unlink("A"); advance(TAKEOVER_GRACE_MS - 1); assert.equal(r.active(), "A");
  advance(1); assert.equal(r.active(), "B");
});
test("active coming back within grace changes nothing", () => {
  const { r, advance, changes } = make(); r.link("A", {}); r.link("B", {});
  const before = changes(); r.unlink("A"); advance(1000); r.link("A", {}); advance(TAKEOVER_GRACE_MS);
  assert.equal(r.active(), "A"); assert.equal(r.list().length, 2);
  assert.equal(changes(), before);       // an unlinked browser stays listed, unchanged, until it is gone
});
test("no window left counts as closed", () => {
  const { r, advance } = make(); r.link("A", {}); r.link("B", {});
  r.setHasWindow("A", false); advance(TAKEOVER_GRACE_MS); assert.equal(r.active(), "B");
});
test("with three browsers the most recently active takes over", () => {
  const { r, advance } = make(); r.link("A", {}); r.link("B", {}); r.link("C", {});
  r.choose("C"); r.choose("A");          // C was active before A
  r.unlink("A"); advance(TAKEOVER_GRACE_MS);
  assert.equal(r.active(), "C");
});
test("the chosen browser becomes active again when it comes back", () => {
  const { r, advance } = make(); r.link("A", {}); r.link("B", {}); r.choose("B");
  r.unlink("B"); advance(TAKEOVER_GRACE_MS); assert.equal(r.active(), "A");
  r.link("B", {}); assert.equal(r.active(), "B");
});
test("without a chosen browser a returning browser does not switch", () => {
  const { r, advance } = make(); r.link("A", {}); r.link("B", {});
  r.unlink("A"); advance(TAKEOVER_GRACE_MS); r.link("A", {});
  assert.equal(r.active(), "B");
});
test("a saved choice that never links is ignored", () => {
  const { r } = make({ chosen: "GONE" }); r.link("A", {});
  assert.equal(r.active(), "A");
});
test("linking the same browser twice keeps one entry", () => {
  const { r } = make(); r.link("A", { label: "Chrome" }); r.link("A", { label: "Chrome" });
  assert.equal(r.list().length, 1); assert.equal(r.active(), "A");
});
test("equal labels are numbered, missing label is Browser", () => {
  const { r } = make(); r.link("A", { label: "Chrome" }); r.link("B", { label: "Chrome" }); r.link("C", {});
  assert.deepEqual(r.list().map((b) => b.label), ["Chrome", "Chrome 2", "Browser"]);
});
test("work stays on its browser after a switch", () => {
  const { r } = make(); r.link("A", {}); r.link("B", {});
  assert.deepEqual(r.bind("c1"), { instanceId: "A", closed: false });
  r.choose("B");
  assert.deepEqual(r.bind("c1"), { instanceId: "A", closed: false });
  assert.deepEqual(r.bind("c2"), { instanceId: "B", closed: false });
  assert.deepEqual(r.clientsOn("A"), ["c1"]);
});
test("release moves a client to the active browser", () => {
  const { r } = make(); r.link("A", {}); r.link("B", {}); r.bind("c1"); r.choose("B");
  r.release("c1"); assert.equal(r.boundTo("c1"), null);
  assert.deepEqual(r.bind("c1"), { instanceId: "B", closed: false });
});
test("a closed browser is reported once, then the client moves", () => {
  const { r, advance } = make(); r.link("A", {}); r.link("B", {}); r.bind("c1");
  r.unlink("A"); advance(TAKEOVER_GRACE_MS);
  assert.deepEqual(r.bind("c1"), { instanceId: null, closed: true });
  assert.deepEqual(r.bind("c1"), { instanceId: "B", closed: false });
});
test("a standby browser that closes is reported once to its clients", () => {
  const { r, advance } = make(); r.link("A", {}); r.link("B", {}); r.bind("c1"); r.choose("B");
  r.unlink("A"); advance(TAKEOVER_GRACE_MS);
  assert.equal(r.active(), "B");
  assert.deepEqual(r.bind("c1"), { instanceId: null, closed: true });
  assert.deepEqual(r.bind("c1"), { instanceId: "B", closed: false });
});
test("a lone browser with no window stays active and keeps its clients", () => {
  const { r, advance } = make(); r.link("A", {}); r.bind("c1");
  r.setHasWindow("A", false); advance(TAKEOVER_GRACE_MS * 3);
  assert.equal(r.active(), "A");
  assert.deepEqual(r.bind("c1"), { instanceId: "A", closed: false });
});
test("no browser linked", () => {
  const { r } = make(); assert.equal(r.active(), null);
  assert.deepEqual(r.bind("c1"), { instanceId: null, closed: false });
});
test("loadChosen and saveChosenTo", () => {
  const dir = mkdtempSync(join(tmpdir(), "autodom-reg-")); const f = join(dir, "active-browser.json");
  assert.equal(loadChosen(f), null);
  saveChosenTo(f, "B"); assert.deepEqual(JSON.parse(readFileSync(f, "utf8")), { instanceId: "B" });
  assert.equal(loadChosen(f), "B");
  writeFileSync(f, "{not json"); assert.equal(loadChosen(f), null);
  saveChosenTo(join(dir, "missing-dir", "x.json"), "B"); // must not throw
});
```

- [ ] **Step 2: Run to verify they fail**

Run: `node --test tests/browser-registry.test.mjs`
Expected: FAIL, cannot find module `../server/browser-registry.js`.

- [ ] **Step 3: Implement `server/browser-registry.js`** with the exports above. No imports except `node:fs` for the two file helpers; no timers (the caller drives `tick()`).

- [ ] **Step 4: Run to verify they pass**

Run: `node --test tests/browser-registry.test.mjs`
Expected: PASS, 19 tests.

- [ ] **Step 5: Write the map card** `map/objects/bridge/active-browser.md`: what it is, the rules list above, `entity: ../../../server/browser-registry.js`, status `verified`. Run `python3 -I map/_tools/index.py objects/bridge` and `python3 -I map/_tools/links.py map`; both exit 0.

- [ ] **Step 6: Commit**

```bash
git add server/browser-registry.js tests/browser-registry.test.mjs map/objects/bridge
git commit -m "feat: browser registry deciding the active browser"
```

---

### Task 2: The bridge accepts every browser

**Files:**
- Modify: `server/index.js` — state (`:950`), readiness helpers (`:987-1030`), `sendToExtensionImmediate` / `notifyClientGone` (`:1293-1313`), shutdown and self-restart loops (`:1775-1812`, `:1864`), socket close (`:3015-3047`), `_handleKeepaliveOrPong` (`:4083-4130`), extension-only guards (`:4778`, `:4794`, `:4840-4877`), `collectBridgeStatus` (`:1387`), message dispatch table (near `:4888`)
- Create: `server/test/test-multi-browser.cjs`
- Modify: `.github/workflows/build.yml` (add `node test/test-multi-browser.cjs` to the process-test list, after `test-broker-lifecycle.cjs`)
- Modify: `map/objects/bridge/bridge-roles.md`, `map/processes/connect-handshake.md`

**Interfaces:**
- Consumes: `createBrowserRegistry`, `loadChosen`, `saveChosenTo`, `TAKEOVER_GRACE_MS` from Task 1; the data-folder resolver in `server/automation-store.js:23`.
- Produces (all in `server/index.js`):

```js
const extensionSockets = new Map();            // instanceId -> socket
const browsers = createBrowserRegistry({ ... }) // chosen from <data folder>/active-browser.json
function isExtensionSocket(socket): boolean     // socket._autodomIsExtension === true
function extensionSocketFor(instanceId): WebSocket | null   // open sockets only
function sendToExtension(instanceId, messageObj): boolean   // false when not open
function broadcastToExtensions(messageObj): void
function pushBrowserState(): void               // one BROWSER_STATE per linked browser
function _isExtensionReady(instanceId = browsers.active()): boolean
function _waitForExtensionReady(timeoutMs = RECONNECT_GRACE_MS, instanceId = browsers.active()): Promise<boolean>
```

Frames:

| Direction | Frame |
|---|---|
| extension → bridge | `KEEPALIVE { instanceId?, browser?: { name: string, hasWindow: boolean } }` (new optional `browser`) |
| extension → bridge | `BROWSER_WINDOWS { hasWindow: boolean }` |
| extension → bridge | `BROWSER_USE {}` |
| bridge → extension | `BROWSER_STATE { you: string, state: "active" \| "standby", activeLabel: string \| null, browsers: Array<{ label, state }>, clients: number }` — `clients` is `browsers.clientsOn(you).length` |

Behaviour:

- `let extensionSocket` is removed. Every `socket === extensionSocket` becomes `isExtensionSocket(socket)`; every "is the extension there" becomes `_isExtensionReady()` or `extensionSockets.size > 0` (the broker idle check at `:1350` uses the latter).
- First `KEEPALIVE` on a socket: `instanceId` is the message's, or `"legacy"` when absent. Mark the socket, store it in `extensionSockets` (terminate and replace an older socket with the same id), call `browsers.link(id, { label: browser?.name, hasWindow: browser?.hasWindow ?? true })`, send `SERVER_INFO` as today, wake waiters for that id. The `PORT_BUSY_OTHER_BROWSER` refusal block is deleted.
- Socket close for an extension socket: only if it is still the socket stored for its id, delete it and `browsers.unlink(id)`.
- `BROWSER_WINDOWS` → `browsers.setHasWindow`. `BROWSER_USE` → `browsers.choose(id)`. Both ignored from non-extension sockets.
- `browsers.onChange` → `pushBrowserState()`. `saveChosen` → `saveChosenTo(<data folder>/active-browser.json)`.
- A `setInterval(() => browsers.tick(), 1000).unref()` runs in the process that owns the port.
- Grace is `Number(process.env.AUTODOM_TAKEOVER_GRACE_MS) || TAKEOVER_GRACE_MS` (tests shorten it).
- `sendToExtensionImmediate(msg)` stays for now and sends to the active browser; Task 3 replaces its client-scoped callers. Frames that answer a request from an extension keep using the socket that asked (`_wsReply(socket, …)`).
- `collectBridgeStatus()` adds `browsers: browsers.list()`.

- [ ] **Step 1: Write the failing process test** `server/test/test-multi-browser.cjs`, in the style of `server/test/test-broker-lifecycle.cjs` (port `19911`, env `AUTODOM_TAKEOVER_GRACE_MS=600`, `AUTODOM_INACTIVITY_TIMEOUT=0`, `AUTODOM_AUTO_RESTART=0`). A fake browser is a `ws` client with header `Origin: chrome-extension://kpjdffgogiajnkajnjneiboaincnaokf` that sends `KEEPALIVE`, records every frame, and answers each `TOOL_CALL` with `TOOL_RESULT { id, result: { from: <its name> } }`. Checks, each printing `ok <n>` and exiting non-zero on the first failure:

```
1. Browser A links (browser.name "Chrome")      → A receives BROWSER_STATE state "active", browsers.length 1
2. Browser B links (browser.name "Ulaa")        → B receives state "standby", activeLabel "Chrome"; A's socket still open; neither receives PORT_BUSY_OTHER_BROWSER
3. Worker w1 calls list_tabs                    → result.from === "A"
4. B sends BROWSER_USE                          → B receives state "active"; A receives state "standby", activeLabel "Ulaa"
5. A closes its socket; wait 300 ms             → B has received no new BROWSER_STATE (grace not over)
6. wait 600 ms more                             → B receives BROWSER_STATE with browsers.length 1
7. Browser C links with KEEPALIVE that has no instanceId and no browser field
                                                → C receives state "standby", its label in B's list is "Browser"
8. B closes; wait 900 ms; worker w2 calls list_tabs → result.from === "C"
9. C links a second socket with the same (absent) instanceId, then closes the first
                                                → worker w2 calls list_tabs → result.from === "C" (answered on the second socket)
```

- [ ] **Step 2: Run to verify it fails**

Run: `cd server && node test/test-multi-browser.cjs`
Expected: FAIL at check 2 (B receives `PORT_BUSY_OTHER_BROWSER`).

- [ ] **Step 3: Implement** the helpers, frames and behaviour above in `server/index.js`.

- [ ] **Step 4: Run to verify it passes**

Run: `cd server && node test/test-multi-browser.cjs`
Expected: `ok 1` … `ok 9`, exit 0. (Check 3's routing works because w1 is the first client and A is active; binding arrives in Task 3.)

- [ ] **Step 5: Run the neighbours**

Run: `cd server && node test/test-reconnect.cjs && node test/test-proxy-reconnect.cjs && node test/test-wsauth.mjs`
Expected: all pass. `test-broker-lifecycle.cjs` step 4 now fails; it is rewritten in Task 4.

- [ ] **Step 6: Update map cards** `bridge-roles.md` (owns: the list of linked browsers; link to `active-browser.md`) and `connect-handshake.md` (step 4: no refusal, registers the browser, sends `BROWSER_STATE`). Run the two map tools; both exit 0.

- [ ] **Step 7: Commit**

```bash
git add server/index.js server/test/test-multi-browser.cjs .github/workflows/build.yml map
git commit -m "feat: bridge links every browser and tracks the active one"
```

---

### Task 3: Calls go to the client's browser

**Files:**
- Modify: `server/index.js` — `sendToolCancel` (`:781`), `_runInternalProxyCall` (`:3905-4030`), `_handleToolResult` (`:4072`), `callExtensionTool` (`:4985`, send at `:5364`, grace waits at `:5243-5252`), `notifyClientGone` (`:1303`), dispatch table
- Modify: `server/test/test-multi-browser.cjs`
- Modify: `map/processes/tool-call.md`

**Interfaces:**
- Consumes: `browsers.bind`, `browsers.release`, `sendToExtension`, `_isExtensionReady(instanceId)`, `_waitForExtensionReady(timeoutMs, instanceId)` from Tasks 1–2.
- Produces:
  - Frame extension → bridge: `SESSION_RELEASED { clientId: string, reason: string }` → `browsers.release(clientId)`.
  - Every `pendingCalls` entry gains `instanceId: string`.
  - Result for a call whose browser closed: `{ error: "The browser this session was using has closed. The next call will use the active browser.", code: "browser_closed" }`.
  - Result when no browser is linked: unchanged from today's "extension not connected" text.

Behaviour:

- Both senders of `TOOL_CALL` (the owner path in `callExtensionTool` and the broker path in `_runInternalProxyCall`) first call `browsers.bind(clientId)` with the same client id they put in the frame. `closed: true` → return the `browser_closed` result without sending. Otherwise send with `sendToExtension(instanceId, …)` and wait for readiness of that `instanceId`, not of the active browser.
- `sendToolCancel(id, reason)` sends to the pending call's `instanceId`.
- `_handleToolResult(socket, message)` ignores a result whose socket is not the one stored for the pending call's `instanceId`.
- `notifyClientGone(clientId)` sends `CLIENT_GONE` to the client's bound browser only, then `browsers.release(clientId)`. `CLIENT_IDLE` handling leaves the binding in place.
- `sendToExtensionImmediate` is deleted. For each caller that is left: a frame that answers, or reports progress on, a request from one extension goes to that extension's socket (carry the socket through, as `_wsReply` does); only a frame that concerns every browser uses `broadcastToExtensions`.

- [ ] **Step 1: Extend the process test** with checks after check 4 of Task 2 (renumber the rest):

```
4a. Worker w1 (already used A) calls list_tabs after the switch to B   → result.from === "A"
4b. New worker w2 calls list_tabs                                       → result.from === "B"
4c. A holds its next TOOL_CALL for 500 ms before answering; w1 calls list_tabs, and while it waits
    A sends BROWSER_USE then B sends BROWSER_USE                        → w1's result.from === "A"
4d. A sends SESSION_RELEASED { clientId: <clientId from w1's TOOL_CALL frames>, reason: "idle" };
    w1 calls list_tabs                                                  → result.from === "B"
4e. New worker w3 is started while A is active again (A sends BROWSER_USE first). A holds w3's TOOL_CALL
    (id X) for 500 ms. Meanwhile B sends TOOL_RESULT { id: X, result: { from: "B-forged" } }
                                                                        → w3's result.from === "A"
    Afterwards B sends BROWSER_USE so the following checks start with B active.
```

and replace check 8 with:

```
8. w2 is bound to B. B closes; wait 900 ms; w2 calls list_tabs          → result.code === "browser_closed"
8a. w2 calls list_tabs again                                            → result.from === "C"
```

- [ ] **Step 2: Run to verify it fails**

Run: `cd server && node test/test-multi-browser.cjs`
Expected: FAIL at 4a (`from` is `"B"`).

- [ ] **Step 3: Implement** the routing above.

- [ ] **Step 4: Run to verify it passes**

Run: `cd server && node test/test-multi-browser.cjs`
Expected: every check prints `ok`, exit 0.

- [ ] **Step 5: Run the neighbours**

Run: `cd server && node test/test-concurrency.cjs && node test/test-tool-cancel.cjs && node test/e2e.cjs && node test/test-isolation-lifecycle.cjs`
Expected: all pass.

- [ ] **Step 6: Update** `map/processes/tool-call.md` steps 2–4 and 7 (bind, per-browser send, result accepted only from that browser). Run the two map tools; both exit 0.

- [ ] **Step 7: Commit**

```bash
git add server/index.js server/test/test-multi-browser.cjs map
git commit -m "feat: route each client's calls to the browser it started in"
```

---

### Task 4: The bridge lives as long as a browser is linked

**Files:**
- Modify: `server/index.js` — broker idle check (`:1329-1363`), `startInactivityTimer` call in `_handleKeepaliveOrPong` and its body (`:1438-1514`)
- Modify: `server/test/test-broker-lifecycle.cjs`
- Modify: `map/objects/bridge/bridge-roles.md`

**Interfaces:**
- Consumes: `extensionSockets` from Task 2.
- Produces: no new names. Behaviour only:
  - In a `--bridge-only` process the inactivity timer is never started, so it sends neither `INACTIVITY_WARNING` nor `SESSION_TIMEOUT` and never shuts down for idleness. Its lifetime is `_brokerIdleCheck` alone.
  - `_brokerIdleCheck` treats "a browser is linked" like "a worker is attached" for the no-workers rule: `_noWorkersSince` is refreshed while `extensionSockets.size > 0`. The orphan rule (nothing attached for `BROKER_ORPHAN_EXIT_MS`) is unchanged.
  - Legacy mode (`AUTODOM_BROKER=0`) keeps today's timer.

- [ ] **Step 1: Change the process test.** In `server/test/test-broker-lifecycle.cjs`: set `AUTODOM_INACTIVITY_TIMEOUT: "4000"` in `ENV`; rewrite step 4 and add 5a (update the header comment to match):

```
4.  A second browser (different instanceId) links  → it receives BROWSER_STATE state "standby"; the first browser's socket is still open
5a. All workers are killed; the first browser stays linked; wait 9000 ms
                                                   → the broker pid is still alive, and the browser received
                                                     neither SESSION_TIMEOUT nor INACTIVITY_WARNING
6.  The browsers close; wait AUTODOM_BROKER_ORPHAN_EXIT_MS + 2000 ms → the broker pid is gone   (existing step, unchanged assertion)
```

- [ ] **Step 2: Run to verify it fails**

Run: `cd server && node test/test-broker-lifecycle.cjs`
Expected: FAIL at 5a (broker exited, or `SESSION_TIMEOUT` received).

- [ ] **Step 3: Implement** the two changes.

- [ ] **Step 4: Run to verify it passes**

Run: `cd server && node test/test-broker-lifecycle.cjs`
Expected: all steps pass, exit 0.

- [ ] **Step 5: Update** `map/objects/bridge/bridge-roles.md` "Broker exit" line. Run the two map tools; both exit 0.

- [ ] **Step 6: Commit**

```bash
git add server/index.js server/test/test-broker-lifecycle.cjs map
git commit -m "feat: keep the bridge up while a browser is linked"
```

---

### Task 5: The extension links by itself and knows its status

**Files:**
- Create: `extension/background/link-status.js`
- Test: `tests/link-status.test.mjs`
- Modify: `extension/manifest.json` (move `nativeMessaging` from `optional_permissions` to `permissions`)
- Modify: `extension/background/service-worker.js` — module loading (`:9-30`), run flag and watchdog (`:66-153`), old-bridge handlers (`:4073`, `:4095`), dispatch table (`:4937`), socket open/close (`:4979-5200`), `_keepaliveMsg` (`:5268`), `GET_STATUS` (`:5747`), `SET_AUTO_CONNECT` / `STOP_MCP` handlers (`:5677-5691`), `broadcastStatus` (`:6602`), `_maybeEnsureBroker` (`:13744-13757`), startup restore (`:13770-13803`)
- Test: `tests/sw-always-link.test.mjs` (harness: `tests/helpers/sw-harness.mjs`, as used by `tests/sw-tool-lanes.test.mjs`)
- Modify: `map/processes/connect-handshake.md`, `map/objects/bridge/native-host.md`

**Interfaces:**
- Consumes: frames `BROWSER_STATE`, `BROWSER_WINDOWS`, `BROWSER_USE`, `SESSION_RELEASED`, `KEEPALIVE.browser` (Tasks 2–3); `AutoDOMTabIsolation.onRelease(fn)` (`extension/background/tab-isolation.js:441`); `_nativeHostRequest(cmd, extra)` (`service-worker.js:14927`).
- Produces:

```js
// extension/background/link-status.js — loaded with importScripts, exported like tool-lanes.js
globalThis.AutoDOMLinkStatus = { linkStatus, LINK_BLIP_GRACE_MS, START_GRACE_MS, SETUP_HINT };
// LINK_BLIP_GRACE_MS = 10000, START_GRACE_MS = 30000
// SETUP_HINT = "Run ./setup.sh in your AutoDOM folder, then reopen this popup."   (plan 2 changes this line)
linkStatus({
  linked: boolean,
  unlinkedForMs: number,            // 0 while linked
  everLinked: boolean,              // linked at least once since the worker started
  helper: "ok" | "missing" | "unknown",
  browserState: { state: "active" | "standby", activeLabel: string | null } | null,
  inUse: boolean,
  problem: string | null,
}) -> { word: "Ready" | "In use" | "Standby" | "Set up AutoDOM" | "Problem", detail: string, button: "active" | "use" | null }
```

  - Runtime messages for the popup: `GET_STATUS` response and `STATUS_UPDATE` broadcast gain `link: { word, detail, button }` and `browsers: Array<{ label, state }>`; new request `USE_THIS_BROWSER` → sends `BROWSER_USE`, responds `{ ok: boolean }`.

`linkStatus` rules, first match wins:

1. `problem` set → `Problem`, detail = `problem`, button `null`.
2. Linked, or `everLinked` and `unlinkedForMs < LINK_BLIP_GRACE_MS`: standby → `Standby`, detail `"<activeLabel> is active"`, button `"use"`; else `inUse` → `In use`, button `"active"`; else `Ready`, button `"active"`.
3. `helper === "missing"` → `Set up AutoDOM`, detail = `SETUP_HINT`, button `null`.
4. `unlinkedForMs < START_GRACE_MS` → `Ready`, detail `"Starting AutoDOM…"`, button `null`.
5. Otherwise → `Problem`, detail `"AutoDOM did not start. Open Bridge check."`, button `null`.

Service-worker behaviour:

- The run flag is always on: at load, `_setShouldRunMcp(true)` and `autoConnectEnabled = true`, whatever `autoConnect` holds in storage. `SET_AUTO_CONNECT` and `STOP_MCP` answer `{ ok: true }` and change nothing.
- `ENSURE_BROKER_AFTER_ATTEMPTS = 1` and `ENSURE_BROKER_THROTTLE_MS = 30000`. A helper reply with `unavailable: true` sets `helper = "missing"`; a good reply sets `"ok"`.
- `_keepaliveMsg()` adds `browser: { name, hasWindow }`. `name` comes from `navigator.userAgentData.brands` (first brand that is not `Chromium` and does not start with `Not`), else `"Chromium"`. `hasWindow` is true when `chrome.windows.getAll({ windowTypes: ["normal"] })` is non-empty.
- `chrome.windows.onCreated` / `onRemoved` recompute `hasWindow`; on change send `BROWSER_WINDOWS { hasWindow }`.
- `AutoDOMTabIsolation.onRelease((clientId, reason) => …)` sends `SESSION_RELEASED { clientId, reason }` when linked.
- `BROWSER_STATE` is stored (in memory and `chrome.storage.session` key `browserState`) and triggers a `STATUS_UPDATE` broadcast. `inUse` is `message.clients > 0`.
- Socket close no longer hides the session border or chat panel and no longer broadcasts a "Disconnected" log line until `LINK_BLIP_GRACE_MS` has passed without a new link. Reconnect attempts start as today.
- Old bridge: `PORT_BUSY_OTHER_BROWSER` sets `problem = "This AutoDOM bridge is older and serves one browser only. Update AutoDOM, then reopen this popup."` and keeps the existing 5-minute back-off; it no longer suggests another port. `SESSION_TIMEOUT` reconnects without changing the shown status. A new link clears `problem`.

- [ ] **Step 1: Write the failing unit tests**

```js
// tests/link-status.test.mjs — load extension/background/link-status.js with vm, as tests/tool-lanes.test.mjs does
// L = the loaded AutoDOMLinkStatus object; plain = (v) => JSON.parse(JSON.stringify(v))
const base = { linked: true, unlinkedForMs: 0, everLinked: true, helper: "ok",
  browserState: { state: "active", activeLabel: "Chrome" }, inUse: false, problem: null };
const s = (over) => L.linkStatus({ ...base, ...over });

test("linked and idle is Ready with the Active button", () =>
  assert.deepEqual(plain(s({})), { word: "Ready", detail: "", button: "active" }));
test("clients working is In use", () => assert.equal(s({ inUse: true }).word, "In use"));
test("standby names the active browser and offers the switch", () =>
  assert.deepEqual(plain(s({ browserState: { state: "standby", activeLabel: "Ulaa" } })),
    { word: "Standby", detail: "Ulaa is active", button: "use" }));
test("a short drop changes nothing", () =>
  assert.equal(s({ linked: false, unlinkedForMs: L.LINK_BLIP_GRACE_MS - 1 }).word, "Ready"));
test("no helper asks for setup", () =>
  assert.deepEqual(plain(s({ linked: false, everLinked: false, unlinkedForMs: 60000, helper: "missing", browserState: null })),
    { word: "Set up AutoDOM", detail: L.SETUP_HINT, button: null }));
test("first start shows Ready while the bridge starts", () =>
  assert.deepEqual(plain(s({ linked: false, everLinked: false, unlinkedForMs: 2000, browserState: null })),
    { word: "Ready", detail: "Starting AutoDOM…", button: null }));
test("a bridge that never starts is a problem", () =>
  assert.equal(s({ linked: false, everLinked: false, unlinkedForMs: L.START_GRACE_MS, browserState: null }).word, "Problem"));
test("an explicit problem wins over everything", () =>
  assert.deepEqual(plain(s({ problem: "x" })), { word: "Problem", detail: "x", button: null }));
```

- [ ] **Step 2: Run to verify they fail**

Run: `node --test tests/link-status.test.mjs`
Expected: FAIL, file not found.

- [ ] **Step 3: Implement `extension/background/link-status.js`** and add it to the service worker's `importScripts` block.

- [ ] **Step 4: Run to verify they pass**

Run: `node --test tests/link-status.test.mjs`
Expected: PASS, 8 tests.

- [ ] **Step 5: Write the failing service-worker tests** `tests/sw-always-link.test.mjs`:

```
"links without a click": load the worker with empty storage
    → a WebSocket to ws://127.0.0.1:9876 was constructed; GET_STATUS.running === true
"asks the helper to start the bridge on the first refusal": the first socket errors
    → sendNativeMessage was called with ("com.autodom.bridge", { cmd: "ensure", port: 9876 })
"keepalive carries the browser": open the socket
    → the first sent frame parses to type "KEEPALIVE" with browser.name a non-empty string and browser.hasWindow === true
"reports the last window closing": fire windows.onRemoved with getAll returning []
    → a frame { type: "BROWSER_WINDOWS", hasWindow: false } was sent
"reports a released session": call the function registered with AutoDOMTabIsolation.onRelease with ("mcp_x", "idle")
    → a frame { type: "SESSION_RELEASED", clientId: "mcp_x", reason: "idle" } was sent
"standby state reaches the popup": deliver BROWSER_STATE { you: "i", state: "standby", activeLabel: "Ulaa", browsers: [], clients: 0 }
    → GET_STATUS.link deep-equals { word: "Standby", detail: "Ulaa is active", button: "use" }
"use this browser": send runtime message USE_THIS_BROWSER
    → a frame { type: "BROWSER_USE" } was sent and the response is { ok: true }
"an old bridge that refuses is a problem, not a loop": deliver PORT_BUSY_OTHER_BROWSER { port: 9876 }
    → GET_STATUS.link.word === "Problem"; no new WebSocket is constructed within the next 60 s of fake time
"a short drop is silent": close the socket after a link
    → no runtime message of type STATUS_UPDATE with connected === false was sent, and no HIDE_SESSION_BORDER tab message
"stop and auto-connect switches do nothing": send STOP_MCP then SET_AUTO_CONNECT { value: false }
    → GET_STATUS.running === true
```

- [ ] **Step 6: Run to verify they fail**

Run: `node --test tests/sw-always-link.test.mjs`
Expected: FAIL (first test: no WebSocket constructed).

- [ ] **Step 7: Implement** the service-worker behaviour and the manifest change.

- [ ] **Step 8: Run to verify they pass, then the whole unit suite**

Run: `node --test tests/sw-always-link.test.mjs && node --test tests/*.test.mjs server/test/test-update-utils.mjs`
Expected: all pass. Tests that asserted the old Connect or auto-connect-off behaviour are updated to the rules above, not deleted.

- [ ] **Step 9: Update** `map/processes/connect-handshake.md` (step 3: always on, helper `ensure` on first refusal, `browser` in keepalive) and `map/objects/bridge/native-host.md` (permission is required). Run the two map tools; both exit 0.

- [ ] **Step 10: Commit**

```bash
git add extension tests map
git commit -m "feat: extension links by itself and reports a steady status"
```

---

### Task 6: Popup shows the status word and the browser switch

**Files:**
- Modify: `extension/popup/popup.html` — Status tab (from `:48`), Config tab (`:612-660`)
- Modify: `extension/popup/popup.js` — DOM map (`:16-28`), settings load (`:1190-1254`), status fetch (`:1324`), port and auto-connect listeners (`:1349-1390`), connect button (`:3092-3135`), `updateUI` (`:3237-3260`)
- Modify: `extension/popup/popup.css`
- Modify: `README.md`, `INSTALL.md` (the Connect and auto-connect steps), `CHANGELOG.md`

**Interfaces:**
- Consumes: `GET_STATUS` / `STATUS_UPDATE` fields `link` and `browsers`, request `USE_THIS_BROWSER` (Task 5).
- Produces: nothing other tasks use.

What the Status tab shows:

```
┌────────────────────────────────────────┐
│  ● Ready                    [ Active ] │   word + detail line under it when detail is not empty
│                                        │
│  Browsers                              │   shown only when 2 or more are linked
│   Chrome   active                      │
│   Ulaa     standby                     │
└────────────────────────────────────────┘
        Standby view:  ● Standby   [ Use this browser ]
                       Chrome is active
```

- The Connect / Stop MCP button and the Auto-connect switch are removed from the Status tab, with their listeners.
- `link.button === "active"` → a disabled button labelled `Active`; `"use"` → an enabled button labelled `Use this browser` that sends `USE_THIS_BROWSER`; `null` → no button.
- The dot is green for `Ready` and `In use`, grey for `Standby`, amber for `Set up AutoDOM`, red for `Problem`.
- The port field moves into a closed `<details>` titled `Advanced` at the bottom of the Config tab. Changing it still stores `mcpPort` and reconnects, as the existing change listener does.
- The popup re-renders on every `STATUS_UPDATE`, so a switch made in another browser shows without reopening.

- [ ] **Step 1: Implement** the markup, rendering and listeners above.

- [ ] **Step 2: Check syntax and the unit suite**

Run: `node --check extension/popup/popup.js && node --test tests/*.test.mjs server/test/test-update-utils.mjs`
Expected: no output from `--check`; all tests pass.

- [ ] **Step 3: Live check** (two Chromium browsers with the extension loaded unpacked from this checkout, one of them Ulaa; reload the extension in each first):

```
1. Only browser 1 open, popup → "Ready", button "Active", no Browsers list, no Connect button
2. Open browser 2, popup there → "Standby", "<browser 1> is active", button "Use this browser"; browser 1 popup lists both
3. Press "Use this browser" in browser 2 → it shows "Ready"/"Active"; browser 1 popup, left open, changes to "Standby" by itself
4. Run a tool from an MCP client → it acts in browser 2; its popup shows "In use"
5. Quit browser 2 → within ~6 s browser 1 shows "Ready"/"Active"
6. Reopen browser 2 → it becomes active again (it was chosen); browser 1 shows "Standby"
7. Leave both idle 30 minutes with three MCP clients attached and then quit → status never changed
8. Reload the extension in the active browser → the other browser's status does not change
```

Record each result in the commit body.

- [ ] **Step 4: Update docs.** `README.md` and `INSTALL.md`: remove "click Connect" and the auto-connect switch; describe the five status words and the browser switch. `CHANGELOG.md`: one entry under Unreleased.

- [ ] **Step 5: Commit**

```bash
git add extension/popup README.md INSTALL.md CHANGELOG.md
git commit -m "feat: popup shows link status and the active-browser switch"
```

---

### Task 7: Whole-change verification

**Files:** none new.

- [ ] **Step 1: Run everything CI runs**

```bash
node --test tests/*.test.mjs server/test/test-update-utils.mjs
cd server && node test/test-wsauth.mjs && node test/test-reconnect.cjs && node test/test-proxy-reconnect.cjs \
  && node test/test-broker-lifecycle.cjs && node test/test-multi-browser.cjs && node test/test-concurrency.cjs \
  && node test/e2e.cjs && node test/test-isolation-lifecycle.cjs && node test/test-self-restart.cjs \
  && node test/test-self-restart-fleet.cjs && node test/test-self-restart-silent.cjs \
  && node test/test-server-self-update.cjs && node test/test-legacy-upgrade.cjs \
  && node test/test-automation-e2e.cjs && node test/test-tool-cancel.cjs && node test/test-server-flush.cjs \
  && node test/test-chat-stream.cjs && node test/test-codemode-e2e.cjs
cd .. && node scripts/codemode-bench/bench.mjs --check && bash scripts/build-chrome.sh
python3 -I map/_tools/links.py map
```

Expected: every command exits 0.

- [ ] **Step 2: Old-and-new check.** Start a bridge from `main` (`git worktree add ../autodom-main main`, run its `server/index.js --bridge-only --port 9879`), point the new extension at port 9879 through Advanced, link a second browser to the same port.
Expected: the second browser shows `Problem: This AutoDOM bridge is older…`; the first keeps working. Then load the extension from `main` against the new bridge on 9876: it links, is active when alone, and `list_tabs` works. Remove the worktree afterwards.

- [ ] **Step 3: Commit** anything the checks changed, or nothing.
