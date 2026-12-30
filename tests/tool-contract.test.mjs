import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { TOOL_TIERS } from "../server/tool-tiers.js";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");

async function source(path) {
  return readFile(join(root, path), "utf8");
}

function namesFromAddToolCalls(serverSource) {
  return [
    ...serverSource.matchAll(
      /server\.addTool\(\{\s*name:\s*"([a-z0-9_]+)"/g,
    ),
  ].map((match) => match[1]);
}

function namesFromCompatCatalog(serverSource) {
  const start = serverSource.indexOf("const PLAYWRIGHT_COMPAT_TOOLS = [");
  const end = serverSource.indexOf(
    "PLAYWRIGHT_COMPAT_TOOLS.forEach",
    start,
  );
  assert.notEqual(start, -1);
  assert.notEqual(end, -1);
  return [
    ...serverSource
      .slice(start, end)
      .matchAll(/\bname:\s*"([a-z0-9_]+)"/g),
  ].map((match) => match[1]);
}

test("public MCP registration is unique and structurally complete", async () => {
  const server = await source("server/index.js");
  const direct = namesFromAddToolCalls(server);
  const compat = namesFromCompatCatalog(server);
  const inventory = [...direct, ...compat];

  assert.equal(new Set(inventory).size, inventory.length);
  assert.equal(inventory.length, 157, "review public inventory when adding/removing tools");
  assert.equal(compat.length, 23, "browser_* aliases are hidden from tools/list; keep mcp-handshake's listed count in sync");

  for (const name of direct) {
    const registration = new RegExp(
      `server\\.addTool\\(\\{\\s*name:\\s*"${name}"[\\s\\S]*?` +
        `description:[\\s\\S]*?parameters:[\\s\\S]*?execute:`,
    );
    assert.match(server, registration, `${name} must define contract + handler`);
  }
});

test("every registered tool has an explicit safety tier", async () => {
  const server = await source("server/index.js");
  // An unlisted tool falls back to "write": a read-only tool is then held
  // by write guardrails, and it is missing from get_tool_tiers.
  const untiered = namesFromAddToolCalls(server).filter((name) => !TOOL_TIERS.has(name));
  assert.deepEqual(untiered, []);
});

test("tool-count copy cannot drift from public inventory", async () => {
  const files = await Promise.all([
    source("README.md"),
    source("INSTALL.md"),
    source("extension/popup/popup.html"),
    source("extension/popup/popup.js"),
  ]);
  for (const text of files) {
    assert.doesNotMatch(text, /\b70\+?\s+(?:MCP\s+)?tools?\b/i);
  }
});

test("official MCP SDK v2 remains pinned to reviewed compatible range", async () => {
  const packageJson = JSON.parse(await source("server/package.json"));
  const lock = JSON.parse(await source("server/package-lock.json"));
  for (const dependency of [
    "@modelcontextprotocol/server",
    "@modelcontextprotocol/client",
    "@modelcontextprotocol/node",
  ]) {
    assert.equal(packageJson.dependencies[dependency], "^2.0.0");
    assert.equal(lock.packages[""].dependencies[dependency], "^2.0.0");
    // client >= 2.3.1: 2.0.0-2.1.0 has GHSA-6qxp-vccf-f47h (high severity).
    const reviewed = {
      "@modelcontextprotocol/server": "2.6.0",
      "@modelcontextprotocol/client": "2.6.0",
      "@modelcontextprotocol/node": "2.1.3",
    }[dependency];
    assert.equal(lock.packages[`node_modules/${dependency}`].version, reviewed);
  }
});

test("locked server dependencies run on the oldest Node.js that AutoDOM supports", async () => {
  // @hono/node-server is held on 2.1.x by "overrides": 1.x and 2.0-2.1.5 have advisories,
  // 2.2.0 dropped Node.js 20.
  const packageJson = JSON.parse(await source("server/package.json"));
  const lock = JSON.parse(await source("server/package-lock.json"));
  const numbers = (version) => [0, 1, 2].map((i) => Number(version.split(".")[i]) || 0);
  const atMost = (a, b) => {
    const i = a.findIndex((n, at) => n !== b[at]);
    return i < 0 || a[i] < b[i];
  };
  const oldest = numbers(packageJson.engines.node.match(/^\^(\d+\.\d+\.\d+)/)[1]);
  const accepts = (range) =>
    range.split("||").some((part) => {
      const [, operator, version] = /^\s*(>=|\^)?\s*v?([\d.]+)\s*$/.exec(part) || [];
      if (!version) return false;
      const from = numbers(version);
      return atMost(from, oldest) && (operator === ">=" || from[0] === oldest[0]);
    });
  const tooNew = Object.entries(lock.packages)
    .filter(([, entry]) => entry.engines?.node && !accepts(entry.engines.node))
    .map(([path, entry]) => `${path}@${entry.version} needs Node.js ${entry.engines.node}`);
  assert.deepEqual(tooNew, []);
});

test("release version files stay aligned", async () => {
  const manifest = JSON.parse(await source("extension/manifest.json"));
  const packageJson = JSON.parse(await source("server/package.json"));
  const lock = JSON.parse(await source("server/package-lock.json"));
  assert.equal(packageJson.version, manifest.version);
  assert.equal(lock.version, manifest.version);
  assert.equal(lock.packages[""].version, manifest.version);
});
