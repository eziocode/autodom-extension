/**
 * AutoDOM — tab size
 *
 * The only code that takes pictures of a tab over CDP or sets its device
 * metrics, so that a tab keeps its real size unless a tool call asks for
 * another one.
 *
 * Why captures live here: Chrome does not scale the picture of a clipped
 * Page.captureScreenshot. It repaints the live tab at clip.scale (or at the
 * full page's size), takes the picture, and puts back the state it found when
 * the capture started. If a second capture starts before the first has ended,
 * the state it finds is the changed one, and the tab stays shrunken for good.
 * Page metrics (innerWidth, devicePixelRatio) do not show it. Therefore:
 *
 *   - A viewport picture is taken plain, with no clip; callers crop and shrink
 *     the image. Only a full-page picture changes the tab, and it is restored.
 *   - One capture per tab at a time. A timeout ends the caller's wait, never
 *     the tab's turn: the next capture starts when Chrome has ended the last.
 *
 * Loaded by the service worker via importScripts(); it has no chrome.* of its
 * own, `send(tabId, method, params)` is given to make().
 */
(function () {
  const CAPTURE = "Page.captureScreenshot";
  const CLEAR = "Emulation.clearDeviceMetricsOverride";

  function sizeError(code, message) {
    const err = new Error(message);
    err.code = code;
    return err;
  }

  function make({ send, log = () => {} }) {
    const lanes = new Map(); // tabId -> { tail, busy, gone, callers: Set<reject> }

    function laneFor(tabId) {
      let lane = lanes.get(tabId);
      if (!lane) {
        lane = { tail: Promise.resolve(), busy: 0, gone: false, callers: new Set() };
        lanes.set(tabId, lane);
      }
      return lane;
    }

    async function restore(tabId) {
      await send(tabId, CLEAR, {}).catch((err) => log(`[AutoDOM size] restore failed on tab ${tabId}: ${err?.message || err}`));
    }

    /**
     * One picture of the tab. fullPage: { width, height, scale } in CSS px.
     * Rejects with code CAPTURE_TIMEOUT, CAPTURE_BUSY or CAPTURE_DETACHED, or
     * with Chrome's own error.
     */
    async function capture(tabId, { format, quality, timeoutMs, skipIfBusy = false, fullPage = null }) {
      const lane = laneFor(tabId);
      if (skipIfBusy && lane.busy) throw sizeError("CAPTURE_BUSY", "CAPTURE_BUSY: the last capture of this tab is still running");
      const params = {
        format,
        ...(quality != null && { quality }),
        fromSurface: true,
        ...(fullPage && {
          captureBeyondViewport: true,
          clip: { x: 0, y: 0, width: fullPage.width, height: fullPage.height, scale: fullPage.scale },
        }),
      };
      return new Promise((resolve, reject) => {
        let waiting = true;
        const settle = (fn) => (value) => {
          if (!waiting) return;
          waiting = false;
          clearTimeout(timer);
          lane.callers.delete(fail);
          fn(value);
        };
        const done = settle(resolve);
        const fail = settle(reject);
        const timer = setTimeout(() => fail(sizeError("CAPTURE_TIMEOUT", `CAPTURE_TIMEOUT: no picture within ${timeoutMs} ms`)), timeoutMs);
        lane.callers.add(fail);
        lane.busy += 1;
        lane.tail = lane.tail.then(async () => {
          let answer = null;
          try {
            if (!waiting || lane.gone) return;
            const res = await send(tabId, CAPTURE, params);
            answer = () => done(res);
          } catch (err) {
            answer = () => fail(err);
          } finally {
            if (answer && fullPage && !lane.gone) await restore(tabId);
            lane.busy -= 1;
            answer?.();
          }
        });
      });
    }

    /** Is Chrome still taking (or about to take) a picture of this tab? */
    function isBusy(tabId) {
      return !!lanes.get(tabId)?.busy;
    }

    /** Has Chrome ended every capture of this tab? Waits up to maxMs. */
    async function settled(tabId, maxMs) {
      const lane = lanes.get(tabId);
      if (!lane?.busy) return true;
      let timer;
      const late = new Promise((r) => { timer = setTimeout(() => r(false), maxMs); });
      return Promise.race([lane.tail.then(() => true), late]).finally(() => clearTimeout(timer));
    }

    /** The tab closed or its debugger detached: nothing will answer any more. */
    function forget(tabId) {
      const lane = lanes.get(tabId);
      if (!lane) return;
      lanes.delete(tabId);
      lane.gone = true;
      for (const fail of [...lane.callers]) fail(sizeError("CAPTURE_DETACHED", "CAPTURE_DETACHED: the debugger left the tab during the capture"));
    }

    return { capture, isBusy, settled, forget };
  }

  globalThis.AutoDOMTabSize = { make };
})();
