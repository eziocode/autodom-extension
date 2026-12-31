// How the chat starts an AI command-line tool.
//
// What it is asked carries text of web pages, and a page can try to give orders. So the tool gets
// AutoDOM's browser tools or none, never its own shell, files or web access. What the user typed
// into "extra arguments" wins: whoever opens it up there meant to.
//
// The question itself goes to stdin. Every user of a machine can read command lines.

// Flags by which the user decides about tools.
const OWN_TOOL_FLAGS = {
  claude: /^--(tools|allowed-?tools|mcp-config|strict-mcp-config|dangerously-skip-permissions|permission-mode)(=|$)/i,
  copilot: /^--(allow-all|allow-all-tools|yolo|allow-tool|deny-tool|available-tools|excluded-tools|additional-mcp-config)(=|$)/,
  codex: /^(-s|--sandbox|--full-auto|--approve-for-me|--dangerously-bypass-approvals-and-sandbox)(=|$)|^(sandbox_mode|features\.shell_tool|web_search)=/,
  gemini: /^(-y|--yolo|--approval-mode|--allowed-tools)(=|$)/,
};
const COPILOT_DENIED = ["shell", "write", "read", "url", "memory"].flatMap((kind) => ["--deny-tool", kind]);

/** True when the extra arguments say themselves what the tool may do. */
export function ownToolRules(kind, extraArgs) {
  return extraArgs.some((a) => OWN_TOOL_FLAGS[kind]?.test(a));
}

/**
 * The arguments that give a CLI AutoDOM's tools for one chat request.
 * @param {{ file: string, tools: string[] }} endpoint  the MCP config file, and the tools it lists
 */
export function chatToolArguments(kind, { file, tools }) {
  // Each of these flags takes a list; the next flag ends it.
  if (kind === "claude") return ["--mcp-config", file, "--strict-mcp-config", "--tools", "", "--allowedTools", "mcp__autodom"];
  if (kind === "copilot") {
    return ["--additional-mcp-config", `@${file}`, "--allow-tool", "autodom", "--available-tools", ...tools.map((t) => `autodom-${t}`)];
  }
  return [];
}

/**
 * @param {string[]|null} o.chat  chatToolArguments() of this request; null: no tools
 * @param {string[]} o.isolationArgs  what keeps the user's own MCP servers out
 */
export function cliArguments({ kind, extraArgs, modelArgs, jsonArgs, isolationArgs, chat }) {
  const own = ownToolRules(kind, extraArgs);
  switch (kind) {
    case "claude":
      return ["-p", ...(chat || (own ? isolationArgs : [...isolationArgs, "--tools", ""])), ...jsonArgs, ...modelArgs, ...extraArgs];
    case "copilot":
      return [
        "--silent",
        ...(own ? [] : ["--disable-builtin-mcps", "--no-custom-instructions", ...(chat || ["--available-tools="]), ...COPILOT_DENIED]),
        ...modelArgs,
        ...extraArgs,
      ];
    case "codex":
      return [
        "exec",
        "--skip-git-repo-check",
        ...isolationArgs,
        ...(own ? [] : ["--sandbox", "read-only", "-c", "features.shell_tool=false", "-c", 'web_search="disabled"']),
        ...jsonArgs,
        ...modelArgs,
        ...extraArgs,
        "-", // read stdin
      ];
    case "gemini":
      // Asks before it edits or runs anything, whatever its settings say, and here nobody answers.
      return [...(own ? [] : ["--approval-mode", "default"]), ...modelArgs, ...extraArgs];
    default:
      return [...modelArgs, ...extraArgs];
  }
}
