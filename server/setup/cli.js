#!/usr/bin/env node
// `autodom setup`, `autodom status` and `autodom uninstall`, with the real effects. What they do is in
// flow.js, the options in args.js, and each browser, client and skill folder in areas.js.
//
//   node <root>/server/setup/cli.js [--status | --uninstall | --revoke | --help] [options]
//
// <root> is the folder of the npm install, or a clone: then clients start that clone's server. Commands
// always get an argument array, never a shell.
import { execFileSync, spawn } from "node:child_process";
import { accessSync, constants, existsSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { appDir, ownedInstall } from "../app-home.js";
import { ensureBroker } from "../broker-spawn.js";
import { runFlow } from "./flow.js";
import { fetchSigned, findSigned } from "./mozilla.js";
import { createPrompt } from "./prompt.js";

// Run without a shell. input (a string or a Buffer) goes to its stdin. Resolves true on exit 0;
// with detached, true once the process started (it is left running); env is added to the environment; with verbatim, the
// arguments reach a Windows program exactly as written (windowsVerbatimArguments). Never rejects.
function runCommand(cmd, args, { input, detached = false, verbatim = false, env } = {}) {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(cmd, args, {
        stdio: [input !== undefined ? "pipe" : "ignore", "ignore", "ignore"],
        detached,
        windowsHide: true,
        ...(env && { env: { ...process.env, ...env } }),
        ...(verbatim ? { windowsVerbatimArguments: true } : {}),
      });
    } catch {
      resolve(false);
      return;
    }
    child.once("error", () => resolve(false));
    if (detached) {
      child.once("spawn", () => {
        child.unref();
        resolve(true);
      });
      return;
    }
    child.once("exit", (code) => resolve(code === 0));
    if (input !== undefined) {
      child.stdin.on("error", () => {});
      child.stdin.end(input);
    }
  });
}

function onPath(env, platform) {
  const dirs = (env.PATH || env.Path || "").split(delimiter).filter(Boolean);
  const exts = platform === "win32" ? (env.PATHEXT || ".EXE;.CMD;.BAT").split(";").filter(Boolean) : [];
  return (bin) => {
    const names = platform === "win32" && !/\.[a-z0-9]+$/i.test(bin) ? exts.map((e) => bin + e) : [bin];
    return dirs.some((d) =>
      names.some((n) => {
        try {
          const file = join(d, n);
          accessSync(file, constants.X_OK);
          return statSync(file).isFile();
        } catch {
          return false;
        }
      }),
    );
  };
}

/**
 * What the registered helper says it is ("version"), asked as a browser asks it; null when it does not
 * start or answer. It only reads.
 */
export function askHelper(wrapper, { platform = process.platform, timeoutMs = 10000 } = {}) {
  return new Promise((resolve) => {
    let child;
    let timer;
    const finish = (value) => {
      clearTimeout(timer);
      child?.kill();
      resolve(value);
    };
    try {
      // A .bat is run by cmd.exe; its quotes must reach it as written.
      child =
        platform === "win32"
          ? spawn(process.env.ComSpec || "cmd.exe", ["/d", "/s", "/c", `""${wrapper}""`], { stdio: ["pipe", "pipe", "ignore"], windowsHide: true, windowsVerbatimArguments: true })
          : spawn(wrapper, [], { stdio: ["pipe", "pipe", "ignore"] });
    } catch {
      return resolve(null);
    }
    timer = setTimeout(() => finish(null), timeoutMs);
    child.once("error", () => finish(null));
    child.once("close", () => finish(null));
    let buf = Buffer.alloc(0);
    child.stdout.on("data", (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      if (buf.length < 4 || buf.length < 4 + buf.readUInt32LE(0)) return;
      try {
        finish(JSON.parse(buf.subarray(4, 4 + buf.readUInt32LE(0)).toString("utf8")));
      } catch {
        finish(null);
      }
    });
    const body = Buffer.from(JSON.stringify({ cmd: "version" }));
    const size = Buffer.alloc(4);
    size.writeUInt32LE(body.length);
    child.stdin.on("error", () => {});
    child.stdin.write(Buffer.concat([size, body]));
  });
}

// The unsigned add-on of a clone, as a file. Needs bash, rsync and zip.
function buildFirefox(root) {
  try {
    execFileSync(process.execPath, [join(root, "scripts", "build-extensions.mjs")], { stdio: ["ignore", "ignore", "pipe"] });
  } catch (err) {
    throw new Error(`the add-on could not be built: ${String(err.stderr || err.message).trim().split("\n").at(-1)}`);
  }
  const { version } = JSON.parse(readFileSync(join(root, "dist", "firefox", "manifest.json"), "utf8"));
  return join(root, "dist", `autodom-firefox-${version}.zip`);
}

// These need the server's packages. In a fresh clone there are none yet, and then no server of it runs:
// a dry run, status and uninstall work all the same.
const server = () => import("../bridge-client.js");

async function bridgeStatus(port) {
  const { readBridgeLock, queryBridgeStatus } = await server();
  const lock = await readBridgeLock(port);
  if (!lock || !lock.token) return null;
  return queryBridgeStatus(port, lock.token);
}

function isMain() {
  try {
    return Boolean(process.argv[1]) && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isMain()) {
  const env = process.env;
  const own = dirname(dirname(dirname(fileURLToPath(import.meta.url))));
  // Started by npm's command it is for the npm install, also while that folder is not there yet.
  const owned = Boolean(env.AUTODOM_LAUNCHER_VERSION) || ownedInstall(join(own, "server")).kind === "owned";
  const root = owned ? appDir(env) : own;
  const cwd = process.cwd() === root && env.PWD ? env.PWD : process.cwd(); // a launcher from before 10.1 starts it there
  process.on("SIGINT", () => process.exit(130));
  runFlow({
    argv: process.argv.slice(2),
    env,
    platform: process.platform,
    home: homedir(),
    cwd,
    install: { root, owned },
    io: { isTTY: Boolean(process.stdin.isTTY && process.stdout.isTTY), log: (line) => process.stdout.write(`${line}\n`), prompt: createPrompt() },
    run: runCommand,
    sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
    now: Date.now,
    exists: existsSync,
    has: onPath(env, process.platform),
    ensureBridge: (port) => ensureBroker({ indexJs: join(root, "server", "index.js"), port }),
    status: bridgeStatus,
    retire: async (port) => (await server()).retireBridge(port),
    readLock: async (port) => (await server()).readBridgeLock(port),
    revoke: async (o) => (await import("./revoke.js")).runRevoke(o),
    askHelper,
    findSigned,
    fetchSigned,
    buildFirefox,
    files: { list: (dir) => readdirSync(dir), read: (file) => readFileSync(file, "utf8"), real: (path) => realpathSync(path) },
  }).then(
    (code) => process.exit(code),
    (err) => {
      process.stderr.write(`AutoDOM setup failed: ${err && err.stack ? err.stack : err}\n`);
      process.exit(1);
    },
  );
}
