// tests/firefox-manifest.test.mjs — the Firefox manifest and the two packages built from extension/.
import "./helpers/isolate.cjs"; // first: own home, temp and data folders
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { toFirefoxManifest, FIREFOX_ID, FIREFOX_MIN_VERSION, FIREFOX_SCRIPTS } from "../scripts/firefox-manifest.mjs";

const REPO = join(dirname(fileURLToPath(import.meta.url)), "..");
const chromeText = readFileSync(join(REPO, "extension", "manifest.json"), "utf8");
const chrome = JSON.parse(chromeText);

test("the Firefox manifest drops Chromium-only parts and adds Firefox ones", () => {
  const before = structuredClone(chrome);
  const m = toFirefoxManifest(chrome);
  assert.deepEqual(chrome, before, "the input is not changed");
  assert.equal(m.version, chrome.version);
  for (const k of ["key", "update_url", "side_panel", "storage"]) assert.equal(k in m, false, k);
  for (const p of ["debugger", "sidePanel", "offscreen", "tabCapture"]) assert.equal(m.permissions.includes(p), false, p);
  for (const p of ["webRequestBlocking", "webRequestFilterResponse"]) assert.ok(m.permissions.includes(p), p);
  assert.deepEqual(m.optional_permissions ?? [], []);
  assert.equal(m.background.service_worker, undefined);
  assert.equal(m.background.scripts.at(-1), "background/service-worker.js");
  // As strict as in Chromium, and named: Firefox's default would turn ws:// into wss://.
  assert.deepEqual(m.content_security_policy, chrome.content_security_policy);
  assert.match(m.content_security_policy.extension_pages, /frame-ancestors 'self'/);
  assert.doesNotMatch(m.content_security_policy.extension_pages, /upgrade-insecure-requests/);
  const { content_security_policy: _none, ...without } = chrome;
  assert.throws(() => toFirefoxManifest(without), /no content security policy/);
  // The ID of the add-on's page at Mozilla. It can never change: another one is another add-on.
  assert.equal(createHash("sha256").update(FIREFOX_ID).digest("hex"), "dab4d62101d51670d5fdfc59a162d768a763dd14d8331b6dbc6a49f414be1801");
  assert.equal(FIREFOX_MIN_VERSION, "153.0");
  assert.deepEqual(m.browser_specific_settings.gecko, {
    id: FIREFOX_ID,
    strict_min_version: "153.0",
    update_url: "https://eziocode.github.io/autodom-extension/firefox-updates.json",
    data_collection_permissions: {
      required: ["websiteContent", "websiteActivity", "browsingActivity", "authenticationInfo"],
    },
  });
  assert.deepEqual(m.sidebar_action, {
    default_panel: "sidepanel/index.html",
    default_title: "AutoDOM",
    default_icon: chrome.icons,
    open_at_install: false,
  });
  // Firefox would put the button inside its Extensions menu; the texts say "in the toolbar".
  const { theme_icons: themeIcons, ...action } = m.action;
  assert.deepEqual(action, { ...chrome.action, default_area: "navbar" });
  // `light` is the icon for a toolbar with light text, so a dark one.
  assert.deepEqual(themeIcons.map((icon) => icon.size), [16, 32]);
  for (const { light, dark } of themeIcons) {
    assert.notEqual(light, dark);
    for (const file of [light, dark]) assert.ok(existsSync(join(REPO, "extension", file)), file);
    assert.match(light, /^firefox\//, "Chromium's package does not carry it");
  }
  assert.equal(m.commands["toggle-chat-panel"].suggested_key.default, "Alt+Shift+K");
  assert.equal(m.commands["toggle-inline-ai"].suggested_key.default, "Alt+Shift+L");
});

test("background scripts match importScripts order", () => {
  const worker = readFileSync(join(REPO, "extension", "background", "service-worker.js"), "utf8");
  const imported = [...worker.matchAll(/importScripts\(([^)]*)\)/g)]
    .flatMap((call) => [...call[1].matchAll(/"([^"]+)"/g)].map((name) => `background/${name[1]}`));
  assert.ok(imported.length > 0);
  const { scripts } = toFirefoxManifest(chrome).background;
  assert.deepEqual(
    scripts.filter((s) => !FIREFOX_SCRIPTS.includes(s) && s !== "background/service-worker.js"),
    imported,
  );
  const at = scripts.indexOf("background/browser-adapter.js");
  assert.deepEqual(scripts.slice(at + 1, at + 1 + FIREFOX_SCRIPTS.length), FIREFOX_SCRIPTS);
  assert.equal(FIREFOX_SCRIPTS[0], "firefox/adapter.js");
  for (const s of scripts) assert.ok(existsSync(join(REPO, "extension", s)), s);
});

// The build runs on a copy of the checkout, so dist/ here is left alone and a
// stand-in extension/firefox/ file can prove what each package leaves out.
const roots = [];
after(() => {
  for (const r of roots) rmSync(r, { recursive: true, force: true });
});

function zipEntries(zip) {
  return execFileSync("unzip", ["-Z1", zip], { encoding: "utf8" }).split("\n").filter(Boolean);
}

test("one command builds both packages, and Chromium gets no Firefox files", { skip: process.platform === "win32" }, () => {
  const root = mkdtempSync(join(tmpdir(), "autodom build-")); // the space is deliberate
  roots.push(root);
  cpSync(join(REPO, "scripts"), join(root, "scripts"), { recursive: true });
  cpSync(join(REPO, "extension"), join(root, "extension"), { recursive: true });
  mkdirSync(join(root, "extension", "firefox"), { recursive: true });
  writeFileSync(join(root, "extension", "firefox", "stand-in.js"), "// stand-in\n");
  writeFileSync(join(root, "extension", "firefox", ".DS_Store"), "junk");

  const run = () => execFileSync(process.execPath, [join(root, "scripts", "build-extensions.mjs")], { stdio: "pipe" });
  // A file removed from the source must not survive in a rebuilt zip.
  writeFileSync(join(root, "extension", "gone.js"), "");
  run();
  rmSync(join(root, "extension", "gone.js"));
  run();

  const dist = join(root, "dist");
  const v = chrome.version;
  assert.equal(existsSync(join(dist, "chrome", "firefox")), false);
  assert.equal(readFileSync(join(dist, "chrome", "manifest.json"), "utf8"), chromeText);
  for (const name of [`autodom-chrome-${v}.zip`, "autodom-chrome-latest.zip"]) {
    const entries = zipEntries(join(dist, name));
    assert.ok(entries.includes("manifest.json"), name);
    assert.deepEqual(entries.filter((e) => e.startsWith("firefox/") || e === "gone.js"), [], name);
  }

  const firefoxFiles = readdirSync(join(dist, "firefox", "firefox"));
  for (const f of ["stand-in.js", "adapter.js"]) assert.ok(firefoxFiles.includes(f), f);
  assert.equal(firefoxFiles.includes(".DS_Store"), false);
  assert.deepEqual(
    JSON.parse(readFileSync(join(dist, "firefox", "manifest.json"), "utf8")),
    toFirefoxManifest(chrome),
  );
  const entries = zipEntries(join(dist, `autodom-firefox-${v}.zip`));
  for (const e of ["manifest.json", "firefox/stand-in.js", "background/service-worker.js"]) assert.ok(entries.includes(e), e);
  assert.equal(entries.includes("gone.js"), false);
});
