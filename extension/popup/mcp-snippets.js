/**
 * AutoDOM — popup MCP snippets
 *
 * Builds, for each IDE or agent tool, where the AutoDOM MCP entry goes and a
 * ready-to-paste snippet for it. Every tool starts AutoDOM with the command
 * `autodom` (installed by `npm install -g @aswincodes/autodom && autodom setup`).
 *
 *   AutoDOMSnippets.TOOLS -> [{ id, name }]   (in display order)
 *   AutoDOMSnippets.snippetFor(id, { platform, port }) ->
 *     { where, kind: "cli" | "json" | "toml" | "steps", text }  or null
 *
 * - platform: "mac" | "win" | "linux". On "win" the command is run through
 *   `cmd /c`, which npm's `.cmd` shim needs.
 * - port: a port other than 9876 adds `--port <n>` after `autodom`.
 * - An unknown id returns null.
 *
 * Loaded by popup.html before popup.js; no dependencies. `autodom setup`
 * (server/setup/cli.js) runs this same file in a Node vm context for the
 * snippet it prints when it cannot rewrite a config file, so it must not
 * touch browser globals at load.
 */
(function () {
  const DEFAULT_PORT = 9876;

  const TOOLS = [
    { id: "claude-code", name: "Claude Code" },
    { id: "claude-desktop", name: "Claude Desktop" },
    { id: "codex", name: "Codex" },
    { id: "cursor", name: "Cursor" },
    { id: "vscode", name: "VS Code" },
    { id: "jetbrains", name: "JetBrains (Copilot and AI Assistant)" },
    { id: "gemini", name: "Gemini CLI" },
    { id: "windsurf", name: "Windsurf" },
  ];

  // { command, args? } for the MCP entry.
  function entry(win, port) {
    const args = win ? ["/c", "autodom"] : [];
    if (port !== DEFAULT_PORT) args.push("--port", String(port));
    const e = { command: win ? "cmd" : "autodom" };
    if (args.length) e.args = args;
    return e;
  }

  function pretty(obj) {
    return JSON.stringify(obj, null, 2);
  }

  function mcpServersJson(e) {
    return pretty({ mcpServers: { autodom: e } });
  }

  // --scope user: AutoDOM in every project, not only the folder the command runs in.
  function claudeCode(win, port) {
    let text = win
      ? "claude mcp add --scope user autodom -- cmd /c autodom"
      : "claude mcp add --scope user autodom -- autodom";
    if (port !== DEFAULT_PORT) text += " --port " + port;
    return { where: "Terminal", kind: "cli", text };
  }

  function claudeDesktop(platform, e) {
    const where =
      platform === "win"
        ? "%APPDATA%\\Claude\\claude_desktop_config.json"
        : platform === "linux"
          ? "~/.config/Claude/claude_desktop_config.json"
          : "~/Library/Application Support/Claude/claude_desktop_config.json";
    return { where, kind: "json", text: mcpServersJson(e) };
  }

  function codex(win, e) {
    let text = '[mcp_servers.autodom]\ncommand = "' + e.command + '"';
    if (e.args) {
      text += "\nargs = [" + e.args.map((a) => '"' + a + '"').join(", ") + "]";
    }
    return {
      where: win ? "%USERPROFILE%\\.codex\\config.toml" : "~/.codex/config.toml",
      kind: "toml",
      text,
    };
  }

  // A JSON file under the home folder: `~/<unix>` or `%USERPROFILE%\<win>`.
  function homeJson(win, unixPath, e) {
    const where = win
      ? "%USERPROFILE%\\" + unixPath.replace(/\//g, "\\")
      : "~/" + unixPath;
    return { where, kind: "json", text: mcpServersJson(e) };
  }

  function vscode(e) {
    return {
      where:
        '.vscode/mcp.json in your project, or run "MCP: Add Server" from the Command Palette',
      kind: "json",
      text: pretty({ servers: { autodom: Object.assign({ type: "stdio" }, e) } }),
    };
  }

  function jetbrains(win, port) {
    const lead = "Settings → Tools → MCP Servers → + → stdio. Name: autodom. ";
    let cmd;
    if (win) {
      cmd =
        "Command: cmd  Arguments: /c autodom" +
        (port !== DEFAULT_PORT ? " --port " + port : "");
    } else {
      cmd =
        "Command: autodom" +
        (port !== DEFAULT_PORT ? " Arguments: --port " + port : "");
    }
    return {
      where: "Your JetBrains IDE settings",
      kind: "steps",
      text:
        lead +
        cmd +
        "\nAI Assistant: Settings → Tools → AI Assistant → MCP Servers → enable autodom",
    };
  }

  function snippetFor(id, opts) {
    const platform = opts && opts.platform;
    const win = platform === "win";
    const n = opts && Number(opts.port);
    const port = Number.isInteger(n) && n > 0 ? n : DEFAULT_PORT;
    const e = entry(win, port);
    switch (id) {
      case "claude-code":
        return claudeCode(win, port);
      case "claude-desktop":
        return claudeDesktop(platform, e);
      case "codex":
        return codex(win, e);
      case "cursor":
        return homeJson(win, ".cursor/mcp.json", e);
      case "vscode":
        return vscode(e);
      case "jetbrains":
        return jetbrains(win, port);
      case "gemini":
        return homeJson(win, ".gemini/settings.json", e);
      case "windsurf":
        return homeJson(win, ".codeium/windsurf/mcp_config.json", e);
      default:
        return null;
    }
  }

  const api = { TOOLS, snippetFor };
  if (typeof globalThis !== "undefined") globalThis.AutoDOMSnippets = api;
  if (typeof module !== "undefined" && module.exports) module.exports = api;
})();
