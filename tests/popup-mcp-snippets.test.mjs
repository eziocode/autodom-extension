import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";
import vm from "node:vm";

const here = dirname(fileURLToPath(import.meta.url));
const src = readFileSync(
  resolve(here, "../extension/popup/mcp-snippets.js"),
  "utf8",
);

function load() {
  const ctx = { Array, Object, String, JSON };
  ctx.globalThis = ctx;
  vm.runInNewContext(src, ctx);
  return ctx.AutoDOMSnippets;
}

const plain = (x) => JSON.parse(JSON.stringify(x));

test("tools are listed in the spec's order", () => {
  const { TOOLS } = load();
  assert.deepEqual(
    plain(TOOLS).map((t) => t.name),
    [
      "Claude Code",
      "Claude Desktop",
      "Codex",
      "Cursor",
      "VS Code",
      "JetBrains (Copilot and AI Assistant)",
      "Gemini CLI",
      "Windsurf",
    ],
  );
});

test("Claude Code is one command", () => {
  const { snippetFor } = load();
  assert.deepEqual(
    plain(snippetFor("claude-code", { platform: "mac", port: 9876 })),
    { where: "Terminal", kind: "cli", text: "claude mcp add --scope user autodom -- autodom" },
  );
  // For every project (user scope); cmd /c on Windows; another port appended.
  assert.equal(
    snippetFor("claude-code", { platform: "win", port: 9877 }).text,
    "claude mcp add --scope user autodom -- cmd /c autodom --port 9877",
  );
});

test("a custom port reaches every snippet", () => {
  const { TOOLS, snippetFor } = load();
  for (const t of TOOLS) {
    const s = snippetFor(t.id, { platform: "linux", port: 9877 });
    assert.ok(s.text.includes("9877"), `${t.id} lacks the port`);
  }
});

test("Windows uses cmd /c", () => {
  const { snippetFor } = load();
  const s = snippetFor("cursor", { platform: "win", port: 9876 });
  assert.deepEqual(plain(JSON.parse(s.text).mcpServers.autodom), {
    command: "cmd",
    args: ["/c", "autodom"],
  });
});

test("JSON snippets parse", () => {
  const { TOOLS, snippetFor } = load();
  for (const t of TOOLS) {
    for (const platform of ["mac", "win"]) {
      for (const port of [9876, 9877]) {
        const s = snippetFor(t.id, { platform, port });
        if (s.kind !== "json") continue;
        assert.doesNotThrow(() => JSON.parse(s.text), `${t.id} ${platform} ${port}`);
      }
    }
  }
});

test("VS Code uses servers with type stdio", () => {
  const { snippetFor } = load();
  const s = snippetFor("vscode", { platform: "mac", port: 9876 });
  assert.deepEqual(plain(JSON.parse(s.text)), {
    servers: { autodom: { type: "stdio", command: "autodom" } },
  });
});

test("Codex TOML", () => {
  const { snippetFor } = load();
  assert.equal(
    snippetFor("codex", { platform: "mac", port: 9876 }).text,
    '[mcp_servers.autodom]\ncommand = "autodom"',
  );
});

test("Claude Desktop path per platform", () => {
  const { snippetFor } = load();
  const where = (platform) =>
    snippetFor("claude-desktop", { platform, port: 9876 }).where;
  assert.equal(
    where("mac"),
    "~/Library/Application Support/Claude/claude_desktop_config.json",
  );
  assert.equal(where("win"), "%APPDATA%\\Claude\\claude_desktop_config.json");
  assert.equal(where("linux"), "~/.config/Claude/claude_desktop_config.json");
});

test("unknown tool", () => {
  const { snippetFor } = load();
  assert.equal(snippetFor("nope", { platform: "mac", port: 9876 }), null);
});
