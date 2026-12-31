// How the chat starts an AI command-line tool: with no tools but AutoDOM's own, because the
// prompt carries text of web pages, and never with the prompt on the command line.
import { test } from "node:test";
import assert from "node:assert/strict";
import { chatToolArguments, cliArguments } from "../server/cli-args.js";

const has = (args, ...run) => args.join("\0").includes(run.join("\0"));
const build = (kind, over = {}) => cliArguments({ kind, extraArgs: [], modelArgs: ["--model", "m"], jsonArgs: [], isolationArgs: [], chat: null, ...over });

test("copilot without AutoDOM's tools has no tools at all", () => {
  const a = build("copilot");
  assert.ok(a.includes("--available-tools="), a.join(" "));
  for (const kind of ["shell", "write", "read", "url", "memory"]) assert.ok(has(a, "--deny-tool", kind), kind);
  assert.ok(a.includes("--disable-builtin-mcps"));
  assert.ok(a.includes("--silent"), "only the answer on stdout");
  assert.ok(!a.some((x) => /allow-all|yolo/.test(x)), a.join(" "));
});

test("copilot in a chat has AutoDOM's tools and no others", () => {
  const chat = chatToolArguments("copilot", { file: "/t/mcp.json", tools: ["click", "navigate"] });
  const a = build("copilot", { chat });
  assert.ok(has(a, "--additional-mcp-config", "@/t/mcp.json"));
  assert.ok(has(a, "--allow-tool", "autodom"));
  assert.ok(has(a, "--available-tools", "autodom-click", "autodom-navigate"));
  assert.ok(!a.includes("--available-tools="));
  // The list ends at the next flag, so a flag has to follow it.
  assert.ok(a[a.indexOf("autodom-navigate") + 1].startsWith("--"));
  assert.ok(has(a, "--deny-tool", "shell"));
});

test("claude: as before, AutoDOM's tools only", () => {
  const chat = chatToolArguments("claude", { file: "/t/mcp.json", tools: ["click"] });
  assert.deepEqual(build("claude", { chat, jsonArgs: ["--output-format", "json"] }), [
    "-p", "--mcp-config", "/t/mcp.json", "--strict-mcp-config", "--tools", "", "--allowedTools", "mcp__autodom", "--output-format", "json", "--model", "m",
  ]);
});

test("claude without AutoDOM's tools has none either", () => {
  const a = build("claude", { isolationArgs: ["--mcp-config", "{}", "--strict-mcp-config"] });
  assert.ok(has(a, "--tools", ""), a.join(" "));
});

test("codex reads only, without a shell and without the web", () => {
  const a = build("codex", { isolationArgs: ["-c", "mcp_servers.x.enabled=false"], jsonArgs: ["--json"] });
  assert.equal(a[0], "exec");
  assert.ok(has(a, "--sandbox", "read-only"));
  assert.ok(has(a, "-c", "features.shell_tool=false"));
  assert.ok(has(a, "-c", 'web_search="disabled"'));
  assert.ok(has(a, "-c", "mcp_servers.x.enabled=false"));
  assert.equal(a.at(-1), "-", "the prompt comes on stdin");
});

test("what the user wrote into the extra arguments wins", () => {
  for (const flag of ["--allow-all-tools", "--allow-all", "--yolo", "--available-tools=bash", "--allow-tool=shell"]) {
    const a = build("copilot", { extraArgs: [flag] });
    assert.ok(a.includes(flag));
    assert.ok(!a.includes("--deny-tool"), flag);
    assert.ok(!a.includes("--available-tools="), flag);
  }
  for (const extra of [["--sandbox", "workspace-write"], ["-s", "danger-full-access"], ["--dangerously-bypass-approvals-and-sandbox"], ["--full-auto"], ["-c", 'sandbox_mode="workspace-write"']]) {
    const a = build("codex", { extraArgs: extra });
    assert.ok(!has(a, "--sandbox", "read-only"), extra.join(" "));
    assert.ok(!has(a, "-c", "features.shell_tool=false"), extra.join(" "));
    assert.equal(a.at(-1), "-");
  }
  const c = build("claude", { extraArgs: ["--tools", "Read"] });
  assert.equal(c[c.lastIndexOf("--tools") + 1], "Read");
  assert.equal(c.filter((a) => a === "--tools").length, 1);
});

test("no kind puts the prompt on the command line", () => {
  // cliArguments never gets it: this pins that nobody adds it back.
  assert.equal(cliArguments.toString().includes("prompt"), false);
  assert.deepEqual(build("custom", { extraArgs: ["run"] }), ["--model", "m", "run"]);
});
