/**
 * AutoDOM — Tab-group isolation
 *
 * Keeps automation in its own chrome.tabGroups group so the user and the
 * agent can work in the same browser in parallel:
 *
 *   - Tabs AutoDOM creates ("owned") live in a group titled "AutoDOM" and
 *     are opened in the background — never activated or focused.
 *   - A tab the agent explicitly asks to work on ("adopted", via pin_tab /
 *     switch_tab with a tabId) is moved into the group and its original
 *     window / index / group / pinned state is remembered.
 *   - release() ends the session for a client: owned tabs are closed,
 *     adopted tabs are ungrouped and put back where they were, and the
 *     group disappears with its last tab.
 *
 * State is per clientId (one per MCP bridge process) and mirrored to
 * chrome.storage.session so a service-worker restart doesn't orphan tabs.
 * When tab groups aren't available (Firefox, old Chromium) or the user
 * turned isolation off, isEnabled() is false and callers keep the legacy
 * "follow the active tab" behaviour.
 *
 * Exposed as globalThis.AutoDOMTabGroup via importScripts() in the SW.
 */
(function () {
  const STORAGE_KEY = "__autodom_tab_groups";
  const SETTING_KEY = "isolationEnabled";
  const GROUP_TITLE = "AutoDOM";
  const GROUP_COLOR = "blue";
  const DEFAULT_IDLE_MS = 300000;
  const NO_GROUP = -1; // chrome.tabGroups.TAB_GROUP_ID_NONE

  const clients = new Map();
  // clientId -> { groupId, owned:Set<tabId>, adopted:Map<tabId,origin>,
  //               lastActivity, inflight }

  let serverDisabled = false;
  let idleMs = DEFAULT_IDLE_MS;
  const clientIdleMs = new Map(); // clientId -> idleMs override
  let readyPromise = null;

  function api() {
    return typeof chrome !== "undefined" ? chrome : null;
  }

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
    if (serverDisabled || !supported()) return false;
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
    if (Number.isFinite(opts.idleMs) && opts.idleMs >= 0) {
      // Per-client when a clientId is given: one MCP client's idle setting
      // must not shorten (or stretch) another client's tab-group lifetime.
      if (opts.clientId) clientIdleMs.set(opts.clientId, opts.idleMs);
      else idleMs = opts.idleMs;
    }
  }

  // ── persistence ─────────────────────────────────────────────

  function sessionStore() {
    return api()?.storage?.session || null;
  }

  async function persist() {
    const store = sessionStore();
    if (!store) return;
    const out = {};
    for (const [clientId, s] of clients) {
      out[clientId] = {
        groupId: s.groupId,
        owned: [...s.owned],
        adopted: [...s.adopted],
        lastActivity: s.lastActivity,
      };
    }
    try {
      await store.set({ [STORAGE_KEY]: out });
    } catch (_) {}
  }

  async function tabExists(tabId) {
    try {
      return !!(await api().tabs.get(tabId));
    } catch (_) {
      return false;
    }
  }

  async function hydrate() {
    const store = sessionStore();
    if (!store) return;
    let saved;
    try {
      saved = (await store.get(STORAGE_KEY))?.[STORAGE_KEY];
    } catch (_) {
      return;
    }
    if (!saved) return;
    for (const [clientId, raw] of Object.entries(saved)) {
      if (clients.has(clientId)) continue;
      const s = newState();
      s.lastActivity = Date.now(); // restart isn't idleness
      s.groupId = raw.groupId ?? null;
      for (const id of raw.owned || []) {
        if (await tabExists(id)) s.owned.add(id);
      }
      for (const [id, origin] of raw.adopted || []) {
        if (await tabExists(id)) s.adopted.set(id, origin);
      }
      if (s.groupId != null) {
        try {
          await api().tabGroups.get(s.groupId);
        } catch (_) {
          s.groupId = null;
        }
      }
      if (s.owned.size || s.adopted.size) clients.set(clientId, s);
    }
    await persist();
  }

  function ready() {
    if (!readyPromise) readyPromise = hydrate().catch(() => {});
    return readyPromise;
  }

  // ── state helpers ───────────────────────────────────────────

  function newState() {
    return {
      groupId: null,
      owned: new Set(),
      adopted: new Map(),
      lastActivity: Date.now(),
      inflight: 0,
    };
  }

  function stateFor(clientId) {
    let s = clients.get(clientId);
    if (!s) {
      s = newState();
      clients.set(clientId, s);
    }
    return s;
  }

  function beginCall(clientId) {
    if (!clientId) return;
    const s = clients.get(clientId);
    if (!s) return;
    s.inflight += 1;
    s.lastActivity = Date.now();
  }

  function endCall(clientId) {
    if (!clientId) return;
    const s = clients.get(clientId);
    if (!s) return;
    s.inflight = Math.max(0, s.inflight - 1);
    s.lastActivity = Date.now();
  }

  function touch(clientId) {
    const s = clientId && clients.get(clientId);
    if (s) s.lastActivity = Date.now();
  }

  function ownsTab(clientId, tabId) {
    const s = clients.get(clientId);
    return !!s && (s.owned.has(tabId) || s.adopted.has(tabId));
  }

  function isOwnedByAnyClient(tabId) {
    for (const s of clients.values()) if (s.owned.has(tabId)) return true;
    return false;
  }

  function clientOwning(tabId) {
    for (const [clientId, s] of clients) {
      if (s.owned.has(tabId) || s.adopted.has(tabId)) return clientId;
    }
    return null;
  }

  function managedTabIds(clientId) {
    const s = clients.get(clientId);
    return s ? new Set([...s.owned, ...s.adopted.keys()]) : new Set();
  }

  function list(clientId) {
    const s = clients.get(clientId);
    return {
      groupId: s?.groupId ?? null,
      owned: s ? [...s.owned] : [],
      adopted: s ? [...s.adopted.keys()] : [],
    };
  }

  function snapshot() {
    const out = [];
    for (const [clientId, s] of clients) {
      out.push({
        clientId,
        groupId: s.groupId,
        owned: [...s.owned],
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

  async function isPopup(windowId) {
    try {
      return (await api().windows.get(windowId)).type === "popup";
    } catch (_) {
      return false;
    }
  }

  // A new group for the tab, in the tab's own window: the default is the window used last,
  // and the tab would move there.
  async function newGroup(tabId, look) {
    const { windowId } = await api().tabs.get(tabId);
    const groupId = await api().tabs.group({ tabIds: [tabId], createProperties: { windowId } });
    await api().tabGroups.update(groupId, look).catch(() => {}); // it is there all the same
    return groupId;
  }

  // The window of the client's group. null: it has none, or one in a popup window, which
  // would take the next tab there.
  async function groupWindow(s) {
    if (s?.groupId == null) return null;
    try {
      const { windowId } = await api().tabGroups.get(s.groupId);
      return (await isPopup(windowId)) ? null : windowId;
    } catch (_) {
      return null;
    }
  }

  // Put a tab into this client's group, creating the group on first use.
  // Grouping is best-effort: pinned tabs can't be grouped, and one of a popup
  // window would leave it, which closes the window. The tab stays tracked, so
  // release() still cleans it up.
  // One tab after the other, or two opened at the same time would each make a group.
  function groupTab(s, tabId) {
    const mine = (s.grouping ?? Promise.resolve()).then(() => intoGroup(s, tabId));
    s.grouping = mine;
    return mine;
  }
  async function intoGroup(s, tabId) {
    try {
      if (await isPopup((await api().tabs.get(tabId)).windowId)) return false;
      if ((await groupWindow(s)) == null) s.groupId = null;
      if (s.groupId == null) {
        s.groupId = await newGroup(tabId, { title: GROUP_TITLE, color: GROUP_COLOR, collapsed: false });
      } else {
        await api().tabs.group({ groupId: s.groupId, tabIds: [tabId] });
      }
      return true;
    } catch (_) {
      return false;
    }
  }

  async function pickWindowId(s) {
    return (await groupWindow(s)) ?? (await lastNormalWindow())?.id;
  }

  // The normal window used last, or null when that is not known: Firefox ignores windowTypes
  // here and may give a popup. Without a windowId, tabs.create takes the right one by itself.
  async function lastNormalWindow() {
    const { windows } = api();
    const isNormal = (win) => win && (win.type ?? "normal") === "normal";
    try {
      const last = await windows.getLastFocused({ windowTypes: ["normal"] });
      if (isNormal(last)) return last;
      const all = (await windows.getAll({ windowTypes: ["normal"] })).filter(isNormal);
      return all.length === 1 ? all[0] : null;
    } catch (_) {
      return null;
    }
  }

  /** Open a background tab in the client's AutoDOM group. */
  // Called with the tabId when a tab becomes AutoDOM's to work in: opened, adopted or claimed.
  const takenHooks = new Set();
  const onTabTaken = (fn) => void takenHooks.add(fn);
  const taken = (tabId) => {
    for (const fn of takenHooks) fn(tabId);
  };

  async function createOwnedTab(clientId, { url } = {}) {
    await ready();
    const props = { url: url || "about:blank", active: false };
    const windowId = await pickWindowId(clients.get(clientId));
    if (windowId != null) props.windowId = windowId;
    const tab = await api().tabs.create(props);
    const s = stateFor(clientId); // only now: the session may have ended meanwhile
    s.owned.add(tab.id);
    taken(tab.id);
    s.lastActivity = Date.now();
    await groupTab(s, tab.id);
    await persist();
    return api().tabs.get(tab.id).catch(() => tab);
  }

  /**
   * Track a tab AutoDOM did not create but is explicitly asked to use:
   * remember where it was, then move it into the group. No activation.
   */
  async function adoptTab(clientId, tabId) {
    await ready();
    if (ownsTab(clientId, tabId)) return { adopted: false, already: true };
    const tab = await api().tabs.get(tabId);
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
    const s = stateFor(clientId);
    s.adopted.set(tabId, origin);
    taken(tabId);
    s.lastActivity = Date.now();
    if (!tab.pinned) await groupTab(s, tabId);
    await persist();
    return { adopted: true };
  }

  /**
   * Take in a tab that one of our pages opened. asIs: the user may have opened it, so it is
   * adopted, but it stays where it is, also when the session ends.
   */
  async function claimTab(clientId, tabId, { asIs = false } = {}) {
    await ready();
    if (ownsTab(clientId, tabId)) return;
    const s = stateFor(clientId);
    if (asIs) s.adopted.set(tabId, { asIs });
    else s.owned.add(tabId);
    taken(tabId);
    s.lastActivity = Date.now();
    if (!asIs) await groupTab(s, tabId);
    await persist();
  }

  /** A tab AutoDOM works in but never moves: the user may have opened it. */
  function staysPut(tabId) {
    return [...clients.values()].some((s) => s.adopted.get(tabId)?.asIs === true);
  }

  /** Back into the client's group, for a managed tab that was in another window. */
  async function regroupTab(clientId, tabId) {
    const s = clients.get(clientId);
    if (!s || !ownsTab(clientId, tabId)) return;
    await groupTab(s, tabId);
    await persist();
  }

  // ── release ─────────────────────────────────────────────────

  // A hook may return a promise, which is waited for up to HOOK_MS, and its word on what it
  // could not put back. Nobody else may have to wait for it, or lose their tabs to it.
  const HOOK_MS = 10000;
  async function wordOf(out, whose) {
    if (typeof out?.then !== "function") return null;
    let timer;
    const late = new Promise((resolve) => {
      timer = setTimeout(resolve, HOOK_MS, `${whose}: putting it back took too long and may not be complete.`);
    });
    try {
      const word = await Promise.race([out, late]);
      return typeof word === "string" ? word : null;
    } catch (err) {
      return `${whose}: ${err?.message || err}.`;
    } finally {
      clearTimeout(timer);
    }
  }

  // Called with the tabId when a tab the user opened is theirs again.
  const tabHooks = new Set();
  const onTabReleased = (fn) => void tabHooks.add(fn);

  async function restoreAdopted(tabId, origin, problems = []) {
    for (const fn of tabHooks) {
      try {
        fn(tabId);
      } catch (_) {}
    }
    if (!(await tabExists(tabId))) return false; // user closed it — nothing to restore
    for (const fn of giveBackHooks) {
      try {
        const word = await wordOf(fn(tabId), `Tab ${tabId}`);
        if (word) problems.push(word);
      } catch (_) {}
    }
    if (origin.asIs) return true;
    let tab; // only now: in Firefox it may have come back from a window of its own
    try {
      tab = await api().tabs.get(tabId);
    } catch (_) {
      return false;
    }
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
    return true;
  }

  /**
   * To be called before closing `closing` tabs of a window: never leave one empty, that would
   * close it and look like the browser quit. Opens a blank tab there when it has no other, and
   * returns its ID, else null. A popup may go, as long as the browser has a normal window.
   */
  async function keepWindow(windowId, { closing = 1, active = false } = {}) {
    const { tabs, windows } = api();
    const inWindow = await tabs.query({ windowId }).catch(() => []);
    if (inWindow.length > closing) return null;
    if (await isPopup(windowId)) {
      const normal = await windows.getAll({ windowTypes: ["normal"] }).catch(() => []);
      if (normal.length) return null;
    }
    return (await tabs.create({ windowId, url: "about:blank", active })).id;
  }

  // Close tabs. One the browser will not close without the user stays open;
  // `refused` is then the { error } for the tool.
  async function closeTabs(tabIds) {
    const closed = [];
    const alive = [];
    const tabs = [];
    for (const id of tabIds) {
      try {
        tabs.push(await api().tabs.get(id));
        alive.push(id);
      } catch (_) {}
    }
    const byWindow = new Map();
    const blanks = new Map(); // windowId -> the replacement's tabId
    for (const t of tabs) {
      byWindow.set(t.windowId, (byWindow.get(t.windowId) || 0) + 1);
    }
    for (const [windowId, count] of byWindow) {
      try {
        const blank = await keepWindow(windowId, { closing: count });
        if (blank != null) blanks.set(windowId, blank);
      } catch (_) {
        // Can't guarantee the window survives — leave its tabs alone.
        for (const t of tabs.filter((x) => x.windowId === windowId)) {
          alive.splice(alive.indexOf(t.id), 1);
        }
      }
    }
    let refused = null;
    const leavePage = globalThis.AutoDOMBrowser?.leavePage ?? ((_what, _id, leave) => leave());
    for (const id of alive) {
      try {
        const reply = await leavePage("finish_session", id, () => api().tabs.remove(id));
        if (reply?.error) {
          refused = reply;
          // Its window keeps this tab, so it needs no other.
          const windowId = tabs.find((t) => t.id === id)?.windowId;
          if (blanks.has(windowId)) await api().tabs.remove(blanks.get(windowId));
          blanks.delete(windowId);
        } else closed.push(id);
      } catch (_) {}
    }
    return { closed, refused };
  }

  // Session-end hooks. Everything that holds per-client state outside this
  // module (step snapshots, ...) registers here, so one place sees every way a
  // session ends: finish_session, CLIENT_GONE, the idle sweep, releaseAll.
  const releaseHooks = new Set();
  function onRelease(fn) {
    if (typeof fn !== "function") return () => {};
    releaseHooks.add(fn);
    return () => releaseHooks.delete(fn);
  }

  // Awaited with the tab id before an adopted tab goes back to the user, on
  // every path: whatever AutoDOM changed about the tab itself is undone here.
  // A hook may return what it could not undo.
  const giveBackHooks = new Set();
  function onGiveBack(fn) {
    giveBackHooks.add(fn);
    return () => giveBackHooks.delete(fn);
  }

  /** End a client's session: close owned tabs, restore adopted ones. */
  async function release(clientId, _reason) {
    // Before the early return below: a client whose last tab was closed is no
    // longer in `clients`, but it can still have state worth dropping.
    const words = [];
    for (const fn of releaseHooks) {
      try {
        words.push(wordOf(fn(clientId, _reason), "The session"));
      } catch (_) {}
    }
    const problems = [];
    const said = async () => {
      problems.unshift(...(await Promise.all(words)).filter(Boolean));
      return problems.length ? { problems } : {};
    };
    await ready();
    const s = clients.get(clientId);
    if (!s) return { closed: [], restored: [], ...(await said()) };
    clients.delete(clientId); // first, so re-entrant onRemoved is a no-op
    clientIdleMs.delete(clientId);
    const restored = [];
    const leftOpen = []; // tabs of our pages that the user may have opened
    for (const [tabId, origin] of s.adopted) {
      if (await restoreAdopted(tabId, origin, problems)) (origin.asIs ? leftOpen : restored).push(tabId);
    }
    const { closed, refused } = await closeTabs([...s.owned]);
    await persist();
    return { closed, restored, ...(leftOpen.length && { leftOpen }), ...(refused && { refused }), ...(await said()) };
  }

  async function releaseAll(reason) {
    const out = { closed: [], restored: [] };
    for (const clientId of [...clients.keys()]) {
      const r = await release(clientId, reason);
      out.closed.push(...r.closed);
      out.restored.push(...r.restored);
    }
    return out;
  }

  /** Release a single tab: adopted → restored, owned → left in group. */
  async function releaseAdopted(clientId, tabId, problems) {
    await ready();
    const s = clients.get(clientId);
    const origin = s?.adopted.get(tabId);
    if (!s || !origin) return false;
    s.adopted.delete(tabId);
    if (!s.owned.size && !s.adopted.size) clients.delete(clientId);
    const ok = await restoreAdopted(tabId, origin, problems);
    await persist();
    return ok;
  }

  /** close_tab on a managed tab. Owned → closed; adopted → restored only. */
  async function closeManagedTab(clientId, tabId, { force } = {}) {
    await ready();
    const s = clients.get(clientId);
    if (!s) return { handled: false };
    if (s.adopted.has(tabId) && !force) {
      const problems = [];
      await releaseAdopted(clientId, tabId, problems);
      return { handled: true, restored: true, problems };
    }
    const origin = s.adopted.get(tabId);
    s.adopted.delete(tabId);
    s.owned.delete(tabId);
    await persist();
    return { handled: false, origin };
  }

  /** The tab did not close after all: `origin` as closeManagedTab gave it. */
  async function keepManagedTab(clientId, tabId, origin) {
    const s = stateFor(clientId);
    if (origin) s.adopted.set(tabId, origin);
    else s.owned.add(tabId);
    await persist();
  }

  // ── idle sweep / listeners ──────────────────────────────────

  async function sweepIdle(now = Date.now()) {
    const released = [];
    for (const [clientId, s] of [...clients]) {
      if (s.inflight > 0) continue;
      const limit = clientIdleMs.has(clientId) ? clientIdleMs.get(clientId) : idleMs;
      if (!limit) continue;
      if (now - s.lastActivity >= limit) {
        await release(clientId, "idle");
        released.push(clientId);
      }
    }
    return released;
  }

  function onTabRemoved(tabId) {
    let changed = false;
    for (const [clientId, s] of clients) {
      if (s.owned.delete(tabId)) changed = true;
      if (s.adopted.delete(tabId)) changed = true;
      if (!s.owned.size && !s.adopted.size) {
        clients.delete(clientId);
        changed = true;
      }
    }
    if (changed) persist();
  }

  function onGroupRemoved(groupId) {
    for (const s of clients.values()) {
      if (s.groupId === groupId) s.groupId = null;
    }
  }

  // ── tabs that pages open ────────────────────────────────────

  // So long after a call that acted on a page, a tab it opens is still that call's doing.
  const ACTED_MS = 1000;
  // A page may open a window for so long after the user's click (transient activation).
  const USER_CLICK_MS = 5000;
  const acting = new Map(); // tabId -> Map(caller -> { calls, endedAt })
  const front = new Map(); // windowId -> tabId of the tab in front
  const leftAt = new Map(); // tabId -> when it was last in front, for those that no longer are
  // tabId -> { at, inFront, replaced, source, child, actors, touched } of the last new tabs, also when they have
  // closed: one made for a download closes at once. at, inFront and replaced are from when it
  // came, and missing when this worker did not see that; source, child and actors from when a page's
  // opening of it was told, which can be later.
  const newTabs = new Map();
  const NEW_TABS_KEPT = 100;
  let frontKnown = null; // once settled, `front` has every window
  let started = false;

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
  const hasActed = (tabId) => actorsOn(tabId).length > 0;

  function onTabActivated({ tabId, windowId }) {
    const was = front.get(windowId);
    if (was !== undefined && was !== tabId) leftAt.set(was, Date.now());
    front.set(windowId, tabId);
  }

  function noteNewTab(tabId, what) {
    newTabs.set(tabId, { ...newTabs.get(tabId), ...what });
    if (newTabs.size > NEW_TABS_KEPT) newTabs.delete(newTabs.keys().next().value);
  }

  // Before its onActivated, so what is in front is still what the user looked at.
  // In a window that AutoDOM made for a page's size, the page is in front without the user.
  function onNewTab({ id, windowId }) {
    if (!started) return;
    const watched = [...front].filter(([win]) => !globalThis.AutoDOMBrowser?.userIsAway?.(win)).map(([, tabId]) => tabId);
    noteNewTab(id, { at: Date.now(), inFront: new Set(watched), replaced: front.get(windowId) });
  }

  // Could the user have clicked in that page for this new tab? Also when it is not known.
  function userWasThere(source, tabId) {
    const { at, inFront } = newTabs.get(tabId) || {};
    return !inFront || inFront.has(source) || at - (leftAt.get(source) ?? -Infinity) <= USER_CLICK_MS;
  }

  /**
   * Whose is this new tab? The one place that decides it: { clientId, asIs } for a session's,
   * null for the user's. `openerTabId` is the tab whose page opened it.
   *
   * A page in the background opens tabs only by itself or because AutoDOM acted on it: those
   * are AutoDOM's own. One in front the user can use as well, and a tab they lent is theirs.
   * There it counts only while a call acts on that page or waits for what it opens, and shortly
   * after. If the user was there, they may still be who opened it: asIs, so AutoDOM works in
   * the tab but never moves or closes it.
   */
  function childOf({ id, openerTabId }) {
    const known = newTabs.get(id);
    if (known?.child !== undefined) return known.child;
    const clientId = openerTabId == null ? null : clientOwning(openerTabId);
    if (!clientId) return null;
    const asIs = userWasThere(openerTabId, id);
    const mayBeTheirs = asIs || !isOwnedByAnyClient(openerTabId);
    return mayBeTheirs && !hasActed(openerTabId) ? null : { clientId, asIs };
  }

  /** The tab whose page opened this one, null when none did. */
  function openedFrom(tab) {
    return newTabs.get(tab.id)?.source ?? (tellsOpener() ? null : (tab.openerTabId ?? null));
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
  async function onTabCreated(tab) {
    if (tab?.openerTabId == null) return;
    if (!started) await Promise.all([ready(), frontKnown]);
    const child = childOf(tab);
    const actors = actorsOn(tab.openerTabId).filter((caller) => caller !== WAITS);
    const touched = actors.length ? globalThis.AutoDOMUserInput?.touched(tab.openerTabId, newTabs.get(tab.id)?.at, tab.frameId ?? 0) : null;
    noteNewTab(tab.id, { source: tab.openerTabId, child, actors, touched });
    if (!child || ownsTab(child.clientId, tab.id)) return;
    const { inFront } = newTabs.get(tab.id);
    if (!(await tabExists(tab.id))) return; // closed again at once
    if (inFront && !inFront.has(tab.openerTabId)) await backToFront(tab.id);
    await claimTab(child.clientId, tab.id, child);
    for (const fn of [...childHooks]) fn(child.clientId, { tabId: tab.id, url: tab.url });
  }

  const tellsOpener = () => !!api()?.webNavigation?.onCreatedNavigationTarget;

  function install() {
    const c = api();
    if (!c?.tabs) return;
    const onOpened = (tab) => void onTabCreated(tab).catch(() => {});
    try {
      c.tabs.onRemoved?.addListener((tabId) => {
        onTabRemoved(tabId);
        acting.delete(tabId);
        leftAt.delete(tabId);
      });
      c.tabs.onCreated?.addListener(onNewTab);
      c.tabs.onActivated?.addListener(onTabActivated);
      c.windows?.onRemoved?.addListener((windowId) => front.delete(windowId));
      // tabs.onCreated is no proof of who opened a tab. Chromium names the tab in front as the
      // opener, also of one the user opens with Cmd+T, and of one a page in the background
      // opens; Firefox names none for a popup. This event comes only when a page opened it.
      if (tellsOpener()) {
        c.webNavigation.onCreatedNavigationTarget.addListener((d) => onOpened({ id: d.tabId, openerTabId: d.sourceTabId, frameId: d.sourceFrameId, url: d.url }));
      } else {
        c.tabs.onCreated?.addListener(onOpened);
      }
      c.tabGroups?.onRemoved?.addListener((g) => onGroupRemoved(g.id));
    } catch (_) {}
    frontKnown = Promise.resolve(c.tabs.query?.({ active: true }))
      .then((tabs) => {
        for (const t of tabs || []) if (!front.has(t.windowId)) front.set(t.windowId, t.id);
      })
      .catch(() => {})
      .then(() => ready())
      .then(() => (started = true));
  }

  install();

  globalThis.AutoDOMTabGroup = {
    STORAGE_KEY,
    SETTING_KEY,
    DEFAULT_IDLE_MS,
    supported,
    isEnabled,
    configure,
    ready,
    hydrate,
    createOwnedTab,
    adoptTab,
    claimTab,
    regroupTab,
    staysPut,
    lastNormalWindow,
    newGroup,
    ownsTab,
    isOwnedByAnyClient,
    clientOwning,
    managedTabIds,
    list,
    snapshot,
    beginCall,
    endCall,
    touch,
    release,
    onRelease,
    onTabTaken,
    onTabReleased,
    onGiveBack,
    releaseAll,
    releaseAdopted,
    closeManagedTab,
    keepManagedTab,
    sweepIdle,
    onTabRemoved,
    onTabCreated,
    keepWindow,
    ACTED_MS,
    WAITS,
    USER_CLICK_MS,
    actsOn,
    childOf,
    openedFrom,
    openedFor,
    onChildTab,
    onGroupRemoved,
  };
})();
