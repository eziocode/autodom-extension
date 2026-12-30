# The tab keeps its real size: cause and required behaviour

Status: cause proven on 2026-12-30, fix not started, waiting for approval.
Tested: `main` at `eb5b303`, Chrome 159, macOS, density 2, throwaway profile and private port.
Ulaa was not used: the test harness cannot drive it. It runs the same engine.

## Cause

**1. The tiny page: AutoDOM's own small screenshots.** After every action `_stepSnap`
(`extension/background/service-worker.js:8010`) takes a 480 px "step frame" by passing
`clip.scale = 480 / (innerWidth * devicePixelRatio)` to CDP `Page.captureScreenshot`. Chrome does
not scale the image. It repaints the live tab at that scale, takes the picture, then puts back the
state it found when the capture started. When a second capture starts before the first has ended,
the state it finds is the shrunken one, so that is what it puts back, and the tab stays small.

AutoDOM lets captures overlap: the next action waits at most 500 ms (`STEP_BARRIER_MS`), and
`STEP_CDP_TIMEOUT_MS` (1500) and `BACKGROUND_CAPTURE_CDP_TIMEOUT_MS` (4000) stop waiting for a
capture that Chrome is still running. A page that is slow to paint is enough.
`_captureBackgroundTab` (`:9592`) uses the same scaled clip for background and full-page
screenshots. Added in `d57a906` (2026-12-01), first released in v8.1.0; on by default
(`stepCapture: "owned"`).

The reported screenshot fits: content is 238 of 1456 px wide (0.163); the formula gives 0.165.

**2. 56 px of height: Chrome's debugger bar.** While AutoDOM's debugger is attached to any tab,
every tab in the window loses 56 px, and gets it back some seconds after detach (still missing at 1 s, back at 7 s). Dialog watching
(`_armDialogWatch`, `:7685`) holds the debugger for the whole session, step frames or not.

**3. An explicit size that outlives its session.** `set_viewport` and `emulate {viewport}` are not
undone by `finish_session` when the tab is one the user already had open. `set_viewport` also does
not hold the debugger, so an unrelated tool could drop the size early (read in code, not run). With isolation off it resizes
the browser window (`:13151`), which by the API un-maximises it (read in code, not run).

Not involved: tab zoom, `visualViewport.scale`, window size and state never changed in any run. The
in-page chat panel is hidden and restored around a screenshot, which reflows the page only while
that panel is open.

## Evidence

"Painted" is the size of the tab's rendered pixels. The page's own numbers (`innerWidth`, density,
`visualViewport.scale`) stayed normal in every row of cause 1, so they cannot detect it.

| Run | Before | After | Verdict |
|---|---|---|---|
| read, hover, click, type, key, scroll, viewport, element and full-page screenshot, fast page | 1456x757 | same | page numbers only; pixels were not recorded in this run |
| 4 clicks, fast page | 2912x1514 painted | same | not stuck |
| 8 clicks, slow page, nothing else | 2912x1514 painted | 480x250, 2 s later | **stuck** |
| 4 clicks + 4 full-page screenshots, slow page | 2912x1514 | 480x250 | **stuck** |
| the same, headed, maximised window | 3840x1814 | 1588x2520 | **stuck** |
| 8 clicks, slow page, headed | 2912x1514 | same | not hit: timing-dependent |
| 3 scaled captures at once, fast page | 2912x1514 | 482x250 | **stuck**, headed too |
| the same, then `navigate` | - | content fills 3% of the tab, top left | the reported picture |
| 3 captures at once without scale, or at scale 1 | 2912x1514 | same | safe |
| 3 scaled captures strictly in turn | 2912x1514 | same | safe |
| full page in turn; two cancelled at 60 ms, then one more | 2912x1514 | same | safe in this run |
| adopted tab: `set_viewport` 800x600, `finish_session` | 1456x813 | 800x600 | **leak** |
| user's own tab while AutoDOM clicks in its background tab | 813 high | 757; 813 at 7 s after finish | debugger bar |

What brings a stuck tab back: `Emulation.clearDeviceMetricsOverride` in the same debugger session
does. Another click, detaching the debugger, and clearing from a new debugger session do not. Nor
does `chrome.runtime.reload()`, but in a throwaway profile that leaves the extension disabled, so a
real reload, with the extension running again, is still to be tested (`Extensions.loadUnpacked`). After a detach, navigating the tab does; reloading the page was not tried.
**So size has to be restored before the debugger detaches.**

A plain capture takes as long as a scaled one (51-63 ms against 56-60 ms) and gives the right
pixels at 150% zoom.

Not tested yet: a real extension reload, full-screen windows, a debugger dropped while a full-page capture is really in
flight, Ulaa, Windows, Linux.

## Required behaviour (from the request)

- By default the tab keeps its real size. No fixed default viewport.
- Size changes only when a tool call asks for it, and only on that session's own tab.
- A temporary change (full-page screenshot) restores size, zoom, scale and window state exactly,
  also on error, timeout, cancel, disconnect and `finish_session`.
- Prefer capture methods that do not resize the page.
- Never resize or un-maximise a window that contains the user's tabs.
- On extension restart, clear any override AutoDOM left behind.
- Click coordinates and screenshots stay correct at any zoom level and on high-density screens.
- Fixed in the shared layer, not tool by tool, and not hidden by forcing a larger size.
- Separate from the session isolation fix, and works with it.

## Decisions for the owner

1. **Debugger bar.** Chrome draws it whenever an extension uses the debugger; an extension cannot
   hide it. Recommended: accept the 56 px and document Chrome's
   `--silent-debugger-extension-api` start flag. Alternative: dialog watching and step frames off
   by default. That loses automatic detection of native dialogs and most step frames, and tools
   that need the debugger still show the bar.
2. **`set_viewport` with isolation off** will size the page inside the tab instead of resizing the
   window. Tool schemas do not change.
3. **`emulate {viewport}` without `deviceScaleFactor`** will keep the screen's real density; today
   it forces 1, which blurs high-density screens.
