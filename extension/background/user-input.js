/**
 * AutoDOM — was it the user?
 *
 * A popup that opens while AutoDOM acts on a page can still be the user's: they clicked there
 * in the same moment. Time cannot tell the two apart, the input can. While an action runs, and
 * shortly after, blocked-popups.js listens in every frame for input that the browser itself
 * made (isTrusted) and says that there was some, never which key or text.
 *
 * AutoDOM's own clicks are made by script and not trusted. What it sends as real input over
 * the debugger is, and is noted here before it goes out; each press in the page has to match
 * one that was sent, by kind, number and place. What matches nothing was the user.
 *
 * Input from before the watch: the page still counts as used for about USER_CLICK_MS after it
 * (navigator.userActivation), and says so when the watch begins ("before"). It also says so when
 * it opens a window ("active"): then the user did something there even if the page stopped the
 * event before we heard of it, unless it was real input of AutoDOM's.
 *
 * Exposed as globalThis.AutoDOMUserInput.
 */
(function () {
  "use strict";

  const USER_CLICK_MS = 5000; // a page may open a window for so long after a click
  const DELIVERY_MS = 2000; // what is sent over the debugger is in the page by then
  const ARRIVAL_MS = 500; // so long the page's word of input may be on its way
  const LAG_MS = 50; // between two clocks that are read one after the other
  const KEPT_MS = 10000;
  const NEAR_PX = 3; // two places are the same
  const IN_PAGE = { mousePressed: ["pointerdown"], mouseReleased: ["pointerup", "click"] };

  // tabId -> { from, until, frames, seen, sent }: from when to when the page is watched, in
  // which documents, what it saw, and what AutoDOM sent there itself
  const tabs = new Map();

  function noted(tabId) {
    if (!tabs.has(tabId)) tabs.set(tabId, { from: Infinity, until: -Infinity, frames: [], seen: [], sent: [] });
    return tabs.get(tabId);
  }
  const keep = (list, entry) => {
    list.push(entry);
    while (list[0].at < entry.at - KEPT_MS) list.shift();
  };

  /**
   * The watch has begun in these documents: { frameId, documentId } of each that answered.
   * They were asked at askedAt to listen for listenMs: none stops before that.
   */
  function begun(tabId, frames, askedAt, listenMs) {
    const t = noted(tabId);
    if (t.until < Date.now()) t.from = Date.now();
    t.until = askedAt + listenMs;
    // One that did not answer again may have stopped; one that came meanwhile was not asked.
    t.frames = frames.length ? [...frames, ...t.frames.filter((frame) => frame.at >= askedAt)] : [];
  }
  /** A document that came while the tab is watched is watched as well. */
  const joined = (tabId, frame) => void tabs.get(tabId)?.frames.push({ ...frame, at: Date.now() });

  /**
   * The action is over; toldAt: when the page is told so. The watch goes on for what the action
   * may still cause, and until no click from before can count when the next watch begins.
   */
  function ended(tabId, toldAt) {
    noted(tabId).until = toldAt + USER_CLICK_MS;
  }
  /** How long the tab is still watched, in ms. 0: it is not. */
  const left = (tabId) => Math.max(0, (tabs.get(tabId)?.until ?? 0) - Date.now());

  const seen = (tabId, { at, kind, x, y }) => keep(noted(tabId).seen, { at, kind, x, y });

  /** To be called before a mouse event goes out over the debugger. */
  function sent(tabId, { type, x, y }) {
    if (!left(tabId)) return;
    for (const kind of IN_PAGE[type] || []) keep(noted(tabId).sent, { at: Date.now(), kind, x, y });
  }

  // What the page saw and AutoDOM did not send. A frame does not know its place in the page.
  function usersInput({ seen, sent }) {
    const open = [...sent];
    const cameFrom = (o, s, ms) => o.at >= s.at - ms && o.at <= s.at + LAG_MS;
    return seen.filter((s) => {
      if (s.kind === "active") return !sent.some((o) => cameFrom(o, s, USER_CLICK_MS));
      const near = (a, b) => s.x === undefined || Math.abs(a - b) <= NEAR_PX;
      const i = open.findIndex((o) => o.kind === s.kind && cameFrom(o, s, DELIVERY_MS) && near(o.x, s.x) && near(o.y, s.y));
      if (i >= 0) open.splice(i, 1);
      return i < 0;
    });
  }

  const isWatched = (frame, { frames }) =>
    frame.errorOccurred || frames.some((f) => (f.documentId && frame.documentId ? f.documentId === frame.documentId : f.frameId === frame.frameId));

  /**
   * Had the user done something on that tab's page when it opened a window at `at`? true, false,
   * or null when that is not known: it was not watched then, or not in every frame.
   */
  async function touched(tabId, at) {
    const t = tabs.get(tabId);
    if (!t || !(at >= t.from && at <= t.until)) return null;
    await new Promise((resolve) => setTimeout(resolve, ARRIVAL_MS));
    if (usersInput(t).some((s) => s.at >= at - USER_CLICK_MS && s.at <= at + LAG_MS)) return true;
    const frames = await chrome.webNavigation.getAllFrames({ tabId }).catch(() => null);
    return frames?.length && frames.every((frame) => isWatched(frame, t)) ? false : null;
  }

  chrome.tabs?.onRemoved?.addListener((tabId) => tabs.delete(tabId));

  globalThis.AutoDOMUserInput = { begun, joined, ended, left, seen, sent, touched };
})();
