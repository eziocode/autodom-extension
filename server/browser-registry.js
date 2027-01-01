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
 * A session lives in one browser, and that browser knows it. After a restart
 * this module does not, until the browser announces its sessions: announce()
 * binds them, and homeWait() says how long that may still take. A session does
 * not move: while its browser is not linked isAway() is true, for awayMs at most.
 *
 * After a restart the remembered browser (the chosen one, else the last
 * active one) is waited for: until it links, or graceMs has passed, no other
 * browser becomes active by linking.
 */

import { readFileSync, writeFileSync } from "node:fs";
import { sessionTag } from "./sessions.js";

export const TAKEOVER_GRACE_MS = 5000;
// As long as the extension keeps an idle client (DEFAULT_IDLE_MS in tab-isolation.js).
export const BINDING_IDLE_MS = 1800000;
// How long a linked browser has to announce its sessions. After a reload the
// extension first waits a second to learn whether the browser was started.
export const ANNOUNCE_MS = 3000;
// As long as the extension keeps a session without a link (DISCONNECT_MS there).
export const SESSION_AWAY_MS = 120000;
const OVER_MAX = 500;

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
  awayMs = SESSION_AWAY_MS,
  isSession = () => false,
} = {}) {
  let chosenId = chosen;
  let activeId = null;
  let seq = 0;
  // The browser to wait for after a restart, and when the wait started.
  const expected = chosen ?? lastActive;
  const createdAt = now();
  let portSince = createdAt; // browsers can link from here on
  const overIds = new Set(); // sessions a browser said are over, the newest OVER_MAX
  let everActive = false;
  // instanceId -> { instanceId, label, hasWindow, linked, gone, unlinkedAt,
  //                 noWindowAt, linkOrder, lastActive, linkedAt, announced }
  const browsers = new Map();
  // clientId -> { instanceId, closed, usedAt, announced, awaySince }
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
        ...b.about,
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

  // awaySince: when its link was lost; a session is not told before awayMs.
  function markClosed(instanceId, awaySince = null) {
    let any = false;
    for (const [id, c] of clients) {
      if (c.instanceId === instanceId && !c.closed) {
        if (awaySince !== null && isSession(id)) {
          c.awaySince = awaySince;
          continue;
        }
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

  // Any browser in the registry counts, including a linked one that lost its
  // window. false and no change when unknown.
  function bindTo(clientId, instanceId, announced = false) {
    if (!browsers.has(instanceId)) return false;
    const prev = clients.get(clientId);
    clients.set(clientId, { instanceId, closed: false, usedAt: now(), announced, awaySince: null });
    if (prev && !prev.closed && prev.instanceId === instanceId) return true;
    if (prev && !prev.closed) onClients(prev.instanceId);
    onClients(instanceId);
    return true;
  }

  function release(clientId) {
    const c = clients.get(clientId);
    if (!c) return;
    clients.delete(clientId);
    if (!c.closed) onClients(c.instanceId);
  }

  function noteOver(clientId) {
    overIds.delete(clientId);
    overIds.add(clientId);
    if (overIds.size > OVER_MAX) overIds.delete(overIds.values().next().value);
  }

  // Bindings unused for bindingIdleMs lapse (a call in flight counts as use);
  // closed-flag entries that old are dropped.
  function expireIdle(t) {
    const touched = new Set();
    for (const [clientId, c] of [...clients]) {
      // The browser says itself when a session or an announced client is over.
      const kept = !c.closed && (c.announced || isSession(clientId));
      if (t - c.usedAt < bindingIdleMs || kept || isBusy(clientId)) continue;
      clients.delete(clientId);
      if (!c.closed) touched.add(c.instanceId);
    }
    for (const id of touched) onClients(id);
  }

  return {
    // about: what only Firefox says of its add-on, { install, version, siteAccess }.
    link(instanceId, { label, hasWindow, about = {} } = {}) {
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
      b.about = about;
      if (relinked) {
        b.linkedAt = now();
        b.announced = false;
      }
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

    setAbout(instanceId, about) {
      const b = browsers.get(instanceId);
      if (b) b.about = about; // nobody but the status reads it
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
            markClosed(b.instanceId, b.unlinkedAt);
          }
        } else if (!b.hasWindow && !b.gone && t - b.noWindowAt >= graceMs &&
                   [...browsers.values()].some((o) => o !== b && isPresent(o))) {
          b.gone = true;
          markClosed(b.instanceId);
        }
      }
      for (const c of clients.values()) {
        if (browsers.has(c.instanceId)) c.awaySince = null;
        else if (c.awaySince !== null && t - c.awaySince >= awayMs) c.closed = true;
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

    // fresh: a session that has not begun. It has nothing in a browser that closed.
    bind(clientId, { fresh = false } = {}) {
      const c = clients.get(clientId);
      if (c && fresh && activeId !== null && activeId !== c.instanceId && !browsers.get(c.instanceId)?.linked) {
        release(clientId);
      } else if (c) {
        if (c.closed) {
          clients.delete(clientId);
          return { instanceId: null, closed: true };
        }
        c.usedAt = now();
        return { instanceId: c.instanceId, closed: false };
      }
      if (activeId === null) return { instanceId: null, closed: false };
      clients.set(clientId, { instanceId: activeId, closed: false, usedAt: now(), announced: false, awaySince: null });
      onClients(activeId);
      return { instanceId: activeId, closed: false };
    },

    // Pin a client to a named browser (a request that started inside it),
    // replacing any earlier binding.
    bindTo: (clientId, instanceId) => bindTo(clientId, instanceId),

    // This process owns the port from now on.
    portTaken() {
      portSince = now();
    },

    // The clients a browser has, all of them: these go to it, and one bound to it
    // that it does not name is over there. Not one that works in another linked
    // browser by now. `over`: sessions that ended there.
    announce(instanceId, clientIds, over = []) {
      const b = browsers.get(instanceId);
      if (!b) return;
      b.announced = true;
      over.forEach(noteOver);
      const here = new Set(clientIds);
      for (const [id, c] of [...clients]) {
        if (c.instanceId === instanceId && c.announced && !here.has(id) && !isBusy(id)) release(id);
      }
      for (const id of here) {
        overIds.delete(id);
        const c = clients.get(id);
        if (c && !c.closed && c.instanceId !== instanceId && browsers.get(c.instanceId)?.linked) continue;
        bindTo(id, instanceId, true);
      }
    },

    // Its browser said that this session is over.
    over(clientId) {
      noteOver(clientId);
      release(clientId);
    },

    // For a session that began earlier: ms until no browser can still announce it.
    // 0 when its browser is known, or nothing is to be waited for.
    homeWait(clientId) {
      if (clients.has(clientId) || overIds.has(clientId)) return 0;
      // Right after a start its browser may not have linked yet.
      let until = portSince + graceMs;
      for (const b of browsers.values()) if (b.linked && !b.announced) until = Math.max(until, b.linkedAt + ANNOUNCE_MS);
      return Math.max(0, until - now());
    },

    // The session with this tag (sessions.js); one nobody knows gets an id nobody has.
    byTag(tag) {
      for (const ids of [clients.keys(), overIds.keys()]) for (const id of ids) if (sessionTag(id) === tag) return id;
      return `ses_${tag}`;
    },

    // Is this session in a browser that is not linked now but may come back? No other
    // one is to be asked: it would say that there is no such session.
    isAway(clientId) {
      if (!isSession(clientId)) return false;
      const c = clients.get(clientId);
      if (c) return !c.closed && !browsers.get(c.instanceId)?.linked;
      if (overIds.has(clientId) || now() - portSince >= awayMs) return false;
      // An older extension announces nothing: only asking it tells.
      const linkedNow = [...browsers.values()].filter((b) => b.linked);
      return linkedNow.length > 0 && linkedNow.every((b) => b.announced);
    },

    boundTo(clientId) {
      const c = clients.get(clientId);
      return c && !c.closed ? c.instanceId : null;
    },

    release,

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
