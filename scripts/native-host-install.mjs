#!/usr/bin/env node
// Registers (or removes) the AutoDOM native-messaging helper,
// "com.autodom.bridge", for every installed Chromium browser and for Firefox.
//
// The helper (server/native-host.js) is what lets the extension's Bridge
// check / Fix kill stale AutoDOM servers and start a fresh one without a
// terminal. Setup registers it for the browsers that were chosen (server/setup);
// this is the same by hand, for all of them. The registration logic lives in
// server/native-host-install.js; this file only parses arguments and prints.
//
// Usage:
//   node scripts/native-host-install.mjs [--server-dir DIR]
//        [--extension-id ID]... [--browser-dir DIR]... [--uninstall] [--json]

import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import {
  HOST_NAME,
  installNativeHost,
  uninstallNativeHost,
} from "../server/native-host-install.js";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

function parseArgs(argv) {
  const opts = {
    serverDir: join(ROOT, "server"),
    extensionIds: [],
    browserDirs: [],
    uninstall: false,
    json: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--server-dir") opts.serverDir = resolve(argv[++i]);
    else if (a === "--extension-id") opts.extensionIds.push(argv[++i]);
    else if (a === "--browser-dir") opts.browserDirs.push(argv[++i]);
    else if (a === "--uninstall") opts.uninstall = true;
    else if (a === "--json") opts.json = true;
    else throw new Error(`Unknown argument: ${a}`);
  }
  return opts;
}

try {
  const opts = parseArgs(process.argv.slice(2));
  const result = opts.uninstall
    ? uninstallNativeHost()
    : installNativeHost({ serverDir: opts.serverDir, extensionIds: opts.extensionIds, browserDirs: opts.browserDirs });
  if (opts.json) {
    process.stdout.write(JSON.stringify(result, null, 2) + "\n");
  } else if (opts.uninstall) {
    console.log(`Removed ${result.removed.length} native-host registration(s).`);
  } else {
    console.log(`Registered ${HOST_NAME} for ${result.registered.length} browser(s).`);
    for (const r of result.registered) console.log(`  ${r}`);
  }
  if (!opts.uninstall && result.registered.length === 0) process.exitCode = 2;
} catch (err) {
  console.error(err?.message || String(err));
  process.exit(1);
}
