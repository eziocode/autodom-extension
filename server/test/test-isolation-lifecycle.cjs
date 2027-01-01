// Tab-isolation wire contract, against a mock extension:
//   1. finish_session reaches the extension as __finish_session with this
//      bridge's clientId, and isolation flags ride on TOOL_CALL frames.
//   2. When the IDE goes away (stdin closes) the bridge tells the extension
//      with CLIENT_GONE {clientId, sessions} before it exits: every session it
//      served and did not finish.
//   3. The same when a worker goes away: the process that holds the port names the
//      worker's sessions, but not one another process has gone on with.
//   4. A worker whose link breaks and comes back: its sessions are gone, then served.
//   5. A worker that ends while dormant, with no link to close: gone all the same.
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

const PORT = 19884;
const LOCK = path.join(os.tmpdir(), `autodom-bridge-${PORT}.json`);
const META = {
  'io.modelcontextprotocol/protocolVersion': '2026-07-28',
  'io.modelcontextprotocol/clientInfo': { name: 'ide', version: '1' },
  'io.modelcontextprotocol/clientCapabilities': {},
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const children = [];

function fail(msg) {
  console.error('FAIL:', msg);
  for (const p of children) try { p.kill('SIGKILL'); } catch (_) {}
  process.exit(1);
}

async function until(what, get, ms = 8000) {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(50)) {
    const got = await get();
    if (got) return got;
  }
  return fail(`timed out waiting for ${what}`);
}

function startServer(mode) {
  const p = cp.spawn('node', ['index.js', '--port', String(PORT)], {
    cwd: path.resolve(__dirname, '..'),
    stdio: ['pipe', 'pipe', 'pipe'],
    env: {
      ...process.env,
      AUTODOM_SESSIONS: mode,
      AUTODOM_HOME,
      AUTODOM_BROKER: '0',
      AUTODOM_INACTIVITY_TIMEOUT: '0',
      AUTODOM_ISOLATION_IDLE_MS: '123456',
    },
  });
  children.push(p);
  p.stderr.on('data', () => {});
  let out = '';
  p.stdout.on('data', (d) => (out += d));
  let id = 0;
  return {
    p,
    async call(name, args = {}) {
      const mine = ++id;
      p.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: mine, method: 'tools/call', params: { name, arguments: args, _meta: META } }) + '\n');
      const line = await until(`the reply to ${name}`, () => out.split('\n').find((l) => l.includes(`"id":${mine}`) && l.trim().endsWith('}')));
      return JSON.stringify(JSON.parse(line).result);
    },
    async exit() {
      const gone = new Promise((r) => p.on('exit', r));
      p.stdin.end();
      await gone;
    },
  };
}

async function linkExtension() {
  // The lock file can be there before the port listens, or be left from a dead process.
  const socket = await until('the bridge', async () => {
    try {
      const { token } = JSON.parse(fs.readFileSync(LOCK, 'utf8'));
      const s = new ws(`ws://127.0.0.1:${PORT}`, { headers: { Authorization: `Bearer ${token}` } });
      await new Promise((resolve, reject) => s.on('open', resolve).on('error', reject));
      return s;
    } catch (_) {
      return null;
    }
  });
  const seen = [];
  socket.on('message', (m) => {
    const msg = JSON.parse(m.toString());
    seen.push(msg);
    if (msg.type !== 'TOOL_CALL') return;
    const finish = msg.tool === '__finish_session';
    socket.send(JSON.stringify({ type: 'TOOL_RESULT', id: msg.id, result: finish ? { finished: true, closed: [], restored: [] } : { ok: true } }));
  });
  socket.send(JSON.stringify({ type: 'KEEPALIVE', instanceId: 'mock' }));
  socket.send(JSON.stringify({ type: 'SESSIONS', ids: [] }));
  await sleep(200);
  seen.socket = socket;
  return seen;
}

// A worker as far as the port holder sees it.
async function fakeWorker(pid, sessions) {
  const { token } = JSON.parse(fs.readFileSync(LOCK, 'utf8'));
  const socket = new ws(`ws://127.0.0.1:${PORT}`, { headers: { Authorization: `Bearer ${token}` } });
  await new Promise((resolve, reject) => socket.on('open', resolve).on('error', reject));
  socket.send(JSON.stringify({ type: 'PROXY_HELLO', clientId: 'mcp_00000000000000aa', pid, sessions }));
  await sleep(200);
  return socket;
}

const started = async (server, task) => {
  const reply = await server.call('click', { selector: '#a', task });
  return /session: (ses_[0-9a-f]{16})/.exec(reply)?.[1] || fail(`no session id: ${reply}`);
};
const same = (a, b) => JSON.stringify([...a].sort()) === JSON.stringify([...b].sort());

async function main() {
  // 1, 2 ── one process, no ids
  const single = startServer('single');
  let seen = await linkExtension();
  await single.call('finish_session');
  const toolCall = seen.find((m) => m.type === 'TOOL_CALL');
  if (toolCall?.tool !== '__finish_session') return fail(`wrong tool: ${toolCall?.tool}`);
  if (!/^mcp_/.test(toolCall.clientId || '')) return fail('no clientId on frame');
  if (toolCall.isolationIdleMs !== 123456) return fail('isolationIdleMs missing from frame');
  if (toolCall.isolation === false) return fail('isolation should not be disabled here');
  await single.exit();
  let gone = seen.find((m) => m.type === 'CLIENT_GONE');
  if (gone?.clientId !== toolCall.clientId) return fail(`CLIENT_GONE on shutdown: ${JSON.stringify(gone)}`);
  console.log('ok 1 — finish_session forwarded, CLIENT_GONE sent on disconnect');

  // 3 ── a worker with three sessions; the other process takes one over
  const primary = startServer('strict');
  seen = await linkExtension();
  const own = await started(primary, 'own');
  const worker = startServer('strict');
  await sleep(1500);
  const [a, b, done] = [await started(worker, 'a'), await started(worker, 'b'), await started(worker, 'done')];
  await worker.call('finish_session', { session: done });
  await primary.call('click', { selector: '#a', session: b });
  await worker.exit();
  gone = await until('CLIENT_GONE of the worker', () => seen.find((m) => m.type === 'CLIENT_GONE'));
  const finished = gone.sessions.filter((id) => id !== done); // the extension knows that it is over
  if (!same(finished, [a])) return fail(`the worker's sessions: ${JSON.stringify(gone)}, a=${a} b=${b}`);
  const reply = await primary.call('click', { selector: '#a', session: a });
  const last = seen.filter((m) => m.type === 'TOOL_CALL').at(-1);
  if (last.clientId !== a || last.session?.start !== false) return fail(`a goes on in the other process: ${reply}`);
  console.log("ok 2 — a worker's end names its sessions, not the one another process uses");

  // 4, 5 ── a session in a worker
  const s4 = 'ses_00000000000000aa';
  const sleeper = cp.spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { stdio: 'ignore' });
  children.push(sleeper);
  seen.socket.send(JSON.stringify({ type: 'SESSIONS', ids: [own, a, b, s4] }));
  await sleep(200);
  const namedIn = (type) => seen.filter((m) => m.type === type && (m.sessions || m.ids).includes(s4)).length;
  let link = await fakeWorker(sleeper.pid, [s4]);
  link.terminate();
  await until('CLIENT_GONE after a broken link', () => namedIn('CLIENT_GONE') === 1);
  const servedBefore = namedIn('SESSIONS_SERVED');
  link = await fakeWorker(sleeper.pid, [s4]);
  if (namedIn('SESSIONS_SERVED') !== servedBefore + 1) return fail('the worker is back, and the browser does not know');
  console.log('ok 3 — a worker that links again is reported as back');
  link.send(JSON.stringify({ type: 'CLIENT_IDLE' }));
  await sleep(100);
  link.close();
  await sleep(1500);
  if (namedIn('CLIENT_GONE') !== 1) return fail('a dormant worker was reported as gone');
  sleeper.kill('SIGKILL');
  await until('CLIENT_GONE of a dormant worker', () => namedIn('CLIENT_GONE') === 2);
  console.log('ok 4 — a worker that ends while dormant is reported as gone');

  // 2 ── the process that holds the port
  seen.length = 0;
  await primary.exit();
  gone = seen.find((m) => m.type === 'CLIENT_GONE');
  if (!gone || !same(gone.sessions, [own, a, b])) return fail(`the primary's sessions: ${JSON.stringify(gone)}`);
  console.log('ok 5 — CLIENT_GONE names every session of the process, not only its own id');
  console.log('PASS — isolation lifecycle');
  process.exit(0);
}

main().catch((err) => fail(err.stack || err.message));
setTimeout(() => fail('overall timeout'), 60000).unref();
