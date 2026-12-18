/**
 * AutoDOM bridge - browser registry.
 *
 * Several browsers can be linked to one bridge at once; exactly one is
 * "active". This module is the pure state machine that decides which, and
 * which browser each agent client is bound to. It owns no sockets and no
 * timers: the caller reports link / unlink / window changes and drives
 * tick(), which applies takeovers whose grace period has passed and lets
 * idle client bindings lapse.
 *
 * "Present" = linked and has a window. A browser is "gone" when a tick finds
 * it unlinked for at least graceMs, or without a window for at least graceMs
 * while another present browser exists (a lone windowless browser is never
 * gone). Gone browsers' clients are told once, then move to the active one;
 * a browser id that links again before that takes its clients back.
 *
 * After a restart the remembered browser (the chosen one, else the last
 * active one) is waited for: until it links, or graceMs has passed, no other
 * browser becomes active by linking.
 */

import { readFileSync, writeFileSync } from "node:fs";

export const TAKEOVER_GRACE_MS = 5000;
export const BINDING_IDLE_MS = 300000;

export function createBrowserRegistry({
  now = Date.now,
  graceMs = TAKEOVER_GRACE_MS,
  chosen = null,
  lastActive = null,
  saveChosen = () => {},
  saveActive = () => {},
  onChange = () => {},
  onClients = () => {},
  bindingIdleMs = BINDING_IDLE_MS,
  isBusy = () => false,
} = {}) {
  let chosenId = chosen;
  let activeId = null;
  let seq = 0;
  // The browser to wait for after a restart, and when the wait started.
  const expected = chosen ?? lastActive;
  const createdAt = now();
  let everActive = false;
  // instanceId -> { instanceId, label, hasWindow, linked, gone, unlinkedAt,
  //                 noWindowAt, linkOrder, lastActive }
  const browsers = new Map();
  // clientId -> { instanceId, closed, usedAt }
  const clients = new Map();

  const isPresent = (b) => b.linked && b.hasWindow;
  const waiting = () => expected != null && !everActive && now() - createdAt < graceMs;

  function snapshot() {
    return JSON.stringify([activeId, list()]);
  }

  function list() {
    const seen = new Map();
    return [...browsers.values()].map((b) => {
      const base = b.label || "Browser";
      const n = (seen.get(base) || 0) + 1;
      seen.set(base, n);
      return {
        instanceId: b.instanceId,
        label: n === 1 ? base : `${base} ${n}`,
        state: b.instanceId === activeId ? "active" : "standby",
        hasWindow: b.hasWindow,
      };
    });
  }

  function setActive(id) {
    if (activeId === id) return;
    const prev = browsers.get(activeId);
    if (prev) prev.lastActive = ++seq;
    activeId = id;
    if (id != null) {
      everActive = true;
      saveActive(id);
    }
  }

  // chosen, else most recently active, else linked first
  function pick(candidates) {
    if (candidates.length === 0) return null;
    const c = candidates.find((b) => b.instanceId === chosenId);
    if (c) return c;
    return [...candidates].sort((a, b) => b.lastActive - a.lastActive || a.linkOrder - b.linkOrder)[0];
  }

  function takeover() {
    let next = pick([...browsers.values()].filter(isPresent));
    if (!next) {
      next = pick([...browsers.values()].filter((b) => b.linked));
      if (next) next.gone = false; // last one standing is never gone
    }
    setActive(next ? next.instanceId : null);
  }

  // Immediate rules, applied after every report: fill an empty active slot
  // from the present browsers (only the remembered one while waiting after a
  // restart), and let a present chosen browser win.
  function settle() {
    const cur = browsers.get(activeId);
    if (!cur) {
      activeId = null;
      if (waiting()) {
        const want = browsers.get(expected);
        if (want && isPresent(want)) setActive(expected);
        return;
      }
      const next = pick([...browsers.values()].filter(isPresent));
      if (next) setActive(next.instanceId);
      return;
    }
    const want = browsers.get(chosenId);
    if (want && isPresent(want) && activeId !== chosenId) setActive(chosenId);
  }

  function changed(before) {
    if (snapshot() !== before) onChange();
  }

  function markClosed(instanceId) {
    let any = false;
    for (const c of clients.values()) {
      if (c.instanceId === instanceId && !c.closed) {
        c.closed = true;
        any = true;
      }
    }
    if (any) onClients(instanceId);
  }

  // A browser id that links again takes back the clients whose "closed"
  // notice for it has not been reported yet.
  function reclaim(instanceId) {
    let any = false;
    for (const c of clients.values()) {
      if (c.instanceId === instanceId && c.closed) {
        c.closed = false;
        any = true;
      }
    }
    if (any) onClients(instanceId);
  }

  // Bindings unused for bindingIdleMs lapse (a call in flight counts as use);
  // closed-flag entries that old are dropped.
  function expireIdle(t) {
    const touched = new Set();
    for (const [clientId, c] of [...clients]) {
      if (t - c.usedAt < bindingIdleMs || isBusy(clientId)) continue;
      clients.delete(clientId);
      if (!c.closed) touched.add(c.instanceId);
    }
    for (const id of touched) onClients(id);
  }

  return {
    link(instanceId, { label, hasWindow } = {}) {
      const before = snapshot();
      let b = browsers.get(instanceId);
      const relinked = !b || !b.linked;
      if (!b) {
        b = { instanceId, label: label || "", hasWindow: true, linked: true, gone: false,
              unlinkedAt: null, noWindowAt: null, linkOrder: ++seq, lastActive: 0 };
        browsers.set(instanceId, b);
      }
      b.linked = true;
      b.unlinkedAt = null;
      if (label !== undefined) b.label = label || "";
      if (hasWindow !== undefined) {
        const has = hasWindow !== false;
        if (has !== b.hasWindow) b.noWindowAt = has ? null : now();
        b.hasWindow = has;
        if (has) b.gone = false;
      }
      if (relinked) reclaim(instanceId);
      settle();
      changed(before);
    },

    unlink(instanceId) {
      const b = browsers.get(instanceId);
      if (!b || !b.linked) return;
      b.linked = false;
      b.unlinkedAt = now();
    },

    setHasWindow(instanceId, hasWindow) {
      const b = browsers.get(instanceId);
      if (!b) return;
      const before = snapshot();
      const has = hasWindow !== false;
      if (has !== b.hasWindow) b.noWindowAt = has ? null : now();
      b.hasWindow = has;
      if (has) b.gone = false;
      settle();
      changed(before);
    },

    choose(instanceId) {
      const b = browsers.get(instanceId);
      if (!b || !b.linked) return false;
      const before = snapshot();
      chosenId = instanceId;
      b.gone = false;
      setActive(instanceId);
      saveChosen(instanceId);
      changed(before);
      return true;
    },

    // Move a browser to a new id, keeping everything about it and every
    // client bound to it. A remembered choice is never rewritten.
    rename(fromId, toId) {
      if (fromId === toId || !browsers.has(fromId) || browsers.has(toId)) return false;
      const before = snapshot();
      const entries = [...browsers];
      browsers.clear();
      for (const [id, b] of entries) {
        if (id === fromId) {
          b.instanceId = toId;
          browsers.set(toId, b);
        } else {
          browsers.set(id, b);
        }
      }
      if (activeId === fromId) {
        activeId = toId;
        saveActive(toId);
      }
      let moved = false;
      for (const c of clients.values()) {
        if (c.instanceId === fromId) {
          c.instanceId = toId;
          moved = true;
        }
      }
      if (moved) onClients(toId);
      settle();
      changed(before);
      return true;
    },

    tick() {
      const before = snapshot();
      const t = now();
      for (const b of [...browsers.values()]) {
        if (!b.linked) {
          if (t - b.unlinkedAt >= graceMs) {
            browsers.delete(b.instanceId);
            markClosed(b.instanceId);
          }
        } else if (!b.hasWindow && !b.gone && t - b.noWindowAt >= graceMs &&
                   [...browsers.values()].some((o) => o !== b && isPresent(o))) {
          b.gone = true;
          markClosed(b.instanceId);
        }
      }
      expireIdle(t);
      const cur = browsers.get(activeId);
      if (waiting()) settle();
      else if (!cur || cur.gone) takeover();
      else settle();
      changed(before);
    },

    active: () => activeId,
    chosen: () => chosenId,
    list,

    bind(clientId) {
      const c = clients.get(clientId);
      if (c) {
        if (c.closed) {
          clients.delete(clientId);
          return { instanceId: null, closed: true };
        }
        c.usedAt = now();
        return { instanceId: c.instanceId, closed: false };
      }
      if (activeId === null) return { instanceId: null, closed: false };
      clients.set(clientId, { instanceId: activeId, closed: false, usedAt: now() });
      onClients(activeId);
      return { instanceId: activeId, closed: false };
    },

    // Pin a client to a named browser (a request that started inside it),
    // replacing any earlier binding. Any browser in the registry counts,
    // including a linked one that lost its window. false and no change when
    // unknown.
    bindTo(clientId, instanceId) {
      if (!browsers.has(instanceId)) return false;
      const prev = clients.get(clientId);
      clients.set(clientId, { instanceId, closed: false, usedAt: now() });
      if (prev && !prev.closed && prev.instanceId === instanceId) return true;
      if (prev && !prev.closed) onClients(prev.instanceId);
      onClients(instanceId);
      return true;
    },

    boundTo(clientId) {
      const c = clients.get(clientId);
      return c && !c.closed ? c.instanceId : null;
    },

    release(clientId) {
      const c = clients.get(clientId);
      if (!c) return;
      clients.delete(clientId);
      if (!c.closed) onClients(c.instanceId);
    },

    clientsOn(instanceId) {
      return [...clients].filter(([, c]) => c.instanceId === instanceId && !c.closed).map(([id]) => id);
    },
  };
}

// The state file: { instanceId: <chosen or null>, lastActive: <id or null> }.
// An older file holds only { instanceId }.
export function loadState(file) {
  const id = (v) => (typeof v === "string" && v ? v : null);
  try {
    const data = JSON.parse(readFileSync(file, "utf8"));
    return { chosen: id(data?.instanceId), lastActive: id(data?.lastActive) };
  } catch {
    return { chosen: null, lastActive: null };
  }
}

export function saveStateTo(file, { chosen = null, lastActive = null } = {}) {
  try {
    writeFileSync(file, JSON.stringify({ instanceId: chosen, lastActive }));
  } catch {
    // best effort: a missed save only means the state is not remembered
  }
}

export function loadChosen(file) {
  return loadState(file).chosen;
}

export function saveChosenTo(file, instanceId) {
  try {
    writeFileSync(file, JSON.stringify({ instanceId }));
  } catch {
    // best effort: a missed save only means the choice is not remembered
  }
}
