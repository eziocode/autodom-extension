import { execFile } from "node:child_process";
import { createHash, createPublicKey, sign, verify } from "node:crypto";
import { access, cp, mkdir, open, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { dirname, join, relative, resolve as resolvePath } from "node:path";
import { inflateRawSync } from "node:zlib";
import { buildChildEnv } from "./cli-resolver.js";

export const MAX_UPDATE_BYTES = 50 * 1024 * 1024;

export function compareExtensionVersions(left, right) {
  const leftParts = String(left).split(".").map(Number);
  const rightParts = String(right).split(".").map(Number);
  const length = Math.max(leftParts.length, rightParts.length);
  for (let index = 0; index < length; index += 1) {
    const difference = (leftParts[index] || 0) - (rightParts[index] || 0);
    if (difference !== 0) return Math.sign(difference);
  }
  return 0;
}

// ── Signed updates ────────────────────────────────────────────
// The checksums in updates.json come from the same place as the download, so they only show that it
// arrived whole. Who may change what installs run is decided by a signature: the maintainer signs
// each release with a key that is not on GitHub (scripts/sign-release.mjs), and an install takes only
// what a key in its own server/update-keys.json signed.
//
//   updates-signed.json  { payload: "<updates.json plus commit, as text>", signatures: [{ key, sig }] }
//
// Everything lives in this file because scripts/update-unpacked.mjs loads only this one.

const SIGNED_AS = "autodom-update-v1\n"; // so a signature is good for nothing else
const updateKeyId = (key) => createHash("sha256").update(Buffer.from(key, "base64")).digest("hex").slice(0, 16);

/** `update`: updates.json's content plus `commit`. `privateKey`: an Ed25519 KeyObject. */
export function signUpdate(update, privateKey) {
  const payload = JSON.stringify(update);
  const key = createPublicKey(privateKey).export({ type: "spki", format: "der" }).toString("base64");
  return { payload, signatures: [{ key: updateKeyId(key), sig: sign(null, Buffer.from(SIGNED_AS + payload), privateKey).toString("base64") }] };
}

/** The signed update. Throws unless one of `keys` (base64 SPKI) signed exactly this text. */
export function verifyUpdate(doc, keys) {
  const payload = doc?.payload;
  const signatures = Array.isArray(doc?.signatures) ? doc.signatures : [];
  if (typeof payload === "string") {
    const text = Buffer.from(SIGNED_AS + payload);
    for (const key of keys) {
      const sig = signatures.find((s) => s?.key === updateKeyId(key))?.sig;
      if (typeof sig !== "string") continue;
      try {
        const publicKey = createPublicKey({ key: Buffer.from(key, "base64"), format: "der", type: "spki" });
        if (publicKey.asymmetricKeyType === "ed25519" && verify(null, text, publicKey, Buffer.from(sig, "base64"))) return JSON.parse(payload);
      } catch {}
    }
  }
  throw new Error("This update is not signed with a key that this install knows. Nothing was changed.");
}

/** The keys an install accepts, from its server folder. A file that cannot be read is an error, not "no keys". */
export async function readUpdateKeys(serverDir) {
  const path = join(serverDir, "update-keys.json");
  let text;
  try {
    text = await readFile(path, "utf8");
  } catch (err) {
    if (err?.code === "ENOENT") return [];
    throw err;
  }
  let keys = null;
  try {
    keys = JSON.parse(text).keys;
  } catch {}
  if (!Array.isArray(keys) || keys.some((k) => typeof k !== "string")) throw new Error(`${path} is damaged. Reinstall AutoDOM.`);
  return keys;
}

/**
 * The update to install: { metadata, waiting }. With keys, only a signed one; `waiting` is a newer version
 * that is published and not signed yet. fetchJson(url) gives the parsed file, or null when there is none.
 */
export async function loadUpdate({ metadataUrl, keys, fetchJson }) {
  if (!keys.length) {
    const metadata = await fetchJson(metadataUrl);
    if (!metadata) throw new Error("updates.json was not found");
    return { metadata, waiting: null };
  }
  const [doc, published] = await Promise.all([
    fetchJson(metadataUrl.replace(/updates\.json$/, "updates-signed.json")),
    fetchJson(metadataUrl).catch(() => null),
  ]);
  const newest = /^\d+(\.\d+){2,3}$/.test(String(published?.version)) ? String(published.version) : null;
  if (!doc) throw new Error(notSignedYet(newest));
  const metadata = verifyUpdate(doc, keys);
  return { metadata, waiting: newest && compareExtensionVersions(newest, metadata.version) > 0 ? newest : null };
}

export function notSignedYet(version) {
  return `${version ? `v${version}` : "The update"} is published, but not signed yet. Try again later.`;
}

export function validateUpdateMetadata(metadata, expectedExtensionId) {
  const version = String(metadata?.version || "");
  const url = String(metadata?.artifacts?.zip?.url || "");
  const sha256 = String(metadata?.artifacts?.zip?.sha256 || "").toLowerCase();
  const expectedUrl =
    `https://github.com/eziocode/autodom-extension/releases/download/v${version}/` +
    `autodom-chrome-${version}.zip`;
  if (
    metadata?.schemaVersion !== 1 ||
    metadata?.extensionId !== expectedExtensionId ||
    !/^\d+\.\d+\.\d+(\.\d+)?$/.test(version) ||
    url !== expectedUrl ||
    !/^[a-f0-9]{64}$/.test(sha256)
  ) {
    throw new Error("Published update metadata failed validation");
  }
  return { version, url, sha256 };
}

// ── Share-bundle (server + extension) updates ─────────────────
// The release publishes autodom-<version>-share.zip next to the Chrome zip:
// the full install (server/ and extension/). Older releases have no such
// artifact, so its metadata is optional and validated separately from the
// Chrome zip that validateUpdateMetadata() guards.
export function bundleArtifact(metadata) {
  const share = metadata?.artifacts?.share;
  if (share === undefined || share === null) return null;
  const version = String(metadata?.version || "");
  const url = String(share?.url || "");
  const sha256 = String(share?.sha256 || "").toLowerCase();
  const expectedUrl =
    `https://github.com/eziocode/autodom-extension/releases/download/v${version}/` +
    `autodom-${version}-share.zip`;
  if (url !== expectedUrl || !/^[a-f0-9]{64}$/.test(sha256)) {
    throw new Error("Published share-bundle metadata failed validation");
  }
  return { url, sha256 };
}

/**
 * The bundle zip holds one top-level folder, autodom-<version>-share/.
 * Find it (never trust a path from the archive beyond that) and make sure
 * both halves are for the version we asked for and complete enough to run.
 */
export async function locateStagedBundle(
  stagingDir,
  expectedVersion,
  fsApi = { access, readFile },
) {
  const root = join(stagingDir, `autodom-${expectedVersion}-share`);
  const readVersion = async (file) =>
    String(JSON.parse(await fsApi.readFile(file, "utf8")).version || "");
  const serverVersion = await readVersion(join(root, "server", "package.json"));
  if (serverVersion !== expectedVersion) {
    throw new Error(
      `Update bundle server version ${serverVersion || "(missing)"} does not match ${expectedVersion}`,
    );
  }
  for (const required of ["server/index.js", "server/self-restart.js", "server/update-utils.js", "server/automation-store.js", "server/har-export.js", "server/viewer-app.js", "server/atk/index.js", "server/codemode/index.js"]) {
    await fsApi.access(join(root, required));
  }
  await validateStagedExtension(join(root, "extension"), expectedVersion, fsApi);
  return { root, serverDir: join(root, "server"), extensionDir: join(root, "extension") };
}

/** Ignore only the release's own version; keep every dependency/integrity field. */
export async function lockfileHash(serverDir) {
  try {
    const raw = await readFile(join(serverDir, "package-lock.json"));
    let data = raw;
    try {
      const lock = JSON.parse(raw.toString("utf8"));
      if (lock && typeof lock === "object" && !Array.isArray(lock)) {
        delete lock.version;
        if (lock.packages?.[""]) delete lock.packages[""].version;
        data = JSON.stringify(lock);
      }
    } catch (_) {
      // Legacy/non-JSON locks can only reuse an exact byte-for-byte match.
    }
    return createHash("sha256").update(data).digest("hex");
  } catch (_) {
    return null;
  }
}

/** Do both server dirs pin exactly the same dependency tree? */
export async function dependenciesUnchanged(oldServerDir, newServerDir) {
  const [oldLock, newLock] = await Promise.all([
    lockfileHash(oldServerDir),
    lockfileHash(newServerDir),
  ]);
  return !!oldLock && oldLock === newLock;
}

export async function defaultRunCommand(command, args, { cwd, timeout = 180_000 } = {}) {
  // A bridge that the browser started has only the system folders on its PATH, and npm is not in them.
  const env = await buildChildEnv();
  return new Promise((resolve, reject) => {
    const win = process.platform === "win32";
    execFile(
      win && command === "npm" ? "npm.cmd" : command,
      args,
      { cwd, env, timeout, shell: win, windowsHide: true, maxBuffer: 8 * 1024 * 1024 },
      (error, stdout, stderr) => {
        if (error?.code === "ENOENT") {
          error.message = `${command} was not found on this computer, and this update needs it. Install Node.js (it brings npm), then try again.`;
          reject(error);
        } else if (error) {
          error.message = `${command} ${args.join(" ")}: ${String(stderr || error.message).trim().split("\n").slice(-3).join(" | ")}`;
          reject(error);
        } else {
          resolve({ stdout, stderr });
        }
      },
    );
  });
}

/** Install runtime dependencies from the lockfile (falls back to `install`). */
export async function installServerDependencies(serverDir, run = defaultRunCommand) {
  const flags = ["--omit=dev", "--no-audit", "--no-fund", "--silent"];
  try {
    await run("npm", ["ci", ...flags], { cwd: serverDir });
    return { method: "npm ci" };
  } catch (_) {
    await run("npm", ["install", ...flags], { cwd: serverDir });
    return { method: "npm install" };
  }
}

/**
 * Give a staged server/ its node_modules before it goes live. Reuse the
 * current install's when the dependency tree is unchanged (no network);
 * otherwise install from the new lockfile. A failure here aborts the update
 * while the old server is still untouched.
 */
export async function prepareStagedServerDependencies(
  { oldServerDir, newServerDir },
  { run = defaultRunCommand, copy = cp, exists = access } = {},
) {
  const oldModules = join(oldServerDir, "node_modules");
  let haveOld = true;
  try {
    await exists(oldModules);
  } catch (_) {
    haveOld = false;
  }
  if (haveOld && (await dependenciesUnchanged(oldServerDir, newServerDir))) {
    await copy(oldModules, join(newServerDir, "node_modules"), {
      recursive: true,
      verbatimSymlinks: true,
    });
    return { method: "reused" };
  }
  return installServerDependencies(newServerDir, run);
}

/**
 * Swap several directories as one unit: either every `staging` replaces its
 * `current`, or — if any step fails — everything already swapped is put back.
 */
export async function atomicReplaceDirectories(
  pairs,
  fsApi = { rename, rm },
) {
  const done = [];
  try {
    for (const pair of pairs) {
      await fsApi.rename(pair.currentDir, pair.backupDir);
      done.push(pair);
      await fsApi.rename(pair.stagingDir, pair.currentDir);
    }
  } catch (error) {
    for (const pair of done.reverse()) {
      // If the staging dir already went live, move it aside first.
      await fsApi.rm(pair.currentDir, { recursive: true, force: true }).catch(() => {});
      await fsApi.rename(pair.backupDir, pair.currentDir).catch(() => {});
    }
    throw error;
  }
  for (const pair of pairs) {
    await fsApi.rm(pair.backupDir, { recursive: true, force: true }).catch(() => {});
  }
}

export async function isGitWorktree(installRoot, fsApi = { access }) {
  try {
    await fsApi.access(join(installRoot, ".git"));
    return true;
  } catch (_) {
    return false;
  }
}

export async function validateStagedExtension(
  stagingDir,
  expectedVersion,
  fsApi = { access, readFile },
) {
  const manifest = JSON.parse(
    await fsApi.readFile(join(stagingDir, "manifest.json"), "utf8"),
  );
  if (String(manifest.version || "") !== expectedVersion) {
    throw new Error(
      `Update ZIP manifest version ${manifest.version || "(missing)"} does not match ${expectedVersion}`,
    );
  }
  for (const required of [
    "background/service-worker.js",
    "popup/popup.js",
    "common/webext-api.js",
  ]) {
    await fsApi.access(join(stagingDir, required));
  }
  return manifest;
}

export async function downloadVerifiedArchive(
  response,
  destination,
  expectedSha256,
  options = {},
) {
  if (!response?.ok || !response.body?.getReader) {
    throw new Error(`Update ZIP HTTP ${response?.status ?? "invalid response"}`);
  }
  const maxBytes = options.maxBytes || MAX_UPDATE_BYTES;
  const contentLength = Number.parseInt(
    response.headers?.get?.("content-length") || "0",
    10,
  );
  if (contentLength > maxBytes) {
    throw new Error("Update ZIP exceeds 50 MiB safety limit");
  }

  const output = await (options.openFile || open)(destination, "wx", 0o600);
  const reader = response.body.getReader();
  const hash = createHash("sha256");
  let downloaded = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      downloaded += value.length;
      if (downloaded > maxBytes) {
        await reader.cancel?.().catch?.(() => {});
        throw new Error("Update ZIP exceeds 50 MiB safety limit");
      }
      hash.update(value);
      await output.write(value);
      options.onProgress?.({ downloaded, contentLength });
    }
  } finally {
    await output.close();
  }

  const actualSha256 = hash.digest("hex");
  if (actualSha256 !== String(expectedSha256 || "").toLowerCase()) {
    throw new Error(
      `Update ZIP SHA-256 mismatch (${actualSha256} != ${expectedSha256})`,
    );
  }
  return { downloaded, contentLength, sha256: actualSha256 };
}

export async function atomicReplaceDirectory(
  currentDir,
  stagingDir,
  backupDir,
  fsApi = { rename, rm },
) {
  await fsApi.rename(currentDir, backupDir);
  try {
    await fsApi.rename(stagingDir, currentDir);
  } catch (error) {
    await fsApi.rename(backupDir, currentDir).catch(() => {});
    throw error;
  }
  // The new directory is already active. A best-effort cleanup failure must
  // not report the installation itself as failed.
  await fsApi.rm(backupDir, { recursive: true, force: true }).catch(() => {});
}

// ── Git-clone install support ─────────────────────────────────
// A `git clone` install is the documented consumer path, so it must be able
// to self-update. It is still not safe to blindly overwrite a clone: local
// commits or uncommitted work would be destroyed. `classifyInstallRoot`
// separates "a clone we may fast-forward to a release tag" from "someone's
// working copy, hands off".
export const OFFICIAL_REMOTE_PATTERN =
  /^(?:https:\/\/|git@|ssh:\/\/git@)github\.com[:/]eziocode\/autodom-extension(?:\.git)?\/?$/i;

export function defaultRunGit(args, cwd) {
  return new Promise((resolve, reject) => {
    execFile(
      "git",
      args,
      { cwd, timeout: 120_000, maxBuffer: 4 * 1024 * 1024 },
      (error, stdout, stderr) => {
        if (error) {
          error.stdout = String(stdout || "");
          error.stderr = String(stderr || "");
          reject(error);
          return;
        }
        resolve(String(stdout || ""));
      },
    );
  });
}

export async function classifyInstallRoot(
  installRoot,
  runGit = defaultRunGit,
  fsApi = { access },
) {
  if (!(await isGitWorktree(installRoot, fsApi))) {
    return { kind: "bundle" };
  }

  try {
    const toplevel = (await runGit(["rev-parse", "--show-toplevel"], installRoot)).trim();
    // A nested repo (installRoot inside some *other* checkout) is not ours to
    // move. Compare resolved paths so a symlinked install root still matches.
    if (!toplevel || resolvePath(toplevel) !== resolvePath(installRoot)) {
      return {
        kind: "git",
        clean: false,
        remoteOk: false,
        head: "",
        error: `${installRoot} is not the root of its Git repository (${toplevel || "unknown"}).`,
      };
    }

    // Tracked changes only. Untracked files (server/node_modules, scratch
    // notes, .DS_Store) exist in every real install and are not work a tag
    // checkout can destroy — refusing on them would block everyone.
    const status = (
      await runGit(["status", "--porcelain", "--untracked-files=no"], installRoot)
    ).trim();
    const head = (await runGit(["rev-parse", "HEAD"], installRoot)).trim();

    let remoteUrl = "";
    try {
      remoteUrl = (await runGit(["remote", "get-url", "origin"], installRoot)).trim();
    } catch (_) {
      remoteUrl = "";
    }

    return {
      kind: "git",
      clean: status.length === 0,
      remoteOk: OFFICIAL_REMOTE_PATTERN.test(remoteUrl),
      head,
      remoteUrl,
      error: null,
    };
  } catch (error) {
    return {
      kind: "git",
      clean: false,
      remoteOk: false,
      head: "",
      error: `git inspection failed: ${error?.message || error}`,
    };
  }
}

export async function gitUpdateToTag(
  installRoot,
  version,
  runGit = defaultRunGit,
  { commit: signed = null } = {},
) {
  if (!/^\d+\.\d+\.\d+(\.\d+)?$/.test(String(version || ""))) {
    throw new Error(`Refusing to check out malformed version "${version}"`);
  }
  const tag = `v${version}`;
  await runGit(["fetch", "--tags", "--force", "origin"], installRoot);
  // Fail before touching the worktree if the release tag was never pushed.
  const commit = (await runGit(["rev-parse", `${tag}^{commit}`], installRoot)).trim();
  if (signed && commit !== signed) {
    throw new Error(`The commit that ${tag} points at is not the signed one. Nothing was changed.`);
  }
  // Deliberately not --force: after the tracked-clean check above, the only
  // thing left that a checkout could clobber is an untracked file colliding
  // with a release path. Plain checkout makes Git refuse that instead of
  // silently overwriting it.
  await runGit(
    ["-c", "advice.detachedHead=false", "checkout", signed || tag],
    installRoot,
  );
  return { tag, commit };
}

// ── ZIP extraction ────────────────────────────────────────────
// Deliberately dependency-free. The `extract-zip`/`fd-slicer` stack this
// replaced hangs on Node >= 24 for any entry larger than a single stream
// chunk, which silently broke share-bundle updates. Release archives are
// produced by `zip -qr`, so only "stored" and "deflate" need supporting, and
// they are small enough (bounded by MAX_UPDATE_BYTES) to hold in memory.
const ZIP_EOCD_SIGNATURE = 0x06054b50;
const ZIP_CENTRAL_SIGNATURE = 0x02014b50;
const ZIP_LOCAL_SIGNATURE = 0x04034b50;
const ZIP_METHOD_STORED = 0;
const ZIP_METHOD_DEFLATE = 8;

function findEndOfCentralDirectory(buffer) {
  // The EOCD is at the tail, after a comment of at most 0xffff bytes.
  const minOffset = Math.max(0, buffer.length - 0xffff - 22);
  for (let offset = buffer.length - 22; offset >= minOffset; offset -= 1) {
    if (
      buffer.readUInt32LE(offset) === ZIP_EOCD_SIGNATURE &&
      offset + 22 + buffer.readUInt16LE(offset + 20) === buffer.length
    ) return offset;
  }
  throw new Error("Not a ZIP archive (no end-of-central-directory record)");
}

export function parseZipEntries(buffer) {
  const eocd = findEndOfCentralDirectory(buffer);
  const entryCount = buffer.readUInt16LE(eocd + 10);
  const directoryOffset = buffer.readUInt32LE(eocd + 16);
  if (entryCount === 0xffff || directoryOffset === 0xffffffff) {
    throw new Error("ZIP64 archives are not supported");
  }

  const directorySize = buffer.readUInt32LE(eocd + 12);
  const directoryEnd = directoryOffset + directorySize;
  if (
    buffer.readUInt16LE(eocd + 4) !== 0 ||
    buffer.readUInt16LE(eocd + 6) !== 0 ||
    buffer.readUInt16LE(eocd + 8) !== entryCount ||
    directoryEnd !== eocd
  ) throw new Error("Corrupt or multi-disk ZIP central directory");

  const entries = [];
  let cursor = directoryOffset;
  for (let index = 0; index < entryCount; index += 1) {
    if (cursor + 46 > directoryEnd || buffer.readUInt32LE(cursor) !== ZIP_CENTRAL_SIGNATURE) {
      throw new Error(`Corrupt ZIP central directory at entry ${index}`);
    }
    const method = buffer.readUInt16LE(cursor + 10);
    const compressedSize = buffer.readUInt32LE(cursor + 20);
    const uncompressedSize = buffer.readUInt32LE(cursor + 24);
    const nameLength = buffer.readUInt16LE(cursor + 28);
    const extraLength = buffer.readUInt16LE(cursor + 30);
    const commentLength = buffer.readUInt16LE(cursor + 32);
    const externalAttributes = buffer.readUInt32LE(cursor + 38);
    const localOffset = buffer.readUInt32LE(cursor + 42);
    if (cursor + 46 + nameLength + extraLength + commentLength > directoryEnd) {
      throw new Error(`Corrupt ZIP central directory at entry ${index}`);
    }
    if (buffer.readUInt16LE(cursor + 8) & 1) {
      throw new Error("Encrypted ZIP entries are not supported");
    }
    if (localOffset + 30 > directoryOffset) {
      throw new Error("Corrupt ZIP local header offset");
    }
    const name = buffer.toString("utf8", cursor + 46, cursor + 46 + nameLength);
    const unixMode = (externalAttributes >>> 16) & 0xffff;
    entries.push({
      name,
      method,
      compressedSize,
      uncompressedSize,
      localOffset,
      directoryOffset,
      isDirectory: name.endsWith("/"),
      // S_IFLNK. Symlinks in an update archive are never legitimate.
      isSymlink: (unixMode & 0xf000) === 0xa000,
    });
    cursor += 46 + nameLength + extraLength + commentLength;
  }
  if (cursor !== directoryEnd) throw new Error("Corrupt ZIP central directory size");
  return entries;
}

export function readZipEntryData(buffer, entry) {
  if (buffer.readUInt32LE(entry.localOffset) !== ZIP_LOCAL_SIGNATURE) {
    throw new Error(`Corrupt ZIP local header for ${entry.name}`);
  }
  const nameLength = buffer.readUInt16LE(entry.localOffset + 26);
  const extraLength = buffer.readUInt16LE(entry.localOffset + 28);
  const start = entry.localOffset + 30 + nameLength + extraLength;
  if (start + entry.compressedSize > entry.directoryOffset) {
    throw new Error(`Truncated ZIP entry data for ${entry.name}`);
  }
  const raw = buffer.subarray(start, start + entry.compressedSize);

  let data;
  if (entry.method === ZIP_METHOD_STORED) {
    data = raw;
  } else if (entry.method === ZIP_METHOD_DEFLATE) {
    // The advertised size is untrusted. Bound inflation before allocating
    // the full output, including when the entry lies about its size.
    data = inflateRawSync(raw, { maxOutputLength: Math.max(1, entry.uncompressedSize) });
  } else {
    throw new Error(
      `Unsupported ZIP compression method ${entry.method} for ${entry.name}`,
    );
  }
  if (data.length !== entry.uncompressedSize) {
    throw new Error(
      `ZIP entry ${entry.name} expanded to ${data.length} bytes, expected ${entry.uncompressedSize}`,
    );
  }
  return data;
}

// Rejects anything that would land outside `destDir` — absolute paths, `..`
// traversal, and symlinks — before a single byte is written.
function resolveZipEntryPath(destDir, name) {
  if (/^(?:[/\\]|[A-Za-z]:)/.test(name) || name.includes("\\")) {
    throw new Error(`Refusing ZIP entry outside the target directory: ${name}`);
  }
  if (name.includes("\0")) {
    throw new Error(`Refusing ZIP entry with a NUL byte in its name`);
  }
  const target = resolvePath(destDir, name);
  const rel = relative(destDir, target);
  if (rel === "" || rel.startsWith("..") || resolvePath(destDir, rel) !== target) {
    throw new Error(`Refusing ZIP entry outside the target directory: ${name}`);
  }
  return target;
}

export async function extractZipArchive(archivePath, destDir, options = {}) {
  const maxBytes = options.maxBytes || MAX_UPDATE_BYTES;
  if ((await stat(archivePath)).size > MAX_UPDATE_BYTES) {
    throw new Error("Update ZIP exceeds 50 MiB safety limit");
  }
  const buffer = await readFile(archivePath);
  if (buffer.length > MAX_UPDATE_BYTES) throw new Error("Update ZIP exceeds 50 MiB safety limit");
  const entries = parseZipEntries(buffer);

  let total = 0;
  const targets = new Set();
  for (const entry of entries) {
    const target = resolveZipEntryPath(destDir, entry.isDirectory ? entry.name.slice(0, -1) : entry.name);
    if (targets.has(target)) throw new Error(`Duplicate ZIP entry: ${entry.name}`);
    targets.add(target);
    if (entry.isSymlink) {
      throw new Error(`Refusing symlink in update archive: ${entry.name}`);
    }
    total += entry.uncompressedSize;
    if (total > maxBytes) {
      throw new Error("Update archive expands beyond the size safety limit");
    }
  }

  let written = 0;
  for (const entry of entries) {
    if (entry.isDirectory) {
      await mkdir(resolveZipEntryPath(destDir, entry.name.slice(0, -1)), {
        recursive: true,
      });
      continue;
    }
    const target = resolveZipEntryPath(destDir, entry.name);
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, readZipEntryData(buffer, entry), { mode: 0o644 });
    written += 1;
  }
  return { entries: written, bytes: total };
}
