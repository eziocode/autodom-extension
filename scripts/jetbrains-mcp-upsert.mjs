#!/usr/bin/env node
// Register an MCP server in a JetBrains IDE's config, idempotently.
//
// JetBrains AI Assistant needs two files under <IDE config>/options/:
//   McpToolsStoreService.xml — the server list (a JSON blob in an XML attr)
//   llm.mcpServers.xml       — per-server enable flags
//
// The change itself is the one of `autodom setup` (server/setup): everything else in the two
// files stays, and each gets a backup first.
//
// Usage:
//   node scripts/jetbrains-mcp-upsert.mjs --options-dir <dir> --name <server>
//                                         --command node --arg <a> [--arg <b> ...]
//   node scripts/jetbrains-mcp-upsert.mjs --store <file> --ai <file> ...

import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { changeFiles } from "../server/setup/client-files.js";
import { jetbrains } from "../server/setup/config-text.js";

function parseArgs(argv) {
  const opts = { optionsDir: null, store: null, ai: null, name: null, command: "node", args: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const eq = a.indexOf("=");
    const [flag, inline] = eq > 2 ? [a.slice(0, eq), a.slice(eq + 1)] : [a, null];
    const value = () => inline ?? argv[++i];
    switch (flag) {
      case "--options-dir": opts.optionsDir = value(); break;
      case "--store": opts.store = value(); break;
      case "--ai": opts.ai = value(); break;
      case "--name": opts.name = value(); break;
      case "--command": opts.command = value(); break;
      case "--arg": opts.args.push(value()); break;
      default: throw new Error(`unknown argument: ${a}`);
    }
  }
  if (!opts.name) throw new Error("--name is required");
  if (opts.optionsDir) {
    opts.store ||= join(opts.optionsDir, "McpToolsStoreService.xml");
    opts.ai ||= join(opts.optionsDir, "llm.mcpServers.xml");
  }
  if (!opts.store || !opts.ai) throw new Error("--options-dir (or both --store and --ai) is required");
  if (!opts.args.length) throw new Error("at least one --arg is required");
  return opts;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const opts = parseArgs(process.argv.slice(2));
    changeFiles([
      { file: opts.store, edit: (text) => jetbrains.setServer(text, opts.name, opts) },
      { file: opts.ai, edit: (text) => jetbrains.enable(text, opts.name) },
    ]);
    process.stdout.write(`registered ${opts.name} in ${opts.store}\n`);
  } catch (err) {
    process.stderr.write(`${err.message}\n`);
    process.exit(1);
  }
}
