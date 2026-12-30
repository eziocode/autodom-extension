# The Tab Keeps Its Real Size Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** AutoDOM never changes the size of a tab unless a tool call asks for it, and always puts the real size back.

**Architecture:** One new service-worker module, `tab-size.js`, becomes the only code that captures over CDP or sets device metrics. It takes viewport images without a scaled clip and shrinks them in the worker, runs one capture per tab at a time until Chrome has really finished, and records which session set which size so every way a session or debugger ends restores it.

**Tech Stack:** Chrome MV3 service worker (classic script, `importScripts`), Chrome DevTools Protocol through `chrome.debugger`, `node --test`.

**Spec:** `docs/superpowers/specs/2026-12-30-tab-size-stays-real.md`

Work on branch `fix/tab-size-stays-real`, cut from `origin/main` at `1ad29fc` (8.6.2), in its own worktree.

## Global Constraints

- No fixed default viewport, and never a larger forced size to hide the problem.
- No code calls `chrome.windows.update` with `width`, `height` or `state`.
- `Page.captureScreenshot`, `Emulation.setDeviceMetricsOverride` and `Emulation.clearDeviceMetricsOverride` appear only in `extension/background/tab-size.js`.
- Restore before detach: a tab's size is put back before its debugger session ends.
- Tool names and schemas do not change.
- Real-browser tests use a throwaway profile and a private port, never 9876-9880, never the user's browser. Use Google Chrome, not Ulaa.
- `feat/firefox-support` also edits `_stepSnap`, `_captureBackgroundTab` and `toolSetViewport`. Do not touch its worktree; whichever branch merges second resolves those three functions.
- A map card that cites changed code is updated in the same task; then run `python3 -I map/_tools/index.py objects/<cluster>` and `python3 -I map/_tools/links.py map`.
- Line numbers are from `eb5b303`; `1ad29fc` moved some of them. Find by name.

## Review Focus

1. A page that never finishes painting (hidden tab, endless script): later actions must not queue behind its capture; they go on without a frame. → Task 1.
2. The user presses Cancel on Chrome's debugger bar during a capture: the call ends with an error and the next one works. → Task 1.
3. A session with an explicit 800x600 takes a full-page screenshot: the tab returns to 800x600, not to the real size. → Task 3.
4. The worker is restarted by Chrome while an explicit size is set: `finish_session` must still reset it. → Task 3.
5. A browser window at 150% zoom on a high-density screen: a point read from a screenshot is still the point that gets clicked. → Task 2.

---

### Task 1: The capture lane

**Files:**
- Create: `extension/background/tab-size.js`
- Modify: `extension/background/service-worker.js` (`importScripts` block, lines 16-50; `chrome.debugger.onDetach` and `chrome.tabs.onRemoved` listeners)
- Test: `tests/tab-size.test.mjs`

**Interfaces:**
- Produces: `globalThis.AutoDOMTabSize.make({ send, store, log })`, where `send(tabId, method, params) => Promise` and `store` is a `chrome.storage.session`-like area. It returns:
  - `capture(tabId, { format, quality, timeoutMs, skipIfBusy = false, fullPage = null }) => Promise<{ data }>`; `fullPage` is `{ width, height, scale }` in CSS px. Rejects with `err.code` `CAPTURE_TIMEOUT`, `CAPTURE_BUSY` or `CAPTURE_DETACHED`.
  - `settled(tabId, maxMs) => Promise<boolean>`
  - `forget(tabId)`: the tab closed or its debugger detached.
- The service worker keeps one instance in `_tabSize`.

- [ ] **Step 1: Write the failing tests.** `send` is a fake whose captures end only when the test resolves them.

```js
test("a viewport capture sends no clip", async () => {
  // capture(1, { format: "jpeg", quality: 40, timeoutMs: 1000 })
  assert.deepEqual(sent[0], [1, "Page.captureScreenshot", { format: "jpeg", quality: 40, fromSurface: true }]);
});
test("a second capture on a tab starts only after Chrome ended the first, even past its timeout", async () => {
  // first: timeoutMs 20, never resolved; it rejects CAPTURE_TIMEOUT; second is called
  assert.equal(captures().length, 1);
  finish(0);
  await second;
  assert.equal(captures().length, 2);
});
test("skipIfBusy rejects at once with CAPTURE_BUSY", ...);
test("waiting for the lane counts against timeoutMs", ...);           // rejects CAPTURE_TIMEOUT, sends nothing
test("tabs do not wait for each other", ...);                         // tab 2 sends while tab 1 is pending
test("a full-page capture clears metrics after success and after failure", async () => {
  assert.deepEqual(methods(), ["Page.captureScreenshot", "Emulation.clearDeviceMetricsOverride"]);
});
test("a full-page capture that timed out clears metrics once Chrome ends it, before the next capture", ...);
test("forget() rejects the running capture with CAPTURE_DETACHED and frees the lane", ...);
```

- [ ] **Step 2: Run** `node --test tests/tab-size.test.mjs`. Expected: FAIL, module not found.
- [ ] **Step 3: Implement the module** as an IIFE like `tool-lanes.js`. The caller's timeout ends only the caller's wait; the lane is held until `send` settles or `forget` is called. A full-page capture passes `captureBeyondViewport: true` and `clip: { x: 0, y: 0, width, height, scale }`; its restore runs inside the lane.
- [ ] **Step 4: Load it in the service worker** and call `_tabSize.forget(tabId)` from the detach and tab-removed listeners.
- [ ] **Step 5: Run** the test again, then `node --test tests/*.test.mjs`. Expected: PASS.
- [ ] **Step 6: Commit** `feat: one capture at a time per tab, ended by Chrome and not by a timer`

### Task 2: Every image goes through it

**Files:**
- Modify: `extension/background/service-worker.js`: `_stepSnap` (:7991), `_captureBackgroundTab` (:9592), `_takeScreenshot` (:9880-9960)
- Modify: `map/objects/storage/step-trail.md`
- Test: `tests/sw-step-trail.test.mjs`, `tests/sw-tab-size.test.mjs` (create)

**Interfaces:**
- Consumes: `_tabSize.capture` (Task 1); the existing `_resizeDataUrl(dataUrl, target, params, crop)` and `_imageSize(dataUrl)`.
- Produces: `_captureBackgroundTab(tab, params, fullPage = null) => Promise<string | null>` (data URL). The `clip` and `detail` parameters go; callers crop and shrink with `_resizeDataUrl`.

- [ ] **Step 1: Change the step-frame test that pins the bug.** Replace "the frame is rendered small by CDP itself: a clip with a scale, jpeg, low quality" with:

```js
test("a step frame never scales the live tab: no clip, shrunk afterwards", async () => {
  const shot = sw.cdp.find((c) => c.method === "Page.captureScreenshot").params;
  assert.equal(shot.clip, undefined);
  assert.equal(shot.captureBeyondViewport, undefined);
  assert.equal(f.w, 480);
  assert.equal(f.h, 336);
});
test("no frame when the image cannot be shrunk", ...);                 // OffscreenCanvas missing: no STEP_FRAME, result unchanged
test("a click while the last frame is still being taken skips its frame and is not delayed", ...);
```

  The harness gets `OffscreenCanvas`, `createImageBitmap` and `fetch` through its `globals` option.
- [ ] **Step 2: Add `tests/sw-tab-size.test.mjs`:**

```js
test("only tab-size.js captures over CDP or sets device metrics", () => {
  // every other .js file under extension/
  assert.doesNotMatch(source, /Page\.captureScreenshot"|Emulation\.(set|clear)DeviceMetricsOverride/);
});
test("a background element screenshot is cropped from the plain image at zoom 1.5, density 2", ...);
// page 970x504, dpr 3, image 2912x1514, element {x:100,y:50,width:200,height:40}, 8 px pad:
// crop starts at { x: 276, y: 126 } (92 and 42 CSS px times 2912/970), and
// click_at_coordinates {from:"screenshot"} maps the image centre back to the element centre
```

- [ ] **Step 3: Run both files.** Expected: FAIL. The device-metrics half of the first test in Step 2 stays failing until Task 3; mark it `todo` until then.
- [ ] **Step 4: Implement.** Step frames call `capture` with `skipIfBusy: true`, `quality: 60`, then shrink to the configured width and quality. Viewport and element screenshots of a background tab use the crop path `_takeScreenshot` already has for visible tabs. Only `fullPage` passes a `fullPage` value. The brief-activation fallback stays.
- [ ] **Step 5: Run** `node --test tests/*.test.mjs`. Expected: PASS.
- [ ] **Step 6: Update the map card** (how a frame is taken, and why never with a scaled clip) and run both map tools.
- [ ] **Step 7: Commit** `fix: step frames and screenshots no longer shrink the live tab`

### Task 3: Explicit sizes belong to a session and always end

**Files:**
- Modify: `extension/background/tab-size.js`
- Modify: `extension/background/service-worker.js`: `toolSetViewport` (:13130), `toolEmulate` (:16435), `detachDebuggerSafe` (:16165), `_handleFinishSessionTool` (:2129), `_handleUnpinTabTool` (:2110), startup
- Modify: `map/objects/storage/tab-isolation.md`
- Test: `tests/tab-size.test.mjs`, `tests/sw-tab-size.test.mjs`

**Interfaces:**
- Consumes: `AutoDOMTabGroup.onRelease(fn)`, `_holdDebugger`, `_releaseDebugger`.
- Produces, on the same instance:
  - `setSize(tabId, clientId, { width, height, deviceScaleFactor = 0, mobile = false }) => Promise<void>`
  - `resetSize(tabId) => Promise<void>`
  - `releaseClient(clientId) => Promise<number[]>` (tab ids reset)
  - `beforeDetach(tabId) => Promise<void>`: waits up to 2000 ms for a running capture, then restores.
  - `recover() => Promise<void>`: after a worker start, reloads the record from `store` under `autodom.tabSize`.

- [ ] **Step 1: Write the failing tests.**

```js
test("a full-page capture puts an explicit 800x600 back, not the real size", ...);
// last call: ["Emulation.setDeviceMetricsOverride", { width: 800, height: 600, deviceScaleFactor: 0, mobile: false }]
test("releaseClient resets that client's tabs only", ...);             // client B's tab gets no call
test("beforeDetach restores before chrome.debugger.detach is called", ...);
test("after a worker restart, releaseClient still resets the recorded tab", ...);
test("finish_session, unpin_tab, idle release and CLIENT_GONE each reset an adopted tab", ...);
test("print_to_pdf on a tab with an explicit size does not drop the size", ...);
test("set_viewport never calls chrome.windows.update, with isolation on or off", ...);
test("emulate viewport without deviceScaleFactor sends 0; with 3 sends 3", ...);
test("emulate {reset:true} resets the size", ...);
```

- [ ] **Step 2: Run both files.** Expected: FAIL.
- [ ] **Step 3: Implement.** `setSize` holds the debugger under the owner `"size"`, `resetSize` releases it. `detachDebuggerSafe` awaits `beforeDetach`, and `{ force: true }` no longer detaches a tab held by `"size"`. `finish_session` and `unpin_tab` await the reset before the tab is moved back; the other endings use `onRelease`. Without CDP, `set_viewport` returns an error that says so.
- [ ] **Step 4: Remove the `todo`** left in Task 2 and run `node --test tests/*.test.mjs`, then `node server/test/test-isolation-lifecycle.cjs`. Expected: PASS.
- [ ] **Step 5: Update the map card,** run both map tools, commit `fix: an explicit viewport ends with its session and never resizes the window`

### Task 4: Real-browser check and documentation

**Files:**
- Create: `tests/e2e/size.mjs`
- Create, copied unchanged from `feat/firefox-support` so the later merge is clean: `tests/e2e/chrome.mjs`, `extension.mjs`, `mcp-client.mjs`, `processes.mjs`
- Modify: `server/index.js` (descriptions of `set_viewport`, `emulate`), `README.md`, `CHANGELOG.md`

**Interfaces:**
- Consumes: the tool behaviour of Tasks 2 and 3.
- Produces: `node tests/e2e/size.mjs [--only <name>] [--headed] [--extension-dir <dir>]`; prints `tool | size before | size after | result` rows, exits 1 on any difference.

- [ ] **Step 1: Write the script.** For each check record `innerWidth/Height`, `outerWidth/Height`, `devicePixelRatio`, `visualViewport.scale`, zoom, window size and state, **and the pixel size of `chrome.tabs.captureVisibleTab`**, which is the only value that shows cause 1. Pages: one fast, one that blocks for 700 ms of every 800 ms. Compare height only while the debugger is attached in both readings, or 7 s after it ended.
- [ ] **Step 2: Prove it catches the bug.** Run it with `--extension-dir` on `main`'s extension. Expected: FAIL for `slow-clicks`, `slow-full-page`, `adopted-viewport`.
- [ ] **Step 3: Run it on this branch.** Checks, each a separate `--only` so they can run in parallel:

| Check | Covers request item |
|---|---|
| `every-tool`: every tool from `tools/list` with arguments that work on the page | 1 |
| `screenshots`: viewport, element, full page; image size and a marker's position | 2 |
| `slow-clicks`, `slow-full-page` | 2 |
| `interrupted`: failing selector, cancel at 60 ms, bridge killed, debugger detached during a full-page capture, worker stopped, extension reloaded with `Extensions.loadUnpacked` | 3 |
| `windows` (headed): maximised, normal, full screen, each at 100% and 150% | 4 |
| `two-sessions`: two server processes, one at 800x600; the other's tab and the user's tab unchanged | 5 |
| `adopted-viewport`: explicit resize works, `finish_session` resets | 6 |

- [ ] **Step 4: Measure the cost.** Median time of 20 clicks on the fast page, `main` against this branch. Accept at most 30 ms more. If it is more, stop and report: do not go back to a scaled clip.
- [ ] **Step 5: Documentation.** `set_viewport` description: "Give the page in AutoDOM's tab a fixed size, for responsive testing. The browser window is not resized. The real size returns with emulate {reset:true} or finish_session." README: the same, plus Chrome's debugger bar, its 56 px, and `--silent-debugger-extension-api`.
- [ ] **Step 6: Run** `node --test tests/*.test.mjs`, the `server/test` list in `.github/workflows/build.yml`, and `python3 -I map/_tools/links.py map`. Expected: PASS.
- [ ] **Step 7: Commit** `test: real-browser check that every tool leaves the tab's size alone`
- [ ] **Step 8: Report** root cause, files changed and the script's table. Mark anything not run as untested. A last check in the user's Ulaa needs them to reload the extension.
