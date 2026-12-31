/**
 * AutoDOM — trusted pointer gestures over the Chrome DevTools Protocol.
 *
 * A popup handle, a slider thumb or a resize corner listens for mousedown,
 * mousemove with buttons=1 and mouseup. Synthetic DOM events do not satisfy
 * those (no isTrusted, no buttons, no hold, no intermediate moves), and a
 * burst of HTML5 DragEvents never starts them at all. This module sends the
 * same input a person's hand does: move, press, hold, a run of interpolated
 * moves with the button down, dwell, release.
 *
 * It is pure: every side effect goes through injected `send` / `sleep` /
 * `getIntercepted`, so it unit-tests without the service worker.
 *
 *   runGesture({ send, sleep, getIntercepted }, spec) -> result
 *   makeFocusEmulation(send) -> withFocus(tabId, needed, work)
 *
 * Native HTML5 drag and drop is the one case where mouse events stop being
 * delivered: once the browser starts a drag, further input is routed to the
 * drag session. With Input.setInterceptDrags the browser reports the drag
 * data (Input.dragIntercepted) instead, and the gesture continues with
 * Input.dispatchDragEvent (dragEnter / dragOver / drop).
 */
(function (root) {
  "use strict";

  const MODIFIER_BITS = { alt: 1, ctrl: 2, control: 2, meta: 4, cmd: 4, command: 4, shift: 8 };

  function modifierMask(list) {
    let mask = 0;
    for (const name of Array.isArray(list) ? list : list ? [list] : []) {
      mask |= MODIFIER_BITS[String(name).toLowerCase()] || 0;
    }
    return mask;
  }

  const dist = (a, b) => Math.hypot(b.x - a.x, b.y - a.y);
  const round2 = (n) => Math.round(n * 100) / 100;
  const clamp = (n, lo, hi) => Math.min(hi, Math.max(lo, n));

  // Move count for a drag of `distance` px: one step per ~20 px, 8 to 40.
  function defaultSteps(distance) {
    return clamp(Math.round(distance / 20), 8, 40);
  }

  /**
   * Points along the polyline `points` (start first), spaced evenly by arc
   * length, `steps` of them, excluding the start and ending exactly on the
   * last point.
   */
  function interpolate(points, steps) {
    const n = Math.max(1, Math.floor(steps));
    const pts = points.map((p) => ({ x: p.x, y: p.y }));
    const lens = [];
    let total = 0;
    for (let i = 1; i < pts.length; i++) {
      const d = dist(pts[i - 1], pts[i]);
      lens.push(d);
      total += d;
    }
    const last = pts[pts.length - 1];
    if (total === 0) return [last];
    const out = [];
    for (let k = 1; k < n; k++) {
      let want = (total * k) / n;
      let seg = 0;
      while (seg < lens.length - 1 && want > lens[seg]) {
        want -= lens[seg];
        seg++;
      }
      const t = lens[seg] === 0 ? 1 : want / lens[seg];
      const a = pts[seg];
      const b = pts[seg + 1];
      out.push({ x: round2(a.x + (b.x - a.x) * t), y: round2(a.y + (b.y - a.y) * t) });
    }
    out.push({ x: last.x, y: last.y });
    return out;
  }

  /**
   * Interpolated path with a drag-threshold nudge. Libraries arm a drag only
   * after the pointer travels a few px (jQuery UI, Sortable and interact.js
   * all do); with a short drag the first step can be under that, so the first
   * move goes at least NUDGE_PX along the path.
   */
  const NUDGE_PX = 8;
  function planPath(from, via, to, steps) {
    const polyline = [from, ...via, to];
    let total = 0;
    for (let i = 1; i < polyline.length; i++) total += dist(polyline[i - 1], polyline[i]);
    const count = steps == null ? defaultSteps(total) : steps;
    let path = interpolate(polyline, count);
    if (total > NUDGE_PX && path.length && dist(from, path[0]) < NUDGE_PX) {
      const first = polyline.find((p, i) => i > 0 && dist(from, p) > 0) || to;
      const d = dist(from, first);
      const nudge = { x: round2(from.x + ((first.x - from.x) / d) * NUDGE_PX), y: round2(from.y + ((first.y - from.y) / d) * NUDGE_PX) };
      // Points inside the nudge distance would step the pointer backwards.
      path = [nudge, ...path.filter((p) => dist(from, p) > NUDGE_PX + 0.01)];
      const end = path[path.length - 1];
      if (end.x !== to.x || end.y !== to.y) path.push({ x: to.x, y: to.y });
    }
    return { path, total: round2(total) };
  }

  function stuck(method, ms) {
    const err = new Error(`${method} did not answer within ${ms} ms; the page is not accepting input (a native dialog or drag session may be open)`);
    err.code = "DRAG_STUCK";
    return err;
  }

  function withTimeout(promise, ms, method) {
    let timer;
    return Promise.race([
      Promise.resolve(promise).finally(() => clearTimeout(timer)),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(stuck(method, ms)), ms);
      }),
    ]);
  }

  /**
   * Chrome holds real input back for seconds in a page it is not showing, unless
   * the page is told that it has focus. withFocus(tabId, needed, work) does that
   * while `work` runs. Uses of one tab that overlap share it: the last turns it off.
   */
  function makeFocusEmulation(send) {
    const METHOD = "Emulation.setFocusEmulationEnabled";
    const uses = new Map(); // tabId -> { count, on }
    return async function withFocus(tabId, needed, work, timeoutMs = 2000) {
      if (!needed) return work();
      const use = uses.get(tabId) || { count: 0, on: send(tabId, METHOD, { enabled: true }) };
      uses.set(tabId, use);
      use.count++;
      let undo = true;
      try {
        try {
          await withTimeout(use.on, timeoutMs, METHOD);
        } catch (err) {
          // One that only timed out may still be applied later; one that failed never is.
          undo = err.code === "DRAG_STUCK";
          err.focusRefused = !undo; // for callers that can do without
          throw err;
        }
        return await work();
      } finally {
        if (--use.count === 0) {
          uses.delete(tabId);
          // Not waited for: a dialog the input opened holds the answer back.
          if (undo) Promise.resolve(send(tabId, METHOD, { enabled: false })).catch(() => {});
        }
      }
    };
  }

  /**
   * spec: {
   *   from: {x,y}, to: {x,y}, via?: [{x,y}], steps?, holdMs?, stepDelayMs?,
   *   dropDelayMs?, modifiers?, interceptDrags?, commandTimeoutMs?
   * }
   * deps: {
   *   send(method, params) -> Promise,
   *   sleep(ms) -> Promise,
   *   getIntercepted() -> DragData | null   (Input.dragIntercepted payload)
   * }
   * Always releases the button, cancels an open native drag and turns drag
   * interception back off, even when a command throws.
   */
  async function runGesture(deps, spec) {
    const { send, sleep } = deps;
    const getIntercepted = deps.getIntercepted || (() => null);
    const from = spec.from;
    const to = spec.to;
    const mods = modifierMask(spec.modifiers);
    const holdMs = spec.holdMs ?? 80;
    const stepDelayMs = spec.stepDelayMs ?? 8;
    const dropDelayMs = spec.dropDelayMs ?? 100;
    const timeoutMs = spec.commandTimeoutMs ?? 2000;
    const cmd = (method, params) => withTimeout(send(method, params), timeoutMs, method);
    const mouse = (type, p, extra) => cmd("Input.dispatchMouseEvent", { type, x: p.x, y: p.y, modifiers: mods, ...extra });
    const dragEvent = (type, p, data) => cmd("Input.dispatchDragEvent", { type, x: p.x, y: p.y, data, modifiers: mods });

    const { path, total } = planPath(from, Array.isArray(spec.via) ? spec.via : [], to, spec.steps);
    const result = { steps: path.length, distance: total, moves: 0, intercepted: false, dropped: false };

    let interceptOn = false;
    let down = false;
    let dragOpen = false;
    let at = from;
    let givenUp = false; // the caller has cancelled the call
    try {
      // Each cleanup flag is raised BEFORE its command: a command that times
      // out (DRAG_STUCK) may still be applied later, e.g. a press held back
      // by an alert() that opens on mousedown, and must be undone anyway.
      if (spec.interceptDrags !== false) {
        interceptOn = true;
        try {
          await cmd("Input.setInterceptDrags", { enabled: true });
        } catch (err) {
          if (err.code === "DRAG_STUCK") throw err;
          // Chrome without drag interception: plain mouse drags still work.
          interceptOn = false;
        }
      }

      await mouse("mouseMoved", from, { button: "none", buttons: 0 });
      down = true;
      await mouse("mousePressed", from, { button: "left", buttons: 1, clickCount: 1 });
      await sleep(holdMs);

      for (const p of path) {
        const data = getIntercepted();
        if (data) {
          // The browser started a native drag; mouse input no longer reaches
          // the page, so continue as drag events.
          if (!dragOpen) {
            await dragEvent("dragEnter", p, data);
            dragOpen = true;
            result.intercepted = true;
          }
          await dragEvent("dragOver", p, data);
        } else {
          await mouse("mouseMoved", p, { button: "left", buttons: 1 });
        }
        at = p;
        result.moves++;
        await sleep(stepDelayMs);
      }

      // The drag may have been intercepted by the very last move.
      await sleep(stepDelayMs);
      const data = getIntercepted();
      if (data) {
        if (!dragOpen) {
          await dragEvent("dragEnter", to, data);
          dragOpen = true;
          result.intercepted = true;
        }
        await dragEvent("dragOver", to, data);
        await sleep(dropDelayMs);
        await dragEvent("drop", to, data);
        dragOpen = false;
        result.dropped = true;
      } else {
        // Dwell on the target so hover-intent and dragover handlers run
        // before the button comes up.
        await sleep(dropDelayMs);
      }
      await mouse("mouseReleased", to, { button: "left", buttons: 0, clickCount: 1 });
      down = false;
      at = to;
      return result;
    } catch (err) {
      givenUp = err?.cancelled === true;
      throw err;
    } finally {
      // Best effort and bounded: never leave the button down, a native drag
      // open, or interception on.
      const quiet = async (fn) => {
        try {
          await fn();
        } catch (_) {}
      };
      if (dragOpen) await quiet(() => dragEvent("dragCancel", at, getIntercepted() || undefined));
      if (down && givenUp) {
        // Not dropped where it happens to be: back to the start first.
        await quiet(() => mouse("mouseMoved", from, { button: "left", buttons: 1 }));
        at = from;
      }
      if (down) await quiet(() => mouse("mouseReleased", at, { button: "left", buttons: 0, clickCount: 1 }));
      if (interceptOn) await quiet(() => cmd("Input.setInterceptDrags", { enabled: false }));
    }
  }

  root.AutoDOMPointer = { MODIFIER_BITS, modifierMask, defaultSteps, interpolate, planPath, runGesture, makeFocusEmulation, NUDGE_PX };
  if (typeof module !== "undefined" && module.exports) module.exports = root.AutoDOMPointer;
})(typeof globalThis !== "undefined" ? globalThis : this);
