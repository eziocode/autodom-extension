// The secret between the parts of AutoDOM on one machine: the server that owns the port makes
// a token, and only programs of the same user can read it. Whoever links shows that they know
// it; a browser and the server do so without sending it (linkProof).
//
// The token lies in two files, both for this user only: the lock file in the temp folder, which
// every version reads, and ~/.autodom/run/bridge-<port>.json. The second is there because the browser's
// helper and an IDE's server can have different temp folders. It ignores AUTODOM_HOME, which
// the browser does not know either. So a test needs a home of its own; without one it is refused
// (guardTest) before anything is written.
import { createHmac, randomBytes, timingSafeEqual } from "crypto";
import { closeSync, constants, fchmodSync, fstatSync, lstatSync, openSync, promises as fs, readdirSync, readFileSync, rmSync } from "fs";
import { homedir, tmpdir } from "os";
import { dirname, join } from "path";
import { guardTest } from "./native-host-install.js";

export const TOKEN_LIFE_MS = 12 * 60 * 60 * 1000;
export const TOKEN_GRACE_MS = 60 * 1000; // for a program that has just read the one before

const CHALLENGE = /^[0-9a-f]{64}$/;
const CHROME_ORIGIN = /^chrome-extension:\/\/[a-p]{32}$/;
const FIREFOX_ORIGIN = /^moz-extension:\/\/[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
export const isFirefoxOrigin = (origin) => typeof origin === "string" && FIREFOX_ORIGIN.test(origin);
const isExtensionOrigin = (origin) => typeof origin === "string" && (CHROME_ORIGIN.test(origin) || isFirefoxOrigin(origin));
const ROLES = new Set(["browser", "server"]);

export const newChallenge = () => randomBytes(32).toString("hex");

function sameText(a, b) {
  if (typeof a !== "string" || typeof b !== "string" || !b) return false;
  const [x, y] = [Buffer.from(a), Buffer.from(b)];
  return x.length === y.length && timingSafeEqual(x, y);
}

/**
 * What one side of a link answers to the other's challenge. Good for this role, port, origin and
 * challenge only. null when any of them is malformed.
 */
export function linkProof(token, role, { port, origin, challenge }) {
  if (!token || !ROLES.has(role) || !Number.isInteger(port) || port <= 0) return null;
  if (!isExtensionOrigin(origin)) return null;
  if (typeof challenge !== "string" || !CHALLENGE.test(challenge)) return null;
  // A JSON list, so no two inputs give the same text.
  return createHmac("sha256", token).update(JSON.stringify(["autodom-link", role, port, origin, challenge])).digest("hex");
}

/** The server's token. `fixed` is one the user set (AUTODOM_TOKEN): it never changes by itself. */
export function createToken({ fixed = "", now = Date.now, graceMs = TOKEN_GRACE_MS } = {}) {
  let token = fixed || randomBytes(32).toString("hex");
  let before = null; // { token, until }
  const valid = () => (before && now() < before.until ? [token, before.token] : [token]);
  return {
    fixed: !!fixed,
    current: () => token,
    matches: (candidate) => valid().some((t) => sameText(candidate, t)),
    proves: (role, facts, proof) => valid().some((t) => sameText(proof, linkProof(t, role, facts))),
    /** A new token. grace: false ends the old one at once. False when the token is fixed. */
    rotate({ grace = true } = {}) {
      if (fixed) return false;
      before = grace ? { token, until: now() + graceMs } : null;
      token = randomBytes(32).toString("hex");
      return true;
    },
  };
}

export function bridgeLockPath(port) {
  return join(tmpdir(), `autodom-bridge-${port}.json`);
}

export function linkFilePath(port) {
  return join(homedir(), ".autodom", "run", `bridge-${port}.json`);
}

/**
 * The text of a file that only this user can have written, else null: not a link, not another
 * user's, not writable by others. The temp folder is shared on Linux, so anybody could leave one there.
 */
export function readOwnFile(path, { uid = process.getuid?.() } = {}) {
  let fd;
  try {
    if (!lstatSync(path).isFile()) return null;
    fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW || 0));
    const st = fstatSync(fd);
    if (!st.isFile() || (uid !== undefined && (st.uid !== uid || st.mode & 0o022))) return null;
    return readFileSync(fd, "utf8");
  } catch {
    return null;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

export function readOwnJson(path) {
  try {
    return JSON.parse(readOwnFile(path));
  } catch {
    return null;
  }
}

/**
 * A log to append to, for this user only, or null when that cannot be had: the path is a link, or
 * somebody else's file. An older one that others can read is narrowed.
 */
export function openOwnLog(path) {
  let fd;
  try {
    const { O_APPEND, O_CREAT, O_WRONLY, O_NOFOLLOW = 0 } = constants;
    fd = openSync(path, O_WRONLY | O_CREAT | O_APPEND | O_NOFOLLOW, 0o600);
    const st = fstatSync(fd);
    const uid = process.getuid?.();
    if (!st.isFile() || (uid !== undefined && st.uid !== uid)) throw new Error("not ours");
    if (uid !== undefined && st.mode & 0o077) fchmodSync(fd, 0o600);
    return fd;
  } catch {
    if (fd !== undefined) closeSync(fd);
    return null;
  }
}

/** Written beside the target and renamed over it, so a reader never sees half a file. */
export async function writeOwnFile(path, data) {
  const tmp = `${path}.${process.pid}.tmp`;
  await fs.rm(tmp, { force: true });
  try {
    // wx: never into a file or through a link that is already there.
    await fs.writeFile(tmp, data, { mode: 0o600, flag: "wx" });
    await fs.rename(tmp, path);
  } catch (err) {
    await fs.rm(tmp, { force: true }).catch(() => {});
    throw err;
  }
}

const guard = (path) => guardTest([path], process.env, false, "write into the home folder of this machine");

export async function writeLinkFile(port, { pid, token }) {
  const path = linkFilePath(port);
  guard(path);
  await fs.mkdir(dirname(path), { recursive: true, mode: 0o700 });
  await writeOwnFile(path, JSON.stringify({ pid, port, token }));
}

/** Removes it; with `pid`, only when that process wrote it. */
export function removeLinkFile(port, pid) {
  const path = linkFilePath(port);
  if (pid !== undefined && readOwnJson(path)?.pid !== pid) return;
  guard(path);
  rmSync(path, { force: true });
}

// A process of another user under that number is not our server.
function isOurProcess(pid) {
  try {
    return Number.isInteger(pid) && pid > 0 && process.kill(pid, 0);
  } catch {
    return false;
  }
}

/** The ports of this user's running servers. */
export async function runningPorts() {
  let names = [];
  try {
    names = readdirSync(dirname(linkFilePath(0)));
  } catch {}
  const ports = names.map((n) => Number(/^bridge-(\d+)\.json$/.exec(n)?.[1])).filter(Boolean);
  const running = await Promise.all(ports.map(readBridgeSecret));
  return ports.filter((_, i) => running[i]).sort((a, b) => a - b);
}

/** { pid, port, token } of the running server on `port`, or null. */
export async function readBridgeSecret(port) {
  for (const path of [linkFilePath(port), bridgeLockPath(port)]) {
    const found = readOwnJson(path);
    if (found?.token && found.port === port && isOurProcess(found.pid)) return { pid: found.pid, port, token: found.token };
  }
  return null;
}
