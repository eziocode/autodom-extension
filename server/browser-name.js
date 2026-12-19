// Which browser started the native-messaging helper.
//
// The extension names its browser from navigator.userAgentData.brands, but some Chromium
// browsers (Ulaa) list only "Chromium" there, and their user-agent string carries no brand
// token either. The browser itself launches the helper, so the name of the nearest ancestor
// process that is the browser's own executable is a reliable second source:
//   macOS  the `<Name>.app/Contents/MacOS/` bundle in the process's command line
//   Linux  the executable's file name (shell and runtime wrappers are skipped)
// Windows returns null: the extension then keeps the name it already has.

// Wrappers between the browser and the helper: native-host.sh runs under a shell, which runs node.
const WRAPPERS = new Set([
  "sh", "bash", "dash", "zsh", "fish", "env", "node", "nodejs", "python", "python3",
  "disclaimer", "sudo", "native-host.sh",
]);

const MAX_DEPTH = 8;
const MAX_NAME = 60;

function nameOf(command, platform) {
  const cmd = String(command || "");
  if (platform === "darwin") {
    const m = /\/([^/]+)\.app\/Contents\/MacOS\//.exec(cmd);
    return m ? m[1] : null;
  }
  if (platform === "linux") {
    const first = /^(\S+)/.exec(cmd);
    if (!first) return null;
    const base = first[1].split("/").pop();
    if (!base || WRAPPERS.has(base.toLowerCase())) return null;
    return base.charAt(0).toUpperCase() + base.slice(1);
  }
  return null;
}

/**
 * The browser's name, from a process table.
 * @param {Array<{ pid: number, ppid: number, command: string }>} rows
 * @param {number} startPid the helper's parent process
 * @returns {string | null}
 */
export function browserNameFromChain(rows, startPid, { platform = process.platform } = {}) {
  const byPid = new Map(rows.map((r) => [r.pid, r]));
  let pid = startPid;
  for (let depth = 0; depth < MAX_DEPTH && pid > 1; depth++) {
    const row = byPid.get(pid);
    if (!row) return null;
    const name = nameOf(row.command, platform);
    if (name) return name.slice(0, MAX_NAME);
    pid = row.ppid;
  }
  return null;
}

/**
 * Never throws: any failure means "unknown" (null).
 * @param {{ platform?: string, ppid?: number, listProcesses: () => Promise<Array<{ pid: number, ppid: number, command: string }>> }} o
 */
export async function detectBrowserName({ platform = process.platform, ppid = process.ppid, listProcesses }) {
  if (platform !== "darwin" && platform !== "linux") return null;
  try {
    return browserNameFromChain(await listProcesses(), ppid, { platform });
  } catch {
    return null;
  }
}
