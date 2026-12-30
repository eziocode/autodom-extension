// For isolate.cjs on Windows, where a process cannot read another one's environment: what a test
// left running is found by who started it, and by the lock files in the test's own folder.
const { spawnSync } = require("node:child_process");
const channel = require("node:diagnostics_channel");

// Every process this one starts, from the moment this file is loaded.
const children = [];
channel.subscribe("child_process", (message) => children.push(message.process));
const started = () => children.map((child) => child.pid).filter(Boolean);

// Sent encoded: no quoting between here and PowerShell.
const QUERY = `ConvertTo-Json -Compress @(Get-CimInstance Win32_Process -Filter "Name='node.exe'" | Select-Object ProcessId, ParentProcessId, CommandLine, @{ n = 'Created'; e = { ([DateTimeOffset]$_.CreationDate).ToUnixTimeMilliseconds() } })`;

function list() {
  const { stdout } = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(QUERY, "utf16le").toString("base64")], { encoding: "utf8", timeout: 20000, windowsHide: true });
  return parse(stdout);
}

function parse(text) {
  let rows;
  try { rows = JSON.parse(text); } catch { return []; }
  return [rows].flat().filter(Boolean).map((r) => ({ pid: r.ProcessId, parent: r.ParentProcessId, created: r.Created, command: r.CommandLine || "" }));
}

// rows: the node processes there are. since: when the test began. children: the processes it has
// started, also ended ones, since Windows keeps naming those as parents. locks: the process
// numbers in its lock files. Windows uses a number again, so nothing older than the test counts,
// and a lock file only counts for a bridge.
function leftovers(rows, { self, since, children, locks }) {
  const mine = new Set(children);
  const found = new Set();
  const young = rows.filter((r) => r.pid !== self && r.created >= since);
  for (const r of young) if (locks.includes(r.pid) && /--bridge-only|index\.js/.test(r.command)) mine.add(r.pid);
  for (let grown = true; grown; ) {
    grown = false;
    for (const r of young) {
      if (found.has(r.pid) || !(mine.has(r.pid) || mine.has(r.parent))) continue;
      found.add(r.pid);
      mine.add(r.pid);
      grown = true;
    }
  }
  return [...found];
}

module.exports = { started, list, parse, leftovers };
