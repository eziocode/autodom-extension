// Drives Firefox over Marionette (TCP), in a throwaway profile and home.
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import net from "node:net";
import { join } from "node:path";
import { FIREFOX_ID } from "../../scripts/firefox-manifest.mjs";
import { assertTestCopy, EXTENSION_PAGE, NATIVE_HELPER, NATIVE_HELPER_SETUP } from "./extension.mjs";
import { freePort } from "./mcp-client.mjs";
import { killGroup, removeDir, stop, tempDir, track } from "./processes.mjs";

const DEFAULT_BINARY = {
  darwin: "/Applications/Firefox.app/Contents/MacOS/firefox",
  linux: "/usr/bin/firefox",
}[process.platform];

// Firefox gives each install a random origin; fixed here so a test can open the
// extension's pages. The bridge is not told: the link needs the helper's proof.
const EXTENSION_UUID = "11111111-2222-4333-8444-555555555555";
const EXTENSION_ORIGIN = `moz-extension://${EXTENSION_UUID}`;

// A host the fixture server answers on and Firefox treats like addons.mozilla.org.
export const RESTRICTED_HOST = "restricted.test";

// Hosts the fixture server answers on over plain http that is not localhost, which Firefox trusts more.
export const PLAIN_HOSTS = ["www.plain.test", "api.other.test"];

// Firefox names an add-on's toolbar button and sidebar after its ID.
const WIDGET = FIREFOX_ID.toLowerCase().replace(/[^a-z0-9_-]/g, "_");
export const TOOLBAR_ICON = `#${WIDGET}-BAP`;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function preferences({ marionettePort, downloads, addonId }) {
  return {
    "marionette.port": marionettePort,
    "extensions.webextensions.uuids": JSON.stringify({ [addonId]: EXTENSION_UUID }),
    // A temporary add-on is gone after a restart; its storage must not be.
    "extensions.webextensions.keepStorageOnUninstall": true,
    "extensions.webextensions.keepUuidOnUninstall": true,
    "extensions.webextensions.restrictedDomains": `addons.mozilla.org,${RESTRICTED_HOST}`,
    "network.dns.localDomains": [RESTRICTED_HOST, ...PLAIN_HOSTS].join(),
    // Nothing leaves the machine: other hosts go to a proxy that is not there.
    "network.proxy.type": 1,
    "network.proxy.http": "127.0.0.1",
    "network.proxy.http_port": 9,
    "network.proxy.ssl": "127.0.0.1",
    "network.proxy.ssl_port": 9,
    "network.proxy.no_proxies_on": ["localhost", "127.0.0.1", "xyzzy.localhost", RESTRICTED_HOST, ...PLAIN_HOSTS].join(", "),
    "browser.download.folderList": 2,
    "browser.download.dir": downloads,
    "browser.download.alwaysOpenPanel": false,
    "media.autoplay.default": 0,
    "permissions.default.geo": 1,
    "browser.startup.page": 0,
    "browser.shell.checkDefaultBrowser": false,
    "browser.aboutwelcome.enabled": false,
    "browser.startup.homepage_override.mstone": "ignore",
    "browser.warnOnQuit": false,
    "browser.sessionstore.resume_from_crash": false,
    "datareporting.policy.dataSubmissionEnabled": false,
    "toolkit.telemetry.reportingpolicy.firstRun": false,
    "app.update.disabledForTesting": true,
  };
}

class Marionette {
  #waiting = new Map();
  #id = 0;
  #queue = Promise.resolve();

  static async connect(port, child, timeout = 40000) {
    const deadline = Date.now() + timeout;
    while (Date.now() < deadline) {
      if (child.exitCode !== null) throw new Error(`Firefox exited with code ${child.exitCode}`);
      const socket = await new Promise((resolve) => {
        const s = net.connect(port, "127.0.0.1", () => resolve(s));
        s.once("error", () => resolve(null));
      });
      if (socket) {
        const client = new Marionette(socket);
        await client.hello;
        return client;
      }
      await sleep(200);
    }
    throw new Error("Firefox did not open its Marionette port");
  }

  constructor(socket) {
    this.socket = socket;
    let buffer = Buffer.alloc(0);
    let greet;
    this.hello = new Promise((resolve) => (greet = resolve));
    socket.on("data", (chunk) => {
      buffer = Buffer.concat([buffer, chunk]);
      for (;;) {
        const colon = buffer.indexOf(":");
        if (colon < 0) return;
        const end = colon + 1 + Number(buffer.subarray(0, colon));
        if (buffer.length < end) return;
        const message = JSON.parse(buffer.subarray(colon + 1, end));
        buffer = buffer.subarray(end);
        if (!Array.isArray(message)) {
          greet(message);
          continue;
        }
        const [, id, error, result] = message;
        const waiter = this.#waiting.get(id);
        if (!waiter) continue;
        this.#waiting.delete(id);
        if (error) waiter.reject(new Error(`${error.error}: ${error.message}`));
        else waiter.resolve(result);
      }
    });
    socket.on("error", () => {});
    socket.on("close", () => {
      for (const { reject } of this.#waiting.values()) reject(new Error("the browser exited"));
      this.#waiting.clear();
    });
  }

  send(name, params = {}, timeout = 15000) {
    const id = ++this.#id;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#waiting.delete(id);
        reject(new Error(`${name}: no answer in ${timeout} ms`));
      }, timeout);
      const settle = (fn) => (value) => {
        clearTimeout(timer);
        fn(value);
      };
      this.#waiting.set(id, { resolve: settle(resolve), reject: settle(reject) });
      const text = JSON.stringify([0, id, name, params]);
      this.socket.write(`${Buffer.byteLength(text)}:${text}`);
    });
  }

  // Context and window are session-wide state, so callers take turns.
  exclusive(work) {
    const run = this.#queue.then(work);
    this.#queue = run.catch(() => {});
    return run;
  }
}

// `home` is shared with the AutoDOM server: the helper finds the bridge through
// the lock file in its tmp folder. helper: false leaves the helper unregistered; "there": the caller
// has registered it.
// incognito: the user has allowed the add-on in private windows.
export async function launch({ extensionDir, addonId, home, helper = true, incognito = false, prefs = {}, headed = false, binary = process.env.FIREFOX_BIN || DEFAULT_BINARY }) {
  assertTestCopy(extensionDir);
  const profile = tempDir("autodom-e2e-firefox-");
  const downloads = join(profile, "downloads");
  mkdirSync(downloads);
  let registered = helper === "there";

  let child;
  let marionette;
  let version;

  async function start() {
    const marionettePort = await freePort();
    writeFileSync(
      join(profile, "user.js"),
      Object.entries({ ...preferences({ marionettePort, downloads, addonId }), ...prefs })
        .map(([key, value]) => `user_pref(${JSON.stringify(key)}, ${JSON.stringify(value)});\n`)
        .join(""),
    );
    child = track(
      spawn(
        binary,
        ["--marionette", "--no-remote", "--profile", profile, ...(headed ? [] : ["--headless"])],
        {
          detached: true,
          stdio: "ignore",
          // CFFIXED_USER_HOME: macOS ignores HOME when it looks for ~/Library,
          // where Firefox reads native helpers from.
          // The helper, and a bridge it starts, inherit all of this.
          env: {
            ...process.env,
            HOME: home,
            CFFIXED_USER_HOME: home,
            TMPDIR: join(home, "tmp"),
            AUTODOM_TEST_ROOT: home,
            AUTODOM_HOME: join(home, ".autodom"), // the data folder of the server in run.mjs
            AUTODOM_SERVER_SELF_UPDATE: "0",
            AUTODOM_AUTO_RESTART: "0",
            AUTODOM_BROKER_ORPHAN_EXIT_MS: "10000",
            MOZ_CRASHREPORTER_DISABLE: "1",
            MOZ_REMOTE_ALLOW_SYSTEM_ACCESS: "1",
          },
        },
      ),
    );
    marionette = await Marionette.connect(marionettePort, child);
    // Without "ignore" Marionette itself closes the page's dialogs.
    const session = await marionette.send("WebDriver:NewSession", { unhandledPromptBehavior: "ignore" }, 30000);
    version = `Firefox/${session.capabilities.browserVersion}`;
    await marionette.send("WebDriver:SetTimeouts", { script: 8000 });
    await assertOwnHelperOnly();
    // Marionette turns the popup blocker off; users have it on.
    await privileged('Services.prefs.setBoolPref("dom.disable_open_during_load", true)');
    await marionette.send("Addon:Install", { path: extensionDir, temporary: true, allowPrivateBrowsing: incognito }, 30000);
  }

  // As `autodom setup` does it, with this home as the user's.
  function registerHelper() {
    const firefoxWasRun = process.platform === "darwin" ? ["Library", "Application Support", "Firefox"] : [".mozilla", "firefox"];
    mkdirSync(join(home, ...firefoxWasRun), { recursive: true });
    const out = execFileSync(process.execPath, [NATIVE_HELPER_SETUP, "--json"], {
      env: { PATH: process.env.PATH, HOME: home, AUTODOM_TEST_ROOT: home },
      encoding: "utf8",
    });
    const paths = JSON.parse(out).registered;
    if (paths.length !== 1 || !paths[0].startsWith(home)) throw new Error(`the helper was registered in ${paths.join(", ") || "no folder"}`);
    registered = true;
  }

  // The helper Firefox can reach is the one registered here, or none.
  async function assertOwnHelperOnly() {
    const dirs = await privileged(
      'return ["XREUserNativeManifests", "XRESysNativeManifests"].map((key) => Services.dirsvc.get(key, Ci.nsIFile).path)',
    );
    if (!dirs[0].startsWith(home) && !dirs[0].startsWith(`/private${home}`)) {
      throw new Error(`Firefox reads native helpers from ${dirs[0]}, outside the temporary home`);
    }
    const folder = process.platform === "darwin" ? "NativeMessagingHosts" : "native-messaging-hosts";
    const [own, system] = dirs.map((dir) => existsSync(join(dir, folder, `${NATIVE_HELPER}.json`)));
    if (system) throw new Error(`${NATIVE_HELPER} is registered in ${dirs[1]}; a test browser would reach it`);
    if (own !== registered) throw new Error(`${NATIVE_HELPER} is ${own ? "" : "not "}registered in ${dirs[0]}`);
  }

  // Runs an async function body with Firefox's own privileges.
  function privileged(body) {
    return marionette.exclusive(async () => {
      // The window selected last may be a popup that has closed since.
      const [handle] = await marionette.send("WebDriver:GetWindowHandles");
      await marionette.send("WebDriver:SwitchToWindow", { handle, focus: false });
      await marionette.send("Marionette:SetContext", { value: "chrome" });
      try {
        return await execute(body);
      } finally {
        await marionette.send("Marionette:SetContext", { value: "content" });
      }
    });
  }

  async function execute(body, { timeout, sandbox } = {}) {
    const script = `const done = arguments[arguments.length - 1];
      (async () => { ${body} })().then((value) => done({ value }), (error) => done({ error: String(error) }));`;
    const { value } = await marionette.send("WebDriver:ExecuteAsyncScript", { script, args: [], newSandbox: true, sandbox }, timeout);
    // null: the page went away before it could answer.
    if (value?.error) throw new Error(value.error);
    return value?.value ?? null;
  }

  // Marionette commands on the browser's own window, which it sends as the user's own input.
  const inWindow = (work) =>
    marionette.exclusive(async () => {
      const [handle] = await marionette.send("WebDriver:GetWindowHandles");
      await marionette.send("WebDriver:SwitchToWindow", { handle, focus: false });
      await marionette.send("Marionette:SetContext", { value: "chrome" });
      try {
        return await work();
      } finally {
        await marionette.send("Marionette:SetContext", { value: "content" });
      }
    });
  const actions = (list) => marionette.send("WebDriver:PerformActions", { actions: list });
  const KEYS = { Alt: "\uE00A", Shift: "\uE008", Control: "\uE009", Enter: "\uE007" };

  // The user's own click on something of the browser: a toolbar button, a prompt.
  const clickBrowser = (selector) =>
    inWindow(async () => {
      const { value } = await marionette.send("WebDriver:FindElement", { using: "css selector", value: selector });
      await marionette.send("WebDriver:ElementClick", { id: Object.values(value)[0] });
    });
  const clickAt = ({ x, y }) =>
    inWindow(() =>
      actions([
        {
          type: "pointer",
          id: "mouse",
          parameters: { pointerType: "mouse" },
          actions: [{ type: "pointerMove", x, y }, { type: "pointerDown", button: 0 }, { type: "pointerUp", button: 0 }],
        },
      ]),
    );
  // The user's own key press, e.g. "Alt+Shift+K".
  const pressKeys = (combo) => {
    const keys = combo.split("+").map((key) => KEYS[key] ?? key.toLowerCase());
    return inWindow(() =>
      actions([
        { type: "key", id: "keys", actions: [...keys.map((value) => ({ type: "keyDown", value })), ...[...keys].reverse().map((value) => ({ type: "keyUp", value }))] },
      ]),
    );
  };

  // Selects the tab without bringing it forward.
  async function selectPage(urlPart) {
    for (const handle of await marionette.send("WebDriver:GetWindowHandles")) {
      await marionette.send("WebDriver:SwitchToWindow", { handle, focus: false });
      const { value } = await marionette.send("WebDriver:GetCurrentURL").catch((error) => {
        if (/unexpected alert open/.test(error.message)) return { value: "" }; // no script runs there anyway
        throw error;
      });
      if (value.includes(urlPart)) return true;
    }
    return false;
  }

  // The browser's own dialogs of the tabs with urlPart in their URL: { type, text }.
  // `answer`: which of its buttons to press, "accept" or "dismiss".
  const nativeDialogs = (urlPart, answer) =>
    privileged(`const found = [];
      for (const win of Services.wm.getEnumerator("navigator:browser"))
        for (const { linkedBrowser: browser } of win.gBrowser.tabs) {
          if (!browser.currentURI.spec.includes(${JSON.stringify(urlPart)})) continue;
          const box = win.gBrowser.getTabDialogBox(browser);
          for (const { _frame } of [...box.getContentDialogManager()._dialogs, ...box.getTabDialogManager()._dialogs]) {
            const dialog = _frame.contentWindow?.Dialog;
            if (!dialog?.args) continue;
            found.push({ type: dialog.args.promptType, text: dialog.args.text });
            ${answer ? `dialog.ui.button${answer === "accept" ? 0 : 1}.click();` : ""}
          }
        }
      return found;`);

  async function quit() {
    // The add-on's storage and profile must reach the disk before a restart.
    await marionette.send("Marionette:Quit", { flags: ["eForceQuit"] }, 5000).catch(() => killGroup(child, "SIGTERM"));
    marionette.socket.destroy();
    await stop(child);
  }

  const driver = {
    name: "firefox",
    get version() {
      return version;
    },
    downloads,
    privileged,
    nativeDialogs,
    clickBrowser,
    pressKeys,
    // The user's answer to Firefox's own question about the add-on. It is a window of its own,
    // which Marionette cannot click in, and takes no answer in its first half second.
    answerPermissionPrompt: (allow) =>
      privileged(`const win = Services.wm.getMostRecentWindow("navigator:browser");
        const panel = win.document.getElementById("notification-popup");
        for (let i = 0; i < 80; i++) {
          const button = panel.state === "open" && panel.querySelector("#addon-webext-permissions-notification .popup-notification-${allow ? "primary" : "secondary"}-button");
          if (button) {
            await new Promise((r) => win.setTimeout(r, 700));
            button.click();
            return;
          }
          await new Promise((r) => win.setTimeout(r, 50));
        }
        throw new Error("Firefox did not ask the user");`),
    // The add-on's notifications, by ID, and a click on one, as Firefox reports it from the system.
    notifications: (clicked) =>
      privileged(`const { ExtensionParent } = ChromeUtils.importESModule("resource://gre/modules/ExtensionParent.sys.mjs");
        const extension = ExtensionParent.GlobalManager.getExtension(${JSON.stringify(addonId)});
        const { notificationsMap } = await ExtensionParent.apiManager.asyncGetAPI("notifications", extension);
        ${clicked ? `notificationsMap.emit("clicked", ${JSON.stringify(clicked)});` : ""}
        return Object.fromEntries([...notificationsMap].map(([id, note]) => [id, note.options.message]));`),
    // The user's own key press in the window that shows a page with this address, which it brings
    // forward. Marionette's own keys go to the first window. `combo`: Alt+Shift+K.
    pressKeysIn: (urlPart, combo) =>
      privileged(`const win = [...Services.wm.getEnumerator("navigator:browser")].find((w) => w.gBrowser.selectedBrowser.currentURI.spec.includes(${JSON.stringify(urlPart)}));
        win.focus();
        for (let i = 0; i < 40 && Services.focus.activeWindow !== win; i++) await new Promise((r) => win.setTimeout(r, 50));
        const input = Cc["@mozilla.org/text-input-processor;1"].createInstance(Ci.nsITextInputProcessor);
        input.beginInputTransactionForTests(win, () => true);
        const keys = ${JSON.stringify(combo.split("+"))}.map((key) => new win.KeyboardEvent("", key.length === 1 ? { key, code: "Key" + key, keyCode: key.charCodeAt(0) } : { key, code: key + "Left" }));
        for (const key of keys) input.keydown(key);
        for (const key of keys.reverse()) input.keyup(key);`),
    // Stops the add-on's background page, as Firefox does when it is idle, and wakes it.
    async restartBackground() {
      await privileged(`const { ExtensionParent } = ChromeUtils.importESModule("resource://gre/modules/ExtensionParent.sys.mjs");
        const extension = ExtensionParent.GlobalManager.getExtension(${JSON.stringify(addonId)});
        await extension.terminateBackground({ ignoreDevToolsAttached: true, disableResetIdleForTest: true });
        await extension.wakeupBackground();`);
    },
    // What the switch "Access your data for all websites" in about:addons does.
    // `only`: match patterns to give it in place of all websites.
    revokeSiteAccess: (only = []) =>
      privileged(`const { ExtensionPermissions } = ChromeUtils.importESModule("resource://gre/modules/ExtensionPermissions.sys.mjs");
        const { ExtensionParent } = ChromeUtils.importESModule("resource://gre/modules/ExtensionParent.sys.mjs");
        const extension = ExtensionParent.GlobalManager.getExtension(${JSON.stringify(addonId)});
        await ExtensionPermissions.remove(extension.id, { permissions: [], origins: ["<all_urls>"] }, extension);
        const only = ${JSON.stringify(only)};
        if (only.length) await ExtensionPermissions.add(extension.id, { permissions: [], origins: only }, extension);`),
    // What the choice "Run in Private Windows" in about:addons does, the reload included.
    async allowIncognito(on) {
      await privileged(`const { ExtensionPermissions } = ChromeUtils.importESModule("resource://gre/modules/ExtensionPermissions.sys.mjs");
        const { ExtensionParent } = ChromeUtils.importESModule("resource://gre/modules/ExtensionParent.sys.mjs");
        const { AddonManager } = ChromeUtils.importESModule("resource://gre/modules/AddonManager.sys.mjs");
        const id = ${JSON.stringify(addonId)};
        await ExtensionPermissions.${on ? "add" : "remove"}(id, { permissions: ["internal:privateBrowsingAllowed"], origins: [] }, ExtensionParent.GlobalManager.getExtension(id));
        await (await AddonManager.getAddonByID(id)).reload();`);
      incognito = on;
    },
    // A private window the user opens, in front. Resolves to its window's and tab's IDs as add-ons see them.
    openPrivate: (url) =>
      privileged(`const { ExtensionParent } = ChromeUtils.importESModule("resource://gre/modules/ExtensionParent.sys.mjs");
        const { tabTracker, windowTracker } = ExtensionParent.apiManager.global;
        const win = Services.wm.getMostRecentWindow("navigator:browser").OpenBrowserWindow({ private: true });
        await new Promise((r) => win.addEventListener("load", r, { once: true }));
        await win.delayedStartupPromise;
        const tab = win.gBrowser.selectedTab;
        win.openTrustedLinkIn(${JSON.stringify(url)}, "current");
        for (let i = 0; i < 100 && (tab.linkedBrowser.currentURI.spec === "about:blank" || tab.linkedBrowser.webProgress.isLoadingDocument); i++) await new Promise((r) => win.setTimeout(r, 50));
        win.focus();
        return { windowId: windowTracker.getId(win), tabId: tabTracker.getId(tab) };`),
    focusWindow: (windowId) =>
      privileged(`const { ExtensionParent } = ChromeUtils.importESModule("resource://gre/modules/ExtensionParent.sys.mjs");
        ExtensionParent.apiManager.global.windowTracker.getWindow(${Number(windowId)}).focus();`),
    // AutoDOM's sidebar as the user has it: `eval` reads it, `click` is a real click in it.
    sidebar: {
      isOpen: () =>
        privileged(`const { SidebarController } = Services.wm.getMostRecentWindow("navigator:browser");
          return SidebarController.isOpen && SidebarController.currentID.startsWith("${WIDGET}-");`),
      eval: (js) =>
        driver.extension(`(async () => {
          const [view] = browser.extension.getViews({ type: "sidebar" });
          if (!view) throw new Error("the sidebar is not open");
          return ((window, document) => (${js}))(view, view.document);
        })()`),
      // find: an expression for the element, or for null while it is not there yet.
      async click(find) {
        for (let i = 0; i < 60; i++) {
          const spot = await driver.sidebar.eval(`(() => {
            const found = ${find};
            if (!found) return null;
            found.scrollIntoView({ block: "center" });
            const box = found.getBoundingClientRect();
            return box.width ? { x: box.x + box.width / 2, y: box.y + box.height / 2 } : null;
          })()`);
          if (spot) {
            const origin = await privileged(`const outer = Services.wm.getMostRecentWindow("navigator:browser").document.getElementById("sidebar");
              const a = outer.getBoundingClientRect(), b = outer.contentDocument.getElementById("webext-panels-browser").getBoundingClientRect();
              return { x: a.x + b.x, y: a.y + b.y };`);
            return clickAt({ x: Math.round(origin.x + spot.x), y: Math.round(origin.y + spot.y) });
          }
          await sleep(100);
        }
        throw new Error(`not in the sidebar: ${find}`);
      },
    },
    /** A picture of the browser's window, its own parts and the sidebar included: base64 PNG. Also without a visible window. */
    windowPicture: () => inWindow(async () => (await marionette.send("WebDriver:TakeScreenshot", { full: false, hash: false })).value),
    // Turns the add-on off, for good: there is no driver.extension() afterwards.
    disable: () =>
      privileged(`const { AddonManager } = ChromeUtils.importESModule("resource://gre/modules/AddonManager.sys.mjs");
        await (await AddonManager.getAddonByID(${JSON.stringify(addonId)})).disable();`),
    enable: () =>
      privileged(`const { AddonManager } = ChromeUtils.importESModule("resource://gre/modules/AddonManager.sys.mjs");
        await (await AddonManager.getAddonByID(${JSON.stringify(addonId)})).enable();`),
    closeNormalWindows: () =>
      privileged(`const { PrivateBrowsingUtils } = ChromeUtils.importESModule("resource://gre/modules/PrivateBrowsingUtils.sys.mjs");
        for (const win of [...Services.wm.getEnumerator("navigator:browser")]) if (!PrivateBrowsingUtils.isWindowPrivate(win)) win.close();`),
    registerHelper,
    page: (urlPart) => ({
      exists: () => marionette.exclusive(() => selectPage(urlPart)),
      eval: (js, { timeout = 10000 } = {}) =>
        marionette.exclusive(async () => {
          if (!(await selectPage(urlPart))) throw new Error(`no page with ${urlPart} in its URL`);
          return execute(`return (${js});`, { timeout });
        }),
      // A click the browser takes as the user's own, so popups and downloads are allowed.
      userClick: (id) =>
        marionette.exclusive(async () => {
          await selectPage(urlPart);
          await execute("document.notifyUserGestureActivation();", { sandbox: "system" });
          // By the page, as in Chrome: from the system sandbox the page would get it as real input.
          await execute(`document.getElementById(${JSON.stringify(id)}).click();`);
        }),
      // The user's mouse: real input, which the page sees as trusted.
      userPress: (id) =>
        marionette.exclusive(async () => {
          await selectPage(urlPart);
          const { x, y } = await execute(`const r = document.getElementById(${JSON.stringify(id)}).getBoundingClientRect(); return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) };`);
          const move = { type: "pointerMove", x, y, duration: 0, origin: "viewport" };
          await marionette.send("WebDriver:PerformActions", {
            actions: [{ type: "pointer", id: "mouse", parameters: { pointerType: "mouse" }, actions: [move, { type: "pointerDown", button: 0 }, { type: "pointerUp", button: 0 }] }],
          });
        }),
    }),
    // As page().userPress, also with a key: Enter on the focused element, or with modifiers
    // held (as in Chrome's protocol: 2 Ctrl, 4 Cmd, 8 Shift).
    press: (urlPart, id, { key, modifiers = 0 } = {}) =>
      marionette.exclusive(async () => {
        await selectPage(urlPart);
        const { x, y } = await execute(`const e = document.getElementById(${JSON.stringify(id)}); ${key ? "e.focus();" : ""} const r = e.getBoundingClientRect(); return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) };`);
        const held = [[2, "\uE009"], [4, "\uE03D"], [8, "\uE008"]].filter(([bit]) => modifiers & bit).map(([, value]) => value);
        const keys = (type) => held.map((value) => ({ type, value }));
        const wait = (n) => Array.from({ length: n }, () => ({ type: "pause", duration: 0 }));
        const actions = key
          ? [{ type: "key", id: "keys", actions: [{ type: "keyDown", value: "\uE007" }, { type: "keyUp", value: "\uE007" }] }]
          : [
              { type: "key", id: "keys", actions: [...keys("keyDown"), ...wait(3), ...keys("keyUp")] },
              { type: "pointer", id: "mouse", parameters: { pointerType: "mouse" }, actions: [...wait(held.length), { type: "pointerMove", x, y, duration: 0, origin: "viewport" }, { type: "pointerDown", button: 0 }, { type: "pointerUp", button: 0 }] },
            ];
        await marionette.send("WebDriver:PerformActions", { actions });
      }),
    // The user types this address into the address bar of the tab in front.
    type: (_urlPart, url) =>
      privileged(`const win = Services.wm.getMostRecentWindow("navigator:browser");
        win.gURLBar.focus();
        win.gURLBar.value = ${JSON.stringify(url)};
        win.gURLBar.setPageProxyState("invalid");
        win.gURLBar.handleCommand();`),
    stopWorker: () => driver.restartBackground(),
    // As the Reload button in about:debugging.
    reloadExtension: () =>
      privileged(`const { AddonManager } = ChromeUtils.importESModule("resource://gre/modules/AddonManager.sys.mjs");
        await (await AddonManager.getAddonByID(${JSON.stringify(addonId)})).reload();`),
    // As a user who lets this site open windows.
    allowPopups: (origin) =>
      privileged(`for (const of of ["", "^privateBrowsingId=1"]) Services.perms.addFromPrincipal(Services.scriptSecurityManager.createContentPrincipalFromOrigin(${JSON.stringify(origin)} + of), "popup", Services.perms.ALLOW_ACTION);`),
    // A tab the user opens with the browser's own means, in front.
    openTab: (url) =>
      privileged(`const win = Services.wm.getMostRecentWindow("navigator:browser");
        win.openTrustedLinkIn(${JSON.stringify(url)}, "tab", { inBackground: false, relatedToCurrent: true });`),
    // Runs an expression in a page of the extension, where browser.* works.
    async extension(js) {
      const url = `${EXTENSION_ORIGIN}/${EXTENSION_PAGE}`;
      await privileged(`const isPrivate = (w) => ChromeUtils.importESModule("resource://gre/modules/PrivateBrowsingUtils.sys.mjs").PrivateBrowsingUtils.isWindowPrivate(w);
        const last = Services.wm.getMostRecentWindow("navigator:browser");
        const win = isPrivate(last) ? [...Services.wm.getEnumerator("navigator:browser")].find((w) => !isPrivate(w)) ?? last : last;
        const tab = win.gBrowser.addTab(${JSON.stringify(url)}, {
          triggeringPrincipal: Services.scriptSecurityManager.getSystemPrincipal(), inBackground: true });
        for (let i = 0; i < 100 && (tab.linkedBrowser.currentURI.spec !== ${JSON.stringify(url)} || tab.linkedBrowser.webProgress.isLoadingDocument); i++)
          await new Promise((r) => win.setTimeout(r, 50));`);
      try {
        return await driver.page(url).eval(js);
      } finally {
        await privileged(`for (const win of Services.wm.getEnumerator("navigator:browser"))
          for (const tab of [...win.gBrowser.tabs])
            if (tab.linkedBrowser.currentURI.spec === ${JSON.stringify(url)}) win.gBrowser.removeTab(tab);`);
      }
    },
    // Sends a message as the user's sidebar does, the only place that may answer for the user.
    // It is opened for that, as the same page in a tab is refused.
    async panel(message) {
      await privileged(`const { SidebarController } = Services.wm.getMostRecentWindow("navigator:browser");
        const [id] = [...SidebarController.sidebars.keys()].filter((key) => key.startsWith("${WIDGET}-"));
        if (!id) throw new Error("the add-on has no sidebar");
        if (!SidebarController.isOpen || SidebarController.currentID !== id) await SidebarController.show(id);`);
      return driver.extension(`(async () => {
        for (let i = 0; i < 100; i++) {
          const [view] = browser.extension.getViews({ type: "sidebar" });
          if (view?.document.readyState === "complete") return view.browser.runtime.sendMessage(${JSON.stringify(message)});
          await new Promise((r) => setTimeout(r, 50));
        }
        throw new Error("the sidebar did not open");
      })()`);
    },
    async restart() {
      await quit();
      await start();
    },
    async close() {
      await quit();
      removeDir(profile);
    },
  };

  try {
    if (helper === true) registerHelper();
    await start();
  } catch (error) {
    marionette?.socket.destroy();
    if (child) await stop(child, 0);
    removeDir(profile);
    throw error;
  }
  return driver;
}
