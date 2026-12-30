#!/usr/bin/env node
// Builds the Firefox add-on and starts Firefox with it loaded for that session, in a new profile
// that is removed when Firefox closes. Nothing is installed and your own profile is not touched.
//
//   node scripts/dev-firefox.mjs [--headless]
//
// Building needs bash, rsync and zip. FIREFOX_BIN names another Firefox. The add-on links to the bridge as an installed one does, so
// run `autodom setup` (or setup.sh) once before.
import { execFileSync, spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const FIREFOX =
  process.env.FIREFOX_BIN ||
  {
    darwin: "/Applications/Firefox.app/Contents/MacOS/firefox",
    win32: "C:\\Program Files\\Mozilla Firefox\\firefox.exe",
  }[process.platform] ||
  "firefox";

// The remote debugging protocol, on this machine only, is how Firefox takes a temporary add-on.
const PREFS = {
  "devtools.debugger.remote-enabled": true,
  "devtools.debugger.prompt-connection": false,
  "devtools.chrome.enabled": true,
  "browser.shell.checkDefaultBrowser": false,
  "browser.aboutwelcome.enabled": false,
  "browser.startup.homepage_override.mstone": "ignore",
  "datareporting.policy.dataSubmissionEnabled": false,
};

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer().once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

const connect = (port) =>
  new Promise((resolve) => {
    const socket = net.connect(port, "127.0.0.1");
    socket.once("connect", () => resolve(socket)).once("error", () => resolve(null));
  });

// Loads the folder as a temporary add-on. A packet is <length in bytes>:<JSON>.
function installTemporaryAddon(socket, addonPath) {
  return new Promise((resolve, reject) => {
    const send = (message) => {
      const text = JSON.stringify(message);
      socket.write(`${Buffer.byteLength(text)}:${text}`);
    };
    let buffer = Buffer.alloc(0);
    let addons = null;
    const onPacket = (packet) => {
      if (packet.error) reject(new Error(packet.message || packet.error));
      else if (packet.applicationType) send({ to: "root", type: "getRoot" });
      else if (packet.addonsActor) {
        addons = packet.addonsActor;
        send({ to: addons, type: "installTemporaryAddon", addonPath, openDevTools: false });
      } else if (packet.from === addons && packet.addon) resolve(packet.addon);
    };
    socket.on("data", (chunk) => {
      buffer = Buffer.concat([buffer, chunk]);
      for (;;) {
        const colon = buffer.indexOf(":");
        const end = colon + 1 + Number(buffer.subarray(0, colon));
        if (colon < 0 || buffer.length < end) return;
        try {
          onPacket(JSON.parse(buffer.subarray(colon + 1, end)));
        } catch (error) {
          return reject(new Error(`could not read Firefox's answer: ${error.message}`));
        }
        buffer = buffer.subarray(end);
      }
    });
    socket.on("error", reject);
    socket.on("close", () => reject(new Error("Firefox closed before AutoDOM was loaded")));
  });
}

async function main() {
  execFileSync(process.execPath, [join(ROOT, "scripts", "build-extensions.mjs")], { stdio: ["ignore", "ignore", "inherit"] });

  const profile = mkdtempSync(join(tmpdir(), "autodom-dev-firefox-"));
  let firefox = null;
  let running = false;
  let closed = Promise.resolve();
  // Ctrl-C reaches Firefox too; wait for it, so that its profile can go.
  const stop = () => running && firefox.kill();
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) process.on(signal, stop);

  try {
    writeFileSync(
      join(profile, "user.js"),
      Object.entries(PREFS).map(([name, value]) => `user_pref(${JSON.stringify(name)}, ${JSON.stringify(value)});\n`).join(""),
    );
    const port = await freePort();
    firefox = spawn(
      FIREFOX,
      // On Windows the first process otherwise ends as soon as the browser has started.
      ["--no-remote", "--wait-for-browser", "--profile", profile, "--start-debugger-server", String(port), ...(process.argv.includes("--headless") ? ["--headless"] : [])],
      { stdio: "ignore" },
    );
    running = true;
    let startError = null;
    closed = new Promise((resolve) => {
      const end = (error) => {
        running = false;
        startError = error instanceof Error ? error : null;
        resolve();
      };
      firefox.once("error", end).once("exit", end);
    });

    let socket = null;
    for (const deadline = Date.now() + 60000; !socket && running && Date.now() < deadline; ) {
      socket = await connect(port);
      if (!socket) await sleep(200);
    }
    if (startError) throw new Error(`could not start ${FIREFOX}: ${startError.message}. Set FIREFOX_BIN to your Firefox.`);
    if (!socket) throw new Error(running ? "Firefox did not open its debugging port" : "Firefox closed before AutoDOM was loaded");
    await installTemporaryAddon(socket, join(ROOT, "dist", "firefox"));
    socket.end();
    console.log("AutoDOM is loaded in Firefox for this session. It is gone when Firefox closes; run this again after a change.");
    await closed;
  } finally {
    stop();
    const timer = setTimeout(() => firefox?.kill("SIGKILL"), 5000);
    await closed;
    clearTimeout(timer);
    rmSync(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
}

main().catch((error) => {
  console.error(`dev-firefox: ${error.message}`);
  process.exitCode = 1;
});
