import "./helpers/isolate.cjs"; // first: own home, temp and data folders
import test from "node:test";
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import net from "node:net";
import { freePort } from "./e2e/mcp-client.mjs";

const execFileAsync = promisify(execFile);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const SERVER = join(root, "server/index.js");
const SELFTEST = join(root, "scripts/mcp-selftest.mjs");

// A throwaway data folder, so the bridge never reads or writes the developer's ~/.autodom.
const AUTODOM_HOME = mkdtempSync(join(tmpdir(), "autodom-test-"));
process.on("exit", () => rmSync(AUTODOM_HOME, { recursive: true, force: true }));
// A broker a test starts goes soon after its last client.
const ENV = { ...process.env, AUTODOM_HOME, AUTODOM_BROKER_ORPHAN_EXIT_MS: "3000" };

async function selftest(args, env = {}) {
  try {
    const { stdout } = await execFileAsync(
      process.execPath,
      [SELFTEST, SERVER, "--json", "--init-budget", "60000", ...args],
      { cwd: root, timeout: 60000, env: { ...ENV, ...env } },
    );
    return JSON.parse(stdout);
  } catch (err) {
    // The driver exits 1 on a failed check but still prints its report.
    if (err.stdout) {
      try {
        return JSON.parse(err.stdout);
      } catch { /* fall through */ }
    }
    throw err;
  }
}

// The server as a client starts it, `initialize` already in its pipe. `err()` is what it has
// logged so far, `replied` settles with the answer.
function startServer(port, env = {}) {
  const child = spawn(process.execPath, [SERVER, "--port", String(port)], {
    stdio: ["pipe", "pipe", "pipe"],
    cwd: join(root, "server"),
    env: { ...ENV, ...env },
  });
  let stderr = "";
  child.stderr.setEncoding("utf8").on("data", (c) => { stderr += c; });
  const replied = new Promise((res, rej) => {
    child.stdout.setEncoding("utf8").once("data", res);
    child.once("exit", () => rej(new Error(`the server exited: ${stderr}`)));
  });
  replied.catch(() => {});
  child.stdin.write(`${JSON.stringify({
    jsonrpc: "2.0", id: 1, method: "initialize",
    params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "handshake-test", version: "1" } },
  })}\n`);
  const logged = async (pattern, ms = 30000) => {
    for (const end = Date.now() + ms; !pattern.test(stderr); await sleep(50)) {
      assert.ok(Date.now() < end, `the server never logged ${pattern}: ${stderr}`);
    }
  };
  return { child, replied, logged, err: () => stderr };
}

test("on a free port the handshake is healthy and a broker is attached", async () => {
  const report = await selftest(["--port", String(await freePort()), "--timeout", "20000"]);
  assert.equal(report.ok, true, JSON.stringify(report.checks, null, 2));
  // Broker mode: the stdio process spawns a detached --bridge-only broker
  // for the port and attaches to it as a worker (proxy). Legacy mode
  // (AUTODOM_BROKER=0) still elects itself primary.
  assert.ok(["proxy", "primary"].includes(report.role), `role=${report.role}`);
});

// This is the regression that broke IntelliJ AI Assistant and Copilot: the
// election used to run *before* the stdio transport was attached, so a
// contended port delayed the handshake past the client's deadline.
// Proved by order, not by the clock: the first thing the server logs once it
// has waited for the port, after some 4 s of its own timers, must come after
// the answer. A busy machine slows both.
for (const [mode, env, waited] of [
  ["with a broker", {}, /election round 1 of \d+ failed/],
  ["as its own bridge", { AUTODOM_BROKER: "0" }, /still in use after \d+ retries/],
]) {
  test(`initialize does not wait for a port held by a foreign process (${mode})`, async () => {
    const squatter = net.createServer();
    await new Promise((res, rej) => squatter.once("error", rej).listen(0, "127.0.0.1", res));
    const { port } = squatter.address();
    const server = startServer(port, { ...env, AUTODOM_DEBUG: "1" });
    try {
      assert.match(await server.replied, /"serverInfo"/);
      await sleep(100); // stderr is a pipe of its own: let it catch up
      assert.doesNotMatch(server.err(), waited, "initialize was answered only after the wait for the port");
      await server.logged(waited); // and there was a wait
    } finally {
      server.child.kill("SIGKILL");
      squatter.close();
    }
  });
}

test("a port held by a foreign process ends in an honest degraded state", async () => {
  const squatter = net.createServer();
  await new Promise((res, rej) => squatter.once("error", rej).listen(0, "127.0.0.1", res));
  const port = String(squatter.address().port);
  try {
    // A plain TCP squatter is not a primary bridge.
    const report = await selftest(["--port", port, "--timeout", "45000"]);
    assert.equal(report.role, "degraded");
    assert.match(report.roleDetail || "", new RegExp(port));
  } finally {
    squatter.close();
  }
});

test("tools/list is client-safe: no $schema, object roots, no -32601 probes", async () => {
  // The whole list (AUTODOM_TOOLS=full): every schema is checked, not only
  // the lean default's.
  const report = await selftest(["--port", String(await freePort()), "--timeout", "20000"], { AUTODOM_TOOLS: "full" });
  const byName = new Map(report.checks.map((c) => [c.name, c]));
  for (const name of [
    "tool schemas carry no $schema key",
    "every tool schema is type: object",
    "resources/list answers without -32601",
    "resources/templates/list answers without -32601",
    "prompts/list answers without -32601",
  ]) {
    assert.equal(byName.get(name)?.pass, true, `${name} failed`);
  }
  assert.ok(report.toolNames.includes("media_verify_playback"));
  assert.ok(report.toolNames.includes("media_read_chunk"));
  assert.ok(report.toolCount > 100, `only ${report.toolCount} tools`);
  // Playwright aliases stay callable but are not listed by default (ATK).
  assert.ok(report.toolNames.includes("recall"), "recall tool missing");
  assert.ok(report.toolNames.includes("token_stats"), "token_stats tool missing");
  assert.ok(!report.toolNames.includes("browser_click"), "compat aliases should be hidden from tools/list");
  assert.ok(report.toolNames.includes("verify_artifact_counts"), "non-alias catalog tools stay listed");
  // Code Mode is listed by default (AUTODOM_CODE_MODE=0 hides it: 130 tools).
  for (const name of ["run_code", "code_api", "script_save", "script_list", "script_get", "script_delete"]) {
    assert.ok(report.toolNames.includes(name), `${name} should be listed by default`);
  }
  assert.equal(report.toolCount, 138, "157 registered minus the 19 hidden Playwright aliases");
  // listChanged is advertised false because nothing ever emits the
  // corresponding notification.
  assert.equal(report.capabilities.tools.listChanged, false);
  assert.ok(report.capabilities.resources, "resources capability missing");
  assert.ok(report.capabilities.prompts, "prompts capability missing");
});

test("hand-built tools/list stays equivalent to the SDK's shape", async () => {
  // toolListPayload() maps name/description/inputSchema (plus _meta, which
  // the MCP App viewer tools use for ui.resourceUri), which is sound only
  // while no tool declares richer metadata. If one does, the override would
  // silently drop it.
  const source = await readFile(SERVER, "utf8");
  const start = source.indexOf("const toolDefinitions = [];");
  assert.notEqual(start, -1);
  assert.match(source, /\.\.\.\(_meta \? \{ _meta \} : \{\}\)/, "toolListPayload must pass _meta through");
  for (const key of [
    "annotations",
    "outputSchema",
    "icons",
    "execution",
  ]) {
    assert.doesNotMatch(
      source.slice(start),
      new RegExp(`server\\.addTool\\(\\{[^}]*\\b${key}:`),
      `a tool declares "${key}" — extend toolListPayload() or drop the tools/list override`,
    );
  }
});

test("SIGHUP does not kill the bridge", async () => {
  const { child, replied, logged } = startServer(await freePort());
  try {
    await replied;
    child.kill("SIGHUP");
    await logged(/SIGHUP ignored/);
    await sleep(300);
    assert.deepEqual([child.exitCode, child.signalCode], [null, null], "process exited on SIGHUP");
  } finally {
    child.kill("SIGKILL");
  }
});

test("equals-form flags are honoured by both entry points", async () => {
  const [indexSource, cliSource] = await Promise.all([
    readFile(SERVER, "utf8"),
    readFile(join(root, "server/cli.js"), "utf8"),
  ]);
  for (const source of [indexSource, cliSource]) {
    assert.match(source, /startsWith\(`\$\{flag\}=`\)/);
  }
});

test("the zombie scan is scoped to this bridge's port", async () => {
  const source = await readFile(SERVER, "utf8");
  assert.match(source, /function _commandTargetsOurPort\(/);
  assert.match(source, /if \(!_commandTargetsOurPort\(command\)\) \{/);
});

test("jetbrains-mcp-upsert writes both config files idempotently", async () => {
  const dir = await mkdtemp(join(tmpdir(), "autodom-jb-"));
  const options = join(dir, "options");
  const script = join(root, "scripts/jetbrains-mcp-upsert.mjs");
  try {
    const args = [script, "--options-dir", options, "--name", "autodom", "--arg", SERVER];
    await mkdir(options, { recursive: true });
    await writeFile(join(options, "McpToolsStoreService.xml"), '<application>\n  <component name="McpToolsStoreService">\n    <option name="mine" value="1" />\n  </component>\n</application>\n');
    await execFileAsync(process.execPath, args);
    await execFileAsync(process.execPath, [...args, "--arg", "--port", "--arg", "9877"]);

    const store = await readFile(join(options, "McpToolsStoreService.xml"), "utf8");
    const ai = await readFile(join(options, "llm.mcpServers.xml"), "utf8");
    assert.match(store, /McpToolsStoreService/);
    assert.match(store, /<option name="mine" value="1" \/>/, "other settings in the file stay");
    assert.match(ai, /<option name="name" value="autodom" \/>/);

    const servers = JSON.parse(
      store
        .match(/<option name="servers" value="([^"]*)" \/>/)[1]
        .replace(/&quot;/g, '"')
        .replace(/&apos;/g, "'")
        .replace(/&lt;/g, "<")
        .replace(/&gt;/g, ">")
        .replace(/&amp;/g, "&"),
    );
    assert.equal(servers.length, 1, "second run must replace, not append");
    assert.deepEqual(servers[0].transport.args.slice(-2), ["--port", "9877"]);
    // Only one enable block, even after two runs.
    assert.equal(ai.match(/<McpServerConfigurationProperties>/g).length, 1);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("installers share the JetBrains upsert and use a real health check", async () => {
  const [sh, ps1] = await Promise.all([
    readFile(join(root, "setup.sh"), "utf8"),
    readFile(join(root, "setup.ps1"), "utf8"),
  ]);

  for (const source of [sh, ps1]) {
    assert.match(source, /jetbrains-mcp-upsert\.mjs/);
    // The old Windows health check accepted "Proxy client connected",
    // passing even when the verified instance never became primary.
    assert.doesNotMatch(source, /Proxy client connected/);
  }
  assert.match(ps1, /mcp-selftest\.mjs/);
  // Neither installer may kill a port holder it has not identified.
  assert.match(sh, /not killing it; AutoDOM will use proxy mode/);
  assert.match(ps1, /not killing it; AutoDOM will use proxy mode/);
});
