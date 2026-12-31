/**
 * AutoDOM — Tab guard
 *
 * Tells a session, before each of its actions, what happened to its tab since
 * the last one: closed, taken by the user, or on a page something else opened.
 * An action meant for the old page must not run on the new one, so the answer
 * carries `stop: true` and ends a script or batch even if it catches errors.
 *
 * A page the user opens is theirs, and so is the tab then: an agent never closes or
 * leaves it. A tab the session created goes to the user as soon as that is noticed.
 * One the user lent (pin_tab) stays with the session, which is told.
 *
 * Whose navigation was it? What Chrome 159 reports (webNavigation's transition
 * type and qualifiers, webRequest's initiator), from a background tab:
 *
 *   tabs.update                    link                      the extension
 *   tabs.update to a server 302    link, server_redirect     the extension
 *   tabs.reload                    reload                    the extension
 *   tabs.goBack / goForward        link, forward_back        the extension
 *   a link clicked (CDP or .click) link                      the page
 *   location.href= in the page     link                      the page
 *   location.reload() in the page  link, client_redirect     the page
 *   <meta http-equiv=refresh>      link, client_redirect     the page
 *   form.submit()                  form_submit               the page
 *   Page.navigate over CDP         typed                     (not measured)
 *   pushState, replaceState        history event: link       no request
 *   #hash by page or tabs.update   fragment event: link      no request
 *   history.back() over a #hash    fragment: link, forward_back
 *
 * webRequest's initiator is the page for all that the page does (also a click on
 * a noreferrer link and a redirect), and the extension or nothing for tabs.update
 * and reload. For back and forward it is whoever first opened that entry, so a
 * page that calls history.back() by itself, long after the session's last
 * action, cannot be told from an extension that does.
 *
 * A load that fails has no commit event, only onErrorOccurred, but the tab then
 * shows its address; a download fails too and leaves the address as it is.
 *
 * Firefox 162 sends the same events in another order: the request before the
 * start, or after the commit, and for an address opened with tabs.update often a
 * second start and an error for the first. A download may end without any event.
 *
 * So the transition alone does not tell another extension from the page itself,
 * and server_redirect says nothing about who began: the time of the session's own
 * actions and the initiator do.
 *
 * In a tab that is in front the page may also move because the user clicked in it.
 * There the page says when it gets input (pageWatchInput), and what AutoDOM sends
 * it itself is known by the running tool. A page that cannot tell: the user's.
 *
 * Exposed as globalThis.AutoDOMTabGuard via importScripts() in the SW.
 */
(function () {
  const SETTLE_MS = 3000;
  // A tab on its way from one place to another is briefly in no group.
  const MOVE_SETTLE_MS = 1000;
  // How long an action waits for a page that something else has begun to open.
  const ARRIVAL_MS = 1000;
  // Chrome may show a new address a moment before it sends the event.
  const EVENT_LAG_MS = 100;
  // So long after its commit a request can still be that load's.
  const SAME_LOAD_MS = 1000;

  // The user's input counts as the reason for what the page does this long.
  const INPUT_MS = 10000;
  // The page has input AutoDOM sent a moment after it was sent, by the clock of both.
  const OWN_INPUT_MS = 50;
  // What a page script leaves behind may be told of this much later.
  const SOFT_INPUT_MS = 300;
  // Nobody reads a page and clicks in it this soon after it is there or in front.
  const TOO_SOON_MS = 500;

  // Tools that open a page themselves: whatever loads while they run is theirs.
  const NAVIGATING = new Set([
    "navigate", "browser_navigate", "browser_navigate_back", "open_new_tab",
    "workflow_record_start", "har_start", "performance_start_trace", "run_undo",
  ]);
  // Clicks (also the one that answers a dialog), keys and page scripts: a page's
  // own Back or Reload button may be behind them.
  const PRESSING = new Set([
    "click", "click_by_index", "double_click", "middle_click", "right_click", "force_click",
    "click_at_coordinates", "press_key", "key_down", "key_up", "handle_dialog",
    "iframe_interact", "shadow_interact", "canvas_interact", "webmcp_call_tool",
    "execute_code", "evaluate_script", "execute_async_script", "run_automation_script", "macro_replay",
    "browser_click", "browser_press_key", "browser_evaluate", "browser_handle_dialog",
  ]);
  // Tools that act on the page. What the user does while one of them looks for its
  // target, or while its script runs on, is still the user's; see ownInput() and acted().
  const SENDING = new Set([
    ...PRESSING,
    "drag_and_drop", "hover", "scroll", "type_text", "type_by_index", "fill_form", "select_option",
    "upload_file", "media_control", "browser_type", "browser_hover",
  ]);
  // These wait for an answer from a script in the page.
  const SCRIPTS = new Set(["execute_code", "evaluate_script", "execute_async_script", "browser_evaluate", "run_automation_script"]);
  // Once its page has been left, Chrome never gives that answer.
  const LAST_ANSWER_MS = 1000;
  // Tools whose result can be a navigation. Waiting for one is not: the user may
  // be who brings it about.
  const ACTING = new Set([...NAVIGATING, ...SENDING]);
  // These only look: what they saw after a navigation is another page's.
  const READING = /^(browser_)?(get|extract|query|check|take|verify|list|deep_query|wait_for|snapshot)(_|$)/;
  // They leave the page, do not touch it, or (a recording) let the user drive it.
  const ANY_PAGE = new Set(["open_new_tab", "switch_tab", "list_tabs", "pin_tab", "finish_session", "workflow_record_stop"]);
  const BY_THE_USER = new Set(["auto_bookmark", "generated", "keyword", "keyword_generated"]);

  // browser_tabs is four tools in one.
  const TABS_TOOL = { select: "switch_tab", new: "open_new_tab", close: "close_tab" };
  const nameOf = (tool, params) =>
    tool === "browser_tabs" ? TABS_TOOL[String(params?.action || "").toLowerCase()] || "list_tabs" : tool;

  const skipsNavigation = (tool, params) =>
    ANY_PAGE.has(nameOf(tool, params)) || ((tool === "navigate" || tool === "browser_navigate") && !!params?.url);

  // navigate {action}, and the tools that do the same: they reload or go back.
  const retraces = (tool, params) =>
    tool === "browser_navigate_back" || tool === "performance_start_trace" || tool === "run_undo" ||
    ((tool === "navigate" || tool === "browser_navigate") && !params?.url);

  const closesTab = (tool, params) => ["close_tab", "close_popup", "browser_close"].includes(nameOf(tool, params));

  const isBlank = (url) => !url || url === "about:blank";

  // Is that the address navigate was given? The browser may choose https by itself.
  function isTarget(url, wanted) {
    try {
      const [a, b] = [new URL(url), new URL(wanted)];
      return a.host + a.pathname + a.search === b.host + b.pathname + b.search;
    } catch (_) {
      return true;
    }
  }

  /**
   * Whose is a page that is there now? The one place that decides it, in this order:
   *   1. the user did something: typed an address, went back, or acted on the page
   *      after the session last did, and it is not what navigate asked for ("user")
   *   2. the session's navigate, or what its input led to ("session")
   *   3. the page by itself: in the background, or in front with nobody touching it ("page")
   *   4. not known: the user's
   * While the user drives the tab because they were asked to (driven), it is the session's.
   */
  function judge({ driven, typed, touched, back, front, navigate, retraced, pressing, acted, byPage, watched }) {
    if (driven) return "session";
    if (typed || (touched && !navigate) || (back && front && !navigate && !retraced && !pressing)) return "user";
    if (navigate || (back ? retraced || pressing : acted && byPage !== false)) return "session";
    if (byPage && (!front || watched)) return "page";
    return "user";
  }

  // webRequest may leave the fragment out.
  const samePage = (a, b) => String(a).split("#")[0] === String(b).split("#")[0];

  function stopWith(code, text, more) {
    return { error: `${code}: ${text}`, code, stop: true, ...more };
  }

  const NEW_TAB = "Go on in a new tab with open_new_tab or navigate {url}; list_tabs shows the tabs this session still has.";

  /** Runs in every frame of a watched tab: tells the worker when the user acts there. */
  function pageWatchInput() {
    if (globalThis.__autodomWatchesInput) return true;
    const told = { true: 0, false: 0 };
    // soft: a page script can bring it about as well, by moving the focus.
    const tell = (soft) => {
      const at = Date.now();
      if (at - told[soft] < 50) return;
      told[soft] = at;
      try {
        chrome.runtime.sendMessage({ type: "AUTODOM_USER_INPUT", soft, at }).catch(() => {});
      } catch (_) {} // the extension was reloaded
    };
    // A page that catches these events first can keep them from us; it runs its scripts
    // only after its document is there, which is when this is put in.
    for (const type of ["pointerdown", "keydown", "click", "change", "drop"]) {
      addEventListener(type, (e) => e.isTrusted && tell(type === "change"), { capture: true, passive: true });
    }
    // The user turned to a frame in the page that may not be able to tell.
    // Not when the focus leaves the page, for the side panel or a prompt.
    addEventListener("blur", (e) => {
      if (e.isTrusted) setTimeout(() => document.hasFocus() && /^I?FRAME$/.test(document.activeElement?.tagName) && tell(true));
    });
    return (globalThis.__autodomWatchesInput = true);
  }

  // An address as a session may be told it: a page can carry a login in it.
  // Looked up at each use, debug-capture.js is loaded after this file.
  function shown(url) {
    const masked = globalThis.AutoDOMDebugCapture?.redactUrl(url) ?? String(url).split(/[?#]/)[0];
    // With nothing to hide it stays as it was: the masker also adds a "/" to a bare address.
    try {
      return masked === new URL(url).href ? String(url) : masked;
    } catch (_) {
      return masked;
    }
  }

  /** What a session is told whose tab is gone. `from`: the page that was on it. */
  function tabClosed(url) {
    const from = url && shown(url);
    return stopWith(
      "TAB_CLOSED",
      `this session's tab${from ? ` (${from})` : ""} was closed. Nothing was done. ${NEW_TAB}`,
      from ? { from } : {},
    );
  }

  /**
   * A stop is for everything the session had sent by then: a script's
   * Promise.all, or an agent's parallel calls, meant the page as it was. A
   * script's later calls are stopped too, whenever they come.
   */
  function makeStops() {
    const bySession = new Map(); // sessionId -> { result, by, upTo }
    const byRun = new Map(); // runId of a script -> result; the newest 100
    return {
      /** The stop for call number `seq`, if it was sent before the answer to one. */
      forCall(sessionId, seq, runId) {
        const s = bySession.get(sessionId);
        const result = byRun.get(runId) || (s && seq <= s.upTo ? s.result : null);
        return result ? { ...result } : null;
      },
      /** elsewhere: it was about another tab than the one the session works in. */
      note(sessionId, seq, runId, result, { elsewhere = false } = {}) {
        if (!result?.stop) return;
        const { error, code, stop, from, to } = result;
        const told = { error, code, stop, ...(from && { from }), ...(to && { to }) };
        if (runId) byRun.set(runId, told);
        if (byRun.size > 100) byRun.delete(byRun.keys().next().value);
        // Naming a tab it does not have says nothing about the session's own.
        if (code !== "TAB_IN_USE" && !elsewhere) bySession.set(sessionId, { result: told, by: seq, upTo: Infinity });
      },
      /** The answer to call `seq` goes out now; `newest` is the last call that came. */
      answered(sessionId, seq, newest) {
        const s = bySession.get(sessionId);
        if (s?.by === seq) s.upTo = newest;
      },
      forget: (sessionId) => bySession.delete(sessionId),
    };
  }

  // Refused by a rule or a limit, or held for the user: the tool did not run.
  const isRefused = (result) => !!(result && (result.blocked || result.approvalRequired || result.takeover || result.confirmRequired));

  // watch(tabId, frameId): resolves to true once that document, or every one of the
  // tab, tells of the user's input. False for a tab that is not in front.
  // userDrives(tabId): "takeover", or "recording" for a workflow shown to the session.
  function makeGuard({ tabs, isolation, now = Date.now, settleMs = SETTLE_MS, watch = async () => false, userDrives = () => false }) {
    const states = new Map(); // tabId -> newState(), for tabs a session holds
    const lastPages = new Map(); // tabId -> { holder, url } of a tab that closed, for TAB_CLOSED; the newest 100
    // tabId -> { sessionId, result or finding }: the tab is the user's, not told yet
    const taken = new Map();
    const given = new Set(); // tabs that became the user's here and are still open
    const waiting = new Set(); // { tabId, tell }: what to call when that happens

    function newState(tabId, holder) {
      return {
        tabId,
        holder,
        url: null, // the page the session knows
        first: null, // resolves to the page it was on when it became the holder's
        acting: 0, // tools running now
        navigating: 0,
        pressing: 0,
        sending: 0,
        wanted: [], // the addresses navigate was given, null for one without
        actedAt: -Infinity, // when the last of them ended
        navigatedAt: -Infinity,
        retracedAt: -Infinity,
        sentAt: -Infinity, // when a tool last acted on the page, as far as that is known
        sendingEndedAt: -Infinity,
        dispatching: 0, // browser input on its way
        dispatchBegan: -Infinity,
        dispatchedAt: -Infinity,
        begun: null, // the last load that began, see newLoad(); null once it is there
        landed: null, // and the one that is there
        broken: false, // the tab shows an error page
        finding: null, // { from, to }: a page something else opened, not told yet
        deciding: Promise.resolve(), // a finding that waits for the tab's visibility
        watched: false, // does this document tell of the user's input?
        askedAt: -Infinity, // when it was asked for that, until it has answered
        inputAt: -Infinity,
        unknown: false, // nobody knows what page it was on
      };
    }

    // Null for a tab nobody holds. A new holder starts afresh. Clients without a
    // session are told nothing, but their tabs must not be closed on the user either.
    function stateOf(tabId) {
      const holder = isolation.clientOwning(tabId);
      let st = states.get(tabId);
      if (st && st.holder !== holder) {
        states.delete(tabId);
        st = null;
      }
      if (!st && holder != null) states.set(tabId, (st = newState(tabId, holder)));
      return st || null;
    }

    /** A client has a tab now. Its first page may be there already, or on its way. */
    function onHeld(tabId) {
      given.delete(tabId);
      const st = stateOf(tabId);
      if (!st || st.first) return;
      st.first = getTab(tabId).then((tab) => tab?.url || "");
      st.first.then((url) => (st.url ??= url));
      watchAgain(st);
    }

    /**
     * A tool of the session's starts on its tab. Returns what to call when it ends;
     * with false, when it did nothing: then no load is its doing.
     */
    function begin(tabId, tool, params) {
      const st = tabId == null ? null : stateOf(tabId);
      if (!st) return () => {};
      taken.delete(tabId);
      const name = nameOf(tool, params);
      const kinds = [
        ["acting", ACTING, "actedAt"],
        ["navigating", NAVIGATING, "navigatedAt"],
        ["pressing", PRESSING, null],
        ["sending", SENDING, "sendingEndedAt"],
      ].filter(([, set]) => set.has(name));
      for (const [running] of kinds) st[running]++;
      const sentBefore = st.sentAt;
      if (SENDING.has(name)) st.sentAt = now();
      const sentNow = st.sentAt;
      if (NAVIGATING.has(name)) st.wanted = [...(st.navigating > 1 ? st.wanted : []), params?.url || null];
      let ended = false;
      return (ran = true) => {
        if (ended) return;
        ended = true;
        for (const [running, , at] of kinds) {
          st[running]--;
          if (at && ran) st[at] = now();
        }
        // Nothing was sent: what the user did before is still the last thing that happened there.
        if (!ran && st.sentAt === sentNow) st.sentAt = sentBefore;
        if (ran && retraces(name, params)) st.retracedAt = now();
      };
    }

    /** The page the session was on, from before the worker restarted. Null: not known. */
    function expect(tabId, url) {
      const st = stateOf(tabId);
      if (!st) return;
      taken.delete(tabId);
      given.delete(tabId);
      Object.assign(st, { url, unknown: url == null });
      watchAgain(st);
    }

    /** The user has driven the tab for the session: the page it shows is the session's. */
    async function handedOver(tabId) {
      const tab = await getTab(tabId);
      const st = states.get(tabId);
      if (!st || !tab) return;
      await decided(st);
      Object.assign(st, { url: tab.url, finding: null, inputAt: -Infinity });
      isolation.mark(tabId, null);
    }

    /** The session ends while the user shows it a workflow: what they opened stays theirs. */
    function endedWhileDriven(tabId) {
      if (isolation.markOf(tabId) === "opened") isolation.giveToUser(tabId).catch(() => {});
    }

    /** AutoDOM sends the tab browser input. Returns what to call when that is done. */
    function ownInput(tabId) {
      const st = stateOf(tabId);
      if (!st) return () => {};
      if (!st.dispatching++) st.dispatchBegan = now();
      return () => {
        st.dispatching--;
        st.dispatchedAt = st.sentAt = now();
      };
    }

    /** A tool found its target and acted on the page, at that moment. */
    function acted(tabId, at = now()) {
      const st = stateOf(tabId);
      if (st) st.sentAt = Math.max(st.sentAt, at);
    }

    const within = (since) => now() - since < settleMs;

    function whose(st) {
      return {
        driven: userDrives(st.tabId),
        navigating: st.navigating > 0,
        navigated: within(st.navigatedAt),
        wanted: st.wanted,
        // A load begins a moment after navigate {action:"reload"} has returned.
        retraced: within(st.retracedAt),
        pressing: st.pressing > 0,
        acted: st.acting > 0 || within(st.actedAt),
        sentAt: st.sentAt,
        // One that has not answered yet was asked only just now.
        watched: st.watched || now() - st.askedAt < TOO_SOON_MS,
        at: now(),
      };
    }

    // Did the user act on the page before that, and the session not since?
    const touched = (st, w) => st.inputAt > w.sentAt && st.inputAt > w.at - INPUT_MS && st.inputAt <= w.at + EVENT_LAG_MS;

    /** The page got input that no page script made; soft: one may have. */
    function userInput(tabId, { soft = false, at = now() } = {}) {
      const st = stateOf(tabId);
      if (!st || (at >= st.dispatchBegan && (st.dispatching || at - st.dispatchedAt < OWN_INPUT_MS))) return;
      if (soft && (st.sending || now() - st.sendingEndedAt < SOFT_INPUT_MS)) return;
      if (!userDrives(tabId)) st.inputAt = Math.max(st.inputAt, at);
      else if (!soft) isolation.mark(tabId, "opened");
    }

    // What judge() has to know. how: what the browser says of the load, once it is there.
    async function verdict(st, w, how = {}) {
      const { transitionType: type = "", transitionQualifiers: marks = [] } = how;
      const typed = marks.includes("from_address_bar") || BY_THE_USER.has(type);
      const back = type === "reload" || marks.includes("forward_back");
      // The request may be told of after the page is there.
      if (!typed && w.byPage === null && w.known) await Promise.race([w.known, sleep(EVENT_LAG_MS)]);
      const front = (await w.hidden) !== true;
      if (!typed && front && w.watched) await sleep(EVENT_LAG_MS); // for the word of the user's input
      const running = w.navigating || (w.navigated && (!back || w.retraced));
      const navigate = running && w.byPage !== true && w.wanted.some((url) => url === null || !w.first || isTarget(w.first, url));
      const facts = { ...w, driven: w.driven || userDrives(st.tabId), typed, back, front, navigate, touched: touched(st, w) };
      if (facts.driven && judge({ ...facts, driven: false }) === "user") isolation.mark(st.tabId, "opened");
      return { whose: judge(facts), settles: navigate || facts.driven };
    }

    // In front the user can act on the page. Asked again for each document.
    function watchAgain(st) {
      st.watched = false;
      st.askedAt = -Infinity;
      const at = (st.askedAt = now());
      const { landed } = st;
      const answered = (yes) => {
        if (st.landed !== landed || st.askedAt !== at) return;
        st.watched = yes === true;
        st.askedAt = -Infinity;
      };
      watch(st.tabId, null).then(answered, () => answered(false));
    }

    /** The tab was brought to the front. */
    function onActivated(tabId) {
      const st = stateOf(tabId);
      if (st) watchAgain(st);
    }

    const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

    function actedRecently(tabId) {
      const st = stateOf(tabId);
      return !!st && whose(st).acted;
    }

    /**
     * An event of webNavigation ("started", "committed", "failed", "history",
     * "fragment"), or "request" for webRequest's main_frame one.
     * tabActive: is the tab in front? A boolean or a promise of one. early: it woke
     * the worker, so the page the tab was on before is not known.
     */
    function onNavigation(kind, details, { tabActive = true, early = false } = {}) {
      if (details.documentLifecycle === "prerender") return;
      if (details.frameId) {
        const held = kind === "committed" && states.get(details.tabId);
        // A frame that is gone again tells of nothing, and nobody can click in it.
        if (held && (held.watched || held.askedAt > 0)) watch(details.tabId, details.frameId).catch(() => {});
        return;
      }
      const { tabId, url } = details;
      const st = stateOf(tabId);
      if (!st) return;
      const isHidden = () => Promise.resolve(tabActive).then((active) => active === false, () => false);
      const b = st.begun;
      // Firefox starts a load again when its answer comes, however late.
      const isThis = (load) => !!load && !load.failed && samePage(load.url, url);
      // Its requests may come after its commit, the first with the address it began with.
      const isLate = (load, id) =>
        !!load && now() - load.landedAt < SAME_LOAD_MS && (load.requestId === null ? isThis(load) || samePage(load.first, url) : load.requestId === id);
      if (kind === "started") {
        // Firefox ends a load whose answer needs another process, and starts it again at once.
        if (b?.failed && now() - b.failedAt < EVENT_LAG_MS && samePage(b.url, url)) {
          b.failed = false;
          b.done = new Promise((resolve) => (b.over = resolve));
        } else if (!isThis(b)) replaceBegun(st, url);
      } else if (kind === "request") {
        const id = details.requestId ?? null;
        let load;
        if (b && id !== null && b.requestId === id) load = b; // a redirect
        else if (isThis(b) && b.requestId === null) load = b;
        else if (!b && isLate(st.landed, id)) load = st.landed;
        else load = replaceBegun(st, url);
        if (load !== st.landed) load.url = url;
        load.requestId = id;
        // Firefox says originUrl. An extension's or the browser's own is not the page's.
        if (/^(https?:|file:|null$)/.test((details.initiator ?? details.originUrl) || "")) {
          load.byPage = true;
          load.hidden = isHidden();
        } else {
          load.byPage ??= false;
        }
        load.asked();
      } else if (kind === "failed") {
        // Not the end of an older one that this one replaced.
        if (!b || (url && !samePage(b.url, url))) return;
        b.failed = true;
        b.failedAt = now();
        b.over();
        // Kept: Firefox may commit it all the same, and an address shown later is its doing.
        st.deciding = st.deciding.then(() => getTab(tabId)).then((tab) => {
          if (!tab || st.begun !== b) return;
          // An aborted load leaves the page alone; any other puts an error page there,
          // which Chrome tries again by itself.
          const broke = /^net::(?!ERR_ABORTED)/.test(details.error || "") && samePage(tab.url, b.url);
          if (broke && !st.broken && tab.url === st.url) arrived(st, b, { url: tab.url });
          else noteAddress(st, tab.url, { onlyBegun: true });
          st.broken ||= broke;
        });
      } else if (kind === "committed") {
        const load = b || newLoad(st, url);
        load.over();
        st.begun = null;
        st.broken = false;
        st.landed = Object.assign(load, { url, landedAt: now() });
        arrived(st, load, { ...details, early });
        for (const w of waiting) if (w.script && w.tabId === tabId) setTimeout(w.tell, LAST_ANSWER_MS);
        watchAgain(st);
      } else if (url !== st.url || early) {
        arrived(st, { ...whose(st), byPage: true, hidden: isHidden() }, { ...details, early });
      }
    }

    // Who a load looks like when it begins. byPage: did the page ask for it, null
    // until a request says so. hidden: and was the tab in the background?
    function newLoad(st, url) {
      const load = { ...whose(st), url, first: url, byPage: null, hidden: null, requestId: null, waited: false, failed: false };
      load.done = new Promise((resolve) => (load.over = resolve));
      load.known = new Promise((resolve) => (load.asked = resolve));
      return load;
    }

    function replaceBegun(st, url) {
      st.begun?.over();
      return (st.begun = newLoad(st, url));
    }

    /** The tab shows another address. w: whose(), when that began. */
    function arrived(st, w, { url, early = false, ...how }) {
      const was = st.url;
      st.url = url;
      const before = st.deciding;
      st.deciding = (async () => {
        await before;
        let from = early || st.unknown ? null : was;
        if (from === null && !early && !st.unknown) {
          from = (await st.first) || "";
          if (from === url) from = ""; // it came while that was asked
        }
        const { whose: owner, settles } = await verdict(st, w, how);
        if (settles && owner === "session") {
          // Its own navigation puts the session on a page it asked for. Nothing
          // else settles a finding: the page something else opened stays that,
          // whatever it does to its own address.
          st.finding = null;
          st.unknown = false;
          if (!w.driven && !userDrives(st.tabId)) isolation.mark(st.tabId, null);
          // What the user did on the page before says nothing about this one.
          if (st.inputAt <= w.at) st.inputAt = -Infinity;
          return;
        }
        if (isUsers(st)) {
          st.finding.to = url;
          found(st, st.finding);
          return;
        }
        if (owner !== "user") {
          if (st.finding) st.finding.to = url; // the page they reloaded, further on
          return;
        }
        // The first page of a tab was not there to be changed, unless the user chose it.
        const byHand = BY_THE_USER.has(how.transitionType) || how.transitionQualifiers?.includes("from_address_bar") || touched(st, w);
        if (from === null || !isBlank(from) || byHand) found(st, { from, to: url });
      })();
    }

    // Something else opened a page. In a tab the session created that is the user's
    // tab from now on; a release that comes before it is handed over finds it in
    // usersPage(). Their reload of the session's page changes nothing about whose it is.
    function found(st, finding) {
      if (!isUsers(st)) st.finding = { reload: finding.from === finding.to, ...finding };
      const { tabId, holder } = st;
      // Whatever still waits for the page that was there gets no answer from it.
      for (const w of waiting) if (w.tabId === tabId) w.tell();
      if (!isUsers(st) || given.has(tabId) || !isolation.isCreated(tabId)) return;
      if (isolation.isSession(holder)) taken.set(tabId, { sessionId: holder, finding: st.finding });
      given.add(tabId);
      isolation.giveToUser(tabId).catch(() => {});
    }

    /**
     * What `work` resolves to, or undefined as soon as the user has left the page. Chrome never
     * answers for a script that runs on in a page that has been left: do not wait for it.
     * script: `work` is such an answer, whoever left the page.
     */
    async function whileOurs(tabId, work, { script = false } = {}) {
      const w = { tabId, script };
      const over = new Promise((resolve) => (w.tell = resolve));
      waiting.add(w);
      try {
        return await Promise.race([work, over]);
      } finally {
        waiting.delete(w);
      }
    }

    // Their reload of the session's page is told, but the page stays the session's.
    const isUsers = (st) => !!st.finding && !st.finding.reload;

    /** Did this tab become the user's while a client had it? */
    const wasGiven = (tabId) => given.has(tabId);

    /**
     * Does the tab show, or begin to show, a page the user opened? Asked right
     * before it would be closed, or used by a client that is told nothing. "takeover"
     * for a tab that is only in the user's hands.
     */
    async function usersPage(tabId) {
      const st = states.get(tabId);
      if (given.has(tabId)) return true;
      if (userDrives(tabId) === "takeover") return "takeover";
      if (!st) return false;
      await arrival(st);
      const tab = await look(st);
      if (tab) noteAddress(st, tab.url);
      await decided(st);
      if (given.has(tabId) || isUsers(st) || st.unknown) return true;
      const b = st.begun;
      if (!tab || !b || b.failed || !(await isForeign(st))) return false;
      found(st, { from: st.url, to: b.url });
      return true;
    }

    // The tab as it is, with everything decided that its address says.
    async function look(st) {
      await decided(st);
      let tab = await getTab(st.tabId);
      if (tab && !st.finding && !isBlank(st.url) && tab.url !== st.url) {
        await sleep(EVENT_LAG_MS);
        await decided(st);
        tab = await getTab(st.tabId);
      }
      return tab;
    }

    /**
     * A tab opened from one of the session's (openerTabId: whose page did it, not what
     * tabs.onCreated says), or from one it was lent, joins it (tab-isolation.js). Not one the
     * user opened there: with a click in the page, or as a new tab beside it. Resolves
     * to true for such a tab.
     */
    const children = new Map(); // tabId -> the answer
    function onChild(tab) {
      if (tab.openerTabId == null) return Promise.resolve(false);
      if (!children.has(tab.id)) children.set(tab.id, childIsUsers(tab));
      return children.get(tab.id);
    }

    async function childIsUsers(tab) {
      const st = states.get(tab.openerTabId);
      if (!st) return false;
      const w = { ...whose(st), byPage: true };
      const beside = /^(chrome|edge|about):\/*(newtab|home|new-tab-page)/.test(tab.pendingUrl || tab.url || "");
      if (!beside) {
        const inFront = isolation.wasInFront?.(st.tabId, tab.id) ?? null;
        const opener = inFront === null ? await getTab(st.tabId) : null;
        // Not known: a tab opened in front has just taken the place of its opener.
        w.hidden = !(inFront ?? (opener?.active || (tab.active && tab.windowId === opener?.windowId)));
        // In a page they lent the user is at home: there it has to be known that it was not them.
        const isKnown = w.hidden || w.watched || isolation.isCreated(st.tabId);
        if (isKnown && (await verdict(st, w)).whose !== "user") return false;
      }
      await isolation.giveToUser(tab.id);
      return true;
    }

    // Until nothing is left to decide: one decision may bring up the next.
    async function decided(st) {
      for (let last = null; st && last !== st.deciding; ) {
        last = st.deciding;
        await last;
      }
    }

    async function getTab(tabId) {
      try {
        return await tabs.get(tabId);
      } catch (_) {
        return null;
      }
    }

    // Null without tab groups, and for a tab that never was in one.
    function hasMoved(sessionId, tab) {
      if (isolation.leftWindow?.(tab)) return true;
      const expected = isolation.expectedGroupId(sessionId, tab.id);
      return expected != null && (tab.pinned === true || tab.groupId !== expected);
    }

    async function giveUp(sessionId, tab) {
      await isolation.disown(sessionId, tab.id);
      const url = shown(tab.url);
      return stopWith(
        "TAB_MOVED",
        `the user took tab ${tab.id} (${url}) out of this session's tab group. It is the user's now and stays open. ` +
          `Nothing was done. ${NEW_TAB} Take it back with pin_tab {tabId:${tab.id}} only if the user asks for it.`,
        { from: url },
      );
    }

    const coded = (err) => stopWith(err.code, err.message.slice(err.code.length + 2));

    // Something else has begun to open a page: an action now would land on
    // whichever of the two is there by then. Once per navigation.
    const isForeign = async (st) => (await verdict(st, st.begun)).whose === "user";
    async function arrival(st) {
      const b = st.begun;
      if (!b || b.failed || b.waited || !(await isForeign(st))) return;
      b.waited = true;
      await Promise.race([b.done, sleep(ARRIVAL_MS)]);
    }

    /**
     * Why the session must not go on with its tab, once; null when it may.
     * tabId null: it has none, which is fine as long as the session is live.
     * keep: tell it again to the session's next call.
     */
    async function check(sessionId, tabId, { tool, params, keep = false } = {}) {
      const st = tabId == null ? null : stateOf(tabId) || states.get(tabId);
      const known = st?.holder === sessionId ? st : null;
      const name = nameOf(tool, params);
      if (known && !ANY_PAGE.has(name)) {
        await arrival(known);
        // Going on would take the page away that the user is opening.
        const b = known.begun;
        if (b && !b.failed && NAVIGATING.has(name) && isolation.isCreated(tabId) && (await isForeign(known))) found(known, { from: known.url, to: b.url });
      }
      let tab = known ? await look(known) : tabId == null ? null : await getTab(tabId);
      if (tab && hasMoved(sessionId, tab)) {
        await sleep(MOVE_SETTLE_MS);
        tab = await getTab(tabId);
      }
      try {
        isolation.assertLive(sessionId);
      } catch (err) {
        return coded(err);
      }
      if (tabId == null) return null;
      const told = tellTaken(sessionId, tabId, { keep });
      if (told) return told;
      if (!tab) {
        const last = lastPages.get(tabId);
        return tabClosed(known?.url || (last?.holder === sessionId && last.url));
      }
      const refused = isolation.refuseTab(sessionId, tabId);
      if (refused) return coded(refused);
      if (hasMoved(sessionId, tab)) {
        const result = await giveUp(sessionId, tab);
        if (keep) taken.set(tabId, { sessionId, result });
        return result;
      }
      noteAddress(stateOf(tabId), tab.url);
      await decided(stateOf(tabId));
      return tellTaken(sessionId, tabId, { keep }) || tellNavigated(sessionId, tabId, { tool, params, keep });
    }

    // An address no commit told of: a load that failed, a prerendered page that is
    // shown, a worker that was stopped.
    function noteAddress(st, url, { onlyBegun = false } = {}) {
      if (!st || st.url === url) return;
      const load = st.begun && samePage(st.begun.url, url) ? st.begun : null;
      if (load || !onlyBegun) arrived(st, load || { ...whose(st), byPage: null, hidden: null }, { url });
    }

    /**
     * TAB_NAVIGATED for a page something else opened. Told once: from then on it
     * is the expected one. acted: an action ran while it happened.
     */
    function tellNavigated(sessionId, tabId, { tool, params, keep, acted } = {}) {
      const st = states.get(tabId);
      if (!st?.finding || st.holder !== sessionId || skipsNavigation(tool, params)) return null;
      const { reload } = st.finding;
      const [from, to] = [st.finding.from && shown(st.finding.from), shown(st.finding.to)];
      // The masked address does not lead back.
      const back = from && !reload && from === st.finding.from;
      if (!keep) st.finding = null;
      const what = reload ? `reloaded the page of its tab ${tabId} (${to})` : `changed the page of its tab ${tabId}${from ? ` from ${from}` : ""} to ${to}`;
      return stopWith(
        "TAB_NAVIGATED",
        `something other than this session ${what}. ` +
          (acted ? "That was while this action ran, so the action may have reached the new page. " : "Nothing was done on the new page. ") +
          "Look at it first (take_snapshot or extract_text)" +
          `${back ? `, or go back with navigate {url:"${from}"}` : ""}; the next call works on it.`,
        { ...(from && { from }), to },
      );
    }

    /** TAB_MOVED or TAB_NAVIGATED for a tab that is the user's now. */
    function tellTaken(sessionId, tabId, { keep = false, acted = false } = {}) {
      const t = taken.get(tabId);
      if (t?.sessionId !== sessionId) return null;
      if (!keep) taken.delete(tabId);
      if (t.result) return t.result;
      const [from, to] = [t.finding.from && shown(t.finding.from), shown(t.finding.to)];
      return stopWith(
        "TAB_NAVIGATED",
        `tab ${tabId} now shows a page the user opened (${to}${from ? `, it was ${from}` : ""}). The tab is theirs now and stays open. ` +
          (acted ? "That was while this action ran, so the action may have reached their page. " : "Nothing was done there. ") +
          `${NEW_TAB} Take it with pin_tab {tabId:${tabId}} only if the user asks for it.`,
        { ...(from && { from }), to, theirs: true },
      );
    }

    /** The tabs a session lost to pages the user opened and has not been told of. */
    function untold(sessionId) {
      const ids = [...taken].filter(([, t]) => t.sessionId === sessionId && t.finding).map(([tabId]) => tabId);
      for (const tabId of ids) taken.delete(tabId);
      return ids;
    }

    /**
     * Run one tool on the session's tab, if the tab is as the session left it.
     * Resolves to the tool's result or to what check() found.
     */
    async function run(sessionId, tabId, tool, params, fn) {
      const call = { tool, params };
      const named = Number(params?.tabId);
      const stop =
        (await check(sessionId, tabId, call)) ||
        // Another tab of its own that it names, to close it for example.
        (named && named !== tabId && isolation.ownsTab(sessionId, named) && (await check(sessionId, named, { tool: "switch_tab" })));
      if (stop) return stop;
      const acted = ACTING.has(nameOf(tool, params));
      const looks = !acted && READING.test(tool);
      const ends = [begin(tabId, tool, params)];
      // workflow_record_start {tabId, url} opens it in another tab of its own.
      if (named && named !== tabId && NAVIGATING.has(nameOf(tool, params))) ends.push(begin(named, tool, params));
      let result;
      let failure = null;
      try {
        const work = fn();
        result = await (looks || acted ? whileOurs(tabId, work, { script: SCRIPTS.has(nameOf(tool, params)) }) : work);
      } catch (err) {
        failure = { err };
      } finally {
        for (const end of ends) end(!isRefused(result));
      }
      if (tabId != null && (looks || acted) && !result?.stop) {
        // The page may have changed meanwhile: a read saw the other one then, and
        // an action may have been done to it. Or is about to: Firefox ends a load at once
        // when the user begins another.
        const st = acted ? states.get(tabId) : null;
        if (st?.begun?.failed) await sleep(EVENT_LAG_MS);
        if (st) await arrival(st);
        await decided(states.get(tabId));
        // Without a result there is nothing better to say, whatever the tool.
        const why = tellTaken(sessionId, tabId, { acted }) || tellNavigated(sessionId, tabId, { ...(result !== undefined && call), acted }) || ((failure || result?.error) && looks && (await check(sessionId, tabId, call)));
        if (why) return why;
      }
      if (failure) throw failure.err;
      if (result === undefined) {
        return { error: "The page was left while this ran, so there is no answer from it. Look at the page that is there now (take_snapshot)." };
      }
      // A workflow run that stopped in this tab has told it.
      if (result?.stop && result.code === "TAB_NAVIGATED" && tabId != null && (result.tabId ?? tabId) === tabId) tellNavigated(sessionId, tabId);
      return result;
    }

    // Do not wait for the session's next call: until then it could end, and
    // close a tab that is the user's by now.
    function onTabUpdated(tabId, info) {
      if (!("groupId" in info) && !info.pinned) return;
      const holder = isolation.clientOwning(tabId);
      if (holder == null || !isolation.isSession(holder)) return;
      setTimeout(() => giveUpMoved(holder, tabId).catch(() => {}), MOVE_SETTLE_MS);
    }

    async function giveUpMoved(sessionId, tabId) {
      const tab = await getTab(tabId);
      if (!tab || !isolation.isSession(sessionId) || !isolation.ownsTab(sessionId, tabId) || !hasMoved(sessionId, tab)) return;
      taken.set(tabId, { sessionId, result: await giveUp(sessionId, tab) });
    }

    /** The browser gave the tab a new id (tabs.onReplaced). */
    function replaced(addedId, removedId) {
      if (given.delete(removedId)) given.add(addedId);
      for (const w of waiting) if (w.tabId === removedId) w.tabId = addedId;
      for (const byId of [states, taken, lastPages]) {
        if (!byId.has(removedId)) continue;
        byId.set(addedId, byId.get(removedId));
        byId.delete(removedId);
      }
      const st = states.get(addedId);
      if (st) st.tabId = addedId;
    }

    /** The tab closed, or no longer is the session's. */
    function forget(tabId, { closed = false } = {}) {
      const st = states.get(tabId);
      st?.begun?.over();
      states.delete(tabId);
      children.delete(tabId);
      if (!closed) return;
      given.delete(tabId);
      taken.delete(tabId);
      if (st?.url) lastPages.set(tabId, { holder: st.holder, url: st.url });
      if (lastPages.size > 100) lastPages.delete(lastPages.keys().next().value);
    }

    return { begin, ownInput, acted, whileOurs, endedWhileDriven, onHeld, expect, handedOver, wasGiven, onNavigation, onTabUpdated, onActivated, onChild, userInput, usersPage, check, run, tellTaken, untold, actedRecently, replaced, forget };
  }

  globalThis.AutoDOMTabGuard = { makeGuard, makeStops, tabClosed, closesTab, pageWatchInput, judge, shown };
})();
