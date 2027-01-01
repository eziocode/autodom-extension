// Everything a run creates, so it can be removed however the run ends.
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const children = new Set();
const folders = new Set(); // every one this run made, also those removed again

// Spawn with `detached: true` so the whole process group can be stopped.
export function track(child) {
  children.add(child);
  child.once("exit", () => children.delete(child));
  return child;
}

export function tempDir(prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  folders.add(dir);
  return dir;
}

export function removeDir(dir) {
  try {
    // macOS puts "nobody may delete this" on the Library folder of a new home.
    if (process.platform === "darwin") execFileSync("chmod", ["-RN", dir], { stdio: "ignore" });
  } catch (_) {}
  try {
    // A browser can still be writing its profile for a moment after it exits.
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  } catch (_) {
    // Tried again when the run exits.
  }
}

export function killGroup(child, signal = "SIGKILL") {
  try {
    process.kill(-child.pid, signal);
  } catch (_) {
    child.kill(signal);
  }
}

export async function stop(child, graceMs = 4000) {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const exited = new Promise((resolve) => child.once("exit", resolve));
  const timer = setTimeout(() => killGroup(child), graceMs);
  await exited;
  clearTimeout(timer);
}

function removeAll() {
  for (const child of children) killGroup(child);
  // A server or browser that is just ending can make its folder again after it was removed.
  for (let i = 0; i < 2; i++) {
    for (const dir of folders) if (existsSync(dir)) removeDir(dir);
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 250);
  }
  for (const dir of folders) if (existsSync(dir)) removeDir(dir);
}

process.on("exit", removeAll);
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) process.on(signal, () => process.exit(130));
