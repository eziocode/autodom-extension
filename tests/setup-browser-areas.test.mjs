// The browser areas of setup (server/setup/browser-areas.js), with every outside effect faked and
// every home a temporary folder.
import "./helpers/isolate.cjs"; // first: own home, temp and data folders
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { installNativeHost } from "../server/native-host-install.js";
import { BROWSER_AREAS, browserOf } from "../server/setup/browser-areas.js";
import { BROWSERS } from "../server/setup/platform.js";
import { openRecord } from "../server/setup/record.js";

const posix = { skip: process.platform === "win32" };
const area = (id) => BROWSER_AREAS.find((a) => a.id === id);

function context(o = {}) {
  const home = mkdtempSync(join(tmpdir(), "browsers-"));
  const root = join(home, "AutoDOM");
  for (const d of ["server", "extension"]) mkdirSync(join(root, d), { recursive: true });
  writeFileSync(join(root, "server", "native-host.js"), "");
  return {
    platform: "darwin", home, env: {}, root, extensionDir: join(root, "extension"), owned: true, port: 9876, name: "autodom",
    has: () => false, exists: existsSync, local: (p) => p, browserDirs: [], extensionIds: [], moved: false,
    askHelper: async () => ({ ok: true, serverDir: join(root, "server") }), bridge: null, say: () => {}, record: openRecord(join(home, ".autodom"), {}),
    files: { list: () => [], read: () => { throw new Error("not there"); }, real: (p) => p },
    findSigned: async () => ({ state: "there", version: "10.2.0" }), fetchSigned: async (_found, dir) => join(dir, "a.xpi"), ...o,
  };
}
const linked = (...browsers) => ({ browsers });

test("every browser of the table is an area, and the folders the user names are one", () => {
  assert.deepEqual(BROWSER_AREAS.map((a) => a.id), [...BROWSERS.map((b) => b.id), "folder"]);
});

test("a browser: found, registered alone, checked and taken out", posix, async () => {
  const ctx = context({ exists: (p) => p === "/Applications/Google Chrome.app" || existsSync(p) });
  const chrome = area("chrome");
  assert.deepEqual(chrome.detect(ctx), { present: true, state: "none" });
  assert.equal(area("edge").detect(ctx).present, false);
  const target = join(ctx.home, "Library/Application Support/Google/Chrome/NativeMessagingHosts/com.autodom.bridge.json");
  const wrapper = join(ctx.home, "Library/Application Support/AutoDOM/native-host/native-host.sh");
  assert.deepEqual(chrome.plan(ctx).map((p) => [p.do, p.target]), [["register", target], ["register", wrapper]]);
  assert.equal((await chrome.verify(ctx)).state, "action");
  assert.deepEqual(chrome.apply(ctx), { changed: [{ target, created: true }] });
  assert.equal(chrome.detect(ctx).state, "current");
  assert.deepEqual(chrome.plan(ctx).map((p) => p.do), ["none"]);
  assert.deepEqual(chrome.apply(ctx), { changed: [] });
  assert.equal(area("edge").detect(ctx).state, "none");
  assert.deepEqual(chrome.remove({ ...ctx, dry: true }).removed, [target]);
  assert.ok(existsSync(target));
  assert.deepEqual(chrome.remove(ctx).removed, [target]);
  assert.equal(existsSync(target), false);
});

test("what is checked: the helper answers, and the extension is linked", posix, async () => {
  const ctx = context();
  const chrome = area("chrome");
  chrome.apply(ctx);
  const see = (o) => chrome.verify({ ...ctx, ...o });
  assert.deepEqual((await see({ bridge: linked({ instanceId: "a", label: "Google Chrome" }) })).state, "ready");
  const other = await see({ bridge: linked({ instanceId: "a", label: "Microsoft Edge" }) });
  assert.equal(other.state, "action");
  assert.match(String(other.fix), /chrome:\/\/extensions|autodom setup/);
  const idle = await see({ bridge: null });
  assert.equal(idle.state, "ready");
  assert.match(idle.text, /not checked/, "no server runs: the link is not claimed");
  const dead = await see({ askHelper: async () => null });
  assert.equal(dead.state, "failed");
  assert.match(String(dead.fix), /autodom setup --browsers chrome/);
  const elsewhere = await see({ askHelper: async () => ({ ok: true, serverDir: "/other/server" }) });
  assert.equal(elsewhere.state, "action");
});

test("a helper of another AutoDOM folder is old, and is claimed when the browser is chosen", posix, () => {
  const ctx = context();
  const clone = join(ctx.home, "clone", "server");
  mkdirSync(clone, { recursive: true });
  writeFileSync(join(clone, "native-host.js"), "");
  installNativeHost({ serverDir: clone, env: {}, home: ctx.home, platform: "darwin", browsers: ["chrome", "edge"] });
  const chrome = area("chrome");
  assert.equal(chrome.detect(ctx).state, "old");
  chrome.apply(ctx);
  assert.equal(chrome.detect(ctx).state, "current");
  assert.equal(area("edge").detect(ctx).state, "current", "one wrapper serves them all");
});

test("the browser behind a label; one without a brand of its own fits none", () => {
  const cases = { "Google Chrome": "chrome", "Chrome 2": "chrome", "Microsoft Edge": "edge", Brave: "brave", "Brave Browser": "brave", Ulaa: "ulaa", Vivaldi: "vivaldi", Firefox: "firefox", Arc: "arc", Browser: null, Chromium: "chromium", "HeadlessChrome": null };
  for (const [label, id] of Object.entries(cases)) assert.equal(browserOf(label), id, label);
});

test("the steps: folder and page for Chromium, none when it is linked, and the old one is to go after a move", posix, async () => {
  const ctx = context();
  const chrome = area("chrome");
  const g = await chrome.guide(ctx);
  assert.deepEqual(g.open.map((c) => c.cmd), ["open", "pbcopy", "open"]);
  const text = g.lines.join("\n");
  assert.match(text, /Developer mode/);
  assert.ok(text.includes(ctx.extensionDir));
  assert.doesNotMatch(text, /Remove the AutoDOM/);
  assert.match((await chrome.guide({ ...ctx, moved: true })).lines.join("\n"), /Remove the AutoDOM you loaded from the old folder/);
  const link = linked({ instanceId: "a", label: "Google Chrome" });
  assert.equal(await chrome.guide({ ...ctx, bridge: link }), null);
  assert.ok(await chrome.guide({ ...ctx, bridge: link, moved: true }), "the one that is linked may be the old one");
  assert.match((await chrome.guide({ ...ctx, port: 9877 })).lines.join("\n"), /9877/);
});

test("Firefox: the steps for each way, and site access is one of them", posix, async () => {
  const firefox = area("firefox");
  const steps = async (o, firefoxMode = null) => {
    const ctx = context({ firefoxMode, ...o });
    if (!ctx.owned) {
      mkdirSync(join(ctx.root, "scripts"));
      writeFileSync(join(ctx.root, "scripts", "build-extensions.mjs"), "");
    }
    assert.equal(await firefox.ask(ctx, { prompt: null }), true);
    return firefox.guide(ctx);
  };
  const signed = await steps({});
  assert.match(signed.lines.join("\n"), /press Add[\s\S]*Access your data for all websites/);
  signed.done();
  const none = { findSigned: async () => ({ state: "none", version: "2.1.0" }) };
  const npm = await steps(none);
  assert.equal(npm.blocked, true, "there is nothing to wait for");
  assert.match(npm.lines.join("\n"), /version 2\.1\.0, is too old[\s\S]*INSTALL\.md/);
  const clone = await steps({ ...none, owned: false });
  assert.ok(!clone.blocked);
  assert.match(clone.lines.join("\n"), /build-extensions\.mjs[\s\S]*about:debugging#\/runtime\/this-firefox[\s\S]*removed when Firefox restarts[\s\S]*ESR/i);
  assert.deepEqual(clone.open, [], "Firefox does not let a program open that page");
  await assert.rejects(steps({ env: { FIREFOX_BIN: "/none/firefox" } }), /FIREFOX_BIN/);
});

test("Firefox: which kind is in use and whether it may use websites, as the add-on says", posix, async () => {
  const ctx = context();
  const firefox = area("firefox");
  firefox.apply(ctx);
  const see = (b) => firefox.verify({ ...ctx, bridge: linked({ instanceId: "f", label: "Firefox", ...b }) });
  assert.match((await see({ install: "temporary", siteAccess: true })).text, /until Firefox restarts/);
  assert.equal((await see({ install: "installed", siteAccess: true })).state, "ready");
  const no = await see({ install: "installed", siteAccess: false });
  assert.equal(no.state, "action");
  assert.match(String(no.fix), /about:addons/);
  const older = await see({});
  assert.equal(older.state, "ready");
  assert.match(older.text, /not known/);
});

test("Ulaa on Linux: its folder is not known, and that is said", posix, async () => {
  const ctx = context({ platform: "linux", has: (b) => b === "ulaa" });
  const ulaa = area("ulaa");
  assert.equal(ulaa.detect(ctx).present, true);
  assert.throws(() => ulaa.apply(ctx), /--browser-dir/);
  assert.match(String((await ulaa.verify(ctx)).fix), /--browser-dir/);
  const own = join(ctx.home, "ulaa");
  mkdirSync(own);
  const folder = area("folder");
  folder.apply({ ...ctx, browserDirs: [own] });
  assert.deepEqual(folder.detect(ctx), { present: true, state: "current" });
});
