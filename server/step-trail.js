/**
 * Step trail: a low-resolution screenshot after every action of a session,
 * kept in a temp directory and deleted when the session ends.
 *
 * The extension captures a small JPEG after each action and sends it here as
 * a STEP_FRAME. Frames live under
 *
 *   <AUTODOM_STEPS_DIR or os.tmpdir()>/autodom-steps-<uid>/<client>/NNNNNN.jpg
 *   client: the client id, or the tag of a session (sessionTag)
 *                                                                    NNNNNN.json
 *
 * and are read back by the `step_trail` tool. Nothing here is a log to keep:
 * the directory goes away on finish_session, when the client disconnects,
 * when the process exits, after an idle TTL, and on "Clear temp".
 *
 * Frames show page content, so the store is strict about what it writes and
 * where: the root is created 0700 and must be a real directory owned by the
 * current user (never a symlink someone else planted), client ids are
 * validated and never become a path outside the root, files are 0600, frames
 * are checked for an image magic number and a size cap, and a ring bounds
 * both frame count and total bytes.
 */
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sessionTag } from "./sessions.js";

export const STEP_LIMITS = Object.freeze({
  maxFrames: 200,
  minFrames: 10,
  maxFramesCap: 500,
  maxBytes: 24 * 1024 * 1024, // per client
  maxTotalBytes: 96 * 1024 * 1024, // across every client
  maxFrameBytes: 512 * 1024,
  idleMs: 15 * 60 * 1000,
  staleStartupMs: 60 * 60 * 1000,
});

const CLIENT_RE = /^[A-Za-z0-9_.:-]{1,64}$/;
const FRAME_RE = /^(\d{6})\.(jpg|png|webp)$/;
const MIMES = Object.freeze({ "image/jpeg": "jpg", "image/png": "png", "image/webp": "webp" });
const EXT_MIME = Object.freeze({ jpg: "image/jpeg", png: "image/png", webp: "image/webp" });

const uidOf = () => (typeof process.getuid === "function" ? process.getuid() : null);

export function defaultStepsRoot(env = process.env) {
  const base = env.AUTODOM_STEPS_DIR ? String(env.AUTODOM_STEPS_DIR) : tmpdir();
  return join(base, `autodom-steps-${uidOf() ?? "user"}`);
}

// The image really is what its mime says. Rejects a frame that is not an
// image at all, whatever the extension asked for.
function magicMatches(mime, buf) {
  if (buf.length < 12) return false;
  if (mime === "image/jpeg") return buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff;
  if (mime === "image/png") return buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47;
  if (mime === "image/webp") return buf.toString("latin1", 0, 4) === "RIFF" && buf.toString("latin1", 8, 12) === "WEBP";
  return false;
}

// Drop the query and fragment: they carry tokens, search terms, ids. A URL that
// is not an address (data:, javascript:, blob:, mailto:, ...) is all content, so
// only its scheme is kept. Same rule as the extension, applied again here
// because the server does not trust what it is sent.
const MAX_URL = 300;
const ADDRESS_SCHEMES = new Set(["http:", "https:", "ws:", "wss:", "ftp:", "file:", "chrome:", "chrome-extension:", "edge:", "about:"]);
export function sanitizeUrl(raw) {
  const s = String(raw ?? "");
  try {
    const u = new URL(s);
    if (!ADDRESS_SCHEMES.has(u.protocol)) return u.protocol + "…";
    if (u.protocol === "about:") return "about:" + u.pathname.slice(0, 40);
    const head = u.protocol === "file:" ? "file://" : u.origin !== "null" ? u.origin : u.protocol + "//" + u.host;
    return (head + u.pathname).slice(0, MAX_URL);
  } catch (_) {
    const scheme = /^([a-z][a-z0-9+.-]*:)/i.exec(s.trim());
    if (scheme && !ADDRESS_SCHEMES.has(scheme[1].toLowerCase())) return scheme[1].toLowerCase() + "…";
    return s.split(/[?#]/)[0].slice(0, MAX_URL);
  }
}

const clean = (v, max) =>
  String(v ?? "")
    // control characters never belong in a label
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001f\u007f]/g, " ")
    .slice(0, max);

const padN = (n) => String(n).padStart(6, "0");

export function createStepTrail({
  root = defaultStepsRoot(),
  maxFrames = STEP_LIMITS.maxFrames,
  maxBytes = STEP_LIMITS.maxBytes,
  maxTotalBytes = STEP_LIMITS.maxTotalBytes,
  // How many bytes of new frames between checks of the total (it reads every
  // session's folder, so not on every write).
  totalCheckEvery = 2 * 1024 * 1024,
  maxFrameBytes = STEP_LIMITS.maxFrameBytes,
  idleMs = STEP_LIMITS.idleMs,
  now = Date.now,
  uid = uidOf(),
} = {}) {
  // Client ids this process wrote for, so process exit removes only its own.
  const written = new Set();
  // Last write per client: the idle TTL for a session that just stopped.
  const lastWrite = new Map();
  let rootChecked = false;
  let bytesSinceTotalCheck = 0;

  // The root must be a real directory owned by us: not a link, not another
  // user's. Checked on every write, because in a shared temp folder the
  // directory can be removed and recreated by someone else between writes.
  function rootIsSafe(st) {
    if (st.isSymbolicLink() || !st.isDirectory()) throw new Error("step trail root is not a plain directory");
    if (uid != null && st.uid !== uid) throw new Error("step trail root is owned by another user");
  }

  function ensureRoot() {
    if (rootChecked) {
      let st = null;
      try {
        st = lstatSync(root);
      } catch (_) {
        rootChecked = false; // removed underneath us: create it again below
      }
      if (st) {
        rootIsSafe(st); // a swapped-in link or foreign directory is refused, not re-trusted
        return;
      }
    }
    mkdirSync(root, { recursive: true, mode: 0o700 });
    const st = lstatSync(root);
    rootIsSafe(st);
    // mkdir's mode is masked by umask and ignored for an existing directory.
    try {
      chmodSync(root, 0o700);
    } catch (_) {}
    rootChecked = true;
  }

  // A client id becomes a directory name only after validation. Names made of
  // dots would resolve to the parent directory.
  function safeClient(clientId) {
    // A string only: a number or object would be coerced into a plausible name.
    const id = typeof clientId === "string" ? clientId : "";
    if (!CLIENT_RE.test(id) || /^\.+$/.test(id)) throw new Error("invalid client id");
    return /^ses_/.test(id) ? sessionTag(id) : id.replace(/:/g, "_");
  }
  const clientDir = (clientId) => join(root, safeClient(clientId));

  function frameFiles(dir) {
    let names;
    try {
      names = readdirSync(dir);
    } catch (_) {
      return [];
    }
    const out = [];
    for (const name of names) {
      const m = FRAME_RE.exec(name);
      if (!m) continue;
      let size = 0;
      try {
        size = statSync(join(dir, name)).size;
      } catch (_) {
        continue;
      }
      out.push({ n: Number(m[1]), name, ext: m[2], size });
    }
    return out.sort((a, b) => a.n - b.n);
  }

  function removeFrame(dir, f) {
    rmSync(join(dir, f.name), { force: true });
    rmSync(join(dir, padN(f.n) + ".json"), { force: true });
  }

  function trim(dir, limit) {
    let files = frameFiles(dir);
    let total = files.reduce((a, f) => a + f.size, 0);
    while (files.length > 1 && (files.length > limit || total > maxBytes)) {
      const oldest = files.shift();
      total -= oldest.size;
      removeFrame(dir, oldest);
    }
  }

  /**
   * frame: { clientId, n, tool, target, ok, ts, tabId, url, title, w, h,
   *          mime, data (base64), max }
   * Returns { ok: true, n, bytes } or { ok: false, error }.
   */
  function write(frame) {
    try {
      if (!frame || typeof frame !== "object") return { ok: false, error: "no frame" };
      const n = frame.n;
      if (!Number.isInteger(n) || n < 0 || n >= 1_000_000) return { ok: false, error: "bad step number" };
      const ext = MIMES[frame.mime];
      if (!ext) return { ok: false, error: "unsupported image type" };
      if (typeof frame.data !== "string" || !/^[A-Za-z0-9+/]+={0,2}$/.test(frame.data)) return { ok: false, error: "frame is not base64" };
      if (frame.data.length > Math.ceil((maxFrameBytes * 4) / 3) + 4) return { ok: false, error: "frame too large" };
      const buf = Buffer.from(frame.data, "base64");
      if (buf.length > maxFrameBytes) return { ok: false, error: "frame too large" };
      if (!magicMatches(frame.mime, buf)) return { ok: false, error: "not an image" };
      const dir = clientDir(frame.clientId);
      ensureRoot();
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      const base = padN(n);
      const meta = {
        n,
        tool: clean(frame.tool, 64),
        target: clean(frame.target, 200),
        ok: frame.ok !== false,
        ts: Number.isFinite(frame.ts) ? frame.ts : now(),
        tabId: Number.isInteger(frame.tabId) ? frame.tabId : null,
        url: sanitizeUrl(frame.url),
        title: clean(frame.title, 120),
        w: Number.isInteger(frame.w) ? frame.w : null,
        h: Number.isInteger(frame.h) ? frame.h : null,
        mime: frame.mime,
        bytes: buf.length,
      };
      // Write to a temp name and rename, so a reader never sees half a frame.
      const img = join(dir, `${base}.${ext}`);
      writeFileSync(img + ".tmp", buf, { mode: 0o600 });
      renameSync(img + ".tmp", img);
      writeFileSync(join(dir, base + ".json.tmp"), JSON.stringify(meta), { mode: 0o600 });
      renameSync(join(dir, base + ".json.tmp"), join(dir, base + ".json"));
      written.add(safeClient(frame.clientId));
      lastWrite.set(safeClient(frame.clientId), now());
      const limit = Math.min(STEP_LIMITS.maxFramesCap, Math.max(STEP_LIMITS.minFrames, Number.isInteger(frame.max) ? frame.max : maxFrames));
      trim(dir, limit);
      bytesSinceTotalCheck += buf.length;
      if (bytesSinceTotalCheck >= totalCheckEvery) {
        bytesSinceTotalCheck = 0;
        enforceTotalCap(safeClient(frame.clientId));
      }
      return { ok: true, n, bytes: buf.length };
    } catch (err) {
      return { ok: false, error: err?.message || String(err) };
    }
  }

  /** Steps of a client, oldest first. from/to are inclusive step numbers; last keeps the newest N. */
  function list(clientId, { from, to, last } = {}) {
    let dir;
    try {
      dir = clientDir(clientId);
    } catch (_) {
      return [];
    }
    let rows = [];
    for (const f of frameFiles(dir)) {
      let meta = null;
      try {
        meta = JSON.parse(readFileSync(join(dir, padN(f.n) + ".json"), "utf8"));
      } catch (_) {}
      rows.push({ n: f.n, tool: "", target: "", ok: true, ts: null, url: "", title: "", w: null, h: null, ...meta, bytes: f.size });
    }
    if (Number.isInteger(from)) rows = rows.filter((r) => r.n >= from);
    if (Number.isInteger(to)) rows = rows.filter((r) => r.n <= to);
    if (Number.isInteger(last) && last > 0) rows = rows.slice(-last);
    return rows;
  }

  /** One frame: { meta, data: Buffer, mime } or null. */
  function read(clientId, n) {
    if (!Number.isInteger(n) || n < 0) return null;
    let dir;
    try {
      dir = clientDir(clientId);
    } catch (_) {
      return null;
    }
    const f = frameFiles(dir).find((x) => x.n === n);
    if (!f) return null;
    try {
      const data = readFileSync(join(dir, f.name));
      let meta = {};
      try {
        meta = JSON.parse(readFileSync(join(dir, padN(n) + ".json"), "utf8"));
      } catch (_) {}
      return { meta: { ...meta, n }, data, mime: EXT_MIME[f.ext] };
    } catch (_) {
      return null;
    }
  }

  function dirStats(dir) {
    const files = frameFiles(dir);
    let bytes = files.reduce((a, f) => a + f.size, 0);
    // the .json sidecars are small but real
    try {
      for (const name of readdirSync(dir)) if (name.endsWith(".json")) bytes += statSync(join(dir, name)).size;
    } catch (_) {}
    return { frames: files.length, bytes };
  }

  /** Delete one client's frames. */
  function dropClient(clientId) {
    let dir;
    try {
      dir = clientDir(clientId);
    } catch (_) {
      return { freedBytes: 0, frames: 0 };
    }
    const { frames, bytes } = existsSync(dir) ? dirStats(dir) : { frames: 0, bytes: 0 };
    rmSync(dir, { recursive: true, force: true });
    const id = safeClient(clientId);
    written.delete(id);
    lastWrite.delete(id);
    return { freedBytes: bytes, frames };
  }

  function clientDirs() {
    try {
      return readdirSync(root, { withFileTypes: true })
        .filter((e) => e.isDirectory() && !e.isSymbolicLink())
        .map((e) => e.name);
    } catch (_) {
      return [];
    }
  }

  /** Delete every client's frames ("Clear temp"). */
  function dropAll() {
    let freedBytes = 0;
    let frames = 0;
    for (const name of clientDirs()) {
      const dir = join(root, name);
      const s = dirStats(dir);
      freedBytes += s.bytes;
      frames += s.frames;
      rmSync(dir, { recursive: true, force: true });
    }
    written.clear();
    lastWrite.clear();
    return { freedBytes, frames };
  }

  /**
   * Process exit: remove what this process wrote, optionally only the
   * sessions `keep(id)` says belong to it (ids are the on-disk names, ":"
   * mapped to "_"). A primary writes frames for its proxies' clients too;
   * those are removed by the proxy's CLIENT_GONE or the idle TTL, not by the
   * primary leaving. Synchronous.
   */
  function dropWrittenSync(mine = () => true) {
    for (const id of [...written]) {
      if (!mine(id)) continue;
      try {
        rmSync(join(root, id), { recursive: true, force: true });
      } catch (_) {}
      written.delete(id);
      lastWrite.delete(id);
    }
  }

  // Newest activity of a client dir: its newest file, or the dir itself.
  function lastActivity(dir) {
    let newest = 0;
    try {
      newest = statSync(dir).mtimeMs;
      for (const name of readdirSync(dir)) {
        const t = statSync(join(dir, name)).mtimeMs;
        if (t > newest) newest = t;
      }
    } catch (_) {}
    return newest;
  }

  /** Remove sessions with no activity for `olderThanMs`. Returns the removed client dirs. */
  function sweepIdle(olderThanMs = idleMs) {
    const cutoff = now() - olderThanMs;
    const removed = [];
    for (const name of clientDirs()) {
      const dir = join(root, name);
      const seen = Math.max(lastActivity(dir), lastWrite.get(name) || 0);
      if (seen < cutoff) {
        try {
          rmSync(dir, { recursive: true, force: true });
          written.delete(name);
          lastWrite.delete(name);
          removed.push(name);
        } catch (_) {}
      }
    }
    return removed;
  }

  // Over the total cap: remove whole sessions, least recently active first,
  // never the one that just wrote. Many clients (every scheduled script run is
  // its own) must not add up past the cap just because each is under its own.
  function enforceTotalCap(keepId) {
    const dirs = clientDirs().map((name) => {
      const dir = join(root, name);
      return { name, dir, bytes: dirStats(dir).bytes, seen: lastActivity(dir) };
    });
    let total = dirs.reduce((a, d) => a + d.bytes, 0);
    for (const d of dirs.filter((x) => x.name !== keepId).sort((a, b) => a.seen - b.seen)) {
      if (total <= maxTotalBytes) break;
      try {
        rmSync(d.dir, { recursive: true, force: true });
        written.delete(d.name);
        lastWrite.delete(d.name);
        total -= d.bytes;
      } catch (_) {}
    }
  }

  /** What is on disk now: { bytes, frames, clients }. */
  function usage() {
    let bytes = 0;
    let frames = 0;
    const names = clientDirs();
    for (const name of names) {
      const s = dirStats(join(root, name));
      bytes += s.bytes;
      frames += s.frames;
    }
    return { bytes, frames, clients: names.length };
  }

  return { root, write, list, read, dropClient, dropAll, dropWrittenSync, sweepIdle, usage, clientDir };
}
