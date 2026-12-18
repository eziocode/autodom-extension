// The folder AutoDOM owns (~/AutoDOM): where it is, what kind of install a server folder is,
// the install.json record, and the marker file the extension reads back. Pure helpers, Node
// built-ins only, so the launcher, the bridge and the updater can all import it.
import { readFileSync, writeFileSync, mkdirSync, existsSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { randomBytes } from "node:crypto";

export const MARKER_FILE = "install-marker.json";
const RECORD_FILE = "install.json";
const RECORD_FIELDS = ["launcherVersion", "source", "marker"];

/** The product's folder: AUTODOM_APP_DIR (resolved) when set, else <home>/AutoDOM. */
export function appDir(env = process.env, home = homedir()) {
  const override = env && env.AUTODOM_APP_DIR;
  return override ? resolve(override) : join(home, "AutoDOM");
}

/** "owned" (<appDir>/server), "clone" (a git checkout) or "bundle" (anything else). */
export function installKind(serverDir, { appDir: dir, isGit }) {
  if (resolve(serverDir) === join(resolve(dir), "server")) return "owned";
  return isGit ? "clone" : "bundle";
}

function emptyRecord() {
  return { launcherVersion: null, source: null, marker: null };
}

/** The record in <dir>/install.json; every field null when the file is missing or unreadable. */
export function readInstallRecord(dir) {
  const record = emptyRecord();
  try {
    const parsed = JSON.parse(readFileSync(join(dir, RECORD_FILE), "utf8"));
    if (parsed && typeof parsed === "object") {
      for (const key of RECORD_FIELDS) {
        if (typeof parsed[key] === "string") record[key] = parsed[key];
      }
    }
  } catch {
    // missing or unreadable: all null
  }
  return record;
}

/** Merge patch into <dir>/install.json, creating dir. Never throws. */
export function writeInstallRecord(dir, patch) {
  try {
    const next = readInstallRecord(dir);
    for (const key of RECORD_FIELDS) {
      if (patch && typeof patch[key] === "string") next[key] = patch[key];
    }
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, RECORD_FILE), JSON.stringify(next, null, 2) + "\n");
  } catch {
    // best effort
  }
}

/**
 * The record's marker (a 32-hex-char one is created and saved when absent), also written to
 * <dir>/extension/install-marker.json when that file is missing or differs. Null, writing
 * nothing, when <dir>/extension/manifest.json does not exist.
 */
export function ensureInstallMarker(dir) {
  try {
    const extDir = join(dir, "extension");
    if (!existsSync(join(extDir, "manifest.json"))) return null;
    let marker = readInstallRecord(dir).marker;
    if (!marker) {
      marker = randomBytes(16).toString("hex");
      writeInstallRecord(dir, { marker });
    }
    const file = join(extDir, MARKER_FILE);
    let current = null;
    try {
      current = JSON.parse(readFileSync(file, "utf8"))?.marker ?? null;
    } catch {
      // missing or unreadable: rewrite
    }
    if (current !== marker) writeFileSync(file, JSON.stringify({ marker }));
    return marker;
  } catch {
    return null;
  }
}

const SEMVER = /^(\d+)\.(\d+)\.(\d+)$/;

/** True only when both are X.Y.Z strings and launcherVersion < minLauncher (numeric per part). */
export function launcherTooOld(launcherVersion, minLauncher) {
  if (typeof launcherVersion !== "string" || typeof minLauncher !== "string") return false;
  const a = SEMVER.exec(launcherVersion);
  const b = SEMVER.exec(minLauncher);
  if (!a || !b) return false;
  for (let i = 1; i <= 3; i++) {
    const d = Number(a[i]) - Number(b[i]);
    if (d !== 0) return d < 0;
  }
  return false;
}
