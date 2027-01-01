/**
 * AutoDOM — Tab isolation
 *
 * Keeps each session's automation on its own tabs so the user and several
 * agents can work in the same browser in parallel:
 *
 *   - Tabs AutoDOM creates ("owned") are opened in the background — never
 *     activated or focused.
 *   - A tab the agent explicitly asks to work on ("adopted", via pin_tab)
 *     has its original window / index / group / pinned state remembered.
 *   - A tab that a page opened where the user may have done it ("asIs") is
 *     adopted too: worked in, but never moved, grouped or closed.
 *   - A tab has one holder. `holders` decides who, by session id; it is
 *     written before the first await, so two sessions cannot both get a tab.
 *   - Where the browser has tab groups, a session's tabs sit in a group of
 *     their own. The group only shows the user whose tabs they are: nothing
 *     is looked up by it, and without it isolation works the same.
 *   - release() ends the session: owned tabs are closed, adopted tabs are
 *     ungrouped and put back where they were, and the group disappears with
 *     its last tab.
 *
 * A session begun with startSession() lives until it is released. Any other
 * clientId (chat panel, scripts, the workflow runner) gets a record with its
 * first tab and loses it with its last.
 *
 * A session whose server or browser link is gone is not over: it is released
 * after DISCONNECT_MS, unless a call comes for it first.
 *
 * State is mirrored to chrome.storage.local so neither a service-worker restart
 * nor a reload of the extension orphans tabs. After a reload a stored tab is
 * taken back only if its group or its site is still the stored one. Tab ids are
 * used again after a browser start, so then nothing is; the stored sessions only
 * serve to say why they are over.
 *
 * Incognito (Firefox: private) windows: a session works in one kind of window, decided once
 * (chooseMode). Whatever was in one is kept in memory only: mayStore() is what everything
 * that writes to extension storage asks, and it says yes only to what is known to be normal.
 *
 * When the user turned isolation off, isEnabled() is false and callers keep the
 * legacy "follow the active tab" behaviour.
 *
 * Exposed as globalThis.AutoDOMTabGroup via importScripts() in the SW.
 */
(function () {
  const MADE_KEY = "__autodom_made_windows"; // storage.session, see made
  const STORAGE_KEY = "__autodom_sessions"; // storage.local, see stored()
  const RUN_KEY = "__autodom_sessions_run"; // storage.session: gone after a reload or a browser start
  // storage.session, where versions up to 8.6 kept the sessions and the ended ones. An
  // update of the extension empties it, so this finds something only where a browser
  // starts the new worker without one.
  const OLD_KEYS = ["__autodom_tab_groups", "__autodom_ended_sessions"];
  const SETTING_KEY = "isolationEnabled";
  const GROUP_TITLE = "AutoDOM";
  const GROUP_COLOR = "blue";
  const DEFAULT_IDLE_MS = 1800000;
  const DISCONNECT_MS = 120000;
  const STARTUP_WAIT_MS = 1000; // for runtime.onStartup, which tells a browser start from a reload
  const USER = "user"; // in mayStore(): what the user themselves saves or runs
  const READERS_MAX = 500;
  const MODES_MAX = 500;
  const KNOWN_TABS_MAX = 5000;
  const PRIVATE_TEXTS_MAX = 2000;
  const PRIVATE_TEXT_MIN = 4; // a shorter title would be found everywhere
  const REASON_MAX = 200;
  const FRONT_REASON = "the window used last was incognito when the session started";
  const PINNED_REASON = "this session took over an incognito tab with pin_tab";
  const ALL_REASON = "every window of this browser is private (Never remember history)";
  const LOST = "it worked in an incognito window, and AutoDOM keeps nothing about those over a restart of the extension; its tabs there were left open";
  const FORMAT = 1; // of what is stored
  const WRITE_RETRY_MS = 5000;
  const SWEEP_EVERY_MS = 30000; // more between two sweeps is a sleep of the machine
  const SAVE_ACTIVITY_MS = 60000; // the stored lastActivity is at most this old
  const NO_GROUP = -1; // chrome.tabGroups.TAB_GROUP_ID_NONE
  const TITLE_MAX = 40;
  const NEW_WINDOW_MS = 1500; // a new window may have the focus for so long without the user
  const ENDED_MAX = 200;
  const BEFORE_RELEASE_MS = 2000;
  const GIVE_BACK_MS = 2000;
  const HOOK_MS = 10000; // for the word of the hooks at a session's end
  const CLOSE_STEP_MS = 50; // between two tabs, when the user may be on one of them
  const CLOSE_MS = 5000; // the browser adapter gives up sooner, when all goes well
  // A bridge call's 30 s deadline plus the lanes' 5 s watchdog grace.
  const RUNNING_CALL_MS = 35000;
  // Releases the agent did not ask for: the user may be on one of the tabs.
  const TIMED_RELEASES = new Set(["idle", "client_gone", "disconnect"]);
  const BROWSER_RESTARTED = "the browser was restarted";
  const NOT_RESTORED = "it could not be restored after the extension or the browser was restarted; tabs of it that are still there were left open";

  const clients = new Map(); // sessionId -> newState(); live sessions only
  const releasing = new Set(); // records on their way out
  const holders = new Map(); // tabId -> the record that has it, live or releasing
  const ended = new Map(); // sessionId -> { reason, at }, oldest first

  let serverDisabled = false;
  let idleMs = DEFAULT_IDLE_MS;
  const clientIdleMs = new Map(); // clientId -> idleMs override
  let readyPromise = null;
  let hydrated = false;
  let actedRecently = () => false; // did the session just act on this tab?
  // Resolves to false when the tab's page is left, to true once it is clear that it
  // stays: not before a question that is open in it has been answered.
  let pageStays = async () => true;
  // Does the tab show a page the user opened? Asked right before an agent closes it.
  let usersPage = async () => false;
  let onHeld = () => {}; // called with the id of every tab a client gets
  // Did the user open this tab from a page of a client's? Then it has gone to them by the time
  // this resolves to true. Asked once the client has the tab.
  let childIsUsers = async () => false;
  // Called for every restored tab with restoredPage(), before a half-done release goes on.
  let onRestored = () => {};
  let pins = { get: () => undefined, set() {} }; // the tab each client works on, kept by the caller
  let standalone = new Set(); // clients of the extension's own, which need no server
  let linked = null; // to a server? null: not known yet
  let unlinkedAt = null;

  const privateTabs = new Set(); // every incognito tab seen since this worker started, also when it has closed
  const knownTabs = new Set(); // every tab seen since then, of either kind
  let tabsKnown = false; // have those that were open at the start been looked at?
  const privateTexts = new Set(); // their addresses and titles
  const privateSessions = new Set(); // ids that worked in incognito, for good
  const lostSessions = new Set(); // clients without a session id that did, before this worker
  const blindReaders = new Set(); // sessions that were shown some before this worker: which is not known any more
  let leftWindows = false; // incognito windows that AutoDOM made before this worker may still be there
  const readers = new Map(); // session -> those of them that it was shown in a list
  const works = new Map(); // AutoDOM's own chat: "chat:<n>" -> { mode, reason, front } of one answer. No session, never stored
  let frontKind = null; // of the window the user was in last: "normal", "incognito", null: not looked at yet
  const modes = new Map(); // of clients that need no beginning: id -> { mode, reason }, kept without a tab, until they finish

  function api() {
    return typeof chrome !== "undefined" ? chrome : null;
  }

  /** Can tabs be grouped here? Says nothing about isolation itself. */
  function supported() {
    const c = api();
    return !!(c && c.tabs && c.tabs.group && c.tabs.ungroup && c.tabGroups);
  }

  // isEnabled() runs on every bridge tool call. Cache the setting, but only
  // where storage.onChanged can invalidate it (the popup writes it from
  // another context); without that listener every call reads storage.
  let enabledCache = null;
  let watchingSetting = false;

  function watchSetting() {
    if (watchingSetting) return true;
    const changed = api()?.storage?.onChanged;
    if (!changed?.addListener) return false;
    changed.addListener((changes, area) => {
      if (area === "local" && changes && SETTING_KEY in changes) enabledCache = null;
    });
    watchingSetting = true;
    return true;
  }

  async function isEnabled() {
    if (serverDisabled) return false;
    if (enabledCache !== null) return enabledCache;
    try {
      const got = await api().storage.local.get(SETTING_KEY);
      const enabled = got?.[SETTING_KEY] !== false;
      if (watchSetting()) enabledCache = enabled;
      return enabled;
    } catch (_) {
      return true;
    }
  }

  function configure(opts = {}) {
    if (typeof opts.enabled === "boolean") serverDisabled = !opts.enabled;
    if (typeof opts.actedRecently === "function") actedRecently = opts.actedRecently;
    if (typeof opts.pageStays === "function") pageStays = opts.pageStays;
    if (typeof opts.usersPage === "function") usersPage = opts.usersPage;
    if (typeof opts.onRestored === "function") onRestored = opts.onRestored;
    if (typeof opts.onHeld === "function") onHeld = opts.onHeld;
    if (typeof opts.childIsUsers === "function") childIsUsers = opts.childIsUsers;
    if (opts.pins) pins = opts.pins;
    if (opts.standalone) standalone = new Set(opts.standalone);
    if (Number.isFinite(opts.idleMs) && opts.idleMs >= 0) {
      // Per-client when a clientId is given: one MCP client's idle setting
      // must not shorten (or stretch) another client's tab-group lifetime.
      // A session has the limit it was started with, see startSession().
      if (opts.clientId) clientIdleMs.set(opts.clientId, opts.idleMs);
      else idleMs = opts.idleMs;
    }
  }

  // ── persistence ─────────────────────────────────────────────

  function sessionStore() {
    return api()?.storage?.session || null;
  }

  // Where a tab is, as far as it is stored: never the address. Null for what has no
  // site; such a tab is known by its group only.
  function siteOf(tab) {
    try {
      const { protocol, origin } = new URL(tab.url || tab.pendingUrl);
      return protocol === "http:" || protocol === "https:" ? origin : null;
    } catch (_) {
      return null;
    }
  }

  // Tells two pages of one site apart without storing the address (cyrb53).
  function pageMark(tab) {
    if (!siteOf(tab)) return null;
    let [a, b] = [0xdeadbeef, 0x41c6ce57];
    for (const ch of tab.url || tab.pendingUrl) {
      a = Math.imul(a ^ ch.codePointAt(0), 2654435761);
      b = Math.imul(b ^ ch.codePointAt(0), 1597334677);
    }
    a = Math.imul(a ^ (a >>> 16), 2246822507) ^ Math.imul(b ^ (b >>> 13), 3266489909);
    b = Math.imul(b ^ (b >>> 16), 2246822507) ^ Math.imul(a ^ (a >>> 13), 3266489909);
    return 4294967296 * (2097151 & b) + (a >>> 0);
  }

  let run = null; // the id in RUN_KEY
  let sweptAt = null; // see noteAwake()

  function stored() {
    return {
      v: FORMAT,
      run,
      unlinkedAt,
      sweptAt,
      sessions: Object.fromEntries([...clients.values()].filter((s) => !isStoredPrivate(s)).map((s) => [s.id, toStored(s)])),
      // Also one that will be: the user was in incognito when it started.
      incognito: [...clients.values()].filter(isStoredPrivate).map(({ id }) => ({ id, incognito: true })),
      ...((leftWindows || privateWindows.size > 0) && { leftWindows: true }),
      readers: [...new Set([...readers.keys(), ...blindReaders])].filter((id) => !ended.has(id) && !privateSessions.has(id)).slice(-READERS_MAX),
      // Kept until every tab is closed or back in place: a worker that stops
      // before that goes on with it when it starts again.
      releasing: [...releasing].filter((s) => !privateSessions.has(s.id)).map((s) => ({ id: s.id, reason: s.releasedFor, ...toStored(s) })),
      ended: [...ended].map(([id, { reason, at, incognito }]) => ({ id, reason, at, ...(incognito && { incognito }) })),
    };
  }

  const isStoredPrivate = (s) => privateSessions.has(s.id) || (s.mode === null && s.frontPrivate === true);

  function toStored(s) {
    const pageOf = (id) => [s.sites.get(id) ?? null, s.pages.get(id) ?? null];
    const handsOf = (id) => ({ ...(s.users.has(id) && { users: true }), ...(s.marks.has(id) && { mark: s.marks.get(id) }), ...(s.windows.has(id) && { window: s.windows.get(id) }) });
    return {
      started: s.started,
      // Before its first tab it is not known whether this may be written.
      task: s.mode === "normal" ? s.task : null,
      site: s.mode === "normal" ? s.site : null,
      title: s.mode === "normal" ? s.title : null,
      mode: s.mode,
      groupId: s.groupId,
      owned: [...s.owned, ...s.closing].map((id) => {
        const [site, page] = pageOf(id);
        return { id, site, ...(page != null && { page }), ...handsOf(id) };
      }),
      adopted: [...s.adopted, ...s.returning].map(([id, origin]) => [id, origin, ...pageOf(id), handsOf(id)]),
      grouped: [...s.grouped],
      pin: pins.get(s.id),
      idleMs: idleLimit(s),
      lastActivity: (s.savedActivity = s.lastActivity),
      disconnectedAt: s.disconnectedAt,
      serverGone: s.serverGone,
    };
  }

  let writing = null; // the write on its way
  let nextWrite = null; // one for everybody who asks meanwhile

  /** Resolves once what is known now is stored. */
  function persist() {
    if (!hydrated) return Promise.resolve(); // ready() stores it all; now it would lose what is stored
    if (!writing) {
      writing = write().finally(() => {
        writing = null;
      });
      return writing;
    }
    nextWrite ??= writing.then(() => {
      nextWrite = null;
      return persist();
    });
    return nextWrite;
  }

  let retry = null;

  async function write() {
    for (let left = 1; ; left--) {
      try {
        return await api().storage.local.set({ [STORAGE_KEY]: stored() });
      } catch (err) {
        if (left) continue;
        console.warn("[AutoDOM] The sessions could not be stored:", err?.message || err);
      }
      retry ??= setTimeout(() => {
        retry = null;
        persist();
      }, WRITE_RETRY_MS);
      return;
    }
  }

  /** Resolves once every change so far is stored. */
  async function saved() {
    if (!hydrated) await ready();
    await (nextWrite || writing);
  }

  const getWindow = (windowId) => Promise.resolve(api().windows?.get?.(windowId)).catch(() => null);

  async function getTab(tabId) {
    try {
      return await api().tabs.get(tabId);
    } catch (_) {
      return null;
    }
  }

  // Set on runtime.onStartup.
  let browserStarted = false;
  let sawBrowserStart;
  const browserStart = new Promise((resolve) => (sawBrowserStart = resolve));

  function onBrowserStart() {
    browserStarted = true;
    sawBrowserStart();
    // It came later than hydrate() waited.
    if (hydrated && forgetEarlierRun()) persist();
  }

  // The browser was started: the tabs that have the stored ids now are others.
  function forgetEarlierRun() {
    const earlier = [...clients.values(), ...releasing].filter((s) => s.earlierRun);
    for (const s of earlier) {
      // Also those a release is busy with: it leaves alone what is not held any more.
      for (const id of [...s.owned, ...s.adopted.keys(), ...s.closing, ...s.returning.keys()]) unhold(s, id);
      if (clients.get(s.id) !== s) continue;
      clients.delete(s.id);
      s.released = true;
      if (s.started) recordEnd(s.id, BROWSER_RESTARTED);
    }
    return earlier.length > 0;
  }

  /** { data, sameRun }: what is stored, and whether this browser run and extension load stored it. */
  async function readStored() {
    const store = sessionStore();
    const [kept, inRun] = await Promise.all([
      api().storage.local.get(STORAGE_KEY),
      store?.get([RUN_KEY, MADE_KEY, ...OLD_KEYS]),
    ]);
    for (const [id, visited] of inRun?.[MADE_KEY] || []) if (!made.has(id)) made.set(id, visited || null);
    let data = kept?.[STORAGE_KEY];
    if (data && data.v !== FORMAT) {
      console.warn(`[AutoDOM] Stored sessions of another format (${data.v}) are not restored`);
      data = {};
    }
    const sameRun = !!data?.run && data.run === inRun?.[RUN_KEY];
    run = sameRun ? data.run : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
    if (!sameRun) await store?.set({ [RUN_KEY]: run });
    if (data) return { data, sameRun };
    const [sessions, over] = OLD_KEYS.map((key) => inRun?.[key]);
    if (!sessions) return { data: {}, sameRun };
    await store.remove?.(OLD_KEYS);
    return { data: { sessions, ended: (over || []).map(([id, reason]) => ({ id, reason })) }, sameRun: true };
  }

  async function hydrate() {
    const { data, sameRun } = await readStored();
    const list = (x) => (Array.isArray(x) ? x : []).filter((r) => typeof r?.id === "string");
    for (const { id, reason, at, incognito } of list(data.ended)) ended.set(id, { reason, at, incognito });
    for (const id of Array.isArray(data.readers) ? data.readers : []) blindReaders.add(id);
    leftWindows = data.leftWindows === true || list(data.incognito).length > 0;
    for (const { id } of list(data.incognito)) {
      // Only an id of ours can be told that it is over; any other client may come back.
      if (id.startsWith("ses_")) {
        recordEnd(id, LOST);
        ended.get(id).incognito = true;
      } else lostSessions.add(id);
      privateSessions.add(id);
    }
    const records = [
      ...Object.entries(data.sessions || {}).map(([id, raw]) => ({ id, raw })),
      ...list(data.releasing).map((raw) => ({ id: raw.id, raw, leaving: true })),
    ];
    sweptAt = data.sweptAt ?? null;
    if (linked !== true) unlinkedAt = (sameRun && data.unlinkedAt) || Date.now();
    if (!records.length) return;
    if (!sameRun) await within(STARTUP_WAIT_MS, browserStart);
    // Every claim first, in one go: while the tabs are checked below, a stored
    // tab must already count as taken.
    const restored = records.map((r) => {
      try {
        return fromStored(r, !sameRun);
      } catch (err) {
        return dropDamaged(r, err);
      }
    });
    if (browserStarted) forgetEarlierRun();
    for (const [i, s] of restored.entries()) if (s) await checkTabs(s).catch((err) => dropDamaged(records[i], err));
    if (browserStarted) forgetEarlierRun();
  }

  // One record that cannot be read costs that session, not the others.
  function dropDamaged({ id, raw, leaving }, err) {
    console.warn("[AutoDOM] A stored session could not be read:", err?.message || err);
    for (const [tabId, s] of [...holders]) if (s.id === id && s.released === !!leaving) unhold(s, tabId);
    for (const s of releasing) if (leaving && s.id === id) releasing.delete(s);
    if (leaving) return null;
    clients.delete(id);
    // Any other client may come back: an ended record would lock it out.
    if (raw ? raw.started === true : id.startsWith("ses_")) recordEnd(id, NOT_RESTORED);
    return null;
  }

  // The browser gave some tabs a new id before what is stored was read.
  const replaced = new Map(); // old id -> new id
  const idNow = (tabId) => replaced.get(tabId) ?? tabId;

  function fromStored({ id, raw, leaving }, earlierRun) {
    // A call may have made the record already.
    const early = leaving ? null : clients.get(id);
    const s = early || newState(id);
    Object.assign(s, {
      started: raw.started === true,
      task: raw.task || null,
      site: raw.site || null,
      title: raw.title || null,
      // One without a mode had no tab yet, or is from a build before there were modes,
      // which noted only that a session had an incognito tab.
      mode: raw.isPrivate === true ? "incognito" : "normal",
      reason: raw.isPrivate === true ? PINNED_REASON : null,
      groupId: raw.groupId ?? null,
      grouped: new Map((raw.grouped || []).map(([tabId, groupId]) => [idNow(tabId), groupId])),
      pin: idNow(raw.pin),
      earlierRun,
    });
    if (raw.isPrivate === true) privateSessions.add(id);
    if (Number.isFinite(raw.idleMs)) {
      if (s.started) s.idleMs = raw.idleMs;
      else if (!clientIdleMs.has(id)) clientIdleMs.set(id, raw.idleMs);
    }
    if (!early && raw.lastActivity) s.lastActivity = Math.min(raw.lastActivity, Date.now());
    s.serverGone = raw.serverGone === true;
    if (s.serverGone || (linked !== true && !standalone.has(id))) s.disconnectedAt = raw.disconnectedAt ?? Date.now();
    const take = (tabId, site = null, page = null, how) => {
      if (!hold(s, idNow(tabId), how)) return;
      s.sites.set(idNow(tabId), site);
      s.pages.set(idNow(tabId), page);
    };
    const hands = (tabId, { users, mark, window } = {}) => {
      if (window != null) s.windows.set(idNow(tabId), window);
      if (users === true) s.users.add(idNow(tabId));
      if (mark) s.marks.set(idNow(tabId), mark);
    };
    for (const t of raw.owned || []) {
      typeof t === "number" ? take(t) : take(t.id, t.site, t.page);
      hands(t.id, t);
    }
    for (const [tabId, origin, site, page, theirs] of raw.adopted || []) {
      take(tabId, site, page, { origin });
      hands(tabId, theirs);
    }
    if (leaving) {
      s.released = true;
      s.releasedFor = raw.reason;
      releasing.add(s);
    } else {
      clients.set(id, s);
    }
    return s;
  }

  // Let go of stored tabs that are not there any more, or no longer look like the
  // stored ones. After a reload a session that had only such tabs is over: maybe it
  // was a browser start that nobody told of.
  async function checkTabs(s) {
    const ids = [...s.owned, ...s.adopted.keys()];
    for (const id of ids) {
      const tab = await getTab(id);
      const site = tab && siteOf(tab);
      if (tab && (!s.earlierRun || looksTheSame(s, tab, site))) {
        const was = s.sites.get(id);
        // No event of what happened while the extension was reloaded: the page counts too.
        const other = s.earlierRun && s.pages.get(id) != null && s.pages.get(id) !== pageMark(tab);
        expectedPages.set(id, was && (was !== site || other) ? was : tab.url);
        s.sites.set(id, site);
        s.pages.set(id, pageMark(tab));
        continue;
      }
      unhold(s, id);
    }
    if (!(await groupIsAlive(s.groupId))) s.groupId = null;
    if (s.released || clients.get(s.id) !== s) return;
    if (s.earlierRun && ids.length && !s.owned.size && !s.adopted.size) {
      clients.delete(s.id);
      s.released = true;
      if (s.started) recordEnd(s.id, NOT_RESTORED);
      return;
    }
    if (s.pin !== undefined) pins.set(s.id, ownsTab(s.id, s.pin) ? s.pin : null);
    forgetIfEmpty(s);
  }

  function looksTheSame(s, tab, site) {
    if (site === null && !s.grouped.has(tab.id)) return false;
    const sameSite = site !== null && s.sites.get(tab.id) === site;
    // Taken out of our group: the guard gives it to the user, and no release closes it.
    if (s.grouped.has(tab.id)) return sameSite || tab.groupId === s.grouped.get(tab.id);
    // The site alone would also fit a tab of the user's with an id used again.
    return sameSite && s.pages.get(tab.id) === pageMark(tab);
  }

  const expectedPages = new Map(); // tabId -> address, of the restored tabs

  /**
   * The page a session expects on a restored tab: the one it is on, or, when it shows
   * another site than when the last worker ran, the site it was on.
   */
  function restoredPage(tabId) {
    return holders.has(tabId) ? (expectedPages.get(tabId) ?? null) : null;
  }

  // Await this (every async function here does) before trusting an answer
  // about who holds a tab: until then stored claims are not known.
  function ready() {
    if (!readyPromise) {
      readyPromise = hydrate()
        .catch(() => {})
        .then(() => {
          hydrated = true;
          lookForLeft().then(lookAtFront).catch(() => {});
          for (const tabId of expectedPages.keys()) if (holders.has(tabId)) onRestored(tabId, restoredPage(tabId));
          // A worker that stopped before it had handed these over.
          for (const [tabId, s] of holders) if (s.users.has(tabId)) void giveToUser(tabId).catch(() => {});
          for (const s of releasing) finishRelease(s).catch(() => {});
          return persist();
        });
    }
    return readyPromise;
  }

  // ── state helpers ───────────────────────────────────────────

  function newState(id) {
    return {
      id,
      started: false, // begun with startSession()
      released: false,
      task: null,
      site: null, // host of the first page, for the title when there is no task
      title: null,
      groupId: null, // of its tabs in normal windows
      privateGroupId: null, // and in incognito ones: no group spans both
      owned: new Set(),
      users: new Set(), // of those nobody lent: the user's by now, on the way to them
      marks: new Map(), // tabId -> "takeover" (the user's hands are on it) or "opened" (they opened something for the session)
      adopted: new Map(), // tabId -> origin; null while it is being adopted
      closing: new Set(), // owned until release() began on them, for the store only
      returning: new Map(), // the same for adopted ones on their way back
      grouped: new Map(), // tabId -> the group it was put in
      windows: new Map(), // tabId -> the window made for it, see movedOut()
      sites: new Map(), // tabId -> siteOf() it
      pages: new Map(), // tabId -> pageMark() of it
      mode: null, // "normal" or "incognito" once decided, see chooseMode()
      reason: null, // for incognito: why
      front: null, // was an incognito window used last when the session started? A promise
      frontPrivate: null, // its answer
      idleMs: null, // a session's own limit
      lastActivity: Date.now(),
      savedActivity: Date.now(),
      disconnectedAt: null, // released DISCONNECT_MS later
      serverGone: false, // its process is: a link does not bring it back, a call does
      earlierRun: false, // stored before a reload, or before a browser start
      releasedFor: null, // the reason, once released
      inflight: 0,
      onLastCall: null, // set by the release that waits for inflight to be 0
      pending: new Set(), // tabs being opened or adopted; release() waits
      grouping: Promise.resolve(),
    };
  }

  /** The live record, made on first use. Null for a session that has ended. */
  function stateFor(clientId) {
    let s = clients.get(clientId);
    if (!s && !ended.has(clientId)) {
      s = Object.assign(newState(clientId), modes.get(clientId));
      clients.set(clientId, s);
    }
    return s || null;
  }

  // Called with the tabId when a tab becomes AutoDOM's to work in: opened, adopted or claimed.
  const takenHooks = new Set();
  const onTabTaken = (fn) => void takenHooks.add(fn);

  // False when the tab has a holder already: it never changes hands here.
  function hold(s, tabId, { origin } = {}) {
    if (holders.has(tabId)) return false;
    holders.set(tabId, s);
    if (origin === undefined) s.owned.add(tabId);
    else s.adopted.set(tabId, origin);
    if (hydrated) onHeld(tabId);
    for (const fn of hydrated ? takenHooks : []) fn(tabId);
    return true;
  }

  function unhold(s, tabId) {
    s.owned.delete(tabId);
    s.adopted.delete(tabId);
    s.closing.delete(tabId);
    s.returning.delete(tabId);
    s.users.delete(tabId);
    s.marks.delete(tabId);
    s.grouped.delete(tabId);
    s.windows.delete(tabId);
    s.sites.delete(tabId);
    s.pages.delete(tabId);
    expectedPages.delete(tabId);
    if (holders.get(tabId) === s) holders.delete(tabId);
  }

  function forgetIfEmpty(s) {
    if (s.started || s.inflight || s.pending.size || s.owned.size || s.adopted.size) return;
    if (clients.get(s.id) === s) clients.delete(s.id);
  }

  // Run work that release() must not overtake.
  function track(s, work) {
    s.lastActivity = Date.now();
    const p = work().finally(() => {
      s.pending.delete(p);
      forgetIfEmpty(s);
    });
    s.pending.add(p);
    return p;
  }

  // The session is in use: it is not idle, and somebody still wants it.
  function used(s) {
    s.lastActivity = Date.now();
    const revived = s.disconnectedAt !== null && linked !== false;
    if (revived) {
      s.disconnectedAt = null;
      s.serverGone = false;
    }
    const lag = Math.min(SAVE_ACTIVITY_MS, (idleLimit(s) || Infinity) / 4);
    if (revived || s.lastActivity - s.savedActivity > lag) persist();
  }

  // Which page the tab is on, for the restore. True when that is news.
  function noteSite(s, tab) {
    if (holders.get(tab.id) !== s) return false;
    seen(tab);
    if (tab.incognito) markPrivate(s.id);
    const [site, page] = [siteOf(tab), pageMark(tab)];
    const isNews = s.sites.get(tab.id) !== site || s.pages.get(tab.id) !== page;
    s.sites.set(tab.id, site);
    s.pages.set(tab.id, page);
    return isNews;
  }

  // Resolves when p does, after ms at the latest.
  async function within(ms, p) {
    let timer;
    const limit = new Promise((resolve) => {
      timer = setTimeout(resolve, ms);
    });
    try {
      await Promise.race([p, limit]);
    } finally {
      clearTimeout(timer);
    }
  }

  function settled(s) {
    return Promise.allSettled([...s.pending]);
  }

  function codedError(code, text) {
    return Object.assign(new Error(`${code}: ${text}`), { code });
  }

  // Never says which session: whoever knows an id can act as that session.
  function tabInUse(what) {
    return codedError("TAB_IN_USE", `${what} is in use by another AutoDOM session.`);
  }

  /**
   * Why a session may not use a tab, as the error its agent gets; null for a
   * tab of its own. No await: ask right before using the tab. `what`: how to
   * call another session's tab when the agent did not give its id.
   */
  function refuseTab(sessionId, tabId, what = `tab ${tabId}`) {
    if (ownsTab(sessionId, tabId)) return null;
    if (ended.has(sessionId)) return sessionOver(sessionId);
    if (holders.has(tabId) && !holders.get(tabId).users.has(tabId)) return tabInUse(what);
    return codedError(
      "TAB_IN_USE",
      `tab ${tabId} is the user's. If the user asked for it, take it with pin_tab {tabId:${tabId}} first.`,
    );
  }

  /**
   * The same for a window and the tabs in it. `whole`: the call closes or
   * raises the window, so nobody else may have a tab there.
   */
  function refuseWindow(sessionId, { id, tabs = [] }, whole) {
    const others = tabs.filter((t) => !ownsTab(sessionId, t.id));
    if (!others.length || (!whole && others.length < tabs.length)) return null;
    if (ended.has(sessionId)) return sessionOver(sessionId);
    if (others.some((t) => holders.has(t.id))) {
      return codedError("TAB_IN_USE", `window ${id} is in use by another AutoDOM session.`);
    }
    return codedError(
      "TAB_IN_USE",
      `window ${id} is the user's. For a tab of your own use switch_tab {tabId}; ` +
        "one the user asked for, take with pin_tab {tabId} first.",
    );
  }

  // The server has the same text for what is not an id at all (server/sessions.js).
  function sessionUnknown(reason) {
    return codedError(
      "SESSION_UNKNOWN",
      `there is no such session in this browser (${reason}). Nothing was done. ` +
        'Start a new one with task:"<2-4 words naming the work>".',
    );
  }

  function sessionOver(sessionId) {
    return sessionUnknown(ended.get(sessionId)?.reason || "it has ended");
  }

  function take(sessionId, tabId, kind) {
    if (holders.has(tabId)) return ownsTab(sessionId, tabId);
    const s = stateFor(sessionId);
    return !!s && hold(s, tabId, kind === "adopted" ? { origin: null } : {});
  }

  /**
   * Take a tab for a session, on the spot. False when another session holds
   * it, or this one is handing it back or has ended.
   */
  function claim(sessionId, tabId, kind) {
    const mine = take(sessionId, tabId, kind);
    if (mine) persist();
    return mine;
  }

  // ── sessions ────────────────────────────────────────────────

  /**
   * Begin a session. An id that has ended stays ended. idleMs: unused for this
   * long, it is released; 0: never. It keeps this limit, also over a restart.
   */
  async function startSession(sessionId, { task, idleMs: limit } = {}) {
    if (!hydrated) await ready();
    const s = stateFor(sessionId);
    if (!s || s.started) return;
    s.idleMs = Number.isFinite(limit) && limit >= 0 ? limit : idleLimit(s);
    s.started = true;
    s.task = oneLine(task);
    s.lastActivity = Date.now();
    s.front = frontIsPrivate();
    s.frontPrivate = await s.front;
    await persist();
  }

  // ── incognito ───────────────────────────────────────────────

  // Notes an incognito tab and what may not be written down of it. True for such a tab.
  function seen(tab) {
    if (tab?.id != null) {
      knownTabs.delete(tab.id); // to the end
      knownTabs.add(tab.id);
      if (knownTabs.size > KNOWN_TABS_MAX) knownTabs.delete(knownTabs.values().next().value);
    }
    if (!tab?.incognito) return false;
    if (tab.id != null) privateTabs.add(tab.id);
    for (const text of textsOf(tab)) noteText(privateTexts, text);
    return true;
  }

  function textsOf({ url, pendingUrl, title }) {
    // The browser's own pages have the same title and address everywhere.
    const pages = [url, pendingUrl].filter((page) => /^(https?|file|ftp):/.test(page || ""));
    return pages.length ? [...pages.flatMap((page) => [page, page.split("#")[0]]), title] : [];
  }

  function noteText(texts, text) {
    if (typeof text !== "string" || text.length < PRIVATE_TEXT_MIN) return;
    texts.delete(text); // to the end
    texts.add(text);
    if (texts.size > PRIVATE_TEXTS_MAX) texts.delete(texts.values().next().value);
  }

  const isPrivateTab = (tabId) => tabId != null && privateTabs.has(tabId);
  const isPrivateSession = (clientId) => privateSessions.has(clientId);

  const isNormalTab = (tabId) => knownTabs.has(tabId) && !privateTabs.has(tabId);

  // Known to work in normal windows: decided, or it will be, as the user was in one when it started.
  const isNormalSession = (clientId) => !isPrivateSession(clientId) && (modeOf(clientId) ?? (clients.get(clientId)?.frontPrivate === false ? "normal" : null)) === "normal";

  /** Does anybody work in an incognito tab now? */
  const worksPrivately = () => [...holders.keys()].some((id) => privateTabs.has(id));

  function markPrivate(clientId) {
    if (privateSessions.has(clientId)) return;
    privateSessions.add(clientId);
    persist();
  }

  function says(texts, data) {
    const text = typeof data === "string" ? data : JSON.stringify(data) || "";
    // As it is, and as it looks inside of JSON.
    return [...texts].some((part) => text.includes(part) || text.includes(JSON.stringify(part).slice(1, -1)));
  }

  /**
   * May this be written to extension storage, session storage included? Everything that is
   * about a tab or a session asks here first. Yes only where it is known to be normal: the tab
   * if one is named, else the session. No for a session that worked in incognito, and for
   * `data` with the address or title of an incognito tab that the session was shown.
   * clientId "user": by the user's own hand. Without tab and session `data` is looked at for
   * every incognito tab there is.
   */
  function mayStore({ tabId = null, clientId = null, data } = {}) {
    if (isPrivateSession(clientId)) return false;
    if (tabId !== null ? !isNormalTab(tabId) : !isKnownClient(clientId)) return false;
    if (data !== undefined && blindReaders.has(clientId)) return false;
    const texts = clientId === null ? privateTexts : readers.get(clientId);
    if (data === undefined || !texts?.size) return true;
    return !says(texts, data);
  }

  function isKnownClient(clientId) {
    if (clientId === null) return tabsKnown;
    if (clientId === USER || isNormalSession(clientId)) return true;
    // A client without a session id that has opened nothing yet would work where the user is. And it
    // may be anybody's who works in incognito.
    return !clientId.startsWith("ses_") && modeOf(clientId) === null && frontKind === "normal" && ![...clients.keys()].some(isPrivateSession);
  }

  let readersNoted = null; // resolves once it is stored who was shown some

  /** The client is about to be shown these tabs. True when an incognito one is among them. */
  function shows(clientId, tabs) {
    const some = tabs.filter(seen);
    if (some.length && clientId) {
      const texts = readers.get(clientId) || new Set();
      readers.set(clientId, texts);
      for (const text of some.flatMap(textsOf)) noteText(texts, text);
      readersNoted = persist();
    }
    return some.length > 0;
  }

  // Asked at every use: the user can change it at any time.
  async function privateAllowed() {
    try {
      return (await api().extension.isAllowedIncognitoAccess()) === true;
    } catch (_) {
      return false;
    }
  }

  const howToAllow = () => globalThis.AutoDOMBrowser?.incognitoSetting ?? "";

  async function needAccess() {
    if (await privateAllowed()) return;
    throw codedError("INCOGNITO_OFF", `AutoDOM may not work in incognito windows. No tab was opened. Ask the user to allow it: ${howToAllow()} AutoDOM then restarts.`);
  }

  async function frontIsPrivate() {
    return (await lastWindow())?.incognito === true;
  }

  // For what cannot wait for the browser's answer.
  async function lookAtFront() {
    const kind = (await frontIsPrivate()) ? "incognito" : "normal";
    const isNews = kind !== frontKind;
    frontKind = kind;
    if (isNews && kind === "normal") for (const fn of knownHooks) fn();
  }

  // Called when more may be known to be normal than before.
  const knownHooks = new Set();
  const onKnown = (fn) => void knownHooks.add(fn);

  /**
   * In which kind of window does the client open its tabs? Decided once: by `incognito`, else by
   * the window that was used last as the session started. After that it changes only with the
   * other value and a reason. Resolves to { incognito, changed, reason }. Throws before anything
   * is opened: INCOGNITO_OFF, INCOGNITO_REASON, INCOGNITO_LOST.
   */
  // keep: false: with isolation off a client has no tabs that would keep its record.
  async function chooseMode(clientId, { incognito, reason, keep = true } = {}) {
    if (!hydrated) await ready();
    const s = clientId.startsWith("chat:") ? workOf(clientId) : stateFor(clientId);
    if (!s) throw sessionOver(clientId);
    const asked = typeof incognito === "boolean";
    tellLost(clientId, asked);
    const why = typeof reason === "string" ? [...reason.replace(/\s+/g, " ").trim()].slice(0, REASON_MAX).join("") : "";
    const was = s.mode;
    const next = asked ? (incognito ? "incognito" : "normal") : (was ?? ((await (s.front ?? frontIsPrivate())) ? "incognito" : "normal"));
    const changed = was !== null && was !== next;
    if (asked && !why && (changed || (was === null && incognito))) {
      throw codedError(
        "INCOGNITO_REASON",
        `${changed ? `This session works in ${was === "normal" ? "a normal" : "an incognito"} window. To change that, pass` : "incognito:true needs"} incognitoReason: "user asked", or why the task needs it. No tab was opened.`,
      );
    }
    if (next === "incognito") await needAccess();
    // Another call, or a tab the session took over, was quicker.
    if (s.mode !== was) return chooseMode(clientId, { incognito, reason, keep });
    if (was !== next) setMode(s, next, next === "incognito" ? (asked ? why : allPrivate() ? ALL_REASON : FRONT_REASON) : why || null);
    if (!s.isWork) {
      if (!keep && next === "normal") forgetIfEmpty(s);
      persist();
    }
    return { incognito: next === "incognito", changed, reason: s.reason };
  }

  /**
   * A client without a session id that worked in incognito before this worker is told once, with
   * whatever it calls: its next call would go to another tab. asked: it says which kind it wants.
   */
  function tellLost(clientId, asked = false) {
    if (!lostSessions.delete(clientId) || asked) return;
    throw codedError("INCOGNITO_LOST", `Your tabs are gone: ${LOST}. Nothing was done. Open a page with incognito:true and a reason, or with incognito:false.`);
  }

  /** Work of AutoDOM's own begins, such as an answer of the chat. unattended: never where the user is. */
  function beginWork(clientId, { unattended = false } = {}) {
    if (modeOf(clientId) !== null) return;
    if (clientId.startsWith("chat:")) Object.assign(workOf(clientId), unattended ? { mode: "normal" } : { front: frontIsPrivate() });
    else if (unattended) keepMode(clientId, "normal", null);
  }

  /** It is over: what the client does next is other work. */
  function endWork(clientId) {
    works.delete(clientId);
    modes.delete(clientId);
    const s = clients.get(clientId);
    if (s?.started) return;
    // Without an incognito tab nothing ties it to those.
    if (![...managedTabIds(clientId)].some(isPrivateTab)) privateSessions.delete(clientId);
    if (!s) return void persist();
    Object.assign(s, { mode: null, reason: null, front: null, frontPrivate: null });
    forgetIfEmpty(s);
    persist();
  }

  function workOf(clientId) {
    const work = works.get(clientId) || { id: clientId, isWork: true, mode: null, reason: null, front: null };
    works.set(clientId, work);
    if (works.size > MODES_MAX) works.delete(works.keys().next().value);
    return work;
  }

  function keepMode(clientId, mode, reason) {
    modes.delete(clientId); // to the end
    modes.set(clientId, { mode, reason });
    if (modes.size > MODES_MAX) modes.delete(modes.keys().next().value);
    const s = clients.get(clientId);
    if (s && s.mode === null) Object.assign(s, { mode, reason });
  }

  function setMode(s, mode, reason) {
    Object.assign(s, { mode, reason });
    if (s.isWork) return;
    if (mode === "normal") for (const fn of knownHooks) fn();
    // The record of such a client goes with its last tab. Its next tab must not open elsewhere for that.
    if (!s.started) keepMode(s.id, mode, reason);
    if (mode === "incognito") markPrivate(s.id);
  }

  /** With isolation off nothing is adopted: the client works in this tab from now on. */
  function follows(clientId, tab) {
    seen(tab);
    const s = clientId ? stateFor(clientId) : null;
    if (s) setMode(s, tab.incognito ? "incognito" : "normal", tab.incognito ? PINNED_REASON : null);
    if (s) forgetIfEmpty(s);
  }

  const modeOf = (clientId) => clients.get(clientId)?.mode ?? works.get(clientId)?.mode ?? modes.get(clientId)?.mode ?? null;
  const reasonOf = (clientId) => clients.get(clientId)?.reason ?? works.get(clientId)?.reason ?? modes.get(clientId)?.reason ?? (allPrivate() ? ALL_REASON : null);

  /** Firefox, "Never remember history": there are no other windows, and a new one is private too. */
  const allPrivate = () => api().extension?.inIncognitoContext === true;

  /** Before a session is told that it is over: is it because access was withdrawn? */
  async function explainEnd(sessionId) {
    const end = ended.get(sessionId);
    if (end?.incognito) end.reason = (await privateAllowed()) ? LOST : `it worked in an incognito window, and the user has turned off AutoDOM's access to those; its tabs there were left open. INCOGNITO_OFF: to allow it again: ${howToAllow()}`;
  }

  function sessionState(sessionId) {
    if (clients.has(sessionId)) return { status: "live" };
    if (ended.has(sessionId)) return { status: "ended", reason: ended.get(sessionId).reason };
    return { status: "unknown", reason: "it never started here, or ended long ago" };
  }

  /** Live and begun with startSession(), unlike any other client id. */
  function isSession(sessionId) {
    return clients.get(sessionId)?.started === true;
  }

  /** Throws SESSION_UNKNOWN for a session that is not live. */
  function assertLive(sessionId) {
    const { status, reason } = sessionState(sessionId);
    if (status !== "live") throw sessionUnknown(reason);
  }

  function recordEnd(sessionId, reason) {
    ended.delete(sessionId);
    ended.set(sessionId, { reason, at: Date.now() });
    if (ended.size > ENDED_MAX) ended.delete(ended.keys().next().value);
  }

  /** End a session with a reason of the caller's; see endReason(). */
  async function endSession(sessionId, reason) {
    if (!hydrated) await ready();
    // Any other client id may come back: an ended record would lock it out.
    if (clients.get(sessionId)?.started) await release(sessionId, reason);
  }

  function idleLimit(s) {
    return s.idleMs ?? clientIdleMs.get(s.id) ?? idleMs;
  }

  /**
   * The server process behind these clients is gone. Another one may take a
   * session over: until DISCONNECT_MS have passed, a call for it brings it back.
   */
  async function serverGone(sessionIds) {
    if (!hydrated) await ready();
    for (const id of sessionIds) {
      const s = clients.get(id);
      if (!s || s.serverGone) continue;
      s.serverGone = true;
      s.disconnectedAt ??= Date.now();
    }
    await persist();
  }

  /** They have a server after all; see SESSIONS_SERVED. */
  async function serverBack(sessionIds) {
    if (!hydrated) await ready();
    for (const id of sessionIds) {
      const s = clients.get(id);
      if (!s?.serverGone) continue;
      s.serverGone = false;
      s.disconnectedAt = linked === false ? unlinkedAt : null;
    }
    await persist();
  }

  /** The link to the server came up or was lost. */
  function linkChanged(up) {
    if (linked === up) return;
    linked = up;
    unlinkedAt = up ? null : (unlinkedAt ?? Date.now());
    for (const s of clients.values()) {
      if (s.serverGone || standalone.has(s.id)) continue;
      s.disconnectedAt = up ? null : (s.disconnectedAt ?? unlinkedAt);
    }
    persist();
  }

  /** Without a link for longer than sessions are kept for? */
  function isLinkGivenUp(now = Date.now()) {
    return linked !== true && unlinkedAt !== null && now - unlinkedAt >= DISCONNECT_MS;
  }

  /** The clients that need a server, for the server to know that they are here, and the sessions that are over. */
  async function announced() {
    await ready();
    const lost = [...ended.keys()].filter((id) => ended.get(id).incognito);
    await Promise.all(lost.map(explainEnd));
    return { ...(lost.length && { why: Object.fromEntries(lost.map((id) => [id, ended.get(id).reason])) }), ids: [...clients.keys()].filter((id) => !standalone.has(id)), over: [...ended.keys()] };
  }

  // What an agent is told, from the reason release() was given.
  function endReason(s, reason) {
    if (!reason || reason === "finish_session") return "finished";
    if (reason === "idle") {
      const seconds = Math.max(1, Math.round(idleLimit(s) / 1000));
      const [n, unit] = seconds < 60 ? [seconds, "second"] : [Math.round(seconds / 60), "minute"];
      return `idle for ${n} ${unit}${n === 1 ? "" : "s"}`;
    }
    return TIMED_RELEASES.has(reason) ? "disconnected" : reason;
  }

  /**
   * Count a running call, from a client's first one on. Give what this returns
   * to endCall(): by then the client may have been released and come back.
   */
  function beginCall(clientId) {
    const s = clientId ? stateFor(clientId) : null;
    if (!s) return null;
    s.inflight += 1;
    used(s);
    return s;
  }

  function endCall(clientId, call) {
    const s = call === undefined ? recordWithCall(clientId) : call;
    if (!s?.inflight) return;
    s.inflight -= 1;
    s.lastActivity = Date.now();
    if (s.inflight) return;
    s.onLastCall?.();
    forgetIfEmpty(s);
  }

  function recordWithCall(clientId) {
    for (const s of releasing) if (s.id === clientId && s.inflight) return s;
    return clients.get(clientId);
  }

  function touch(clientId) {
    const s = clientId && clients.get(clientId);
    if (s) used(s);
  }

  function ownsTab(clientId, tabId) {
    const s = clients.get(clientId);
    return !!s && holds(s, tabId) && !s.users.has(tabId);
  }

  // Also a tab that is the user's already and on its way to them.
  const holds = (s, tabId) => s.owned.has(tabId) || s.adopted.has(tabId);

  function isOwnedByAnyClient(tabId) {
    const s = holders.get(tabId);
    return !!s && !s.released && s.owned.has(tabId) && !s.users.has(tabId);
  }

  // Nobody lent it: a client opened it, or a page of a client's did (asIs).
  const cameWith = (s, tabId) => s.owned.has(tabId) || s.closing.has(tabId) || (s.adopted.get(tabId) ?? s.returning.get(tabId))?.asIs === true;

  /** That, and the tab is still the client's, also while that is being released. A page the user opens there makes it theirs. */
  function isCreated(tabId) {
    const s = holders.get(tabId);
    return !!s && cameWith(s, tabId) && !s.users.has(tabId);
  }

  function clientOwning(tabId) {
    return holders.get(tabId)?.id ?? null;
  }

  /** The group a tab was put in, null when it never was in one. */
  function expectedGroupId(sessionId, tabId) {
    return clients.get(sessionId)?.grouped.get(tabId) ?? null;
  }

  function managedTabIds(clientId) {
    const s = clients.get(clientId);
    return s ? new Set([...s.owned, ...s.adopted.keys()].filter((id) => !s.users.has(id))) : new Set();
  }

  /** The group of the client's tabs in the kind of window this tab is in. */
  function groupFor(clientId, tabId) {
    const s = clients.get(clientId);
    return s ? s[groupKey(tabId)] : null;
  }

  function list(clientId) {
    const s = clients.get(clientId);
    return {
      groupId: (s?.mode === "incognito" ? s.privateGroupId : s?.groupId) ?? null,
      owned: s ? [...s.owned].filter((id) => !s.users.has(id)) : [],
      adopted: s ? [...s.adopted.keys()] : [],
    };
  }

  function snapshot() {
    const out = [];
    for (const [clientId, s] of clients) {
      out.push({
        clientId,
        groupId: s.groupId,
        owned: [...s.owned].filter((id) => !s.users.has(id)),
        adopted: [...s.adopted.keys()],
        idleForMs: Date.now() - s.lastActivity,
      });
    }
    return out;
  }

  // ── grouping ────────────────────────────────────────────────

  async function groupIsAlive(groupId) {
    if (groupId == null) return false;
    try {
      await api().tabGroups.get(groupId);
      return true;
    } catch (_) {
      return false;
    }
  }

  function oneLine(text) {
    if (typeof text !== "string") return null;
    const chars = [...text.replace(/\s+/g, " ").trim()];
    return chars.slice(0, TITLE_MAX).join("").trim() || null;
  }

  // The only place a group title comes from. Two sessions may have the same
  // task; the user still has to tell their groups apart.
  function pickTitle(s) {
    if (!s.started) return GROUP_TITLE;
    const base = s.task || `${s.site || GROUP_TITLE} · ${s.id.slice(-4)}`;
    const taken = new Set();
    for (const other of clients.values()) if (other !== s) taken.add(other.title);
    let title = base;
    for (let n = 2; taken.has(title); n++) title = `${base} (${n})`;
    return title;
  }

  // A session without a task is named by its first page.
  function nameBySite(s, url) {
    if (!s.started || s.task || s.site) return;
    try {
      const { protocol, hostname } = new URL(url);
      if (protocol === "http:" || protocol === "https:") s.site = oneLine(hostname);
    } catch (_) {}
    if (!s.site) return;
    s.title = null; // groupNow() picks it, unless the group is already there
    const groups = [s.groupId, s.privateGroupId].filter((id) => id != null);
    if (!groups.length) return;
    s.title = pickTitle(s);
    for (const id of groups) api().tabGroups.update(id, { title: s.title }).catch(() => {});
  }

  // Put a tab into this session's group, creating the group on first use.
  // Grouping is best-effort: a pinned tab can't be grouped and a popup's tab
  // must not be, but the tab stays tracked so release() still cleans it up.
  // One at a time per session, or two first tabs would each make a group.
  function groupTab(s, tabId) {
    if (!supported()) return Promise.resolve();
    s.grouping = s.grouping.then(() => groupNow(s, tabId));
    return s.grouping;
  }

  async function isPopup(windowId) {
    try {
      return ((await api().windows.get(windowId)).type ?? "normal") !== "normal";
    } catch (_) {
      return false;
    }
  }

  // A new group for the tab, in the tab's own window: the default is the window used last,
  // and the tab would move there.
  async function newGroup(tabId, look, others = []) {
    const { windowId } = await api().tabs.get(tabId);
    const groupId = await api().tabs.group({ tabIds: [...others, tabId], createProperties: { windowId } });
    await api().tabGroups.update(groupId, look).catch(() => {}); // it is there all the same
    return groupId;
  }

  const groupKey = (tabId) => (isPrivateTab(tabId) ? "privateGroupId" : "groupId");

  // The window of the session's group of that kind. Null: it has none, or one in a popup window,
  // which would take the next tab there.
  async function groupWindow(s, key) {
    if (s[key] == null) return null;
    try {
      const { windowId } = await api().tabGroups.get(s[key]);
      return (await isPopup(windowId)) ? null : windowId;
    } catch (_) {
      return null;
    }
  }

  // A new group for the tab, and for `others` that are in the session's group so far.
  async function regroup(s, key, tabId, others = []) {
    s.title = s.title || pickTitle(s);
    s[key] = await newGroup(tabId, { title: s.title, color: GROUP_COLOR, collapsed: false }, others);
    for (const id of others) if (holds(s, id)) s.grouped.set(id, s[key]);
  }

  async function groupNow(s, tabId) {
    // That would move a popup's tab to a normal window, and close its own.
    const tab = await getTab(tabId);
    if (await isPopup(tab?.windowId)) return;
    seen(tab);
    const key = groupKey(tabId);
    try {
      if ((await groupWindow(s, key)) == null) s[key] = null;
      if (s[key] == null) await regroup(s, key, tabId);
      else {
        try {
          await api().tabs.group({ groupId: s[key], tabIds: [tabId] });
        } catch (err) {
          // Firefox lets no tab join a group in a private window while a normal one is in front.
          // A new group it does make.
          if (key !== "privateGroupId") throw err;
          await regroup(s, key, tabId, [...s.grouped].filter(([, groupId]) => groupId === s[key]).map(([id]) => id));
        }
      }
      if (holds(s, tabId)) s.grouped.set(tabId, s[key]);
    } catch (_) {}
  }

  let frontWindow = null; // the last one the user was in, as far as it was told

  // The window the user was in last. Chromium names one that AutoDOM has just made in the
  // background instead. Null: not known, or (Firefox) one that AutoDOM may not see.
  async function lastWindow(filter) {
    const { windows } = api();
    try {
      const last = await windows.getLastFocused(filter);
      // It may be one that AutoDOM left behind: the user is known to be there only while it has the focus.
      if (leftWindows && last?.incognito && last.focused !== true) return null;
      if (!last || (last.focused !== false && !userIsAway(last.id))) return last ?? null;
      const inFocus = (await windows.getAll(filter)).find((win) => win.focused && !userIsAway(win.id));
      if (inFocus || !userIsAway(last.id)) return inFocus ?? last;
      return frontWindow === null ? null : await getWindow(frontWindow);
    } catch (_) {
      return null;
    }
  }

  const isNormal = (win) => !!win && (win.type ?? "normal") === "normal";

  /**
   * The normal (no popup) window of that kind used last. null: only ones of the other kind are
   * open. undefined: not known, and there is none of the other kind, so the browser may pick it.
   */
  async function windowOfKind(incognito) {
    const last = await lastNormalWindow();
    if (last && !!last.incognito === incognito) return last.id;
    if (allPrivate()) return last?.id;
    const { tabs, windows } = api();
    const all = (await windows.getAll({ windowTypes: ["normal"] })).filter(isNormal);
    const open = all.filter((win) => !!win.incognito === incognito).map((win) => win.id);
    if (open.length < 2) return open[0] ?? (all.length || incognito ? null : undefined);
    if (open.length === all.length && !incognito) return undefined;
    // The tab in front of a window was used when the window was.
    const inFront = (await tabs.query({ active: true })).filter((tab) => open.includes(tab.windowId));
    return inFront.sort((a, b) => (b.lastAccessed ?? 0) - (a.lastAccessed ?? 0))[0]?.windowId ?? open[0];
  }

  /**
   * A tab in the background, or in front with `active`, in a window of the kind asked for: an open
   * one, or a new one behind the user's. Never in one of the other kind, also when the browser
   * says it worked. `clientId`: that session's tabs of the kind stay together.
   */
  function openTab(url, { incognito = false, clientId = null, active = false } = {}) {
    // One after the other: two at once would each make a window.
    return inWindowTurn(async () => {
      if (!hydrated) await ready();
      if (incognito) await needAccess();
      const { tabs, windows } = api();
      const s = clientId === null ? null : clients.get(clientId);
      const windowId = (s && ((await groupWindow(s, incognito ? "privateGroupId" : "groupId")) ?? (incognito ? await heldWindow(s) : null))) ?? (await windowOfKind(incognito));
      const last = active || windowId === null ? await lastWindow() : null;
      if (windowId !== null) {
        const tab = await ofKind(incognito, await tabs.create({ url, active, ...(windowId !== undefined && { windowId }) }));
        // The user's window of the other kind is in front of it.
        if (active && last && !!last.incognito !== incognito && last.id !== tab.windowId) await windows.update(tab.windowId, { focused: true }).catch(() => {});
        return tab;
      }
      if (last) frontWindow = last.id;
      const win = await windows.create({ url, incognito, focused: active });
      // Chromium answers null when it may not show the window. It can be there all the same.
      if (!win) throw notOpened(incognito);
      if (win.incognito) {
        privateWindows.add(win.id);
        persist();
      }
      noteMade(win.id, active);
      // Firefox shows it in front all the same.
      if (!active && last?.focused) await windows.update(last.id, { focused: true }).catch(() => {});
      return ofKind(incognito, win.tabs?.[0] ?? (await tabs.query({ windowId: win.id }))[0]);
    });
  }

  // Where the session's own incognito tab is, the one it works on first: that may be in no group.
  async function heldWindow(s) {
    for (const id of [pins.get(s.id), ...managedTabIds(s.id)]) {
      const tab = id != null && isPrivateTab(id) && ownsTab(s.id, id) ? await getTab(id) : null;
      if (tab && !(await isPopup(tab.windowId)) && !globalThis.AutoDOMBrowser?.isViewportWindow?.(tab.windowId)) return tab.windowId;
    }
    return null;
  }

  const notOpened = (incognito) =>
    codedError("INCOGNITO_FAILED", `The browser did not open the tab in ${incognito ? "an incognito" : "a normal"} window, so AutoDOM does not use it. Try again; if it stays so, tell the user.`);

  // The tab, if it is where it should be. The browser puts some pages in a normal window only.
  async function ofKind(incognito, tab) {
    seen(tab);
    if (tab && !!tab.incognito === incognito) return tab;
    if (tab && allPrivate()) return tab;
    if (tab) await api().tabs.remove(tab.id).catch(() => {});
    throw notOpened(incognito);
  }

  let windowTurn = Promise.resolve();
  function inWindowTurn(fn) {
    const turn = windowTurn.then(fn);
    windowTurn = turn.catch(() => {});
    return turn;
  }

  // The windows AutoDOM made for its tabs: id -> has the user turned to it since? false: too new to tell.
  const made = new Map();
  const privateWindows = new Set(); // those of them that are not stored
  const closing = new Set(); // those that are about to go with their last tab
  const saveMade = () => void sessionStore()?.set({ [MADE_KEY]: [...made].filter(([id]) => !privateWindows.has(id)) })?.catch?.(() => {});

  function noteMade(windowId, visited) {
    made.set(windowId, visited);
    saveMade();
    if (visited) return;
    setTimeout(async () => {
      if (made.get(windowId) !== false) return;
      made.set(windowId, null); // from now on its focus is the user's doing
      if ((await getWindow(windowId))?.focused) onFocusChanged(windowId);
    }, NEW_WINDOW_MS);
  }

  function onFocusChanged(windowId) {
    if (!hydrated) return void ready().then(() => onFocusChanged(windowId)); // it may be what woke the worker
    if (made.get(windowId) === false) return;
    if (windowId > 0) frontWindow = windowId; // else the user left the browser
    if (windowId > 0 && leftWindows) {
      leftWindows = false;
      persist();
    }
    if (windowId > 0) {
      frontKind = null;
      lookAtFront().catch(() => {});
    }
    if (made.get(windowId) !== null) return;
    made.set(windowId, true);
    saveMade();
  }

  function onWindowRemoved(windowId) {
    front.delete(windowId);
    closing.delete(windowId);
    if (!hydrated) return void ready().then(() => onWindowRemoved(windowId)); // the stored list may name it
    if (privateWindows.delete(windowId)) persist();
    if (leftWindows) void lookForLeft().catch(() => {});
    if (made.delete(windowId)) saveMade();
  }

  // Without an incognito window there is none that was left behind.
  async function lookForLeft() {
    if (!leftWindows || (await api().windows.getAll({ windowTypes: ["normal", "popup"] })).some((win) => win.incognito)) return;
    leftWindows = false;
    await persist();
  }

  /** AutoDOM made that window and the user is not in it, though a tab is in front there. */
  function userIsAway(windowId) {
    return (made.has(windowId) && !made.get(windowId)) || globalThis.AutoDOMBrowser?.userIsAway?.(windowId) === true;
  }

  /**
   * May this window go with its last tab? One that AutoDOM made and the user has not turned to, as
   * long as the browser keeps another that is not about to go as well.
   */
  async function mayClose(windowId) {
    if (!made.has(windowId) || made.get(windowId) === true) return false;
    const all = await api().windows.getAll({ windowTypes: ["normal"] }).catch(() => []);
    if (!all.some((win) => win.id !== windowId && !closing.has(win.id))) return false;
    closing.add(windowId);
    setTimeout(() => closing.delete(windowId), CLOSE_MS * 2); // its tab may have stayed
    return true;
  }

  // The normal window used last, or null when that is not known: Firefox ignores windowTypes
  // here and may give a popup. Without a windowId, tabs.create takes the right one by itself.
  async function lastNormalWindow() {
    const { windows } = api();
    try {
      const last = await lastWindow({ windowTypes: ["normal"] });
      if (isNormal(last)) return last;
      const all = (await windows.getAll({ windowTypes: ["normal"] })).filter(isNormal);
      return all.length === 1 ? all[0] : null;
    } catch (_) {
      return null;
    }
  }

  /**
   * Open a background tab for the session, in its group if there are groups, in the kind of
   * window the session works in. incognito, reason: see chooseMode().
   */
  async function createOwnedTab(clientId, { url, incognito, reason } = {}) {
    if (!hydrated) await ready();
    const s = stateFor(clientId);
    if (!s) throw sessionOver(clientId);
    nameBySite(s, url);
    return track(s, async () => {
      const mode = await chooseMode(clientId, { incognito, reason });
      const tab = await openTab(url || "about:blank", { incognito: mode.incognito, clientId });
      // On the record itself: a release may be waiting to close it. Another
      // session can have adopted the tab before we heard of it.
      if (!hold(s, tab.id)) throw tabInUse(`tab ${tab.id}`);
      noteSite(s, { ...tab, url: url || tab.url });
      await groupTab(s, tab.id);
      await persist();
      const now = await getTab(tab.id);
      if (s.released) throw sessionOver(clientId);
      return now || tab;
    });
  }

  /**
   * Track a tab AutoDOM did not create but is explicitly asked to use:
   * remember where it was, then move it into the group. No activation.
   */
  async function adoptTab(clientId, tabId) {
    if (!hydrated) await ready();
    if (ownsTab(clientId, tabId)) {
      const [s, tab] = [clients.get(clientId), await api().tabs.get(tabId)];
      const mode = tab.incognito ? "incognito" : "normal";
      if (s && s.mode !== mode) {
        setMode(s, mode, tab.incognito ? PINNED_REASON : null);
        persist();
      }
      return { adopted: false, already: true };
    }
    if (!take(clientId, tabId, "adopted")) {
      throw holders.has(tabId) ? tabInUse(`tab ${tabId}`) : sessionOver(clientId);
    }
    const s = clients.get(clientId);
    return track(s, async () => {
      let tab;
      try {
        tab = await api().tabs.get(tabId);
      } catch (err) {
        unhold(s, tabId);
        throw err;
      }
      const origin = {
        windowId: tab.windowId,
        index: tab.index,
        groupId: tab.groupId ?? NO_GROUP,
        pinned: !!tab.pinned,
      };
      if (origin.groupId !== NO_GROUP) {
        // Grouping the tab elsewhere dissolves its old group if it was the
        // only member; keep the look so release can rebuild it.
        try {
          const g = await api().tabGroups.get(origin.groupId);
          origin.group = { title: g.title, color: g.color, collapsed: !!g.collapsed };
        } catch (_) {}
      }
      if (s.adopted.has(tabId)) {
        s.adopted.set(tabId, origin);
        // The tab decides where the session works from now on.
        setMode(s, tab.incognito ? "incognito" : "normal", tab.incognito ? PINNED_REASON : null);
        noteSite(s, tab);
        nameBySite(s, tab.url);
        if (!tab.pinned) await groupTab(s, tabId);
      }
      await persist();
      // After the last await. onTabRemoved dropped the claim if the tab closed.
      if (!s.adopted.has(tabId)) throw new Error(`No tab with id: ${tabId}.`);
      if (s.released) throw sessionOver(clientId);
      return { adopted: true };
    });
  }

  /**
   * Take in a tab that one of our pages opened. asIs: the user may have opened it, so it is
   * adopted, but it stays where it is, also when the session ends.
   */
  async function claimTab(clientId, tabId, { asIs = false } = {}) {
    if (!hydrated) await ready();
    const s = holders.has(tabId) ? null : stateFor(clientId);
    if (s) await join(s, tabId, asIs);
  }

  function join(s, tabId, asIs = false) {
    if (!hold(s, tabId, asIs ? { origin: { asIs } } : {})) return Promise.resolve();
    return track(s, async () => {
      if (!s.released && !asIs) await groupTab(s, tabId);
      const tab = await getTab(tabId);
      if (tab) noteSite(s, tab);
      await persist();
    });
  }

  /** A tab AutoDOM works in but never moves: the user may have opened it. */
  function staysPut(tabId) {
    return holders.get(tabId)?.adopted.get(tabId)?.asIs === true;
  }

  /**
   * AutoDOM itself moves this tab to a window of its own (Firefox, for its size). It leaves its
   * group with that, and it was not the user who took it out. windowId: that window, once it is
   * there; null before, and when the tab is about to come back.
   */
  function movedOut(tabId, windowId = null) {
    const s = holders.get(tabId);
    if (!s) return;
    s.grouped.delete(tabId);
    if (windowId === null) s.windows.delete(tabId);
    else s.windows.set(tabId, windowId);
    persist();
  }

  /** The user took this tab out of the window that AutoDOM made for it. */
  function leftWindow(tab) {
    const own = holders.get(tab.id)?.windows.get(tab.id);
    return own !== undefined && own !== tab.windowId;
  }

  /** Back into the session's group, for a tab that was in another window. */
  async function regroupTab(clientId, tabId) {
    const s = clients.get(clientId);
    if (!s || !ownsTab(clientId, tabId)) return;
    await groupTab(s, tabId);
    await persist();
  }

  // ── release ─────────────────────────────────────────────────

  // Called with the tabId once a tab that stays open is the user's, and nobody's here.
  const releasedHooks = new Set();
  const onTabReleased = (fn) => void releasedHooks.add(fn);

  // The one way a tab leaves a session and stays open. The onGiveBack hooks come
  // before it is ungrouped or moved.
  // problems: gets the words of what could not be put back.
  async function handBack(s, tabId, { toOrigin = false, problems = [] } = {}) {
    if (holders.get(tabId) !== s) return false; // see forgetEarlierRun()
    const origin = toOrigin ? s.adopted.get(tabId) : null;
    const groupId = s.grouped.get(tabId) ?? s[groupKey(tabId)];
    if (s.adopted.has(tabId)) s.returning.set(tabId, s.adopted.get(tabId));
    s.closing.delete(tabId); // it stays open
    s.owned.delete(tabId); // the session's no more, but held until it is in place
    s.adopted.delete(tabId);
    const words = await runGiveBack(tabId);
    const tab = await getTab(tabId); // null: the user closed it
    if (tab) problems.push(...words);
    if (tab && origin && !origin.asIs) {
      await restoreAdopted(tab, origin);
      const now = await getTab(tabId);
      // Firefox moves nothing between the two kinds of window, and says nothing.
      if (now?.incognito && now.windowId !== origin.windowId && !!(await getWindow(origin.windowId))) problems.push(`Tab ${tabId}: the browser did not put it back into its window.`);
    }
    else if (tab) await leaveGroup(tab, groupId);
    unhold(s, tabId);
    forgetIfEmpty(s);
    for (const fn of tab ? releasedHooks : []) {
      try {
        fn(tabId);
      } catch (_) {}
    }
    return !!tab;
  }

  // Only from handBack().
  async function restoreAdopted(tab, origin) {
    const tabId = tab.id;
    try {
      if ((tab.groupId ?? NO_GROUP) !== NO_GROUP) {
        await api().tabs.ungroup([tabId]);
      }
    } catch (_) {}
    try {
      await api().tabs.move(tabId, {
        windowId: origin.windowId,
        index: origin.index,
      });
      // Firefox takes a tab that lands between those of a group into it.
      if (origin.groupId === NO_GROUP && ((await getTab(tabId))?.groupId ?? NO_GROUP) !== NO_GROUP) await api().tabs.ungroup([tabId]);
    } catch (_) {}
    if (origin.groupId != null && origin.groupId !== NO_GROUP) {
      try {
        if (await groupIsAlive(origin.groupId)) {
          await api().tabs.group({ groupId: origin.groupId, tabIds: [tabId] });
        } else if (origin.group) {
          // The user's group vanished when this tab left it — rebuild it.
          await newGroup(tabId, origin.group);
        }
        await api()
          .tabs.move(tabId, { windowId: origin.windowId, index: origin.index })
          .catch(() => {});
      } catch (_) {}
    }
  }

  // Only from handBack(). A group the user has moved the tab to since is theirs.
  async function leaveGroup(tab, groupId) {
    try {
      if (groupId != null && tab.groupId === groupId) await api().tabs.ungroup([tab.id]);
    } catch (_) {}
  }

  // Resolves to { error } when the tab is still open. Always within CLOSE_MS: all
  // sessions share one turn for this, and a page that asks the user before it is left
  // can keep the browser from ever answering.
  async function closeTab(tabId) {
    const leavePage = globalThis.AutoDOMBrowser?.leavePage ?? ((_what, _id, leave) => leave());
    const closing = leavePage("finish_session", tabId, () => api().tabs.remove(tabId));
    let reply = { error: "the tab did not close in time" };
    await within(CLOSE_MS, closing.then((answer) => (reply = answer)));
    return reply?.error && (await getTab(tabId)) ? reply : null;
  }

  /**
   * To be called before closing `closing` tabs of a window: never leave one empty, that would
   * close it and look like the browser quit. Opens a blank tab there when it has no other, and
   * returns its ID, else null. A popup may go, as long as the browser has a normal window, and
   * a window that AutoDOM made: see mayClose().
   */
  async function keepWindow(windowId, { closing = 1, active = false } = {}) {
    const { tabs, windows } = api();
    const inWindow = await tabs.query({ windowId }).catch(() => []);
    if (inWindow.length > closing) return null;
    if (await mayClose(windowId)) return null;
    if (await isPopup(windowId)) {
      const normal = await windows.getAll({ windowTypes: ["normal"] }).catch(() => []);
      if (normal.length) return null;
    }
    return (await tabs.create({ windowId, url: "about:blank", active }))?.id ?? null;
  }

  // One release moves and closes tabs at a time: two that each count the
  // other's tabs as staying would empty the window together.
  let lastTurn = Promise.resolve();
  function inTurn(fn) {
    const turn = lastTurn.then(fn);
    lastTurn = turn.catch(() => {});
    return turn;
  }

  // A blank tab that kept a window open is not needed, unless the user has turned to it.
  async function removeBlank(blankId) {
    const blank = await getTab(blankId);
    if (blank && !blank.active && (blank.pendingUrl || blank.url) === "about:blank") await api().tabs.remove(blankId).catch(() => {});
  }

  /** A window's last tab would not close: its blank tab goes only once it is sure to stay. */
  async function removeBlankIfStays(tabId, blankId) {
    if ((await pageStays(tabId)) && (await getTab(tabId))) await removeBlank(blankId);
  }

  // An agent never closes these: the user took the tab out of the group or window it was put in,
  // pinned it, or opened a page in it. Not known: theirs as well.
  const isTaken = (s, tab) => leftWindow(tab) || (s.grouped.has(tab.id) && (tab.pinned === true || tab.groupId !== s.grouped.get(tab.id)));
  const isSeen = (tab) => tab.active && !userIsAway(tab.windowId);
  // "page", "takeover" (no more than that) or null.
  const isUsersPage = async (tabId) => {
    const s = holders.get(tabId);
    if (s?.users.has(tabId) || markOf(tabId) === "opened") return "page";
    const says = await Promise.resolve(tabId).then(usersPage).catch(() => true);
    if (says && says !== "takeover") return "page";
    return says || markOf(tabId);
  };

  /** What a release has to know of a tab that nobody lent, and the user has their hands in. Null: nothing. */
  function mark(tabId, what) {
    const s = holders.get(tabId);
    if (!s || !cameWith(s, tabId) || markOf(tabId) === what) return;
    if (what) s.marks.set(tabId, what);
    else s.marks.delete(tabId);
    persist();
  }

  const markOf = (tabId) => holders.get(tabId)?.marks.get(tabId) ?? null;

  // Close a session's own tabs, but never leave a window empty (that would
  // close the window and look like the browser quit): open a background
  // about:blank replacement first, same guard close_tab has. A popup is meant to
  // close, and its replacement would land in the user's window. With keepActive,
  // a tab the user is looking at is theirs instead. So is one the browser will not
  // close without the user; `refused` is then the { error } for the tool.
  // Together: other sessions wait for the turn, and each tab may take CLOSE_MS.
  async function closeOwned(s, keepActive, problems) {
    const closed = [];
    const left = []; // still open, and the user's
    const users = []; // open because of the page the user opened there
    const takenOver = []; // or only because the user had taken the tab over
    let refused = null;
    const ids = [...s.owned];
    s.closing = new Set(ids);
    s.owned.clear(); // final: a tab opened by one of these from now on is not ours
    const byWindow = new Map();
    for (const id of ids) {
      const tab = await getTab(id);
      if (!tab) unhold(s, id);
      else if ((keepActive && isSeen(tab)) || isTaken(s, tab)) await handBack(s, id, { problems });
      else byWindow.set(tab.windowId, [...(byWindow.get(tab.windowId) || []), id]);
    }
    // Close it or hand it to the user.
    const closeOne = async (id, windowStays) => {
      if (holders.get(id) !== s) return; // see forgetEarlierRun()
      // Asked again right before closing: the user may have turned to it.
      const theirs = await isUsersPage(id);
      const tab = await getTab(id);
      if (holders.get(id) !== s) return;
      if (theirs && tab) (theirs === "page" ? users : takenOver).push(id);
      if (!windowStays || theirs || (tab && ((keepActive && isSeen(tab)) || isTaken(s, tab)))) return handBack(s, id, { problems });
      const reply = await closeTab(id).catch((err) => ({ error: err?.message || String(err) }));
      if (reply && (await handBack(s, id, { problems }))) {
        refused = reply;
        left.push(id);
        return;
      }
      // Also when it closed while it was handed back.
      closed.push(id);
      unhold(s, id);
    };
    const closing = [];
    for (const [windowId, tabIds] of byWindow) {
      let windowStays = true;
      let blankId = null;
      try {
        blankId = await keepWindow(windowId, { closing: tabIds.length });
      } catch (_) {
        windowStays = false;
      }
      const each = [];
      for (const id of tabIds) {
        each.push(closeOne(id, windowStays));
        // The user may turn to the next tab while this one closes.
        if (keepActive) await within(CLOSE_STEP_MS, each.at(-1));
      }
      closing.push(Promise.all(each).then(async () => {
        if (blankId == null) return;
        // A window that keeps a tab of its own needs no other.
        const stay = (await Promise.all(tabIds.map(getTab))).filter((tab) => tab?.windowId === windowId);
        if (stay.some((tab) => !left.includes(tab.id))) await removeBlank(blankId);
        // The page of one that would not close may still be asking. Nobody waits for the user.
        else for (const tab of stay) void removeBlankIfStays(tab.id, blankId);
      }));
    }
    await Promise.all(closing);
    const inOrder = (a, b) => ids.indexOf(a) - ids.indexOf(b);
    return { closed: closed.sort(inOrder), refused, left: left.sort(inOrder), users: users.sort(inOrder), takenOver: takenOver.sort(inOrder) };
  }

  // Session-end hooks. Everything that holds per-client state outside this
  // module (step snapshots, ...) registers here, so one place sees every way a
  // session ends: finish_session, CLIENT_GONE, the sweep.
  const releaseHooks = new Set();
  function onRelease(fn) {
    if (typeof fn !== "function") return () => {};
    releaseHooks.add(fn);
    return () => releaseHooks.delete(fn);
  }

  // Awaited before a session's tabs are closed or handed back, for state that
  // sits on the tabs themselves: all of them when it ends, or the one it gives
  // back ("handed_back"). All hooks together get BEFORE_RELEASE_MS.
  const beforeReleaseHooks = new Set();
  function onBeforeRelease(fn) {
    if (typeof fn !== "function") return () => {};
    beforeReleaseHooks.add(fn);
    return () => beforeReleaseHooks.delete(fn);
  }

  async function runBeforeRelease(sessionId, tabIds, reason) {
    if (!beforeReleaseHooks.size) return [];
    const hooks = [...beforeReleaseHooks].map((fn) => async () => fn({ sessionId, tabIds: [...tabIds], reason }));
    return wordsOf(hooks, BEFORE_RELEASE_MS);
  }

  // A hook may resolve to its word on what it could not put back. All of them run at once;
  // what they have said after `ms` is what counts. whose: for one that failed or is late.
  async function wordsOf(hooks, ms, whose = null) {
    const words = [];
    let running = hooks.length;
    const each = hooks.map(async (run) => {
      try {
        const word = await run();
        if (typeof word === "string" && word) words.push(word);
      } catch (err) {
        if (whose) words.push(`${whose}: ${err?.message || err}.`);
      }
      running--;
    });
    await within(ms, Promise.all(each));
    return whose && running ? [...words, `${whose}: putting it back took too long and may not be complete.`] : [...words];
  }

  // Awaited by handBack() with the tab id: whatever AutoDOM changed about the
  // tab itself is undone here. Together the hooks get GIVE_BACK_MS, or as long as this
  // browser needs for it. After that the
  // tab moves on and inTime() is false: whoever has it then, also the same session
  // again, must not be disturbed.
  const giveBackHooks = new Set();
  function onGiveBack(fn) {
    if (typeof fn !== "function") return () => {};
    giveBackHooks.add(fn);
    return () => giveBackHooks.delete(fn);
  }

  async function runGiveBack(tabId) {
    if (!giveBackHooks.size) return [];
    let waiting = true;
    const inTime = () => waiting;
    const hooks = [...giveBackHooks].map((fn) => () => fn(tabId, inTime));
    const words = await wordsOf(hooks, globalThis.AutoDOMBrowser?.giveBackMs ?? GIVE_BACK_MS, `Tab ${tabId}`);
    waiting = false;
    return words;
  }

  /** End a session: close owned tabs, restore adopted ones. */
  async function release(clientId, reason) {
    // Before the early return below: a client whose last tab was closed is no
    // longer in `clients`, but it can still have state worth dropping.
    const words = [];
    for (const fn of releaseHooks) {
      try {
        const out = fn(clientId, reason);
        if (typeof out?.then === "function") words.push(out);
      } catch (_) {}
    }
    const said = words.length ? wordsOf(words.map((out) => () => out), HOOK_MS, "The session") : Promise.resolve([]);
    if (!hydrated) await ready();
    const s = clients.get(clientId);
    modes.delete(clientId);
    if (!s && !clientId?.startsWith?.("ses_")) {
      const known = [privateSessions, readers, blindReaders].map((ids) => ids.delete(clientId));
      if (known.includes(true)) persist();
    }
    if (!s) return { closed: [], restored: [], ...problemsOf(await said) };
    // First, so nothing new starts on it. `holders` keeps each tab until it is
    // closed or back in place, so no other session takes one halfway.
    clients.delete(clientId);
    s.released = true;
    s.releasedFor = reason;
    releasing.add(s);
    if (s.started) recordEnd(clientId, endReason(s, reason));
    persist();
    clientIdleMs.delete(clientId);
    return finishRelease(s, said);
  }

  const problemsOf = (words) => (words.length ? { problems: words } : {});

  // Also for a release that a stopped worker left half done.
  async function finishRelease(s, said = []) {
    const reason = s.releasedFor;
    const problems = [];
    if (s.inflight) {
      await within(RUNNING_CALL_MS, new Promise((resolve) => {
        s.onLastCall = resolve;
      }));
    }
    await settled(s);
    problems.push(...(await runBeforeRelease(s.id, [...s.owned, ...s.adopted.keys()], reason)));
    return inTurn(async () => {
      const restored = [];
      const leftOpen = []; // tabs of our pages that the user may have opened
      const putBack = async () => {
        for (const [tabId, origin] of s.returning) s.adopted.set(tabId, origin);
        for (const tabId of [...s.adopted.keys()]) {
          const { asIs } = s.adopted.get(tabId) || {};
          if (await handBack(s, tabId, { toOrigin: true, problems })) (asIs ? leftOpen : restored).push(tabId);
        }
      };
      await putBack();
      let { closed, refused, left, users, takenOver } = await closeOwned(s, TIMED_RELEASES.has(reason), problems);
      // Still there under the new ids the browser gave them meanwhile (onTabReplaced).
      await putBack();
      if (s.closing.size) {
        s.owned = new Set(s.closing);
        const rest = await closeOwned(s, TIMED_RELEASES.has(reason), problems);
        takenOver = [...takenOver, ...rest.takenOver];
        [closed, left, users, refused] = [[...closed, ...rest.closed], [...left, ...rest.left], [...users, ...rest.users], refused || rest.refused];
      }
      releasing.delete(s);
      // Any other client begins anew under the same id.
      if (!s.started && !clients.has(s.id)) for (const ids of [privateSessions, readers, blindReaders]) ids.delete(s.id);
      await persist();
      return { closed, restored, ...(leftOpen.length && { leftOpen }), ...problemsOf([...(await said), ...problems]), ...(refused && { refused, left }), ...(users.length && { users }), ...(takenOver.length && { takenOver }) };
    });
  }

  /** Release a single tab: adopted → restored, owned → left in group. */
  async function releaseAdopted(clientId, tabId, problems = []) {
    if (!hydrated) await ready();
    const s = clients.get(clientId);
    if (!s?.adopted.has(tabId)) return false;
    await settled(s);
    if (!s.released && s.adopted.has(tabId)) await runBeforeRelease(clientId, [tabId], "handed_back");
    if (s.released || !s.adopted.has(tabId)) return false;
    const ok = await handBack(s, tabId, { toOrigin: true, problems });
    await persist();
    return ok;
  }

  /** The user took this tab: leave it open, out of the group, and forget it. */
  async function disown(sessionId, tabId) {
    if (!hydrated) await ready();
    const s = clients.get(sessionId);
    if (!s || !holds(s, tabId)) return;
    await settled(s);
    if (!s.released && holds(s, tabId)) await runBeforeRelease(sessionId, [tabId], "handed_back");
    if (s.released || !holds(s, tabId)) return;
    await handBack(s, tabId);
    await persist();
  }

  /**
   * The user opened a page in this tab. From here on no call gets it and no release
   * closes it, also when the worker stops before it is handed over.
   */
  function giveToUser(tabId) {
    const s = holders.get(tabId);
    if (!s) return Promise.resolve();
    s.users.add(tabId);
    persist();
    return disown(s.id, tabId); // a release that has begun does it itself
  }

  /**
   * Asked before an agent's tool closes a tab, whichever tool it is. A tab the user
   * lent or a page they opened is never closed, also not with force: it goes back to
   * them. Otherwise the caller closes it; the claim goes with the tab (onTabRemoved),
   * so nobody else can take a tab that is about to close.
   */
  async function closeManagedTab(clientId, tabId) {
    if (!hydrated) await ready();
    const s = clients.get(clientId);
    if (s?.adopted.has(tabId)) {
      const problems = [];
      await releaseAdopted(clientId, tabId, problems);
      return { handled: true, restored: true, ...problemsOf(problems) };
    }
    if (!s?.owned.has(tabId)) return { handled: false };
    const theirs = await isUsersPage(tabId);
    const tab = await getTab(tabId);
    if (!tab || !(theirs || isTaken(s, tab))) return { handled: false };
    await disown(clientId, tabId);
    return { handled: true, users: true };
  }

  // ── idle sweep / listeners ──────────────────────────────────

  /**
   * To be called before each sweep. After a sleep of the machine the clocks go on from
   * where they stood: nobody could make a call meanwhile. A time still to come (the clock
   * was set back) counts from now on: which times are from before, nothing says, so
   * those sessions end late rather than early.
   */
  function noteAwake(now = Date.now()) {
    const passed = sweptAt === null ? 0 : now - sweptAt;
    sweptAt = now;
    const slept = Math.max(0, passed - SWEEP_EVERY_MS);
    const moved = (at) => (at === null ? null : Math.min(at + slept, now));
    unlinkedAt = moved(unlinkedAt);
    for (const s of clients.values()) {
      s.lastActivity = moved(s.lastActivity);
      s.disconnectedAt = moved(s.disconnectedAt);
    }
    if (clients.size) persist();
  }

  // Why a session is over by now, null when it is not.
  function overdue(s, now) {
    if (s.inflight) return null;
    if (s.disconnectedAt !== null && now - s.disconnectedAt >= DISCONNECT_MS) return "disconnect";
    const limit = idleLimit(s);
    return limit && now - s.lastActivity >= limit ? "idle" : null;
  }

  /**
   * End the sessions that are idle or whose server has been gone for too long.
   * All at once: one that is slow to end does not hold up the others.
   */
  async function sweepIdle(now = Date.now()) {
    const due = [...clients.values()].map((s) => [s.id, overdue(s, now)]).filter(([, reason]) => reason);
    await Promise.all(due.map(([id, reason]) => release(id, reason)));
    return due.map(([id]) => id);
  }

  function onTabRemoved(tabId) {
    const s = holders.get(tabId);
    if (!s) return;
    unhold(s, tabId);
    forgetIfEmpty(s);
    persist();
  }

  // The browser put another tab in the place of this one, a discarded page for example.
  function onTabReplaced(addedId, removedId) {
    if (!hydrated) {
      replaced.set(removedId, addedId);
      void ready().then(() => onTabReplaced(addedId, removedId)); // one taken since
      return;
    }
    const s = holders.get(removedId);
    if (!s) return;
    holders.delete(removedId);
    holders.set(addedId, s);
    if (privateTabs.has(removedId)) privateTabs.add(addedId);
    for (const ids of [s.owned, s.closing, s.users]) if (ids.delete(removedId)) ids.add(addedId);
    for (const byId of [s.adopted, s.returning, s.grouped, s.windows, s.sites, s.pages, s.marks, expectedPages]) {
      if (!byId.has(removedId)) continue;
      byId.set(addedId, byId.get(removedId));
      byId.delete(removedId);
    }
    persist();
  }

  function onGroupRemoved(groupId) {
    for (const s of clients.values()) {
      for (const key of ["groupId", "privateGroupId"]) if (s[key] === groupId) s[key] = null;
    }
  }

  // ── tabs that pages open ────────────────────────────────────
  // tabs.onCreated is no proof of who opened a tab. Chromium names the tab in front as the
  // opener, also of one that a page in the background opens, or the user with Cmd+T; Firefox
  // names none for another window. webNavigation tells it, right after, and only when a page did.
  const tellsSource = () => !!api()?.webNavigation?.onCreatedNavigationTarget;
  const SOURCE_MS = 300; // how long the word of it is waited for
  // So long after a call that acted on a page, a tab it opens is still that call's doing.
  const ACTED_MS = 1000;
  // A page may open a window for so long after the user's click (transient activation).
  const USER_CLICK_MS = 5000;
  const acting = new Map(); // tabId -> Map(caller -> { calls, endedAt })
  const front = new Map(); // windowId -> the tab in front; the events of a new tab come before its onActivated
  const leftAt = new Map(); // tabId -> when it was last in front, for those that no longer are
  // tabId -> { at, inFront, replaced, source, child, actors, touched, byUser } of the last new tabs, also when they have
  // closed: one made for a download closes at once. at, inFront and replaced are from when it
  // came, and missing when this worker did not see that; source, child and actors from when a page's
  // opening of it was told, which can be later.
  const newTabs = new Map();
  const NEW_TABS_MAX = 200;
  let frontKnown = null; // once settled, `front` has every window
  let hasFront = false;
  // Not ready() before somebody asks for it: in Firefox the worker's own file, which configures
  // this module, loads later.
  const isStarted = () => hasFront && hydrated;

  const WAITS = "waits"; // no reason for a page to open anything

  /**
   * A call begins to act on this tab's page, or waits for what it opens. Returns how to say it
   * ended. `caller` says whose call, null when that is not known, WAITS when it only waits.
   */
  function actsOn(tabId, caller = null) {
    if (tabId == null) return () => {};
    if (!acting.has(tabId)) acting.set(tabId, new Map());
    const callers = acting.get(tabId);
    const entry = callers.get(caller) || { calls: 0, endedAt: -Infinity };
    callers.set(caller, entry);
    entry.calls += 1;
    return () => {
      entry.calls -= 1;
      entry.endedAt = Date.now();
    };
  }

  // Who acts on that page now, or did a moment ago.
  const actorsOn = (tabId) =>
    [...(acting.get(tabId) || [])].filter(([, { calls, endedAt }]) => calls > 0 || Date.now() - endedAt <= ACTED_MS).map(([caller]) => caller);

  function onTabActivated({ tabId, windowId }) {
    const was = front.get(windowId);
    if (was !== undefined && was !== tabId) leftAt.set(was, Date.now());
    front.set(windowId, tabId);
  }

  function noteNewTab(tabId, what) {
    newTabs.set(tabId, { ...newTabs.get(tabId), ...what });
    if (newTabs.size > NEW_TABS_MAX) newTabs.delete(newTabs.keys().next().value);
  }

  // Before its onActivated, so what is in front is still what the user looked at.
  // In a window that AutoDOM made for a page's size, the page is in front without the user.
  function onNewTab({ id, windowId }) {
    if (!isStarted()) return;
    const watched = [...front].filter(([win]) => !userIsAway(win)).map(([, tabId]) => tabId);
    noteNewTab(id, { at: Date.now(), inFront: new Set(watched), replaced: front.get(windowId) });
  }

  /** The tab whose page opened this one, as far as it was told by now; null when none did. */
  function openerOf(tab) {
    return newTabs.get(tab.id)?.source ?? (tellsSource() ? null : (tab.openerTabId ?? null));
  }

  /** The same, once it has been told. */
  async function openedFrom(tab) {
    for (const until = Date.now() + SOURCE_MS; tellsSource() && newTabs.get(tab.id)?.source === undefined && Date.now() < until; ) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    return openerOf(tab);
  }

  /** Was that tab in front when this new one was opened? Null: not known. */
  function wasInFront(tabId, newTabId) {
    const { inFront } = newTabs.get(newTabId) || {};
    return inFront ? inFront.has(tabId) : null;
  }

  // Could the user have clicked in that page for this new tab? Also when it is not known.
  function userWasThere(source, tabId) {
    const { at } = newTabs.get(tabId) || {};
    return wasInFront(source, tabId) !== false || at - (leftAt.get(source) ?? -Infinity) <= USER_CLICK_MS;
  }

  /**
   * Whose is this new tab? The one place that decides it: { clientId, asIs } for a session's,
   * null for the user's. `openerTabId` is the tab whose page opened it.
   *
   * What a page of a tab we created opens joins its session, unless childIsUsers() then finds
   * that the user opened it. In a tab they lent only what a call may have caused does: one acts
   * on that page or waits for what it opens, or did a moment ago. When the user was at the page,
   * they may still be who opened it, so AutoDOM works in the tab but never moves or closes it: asIs.
   */
  function childOf({ id, openerTabId }) {
    const known = newTabs.get(id);
    if (known?.child !== undefined) return known.child;
    const s = openerTabId == null ? null : holders.get(openerTabId);
    if (!s || !holds(s, openerTabId) || s.users.has(openerTabId)) return null;
    // "Open link in incognito window": only the user can do that.
    if (isPrivateTab(id) !== isPrivateTab(openerTabId)) return null;
    if (s.adopted.has(openerTabId) && !actorsOn(openerTabId).length && !actedRecently(openerTabId)) return null;
    return { clientId: s.id, asIs: userWasThere(openerTabId, id) };
  }

  /**
   * { caller, touched }: the one caller, as actsOn was told, that was acting on the page as it
   * opened this tab, and whether the user had done something there (true, false, or null for not
   * known: user-input.js). null when no caller was acting, or more than one.
   */
  async function openedFor(tabId) {
    const { actors, touched } = newTabs.get(tabId) || {};
    return actors?.length === 1 ? { caller: actors[0], touched: (await touched) ?? null } : null;
  }

  /**
   * Whose a tab was that closed again at once, as one made for a download does: the client's
   * whose page opened it, unless the user did it there. Else null.
   */
  async function briefTabOf(tabId) {
    await openedFrom({ id: tabId });
    const { child, byUser } = newTabs.get(tabId) || {};
    return child && !(await byUser) ? child.clientId : null;
  }

  // Called with (clientId, { tabId, url }) when a tab that a session's page opened is the session's.
  const childHooks = new Set();
  function onChildTab(fn) {
    childHooks.add(fn);
    return () => childHooks.delete(fn);
  }

  // The browser shows what a page in the background opens. Put back the tab that a new tab
  // replaced, and the user's window that a popup came in front of.
  async function backToFront(newTabId) {
    const { tabs, windows } = api();
    const { replaced } = newTabs.get(newTabId);
    if (replaced !== undefined && [...front.values()].includes(newTabId)) await tabs.update(replaced, { active: true }).catch(() => {});
    try {
      const { type, focused } = await windows.get((await tabs.get(newTabId)).windowId);
      if (type !== "popup" || !focused) return;
      const users = await lastNormalWindow();
      if (users) await windows.update(users.id, { focused: true });
    } catch (_) {}
  }

  // Pages our tabs open (target=_blank, window.open) belong to the session
  // too, otherwise they'd outlive release().
  async function onTabOpened(tab) {
    const opener = tab?.openerTabId;
    if (opener == null) return;
    if (!isStarted()) {
      await Promise.all([ready(), frontKnown]);
      if (!(await getTab(tab.id))) return noteNewTab(tab.id, { source: opener }); // it closed again
    }
    const child = childOf(tab);
    const actors = actorsOn(opener).filter((caller) => caller !== WAITS);
    const touched = actors.length ? globalThis.AutoDOMUserInput?.touched(opener, newTabs.get(tab.id)?.at, tab.frameId ?? 0) : null;
    noteNewTab(tab.id, { source: opener, child, actors, touched });
    if (!child) return leaveGroupsOfSessions(tab.id);
    if (holders.has(tab.id)) return;
    // Before any await. The record may be on its way out: then the new tab goes with it.
    const s = holders.get(opener);
    const joined = join(s, tab.id, child.asIs);
    let decide;
    noteNewTab(tab.id, { byUser: new Promise((resolve) => (decide = resolve)) });
    if (wasInFront(opener, tab.id) === false) await backToFront(tab.id);
    await joined;
    const now = await getTab(tab.id);
    const byUser = await childIsUsers({ ...now, id: tab.id, url: tab.url ?? now?.url, openerTabId: opener }).catch(() => false);
    decide(byUser);
    if (!now) return onTabRemoved(tab.id); // closed again at once
    if (byUser) return;
    if (!ownsTab(child.clientId, tab.id)) return;
    for (const fn of [...childHooks]) fn(child.clientId, { tabId: tab.id, url: tab.url });
  }

  // A page of the user's opened it while a session's tab was in front: Chromium puts it in
  // that tab's group.
  async function leaveGroupsOfSessions(tabId) {
    const groupId = (await getTab(tabId))?.groupId ?? NO_GROUP;
    if (groupId === NO_GROUP || holders.has(tabId)) return;
    if ([...clients.values()].some((s) => s.groupId === groupId || s.privateGroupId === groupId)) await api().tabs.ungroup([tabId]);
  }

  function onTabUpdated(tabId, info, tab) {
    if (info && tab) seen({ ...tab, ...info, id: tabId });
    if (!info?.url) return;
    const s = holders.get(tabId);
    if (!s) return;
    const moved = noteSite(s, { ...tab, id: tabId, url: info.url });
    const named = s.site;
    nameBySite(s, info.url);
    if (moved || s.site !== named) persist();
  }

  function install() {
    const c = api();
    if (!c?.tabs) return;
    const onOpened = (tab) => void onTabOpened(tab).catch(() => {});
    try {
      c.runtime?.onStartup?.addListener(onBrowserStart);
      c.tabs.onRemoved?.addListener(onTabRemoved);
      c.tabs.onReplaced?.addListener(onTabReplaced);
      c.tabs.onRemoved?.addListener((tabId) => {
        acting.delete(tabId);
        leftAt.delete(tabId);
      });
      c.tabs.onCreated?.addListener((tab) => void seen(tab));
      c.tabs.onCreated?.addListener(onNewTab);
      c.windows?.onFocusChanged?.addListener(onFocusChanged);
      c.tabs.onActivated?.addListener(onTabActivated);
      c.windows?.onRemoved?.addListener(onWindowRemoved);
      if (tellsSource()) {
        c.webNavigation.onCreatedNavigationTarget.addListener((d) => onOpened({ id: d.tabId, openerTabId: d.sourceTabId, frameId: d.sourceFrameId, url: d.url }));
      } else {
        c.tabs.onCreated?.addListener(onOpened);
      }
      c.tabs.onUpdated?.addListener(onTabUpdated);
      c.tabGroups?.onRemoved?.addListener((g) => onGroupRemoved(g.id));
    } catch (_) {}
    frontKnown = Promise.resolve(c.tabs.query?.({}))
      .then((tabs) => {
        for (const t of tabs || []) seen(t);
        tabsKnown = Array.isArray(tabs);
        for (const t of tabs || []) if (t.active && !front.has(t.windowId)) front.set(t.windowId, t.id);
      })
      .catch(() => {})
      .then(() => (hasFront = true));
  }

  install();

  globalThis.AutoDOMTabGroup = {
    STORAGE_KEY,
    SETTING_KEY,
    DEFAULT_IDLE_MS,
    DISCONNECT_MS,
    supported,
    isEnabled,
    configure,
    ready,
    save: persist,
    saved,
    serverGone,
    serverBack,
    noteAwake,
    linkChanged,
    isLinkGivenUp,
    announced,
    restoredPage,
    startSession,
    sessionState,
    isSession,
    assertLive,
    endSession,
    claim,
    createOwnedTab,
    openTab,
    chooseMode,
    explainEnd,
    follows,
    modeOf,
    reasonOf,
    mayClose,
    worksPrivately,
    mayStore,
    shows,
    isPrivateTab,
    isPrivateSession,
    isNormalTab,
    isKnownClient,
    lookAtFront,
    onKnown,
    endWork,
    tabsRead: () => frontKnown,
    noted: () => readersNoted,
    seen,
    tellLost,
    beginWork,
    privateAllowed,
    needAccess,
    groupFor,
    userIsAway,
    adoptTab,
    claimTab,
    regroupTab,
    movedOut,
    leftWindow,
    staysPut,
    lastNormalWindow,
    newGroup,
    keepWindow,
    disown,
    refuseTab,
    ACTED_MS,
    WAITS,
    USER_CLICK_MS,
    actsOn,
    childOf,
    openerOf,
    openedFrom,
    openedFor,
    briefTabOf,
    onChildTab,
    wasInFront,
    refuseWindow,
    ownsTab,
    isOwnedByAnyClient,
    isCreated,
    mark,
    markOf,
    giveToUser,
    clientOwning,
    managedTabIds,
    expectedGroupId,
    list,
    snapshot,
    beginCall,
    endCall,
    touch,
    release,
    onRelease,
    onBeforeRelease,
    onGiveBack,
    onTabTaken,
    onTabReleased,
    releaseAdopted,
    closeManagedTab,
    removeBlankIfStays,
    sweepIdle,
    onTabRemoved,
    onTabCreated: onTabOpened,
    onGroupRemoved,
  };
})();
