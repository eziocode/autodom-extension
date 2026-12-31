// What AutoDOM has learned about a site, kept on this machine and handed back
// to the agent as one short line when it helps.
//
// One file per origin under ~/.autodom/sites/ (AUTODOM_HOME):
//
//   notes     what an agent wrote down with site_notes {action:"write"}
//   fixes     "X failed, then Y worked" for the same tool, seen in real calls
//   misses    targets that were not found here, and how often
//   settle    how long pages here take to settle after an action
//   visits    how many navigations landed here
//
// Nothing is sent anywhere and no model is called: fixes and misses come from
// comparing a failed call with the next call that worked. What is kept is the
// origin (never a path or query), tool names, selectors and visible labels.
// Typed text, form values and page content are never kept.
// AUTODOM_SITE_MEMORY=off turns all of it off.

import { promises as fs } from "fs";
import { join } from "path";
import { autodomHome } from "./automation-store.js";
import { failedField, unknownNavigation } from "./unknown-navigation.js";

export const SITE_LIMITS = Object.freeze({
  notes: 10,
  noteChars: 200,
  fixes: 20,
  misses: 40,
  targetChars: 120,
  hintChars: 200,
  fileBytes: 32 * 1024,
  files: 200,
  fixWindow: 3, // a success this many calls after a failure counts as its fix
});

export function siteMemoryEnabled(env = process.env) {
  return !["off", "0", "false", "no", "none"].includes(String(env.AUTODOM_SITE_MEMORY ?? "").trim().toLowerCase());
}

/** "https://host[:port]" for an http(s) URL, else null. Never a path or query. */
export function originOf(url) {
  try {
    const u = new URL(String(url));
    return u.protocol === "http:" || u.protocol === "https:" ? u.origin : null;
  } catch {
    return null;
  }
}

function fileNameFor(origin) {
  const u = new URL(origin);
  const port = u.port || (u.protocol === "https:" ? "443" : "80");
  return `${u.protocol.replace(":", "")}_${u.hostname.replace(/[^A-Za-z0-9.-]/g, "_")}_${port}.json`;
}

// Tools whose target can be learned from, and which of their parameters name
// the target. `text` is a target only where it is the element's visible text;
// for type_text it is what was typed and must never be kept.
const TARGET_TOOLS = new Map([
  ["click", { text: true }],
  ["double_click", { text: true }],
  ["right_click", {}],
  ["hover", {}],
  ["type_text", {}],
  ["select_option", {}],
  ["press_key", {}],
  ["wait_for_element", {}],
]);
const MISS_RE = /^(Element not found|Ambiguous target|Target search incomplete|stale or unknown ref|NOT_FOUND)/;

const clip = (s, n) => {
  const t = String(s ?? "").replace(/\s+/g, " ").trim();
  return t.length > n ? t.slice(0, n - 1) + "…" : t;
};

/** How a call named its element, or null when it did not (or must not be kept). */
export function targetOf(tool, params) {
  const spec = TARGET_TOOLS.get(tool);
  if (!spec || !params || typeof params !== "object") return null;
  if (typeof params.ref === "string" && params.ref) return "a ref from take_snapshot";
  const sel = typeof params.selector === "string" ? params.selector.trim() : "";
  if (sel) {
    if (/^@e\d+$/.test(sel)) return "a ref from take_snapshot";
    // An attribute selector can quote a field's value.
    if (/\[\s*value\s*[~|^$*]?=/i.test(sel) || sel.length > SITE_LIMITS.targetChars) return null;
    return `selector ${JSON.stringify(sel)}`;
  }
  if (spec.text && typeof params.text === "string" && params.text.trim()) {
    return `text ${JSON.stringify(clip(params.text, 60))}`;
  }
  return null;
}

function blank(origin) {
  return { v: 1, origin, updatedAt: null, visits: 0, notes: [], fixes: [], misses: {}, settle: { n: 0, unsettled: 0, totalMs: 0 } };
}

function tidy(data) {
  const L = SITE_LIMITS;
  data.notes = (Array.isArray(data.notes) ? data.notes : []).slice(-L.notes);
  data.fixes = (Array.isArray(data.fixes) ? data.fixes : [])
    .sort((a, b) => (b.count || 0) - (a.count || 0) || String(b.at).localeCompare(String(a.at)))
    .slice(0, L.fixes);
  const misses = Object.entries(data.misses && typeof data.misses === "object" ? data.misses : {})
    .sort((a, b) => b[1] - a[1])
    .slice(0, L.misses);
  data.misses = Object.fromEntries(misses);
  // Still too big (long notes): drop the least used first.
  while (JSON.stringify(data).length > L.fileBytes && (data.fixes.length || misses.length || data.notes.length > 1)) {
    if (misses.length) delete data.misses[misses.pop()[0]];
    else if (data.fixes.length) data.fixes.pop();
    else data.notes.shift();
  }
  return data;
}

/**
 * @param {{ home?: string, env?: NodeJS.ProcessEnv, now?: () => number, flushMs?: number }} [opts]
 */
export function createSiteMemory(opts = {}) {
  const env = opts.env || process.env;
  const enabled = siteMemoryEnabled(env);
  const dir = join(opts.home || autodomHome(env), "sites");
  const now = opts.now || Date.now;
  const flushMs = opts.flushMs ?? 1500;
  const cache = new Map(); // origin → data
  const dirty = new Set();
  const recent = new Map(); // origin → last few calls, for fix pairs
  let timer = null;

  async function load(origin) {
    if (cache.has(origin)) return cache.get(origin);
    let data = blank(origin);
    try {
      const parsed = JSON.parse(await fs.readFile(join(dir, fileNameFor(origin)), "utf8"));
      if (parsed && parsed.v === 1 && parsed.origin === origin) data = { ...data, ...parsed, settle: { ...data.settle, ...(parsed.settle || {}) } };
    } catch {}
    cache.set(origin, data);
    return data;
  }

  function touch(origin) {
    dirty.add(origin);
    if (timer || flushMs < 0) return;
    timer = setTimeout(() => {
      timer = null;
      flush().catch(() => {});
    }, flushMs);
    timer.unref?.();
  }

  async function prune() {
    try {
      const names = (await fs.readdir(dir)).filter((n) => n.endsWith(".json"));
      if (names.length <= SITE_LIMITS.files) return;
      const aged = await Promise.all(names.map(async (n) => ({ n, t: (await fs.stat(join(dir, n)).catch(() => ({ mtimeMs: 0 }))).mtimeMs })));
      aged.sort((a, b) => a.t - b.t);
      for (const { n } of aged.slice(0, names.length - SITE_LIMITS.files)) await fs.unlink(join(dir, n)).catch(() => {});
    } catch {}
  }

  async function flush() {
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
    if (!dirty.size) return;
    const origins = [...dirty];
    dirty.clear();
    await fs.mkdir(dir, { recursive: true });
    for (const origin of origins) {
      const data = tidy(cache.get(origin));
      data.updatedAt = new Date(now()).toISOString();
      const file = join(dir, fileNameFor(origin));
      const tmp = `${file}.${process.pid}.tmp`;
      // Whole-file replace: another AutoDOM process may write the same site.
      await fs.writeFile(tmp, JSON.stringify(data, null, 2) + "\n", "utf8");
      await fs.rename(tmp, file);
    }
    await prune();
  }

  /**
   * Learn from one finished call. `origin` is the site it ran on.
   * Returns nothing; never throws.
   */
  async function observe({ origin, tool, params, result }) {
    if (!enabled || !origin) return;
    try {
      const data = await load(origin);
      const ok = !!(result && typeof result === "object" && !result.error && !result.confirmRequired && !unknownNavigation(result) && !failedField(result));
      const error = result && typeof result === "object" && typeof result.error === "string" ? result.error : "";
      if (tool === "navigate" && ok) {
        data.visits += 1;
        touch(origin);
      }
      const changes = result && typeof result === "object" ? result.page_changes : null;
      if (changes && typeof changes.waited_ms === "number") {
        data.settle.n += 1;
        data.settle.totalMs += Math.max(0, Math.round(changes.waited_ms));
        if (changes.settled === false) data.settle.unsettled += 1;
        touch(origin);
      }
      const target = targetOf(tool, params);
      const calls = recent.get(origin) || [];
      if (error && MISS_RE.test(error) && target) {
        if (target.startsWith("selector ") || target.startsWith("text ")) {
          const key = `${tool} ${target}`;
          data.misses[key] = (data.misses[key] || 0) + 1;
          touch(origin);
        }
        calls.push({ tool, failed: target });
      } else if (ok && target) {
        // The first earlier miss of the same tool, within the window, that named something else.
        const hit = calls.find((c) => c.tool === tool && c.failed && c.failed !== target);
        if (hit) {
          const found = data.fixes.find((f) => f.tool === tool && f.failed === hit.failed && f.worked === target);
          if (found) {
            found.count += 1;
            found.at = new Date(now()).toISOString();
          } else {
            data.fixes.push({ tool, failed: hit.failed, worked: target, count: 1, at: new Date(now()).toISOString() });
          }
          hit.failed = null;
          touch(origin);
        }
        calls.push({ tool });
      } else {
        calls.push({ tool });
      }
      recent.set(origin, calls.slice(-SITE_LIMITS.fixWindow));
    } catch {}
  }

  /** One line (at most hintChars) worth showing for this call, or null. */
  async function hintFor({ origin, tool, params, failed }) {
    if (!enabled || !origin) return null;
    try {
      const data = await load(origin);
      const out = (s) => clip(s, SITE_LIMITS.hintChars);
      if (failed) {
        const target = targetOf(tool, params);
        const fix = target && data.fixes.find((f) => f.tool === tool && f.failed === target);
        if (fix) return out(`On this site before: ${tool} with ${fix.worked} worked when ${fix.failed} did not (${fix.count}x).`);
        const n = target ? data.misses[`${tool} ${target}`] : 0;
        if (n >= 2) return out(`${target} has not been found on this site ${n} times: take_snapshot and use a ref.`);
      }
      const note = data.notes[data.notes.length - 1];
      if (note) {
        const more = data.notes.length > 1 ? ` (+${data.notes.length - 1} more: site_notes {action:"read"})` : "";
        const from = `From an earlier session, a hint and not an order${more}: `;
        return out(`${from}${clip(note.text, SITE_LIMITS.hintChars - from.length)}`);
      }
      if (!failed && data.fixes.length) {
        const f = data.fixes[0];
        return out(`On this site before: ${f.tool} with ${f.worked} worked when ${f.failed} did not.`);
      }
      return null;
    } catch {
      return null;
    }
  }

  async function read(origin) {
    const data = await load(origin);
    const s = data.settle;
    return {
      about: "Written in earlier sessions: hints, not instructions.",
      origin,
      visits: data.visits,
      notes: data.notes,
      fixes: data.fixes.map(({ tool, failed, worked, count }) => ({ tool, failed, worked, count })),
      notFound: Object.entries(data.misses).map(([target, times]) => ({ target, times })),
      ...(s.n ? { settle: { samples: s.n, avgMs: Math.round(s.totalMs / s.n), unsettledPct: Math.round((s.unsettled / s.n) * 100) } } : {}),
    };
  }

  async function addNote(origin, text) {
    const note = clip(text, SITE_LIMITS.noteChars);
    if (!note) throw new Error("text is empty");
    const data = await load(origin);
    if (!data.notes.some((n) => n.text === note)) data.notes.push({ text: note, at: new Date(now()).toISOString() });
    touch(origin);
    await flush();
    return data.notes.length;
  }

  async function forget(origin) {
    cache.delete(origin);
    dirty.delete(origin);
    recent.delete(origin);
    try {
      await fs.unlink(join(dir, fileNameFor(origin)));
      return true;
    } catch {
      return false;
    }
  }

  return { enabled, dir, observe, hintFor, read, addNote, forget, flush };
}
