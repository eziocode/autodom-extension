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

  // Put a tab into this client's group, creating the group on first use.
  // Grouping is best-effort: pinned tabs can't be grouped, and one of a popup
  // window would leave it, which closes the window. The tab stays tracked, so
  // release() still cleans it up.
  async function groupTab(s, tabId) {
    try {
      if (await isPopup((await api().tabs.get(tabId)).windowId)) return false;
      if (!(await groupIsAlive(s.groupId))) s.groupId = null;
      if (s.groupId == null) {
        s.groupId = await api().tabs.group({ tabIds: [tabId] });
        await api().tabGroups.update(s.groupId, {
          title: GROUP_TITLE,
          color: GROUP_COLOR,
          collapsed: false,
        });
      } else {
        await api().tabs.group({ groupId: s.groupId, tabIds: [tabId] });
      }
      return true;
    } catch (_) {
      return false;
    }
  }

  async function pickWindowId(s) {
    if (await groupIsAlive(s.groupId)) {
      try {
        return (await api().tabGroups.get(s.groupId)).windowId;
      } catch (_) {}
    }
    try {
      const win = await api().windows.getLastFocused({
        windowTypes: ["normal"],
      });
      return win?.id;
    } catch (_) {
      return undefined;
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
    const s = stateFor(clientId);
    const props = { url: url || "about:blank", active: false };
    const windowId = await pickWindowId(s);
    if (windowId != null) props.windowId = windowId;
    const tab = await api().tabs.create(props);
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
    const s = stateFor(clientId);
    if (s.owned.has(tabId) || s.adopted.has(tabId)) {
      return { adopted: false, already: true };
    }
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
    s.adopted.set(tabId, origin);
    taken(tabId);
    s.lastActivity = Date.now();
    if (!tab.pinned) await groupTab(s, tabId);
    await persist();
    return { adopted: true };
  }

  /** Treat a tab opened by one of our tabs as ours. */
  async function claimTab(clientId, tabId) {
    await ready();
    const s = stateFor(clientId);
    if (s.owned.has(tabId) || s.adopted.has(tabId)) return;
    s.owned.add(tabId);
    taken(tabId);
    s.lastActivity = Date.now();
    await groupTab(s, tabId);
    await persist();
  }

  // ── release ─────────────────────────────────────────────────

  // Called with the tabId when a tab the user opened is theirs again.
  const tabHooks = new Set();
  const onTabReleased = (fn) => void tabHooks.add(fn);

  async function restoreAdopted(tabId, origin) {
    for (const fn of tabHooks) {
      try {
        fn(tabId);
      } catch (_) {}
    }
    let tab;
    try {
      tab = await api().tabs.get(tabId);
    } catch (_) {
      return false; // user closed it — nothing to restore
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
          const gid = await api().tabs.group({ tabIds: [tabId] });
          await api().tabGroups.update(gid, origin.group);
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

  /** End a client's session: close owned tabs, restore adopted ones. */
  async function release(clientId, _reason) {
    // Before the early return below: a client whose last tab was closed is no
    // longer in `clients`, but it can still have state worth dropping.
    for (const fn of releaseHooks) {
      try {
        const out = fn(clientId, _reason);
        if (out && typeof out.catch === "function") out.catch(() => {});
      } catch (_) {}
    }
    await ready();
    const s = clients.get(clientId);
    if (!s) return { closed: [], restored: [] };
    clients.delete(clientId); // first, so re-entrant onRemoved is a no-op
    clientIdleMs.delete(clientId);
    const restored = [];
    for (const [tabId, origin] of s.adopted) {
      if (await restoreAdopted(tabId, origin)) restored.push(tabId);
    }
    const { closed, refused } = await closeTabs([...s.owned]);
    await persist();
    return { closed, restored, ...(refused && { refused }) };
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
  async function releaseAdopted(clientId, tabId) {
    await ready();
    const s = clients.get(clientId);
    const origin = s?.adopted.get(tabId);
    if (!s || !origin) return false;
    s.adopted.delete(tabId);
    const ok = await restoreAdopted(tabId, origin);
    await persist();
    return ok;
  }

  /** close_tab on a managed tab. Owned → closed; adopted → restored only. */
  async function closeManagedTab(clientId, tabId, { force } = {}) {
    await ready();
    const s = clients.get(clientId);
    if (!s) return { handled: false };
    if (s.adopted.has(tabId) && !force) {
      await releaseAdopted(clientId, tabId);
      return { handled: true, restored: true };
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
      // One without a tab may be about to get its first.
      if (!s.owned.delete(tabId) && !s.adopted.delete(tabId)) continue;
      changed = true;
      if (!s.owned.size && !s.adopted.size) clients.delete(clientId);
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
  const acting = new Map(); // tabId -> { calls, endedAt }
  const openedTabs = new Map(); // tabId -> { source, clientId } of the last tabs that pages opened
  const OPENED_KEPT = 100; // also when they have closed: a tab made for a download closes at once
  // windowId -> { tabId, before }: the tab in front, and the one it took the place of.
  // before is undefined when it is not known, null when there was none.
  const front = new Map();
  let frontKnown = null; // once settled, `front` has every window
  let started = false;

  /** A call begins to act on this tab's page, or waits for what it opens. Returns how to say it ended. */
  function actsOn(tabId) {
    if (tabId == null) return () => {};
    const entry = acting.get(tabId) || { calls: 0, endedAt: -Infinity };
    acting.set(tabId, entry);
    entry.calls += 1;
    return () => {
      entry.calls -= 1;
      entry.endedAt = Date.now();
    };
  }

  function hasActed(tabId) {
    const entry = acting.get(tabId);
    return !!entry && (entry.calls > 0 || Date.now() - entry.endedAt <= ACTED_MS);
  }

  function onTabActivated({ tabId, windowId, previousTabId }) {
    const was = front.get(windowId);
    if (was?.tabId === tabId) return;
    front.set(windowId, { tabId, before: was?.tabId ?? previousTabId ?? (started ? null : undefined) });
  }

  // Was that page in front when it opened newTabId, which may have taken its place since?
  function wasInFront(tabId, newTabId) {
    for (const now of front.values()) {
      if (now.tabId === tabId) return true;
      if (now.tabId === newTabId && (now.before === tabId || now.before === undefined)) return true;
    }
    return false;
  }

  /**
   * Whose is this new tab? The one place that decides it: the clientId of the session it
   * belongs to, or null for the user's. `openerTabId` is the tab whose page opened it.
   *
   * A page in the background opens tabs only by itself or because AutoDOM acted on it. One in
   * front the user can use as well, and a tab they lent is theirs: there it counts only
   * while a call acts on that page or waits for what it opens, and shortly after.
   */
  function childOf({ id, openerTabId }) {
    const opened = openedTabs.get(id);
    if (opened) return opened.clientId;
    const clientId = openerTabId == null ? null : clientOwning(openerTabId);
    if (!clientId) return null;
    const mayBeTheirs = !isOwnedByAnyClient(openerTabId) || wasInFront(openerTabId, id);
    return mayBeTheirs && !hasActed(openerTabId) ? null : clientId;
  }

  /** The tab whose page opened this one, null when none did. */
  function openedFrom(tab) {
    return openedTabs.get(tab.id)?.source ?? (tellsOpener() ? null : (tab.openerTabId ?? null));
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
    for (const now of front.values()) {
      if (now.tabId === newTabId && now.before != null) await tabs.update(now.before, { active: true }).catch(() => {});
    }
    try {
      const { type, focused } = await windows.get((await tabs.get(newTabId)).windowId);
      if (type !== "popup" || !focused) return;
      const users = await windows.getLastFocused({ windowTypes: ["normal"] });
      await windows.update(users.id, { focused: true });
    } catch (_) {}
  }

  // Pages our tabs open (target=_blank, window.open) belong to the session
  // too, otherwise they'd outlive release().
  async function onTabCreated(tab) {
    if (tab?.openerTabId == null) return;
    if (!started) await Promise.all([ready(), frontKnown]);
    const clientId = childOf(tab);
    openedTabs.set(tab.id, { source: tab.openerTabId, clientId });
    if (openedTabs.size > OPENED_KEPT) openedTabs.delete(openedTabs.keys().next().value);
    if (!clientId || ownsTab(clientId, tab.id)) return;
    const inFront = wasInFront(tab.openerTabId, tab.id);
    if (!(await tabExists(tab.id))) return; // closed again at once
    if (!inFront) await backToFront(tab.id);
    await claimTab(clientId, tab.id);
    for (const fn of [...childHooks]) fn(clientId, { tabId: tab.id, url: tab.url });
  }

  const tellsOpener = () => !!api()?.webNavigation?.onCreatedNavigationTarget;

  function install() {
    const c = api();
    if (!c?.tabs) return;
    const onNewTab = (tab) => void onTabCreated(tab).catch(() => {});
    try {
      c.tabs.onRemoved?.addListener((tabId) => {
        onTabRemoved(tabId);
        acting.delete(tabId);
      });
      c.tabs.onActivated?.addListener(onTabActivated);
      c.windows?.onRemoved?.addListener((windowId) => front.delete(windowId));
      // tabs.onCreated is no proof of who opened a tab. Chromium names the tab in front as the
      // opener, also of one the user opens with Cmd+T, and of one a page in the background
      // opens; Firefox names none for a popup. This event comes only when a page opened it.
      if (tellsOpener()) {
        c.webNavigation.onCreatedNavigationTarget.addListener((d) => onNewTab({ id: d.tabId, openerTabId: d.sourceTabId, url: d.url }));
      } else {
        c.tabs.onCreated?.addListener(onNewTab);
      }
      c.tabGroups?.onRemoved?.addListener((g) => onGroupRemoved(g.id));
    } catch (_) {}
    frontKnown = Promise.resolve(c.tabs.query?.({ active: true }))
      .then((tabs) => {
        for (const t of tabs || []) if (!front.has(t.windowId)) front.set(t.windowId, { tabId: t.id, before: undefined });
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
    releaseAll,
    releaseAdopted,
    closeManagedTab,
    keepManagedTab,
    sweepIdle,
    onTabRemoved,
    onTabCreated,
    keepWindow,
    ACTED_MS,
    actsOn,
    childOf,
    openedFrom,
    onChildTab,
    onGroupRemoved,
  };
})();
