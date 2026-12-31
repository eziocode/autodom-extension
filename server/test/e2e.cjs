require("../../tests/helpers/isolate.cjs"); // first: own home, temp and data folders
const cp = require('child_process');
const readLock = require('./read-lock.cjs');
const fs = require('fs');
const os = require('os');
const path = require('path');
const ws = require('ws');
// A throwaway data folder, so the bridge never reads or writes the developer's ~/.autodom.
const AUTODOM_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'autodom-test-'));
process.on('exit', () => fs.rmSync(AUTODOM_HOME, { recursive: true, force: true }));

const PORT = 19876;
const LOCK = path.join(os.tmpdir(), `autodom-bridge-${PORT}.json`);

// Start server on a non-default port to avoid clashing with a real install
const p = cp.spawn('node', ['index.js', '--port', String(PORT)], {
  stdio: ['pipe', 'pipe', 'pipe'],
  env: { ...process.env, AUTODOM_SESSIONS: 'single', AUTODOM_HOME, AUTODOM_INACTIVITY_TIMEOUT: '0' },
});
p.stdout.on('data', d => console.log('STDOUT:', d.toString()));
p.stderr.on('data', d => console.log('STDERR:', d.toString()));
p.on('close', c => console.log('CLOSED:', c));

let success = false;

// How long the server takes to start depends on the machine: its lock file says when.
const started = setInterval(() => {
  if (!fs.existsSync(LOCK)) return;
  clearInterval(started);
  setTimeout(finish, 3000);
  // Read the auth token written to the lockfile by the server.
  const lock = readLock(LOCK);
  setTimeout(finish, 3000); // counts from here: the start takes longer on a busy machine
  const extension = new ws(
    `ws://127.0.0.1:${PORT}`, { headers: { Authorization: `Bearer ${lock.token}` } },
  );
  extension.on('open', () => {
    console.log('Ext connected');
    // Identify as the Chrome extension by sending KEEPALIVE first.
    extension.send(JSON.stringify({ type: 'KEEPALIVE' }));
  });
  extension.on('message', m => {
    const msg = JSON.parse(m.toString());
    if (msg.type === 'TOOL_CALL') {
      console.log('Ext got tool call:', msg.tool);
      extension.send(
        JSON.stringify({
          type: 'TOOL_RESULT',
          id: msg.id,
          result: { tabs: [], count: 0 },
        }),
      );
      success = true;
    }
  });

  setTimeout(() => {
    p.stdin.write(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: {
          name: 'list_tabs',
          arguments: {},
          _meta: {
            'io.modelcontextprotocol/protocolVersion': '2026-07-28',
            'io.modelcontextprotocol/clientInfo': { name: 'ide', version: '1' },
            'io.modelcontextprotocol/clientCapabilities': {},
          },
        },
      }) + '\n',
    );
  }, 1000);
}, 100);
setTimeout(finish, 20000);

function finish() {
  p.kill();
  if (!success) {
    console.error('FAIL: extension never received TOOL_CALL');
    process.exit(1);
  }
  console.log('PASS');
  process.exit(0);
}
