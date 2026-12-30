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
    if (s.groupId == null) return null;
    try {
      const { windowId } = await api().tabGroups.get(s.groupId);
      const win = await api().windows.get?.(windowId).catch(() => null);
      return (win?.type ?? "normal") === "normal" ? windowId : null;
    } catch (_) {
      return null;
    }
  }

  // Put a tab into this client's group, creating the group on first use.
  // Grouping is best-effort: pinned tabs and popup windows can't be
  // grouped, but the tab stays tracked so release() still cleans it up.
  // One tab after the other, or two opened at the same time would each make a group.
  function groupTab(s, tabId) {
    const mine = (s.grouping ?? Promise.resolve()).then(() => intoGroup(s, tabId));
    s.grouping = mine;
    return mine;
  }
  async function intoGroup(s, tabId) {
    try {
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
        const word = await wordOf(fn(tabId), `Tab ${tabId}`);
        if (word) problems.push(word);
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
          await newGroup(tabId, origin.group);
        }
        await api()
          .tabs.move(tabId, { windowId: origin.windowId, index: origin.index })
          .catch(() => {});
      } catch (_) {}
    }
    return true;
  }

  // Close tabs, but never leave a window empty (that would close the
  // window and look like the browser quit): open a background about:blank
  // replacement first, same guard close_tab has. A tab the browser will not
  // close without the user stays open; `refused` is then the { error } for the tool.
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
      let total = count;
      try {
        total = (await api().tabs.query({ windowId })).length;
      } catch (_) {}
      if (total <= count && !globalThis.AutoDOMBrowser?.isViewportWindow?.(windowId)) {
        try {
          const blank = await api().tabs.create({
            windowId,
            url: "about:blank",
            active: false,
          });
          blanks.set(windowId, blank?.id);
        } catch (_) {
          // Can't guarantee the window survives — leave its tabs alone.
          for (const t of tabs.filter((x) => x.windowId === windowId)) {
            alive.splice(alive.indexOf(t.id), 1);
          }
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
    for (const [tabId, origin] of s.adopted) {
      if (await restoreAdopted(tabId, origin, problems)) restored.push(tabId);
    }
    const { closed, refused } = await closeTabs([...s.owned]);
    await persist();
    return { closed, restored, ...(refused && { refused }), ...(await said()) };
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

  // Pages our tabs open (target=_blank, window.open) belong to the session
  // too, otherwise they'd outlive release().
  function onTabCreated(tab) {
    const opener = tab?.openerTabId;
    if (opener == null) return;
    for (const [clientId, s] of clients) {
      if (s.owned.has(opener) && !s.owned.has(tab.id)) {
        claimTab(clientId, tab.id).catch(() => {});
        return;
      }
    }
  }

  function install() {
    const c = api();
    if (!c || !supported()) return;
    try {
      c.tabs.onRemoved?.addListener(onTabRemoved);
      c.tabs.onCreated?.addListener(onTabCreated);
      c.tabGroups.onRemoved?.addListener((g) => onGroupRemoved(g.id));
    } catch (_) {}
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
    releaseAll,
    releaseAdopted,
    closeManagedTab,
    keepManagedTab,
    sweepIdle,
    onTabRemoved,
    onTabCreated,
    onGroupRemoved,
  };
})();
