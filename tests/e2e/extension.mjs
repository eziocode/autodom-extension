// The extension under test: a build in a temporary folder, then one copy per
// session with AutoDOM's default ports replaced by that session's port.
//
// The copy matters. A test Chrome has AutoDOM's real extension ID, so an
// unchanged build would link to the machine's live bridge on 9876 as soon as
// it starts, before any test could write a port to its storage.
import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, extname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const LIVE_PORT = /(?<!\d)(?:987[6-9]|9880)(?!\d)/g;
const isLive = (port) => port >= 9876 && port <= 9880;

// A page of the extension's own, for reaching extension APIs from a test.
export const EXTENSION_PAGE = "e2e-blank.html";
export const NATIVE_HELPER = "com.autodom.bridge";
export const NATIVE_HELPER_SETUP = join(ROOT, "scripts", "native-host-install.mjs");

// Builds in a copy of the sources, because the build script writes to dist/
// next to itself. Returns { chrome, firefox } folders.
export function buildExtensions(workDir) {
  const root = join(workDir, "build");
  mkdirSync(root, { recursive: true });
  for (const dir of ["extension", "scripts"]) cpSync(join(ROOT, dir), join(root, dir), { recursive: true });
  execFileSync(process.execPath, [join(root, "scripts", "build-extensions.mjs")], { stdio: ["ignore", "ignore", "inherit"] });
  return { chrome: join(root, "dist", "chrome"), firefox: join(root, "dist", "firefox") };
}

function* scripts(dir) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) yield* scripts(path);
    else if ([".js", ".html"].includes(extname(entry.name))) yield path;
  }
}

export function copyForPort(source, target, port) {
  if (!Number.isInteger(port) || port < 1024 || isLive(port)) throw new Error(`port ${port} is not one the system gave for this test`);
  if (!existsSync(join(source, "manifest.json"))) throw new Error(`no built extension in ${source}`);
  cpSync(source, target, { recursive: true });
  for (const file of scripts(target)) {
    const before = readFileSync(file, "utf8");
    const after = before.replace(LIVE_PORT, String(port));
    if (after !== before) writeFileSync(file, after);
  }
  assertNoLivePorts(target, port);
  writeFileSync(join(target, EXTENSION_PAGE), "<!doctype html><title>e2e</title>\n");
  return target;
}

/** Before a browser starts: throws unless the folder is a copyForPort() one. */
export function assertTestCopy(dir) {
  const live = [...scripts(dir)].filter((file) => readFileSync(file, "utf8").match(LIVE_PORT));
  if (live.length || !existsSync(join(dir, EXTENSION_PAGE))) {
    throw new Error(`${dir} is not a copy for a test port, so its AutoDOM could link to the machine's own bridge (9876-9880). Make one with copyForPort().`);
  }
}

// The two files that open sockets must name this session's port and no live one.
function assertNoLivePorts(dir, port) {
  for (const name of ["background/service-worker.js", "popup/popup.js"]) {
    const source = readFileSync(join(dir, name), "utf8");
    const live = source.match(LIVE_PORT);
    if (live) throw new Error(`${name} still names a live port: ${[...new Set(live)].join(", ")}`);
    if (!source.includes(String(port))) throw new Error(`${name} does not name port ${port}; did the default port move?`);
  }
}
