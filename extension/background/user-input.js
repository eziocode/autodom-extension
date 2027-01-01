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
  const LAG_MS = 50; // between two clocks that are read one after the other
  const KEPT_MS = 10000;
  const NEAR_PX = 3; // two places are the same
  const IN_PAGE = { mousePressed: ["pointerdown"], mouseReleased: ["pointerup", "click"] };

  // tabId -> { from, until, seen, sent }: from when to when the page is watched, what it told us
  // that it saw, and what AutoDOM sent there itself
  const tabs = new Map();

  function noted(tabId) {
    if (!tabs.has(tabId)) tabs.set(tabId, { from: Infinity, until: -Infinity, seen: [], sent: [] });
    return tabs.get(tabId);
  }
  const keep = (list, entry) => {
    list.push(entry);
    while (list[0].at < entry.at - KEPT_MS) list.shift();
  };

  /** The page was asked at askedAt to listen for listenMs. */
  function begun(tabId, askedAt, listenMs) {
    const t = noted(tabId);
    if (t.until < Date.now()) t.from = Date.now();
    t.until = askedAt + listenMs;
  }

  /**
   * The action is over; toldAt: when the page is told so. The watch goes on for what the action
   * may still cause, and until no click from before can count when the next watch begins.
   */
  function ended(tabId, toldAt) {
    noted(tabId).until = toldAt + USER_CLICK_MS;
  }
  /** How long the tab is still watched, in ms. 0: it is not. */
  const left = (tabId) => Math.max(0, (tabs.get(tabId)?.until ?? 0) - Date.now());

  const seen = (tabId, { id, at, kind, x, y }) => keep(noted(tabId).seen, { id, at, kind, x, y });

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

  // The page tells of its input at once, and lists it when it is asked: the same id both times.
  const together = (lists) =>
    [...new Map(lists.flat().map((s) => [s.id, s])).values()].sort((a, b) => a.at - b.at);

  /**
   * Had the user done something on that tab's page when its frame opened a window at `at`? true,
   * false, or null when that is not known. Every document is asked: it answers after all that it
   * had handled by then, and says since when it listens. One that came only after `at` answers
   * for the document before it, which told us of its input as long as we watched.
   *
   * A frame that takes no script (of another extension, or a site we have no access to) counts
   * only when it opened the window itself. A click in it that makes another frame open one is
   * noticed there: that puts the frames above it in use, too.
   */
  async function touched(tabId, at, frameId) {
    const { from, until, seen, sent } = noted(tabId);
    const watched = at >= from && at <= until;
    const answers = await AutoDOMBlockedPopups.lastInputs(tabId);
    const input = usersInput({ sent, seen: together([seen, ...(answers || []).map(({ result }) => result?.inputs || [])]) });
    if (input.some((s) => s.at >= at - USER_CLICK_MS && s.at <= at + LAG_MS)) return true;
    const listened = ({ result }) => !!result && (result.since <= at || (result.began > at && watched));
    return answers?.some((frame) => frame.frameId === frameId) && answers.every(listened) ? false : null;
  }

  chrome.tabs?.onRemoved?.addListener((tabId) => tabs.delete(tabId));

  globalThis.AutoDOMUserInput = { begun, ended, left, seen, sent, touched };
})();
