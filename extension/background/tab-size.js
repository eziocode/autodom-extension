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
 * An explicit size (setSize) belongs to the session that asked for it. It is
 * remembered across a worker restart, put back after a full-page picture, and
 * must be reset before the debugger detaches: afterwards Chrome no longer
 * takes the reset.
 *
 * Loaded by the service worker via importScripts(). It has no chrome.* of its
 * own; make() is given
 *   send(tabId, method, params)  one CDP command
 *   store                        chrome.storage.session, or anything like it
 *   hold(tabId), release(tabId)  keep the debugger attached while a size is set
 *   relayout(tabId)              awaited after a reset, still attached: Chrome leaves
 *                                a hidden page at the old size until something draws it
 *   repaints                     false: a clipped or full-page picture leaves the
 *                                live tab alone here (Firefox), so clips are allowed
 */
(function () {
  const CAPTURE = "Page.captureScreenshot";
  const SET = "Emulation.setDeviceMetricsOverride";
  const CLEAR = "Emulation.clearDeviceMetricsOverride";
  const STORAGE_KEY = "autodom.tabSize";
  const SETTLE_MS = 2000; // longest wait for a running capture before a size change or a detach

  function sizeError(code, message) {
    const err = new Error(message);
    err.code = code;
    return err;
  }

  function make({ send, store = null, hold = () => {}, release = () => {}, relayout = async () => {}, repaints = true, log = () => {} }) {
    const lanes = new Map(); // tabId -> { tail, busy, gone, callers: Set<reject> }

    function laneFor(tabId) {
      let lane = lanes.get(tabId);
      if (!lane) {
        lane = { tail: Promise.resolve(), busy: 0, gone: false, callers: new Set() };
        lanes.set(tabId, lane);
      }
      return lane;
    }

    const sizes = new Map(); // tabId -> { clientId, metrics }, the explicit sizes in force
    const loaded = (async () => {
      const saved = (await store?.get(STORAGE_KEY))?.[STORAGE_KEY];
      for (const [tabId, size] of Array.isArray(saved) ? saved : []) {
        if (sizes.has(tabId)) continue;
        sizes.set(tabId, size);
        hold(tabId);
      }
    })().catch(() => {});
    // Not before it is known which of the open tabs are private: it would forget the others.
    const save = () => Promise.resolve(globalThis.AutoDOMTabGroup?.tabsRead?.()).then(() => store?.set({ [STORAGE_KEY]: [...sizes].filter(([tabId, size]) => globalThis.AutoDOMTabGroup?.mayStore?.({ tabId, clientId: size?.clientId }) ?? true) })).catch(() => {});

    // The size the tab should have: the explicit one, else its real one.
    // Returns the error when the tab is stuck with the other one (Firefox: `err.stuck`).
    async function restore(tabId, { reset = false } = {}) {
      const size = sizes.get(tabId);
      if (!size && !repaints && !reset) return null; // nothing can have changed it
      return send(tabId, size ? SET : CLEAR, size ? size.metrics : {}).then(
        () => null,
        (err) => {
          log(`[AutoDOM size] restore failed on tab ${tabId}: ${err?.message || err}`);
          return err?.stuck ? err : null;
        },
      );
    }

    /** Give the tab an explicit size for a session. Rejects with Chrome's error. */
    async function setSize(tabId, clientId, { width, height, deviceScaleFactor = 0, mobile = false }) {
      await loaded;
      await settled(tabId, SETTLE_MS);
      const metrics = { width, height, deviceScaleFactor, mobile };
      hold(tabId);
      try {
        await send(tabId, SET, metrics);
      } catch (err) {
        if (err?.stuck) remember(tabId, { clientId, metrics }); // so that a reset tries again
        else if (!sizes.has(tabId)) release(tabId);
        throw err;
      }
      sizes.set(tabId, { clientId, metrics });
      await save();
    }

    const sizeOf = (tabId) => sizes.get(tabId);

    /** Note, without asking the browser, which size is in force: for one that put it back itself. */
    function remember(tabId, size) {
      if (size) {
        sizes.set(tabId, size);
        hold(tabId);
      } else if (sizes.delete(tabId)) release(tabId);
      save();
    }

    /** Back to the real size. Does nothing on a tab without an explicit one. Rejects when the
     *  tab is stuck with it, and the size then stays on record. */
    async function resetSize(tabId) {
      await loaded;
      const size = sizes.get(tabId);
      if (!sizes.delete(tabId)) return false;
      const lane = laneFor(tabId);
      await settled(tabId, SETTLE_MS);
      // The debugger went meanwhile and took the size with it. What is there by
      // now is somebody else's.
      if (lane.gone) return true;
      const stuck = await restore(tabId, { reset: true });
      if (stuck) {
        if (!sizes.has(tabId)) remember(tabId, size);
        throw stuck;
      }
      if (!lane.gone) await relayout(tabId);
      if (lane.gone) return true;
      if (!sizes.has(tabId)) release(tabId); // else sized again meanwhile
      await save();
      return true;
    }

    /**
     * A session ended: reset every tab it sized, except those that `skip` says
     * somebody else sees to. Resolves to the ids. onStuck(tabId, err)
     */
    async function releaseClient(clientId, skip = () => false, onStuck = () => {}) {
      await loaded;
      const mine = [...sizes].filter(([tabId, size]) => size.clientId === clientId && !skip(tabId)).map(([tabId]) => tabId);
      await Promise.all(mine.map((tabId) => resetSize(tabId).catch((err) => onStuck(tabId, err))));
      return mine;
    }

    /** The sessions that have a size in force (complete once `ready` resolves). */
    function clients() {
      return [...new Set([...sizes.values()].map((size) => size.clientId))];
    }

    /**
     * Call before detaching the debugger: a full-page picture must not be cut off.
     * False: it was detached meanwhile, and one that is there now is not the caller's.
     */
    async function beforeDetach(tabId, maxMs = SETTLE_MS) {
      const lane = lanes.get(tabId);
      const done = await settled(tabId, maxMs);
      if (lane?.gone) return false;
      if (!done && repaints) await restore(tabId);
      return true;
    }

    /**
     * One picture of the tab. fullPage: { width, height, scale } in CDP's units
     * (CSS px at 100% browser zoom). clip: { x, y, width, height, scale }, a part
     * of the page; refused where it would repaint the live tab.
     * Rejects with code CAPTURE_TIMEOUT, CAPTURE_BUSY or CAPTURE_DETACHED, or
     * with Chrome's own error.
     */
    async function capture(tabId, { format, quality, timeoutMs, skipIfBusy = false, fullPage = null, clip = null }) {
      if (clip && repaints) throw new Error("a clipped picture would repaint the live tab");
      const lane = laneFor(tabId);
      if (skipIfBusy && lane.busy) throw sizeError("CAPTURE_BUSY", "CAPTURE_BUSY: the last capture of this tab is still running");
      const params = {
        format,
        ...(quality != null && { quality }),
        fromSurface: true,
        ...(clip && { clip }),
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
            if (answer && fullPage && repaints && !lane.gone) await restore(tabId);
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
    function forget(tabId, { sizeStays = false } = {}) {
      if (!sizeStays && sizes.delete(tabId)) save(); // Chrome dropped the override with the debugger
      const lane = lanes.get(tabId);
      if (!lane) return;
      lanes.delete(tabId);
      lane.gone = true;
      for (const fail of [...lane.callers]) fail(sizeError("CAPTURE_DETACHED", "CAPTURE_DETACHED: the debugger left the tab during the capture"));
    }

    return { capture, isBusy, settled, setSize, sizeOf, remember, resetSize, releaseClient, clients, ready: loaded, beforeDetach, forget };
  }

  // SIZE_COMMAND: what a browser must answer before a tab can be sized.
  globalThis.AutoDOMTabSize = { make, SIZE_COMMAND: SET };
})();
