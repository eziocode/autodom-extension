// Drives a Chromium browser over --remote-debugging-pipe, in a throwaway profile.
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { assertTestCopy, EXTENSION_PAGE, NATIVE_HELPER } from "./extension.mjs";
import { stop, tempDir, track, removeDir } from "./processes.mjs";
import { installNativeHost } from "../../server/native-host-install.js";

const DEFAULT_BINARY = {
  darwin: "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  linux: "/usr/bin/google-chrome",
}[process.platform];

// Folders every profile reads helpers from. The per-user folder is inside the
// profile, so a throwaway profile never sees the real one.
const SYSTEM_HELPER_DIRS = [
  "/Library/Google/Chrome/NativeMessagingHosts",
  "/Library/Application Support/Chromium/NativeMessagingHosts",
  "/etc/opt/chrome/native-messaging-hosts",
  "/etc/chromium/native-messaging-hosts",
];

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

class Pipe {
  #waiting = new Map();
  #id = 0;
  #closed = false;

  constructor(child) {
    this.input = child.stdio[3];
    this.input.on("error", () => {});
    let buffer = "";
    child.stdio[4].setEncoding("utf8").on("data", (chunk) => {
      buffer += chunk;
      let end;
      while ((end = buffer.indexOf("\0")) >= 0) {
        const message = JSON.parse(buffer.slice(0, end));
        buffer = buffer.slice(end + 1);
        const waiter = this.#waiting.get(message.id);
        if (!waiter) continue;
        this.#waiting.delete(message.id);
        if (message.error) waiter.reject(new Error(message.error.message));
        else waiter.resolve(message.result);
      }
    });
    child.once("exit", () => {
      this.#closed = true;
      for (const { reject } of this.#waiting.values()) reject(new Error("the browser exited"));
      this.#waiting.clear();
    });
  }

  send(method, params = {}, sessionId, timeout = 8000) {
    if (this.#closed) return Promise.reject(new Error("the browser exited"));
    const id = ++this.#id;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#waiting.delete(id);
        reject(new Error(`${method}: no answer in ${timeout} ms`));
      }, timeout);
      const settle = (fn) => (value) => {
        clearTimeout(timer);
        fn(value);
      };
      this.#waiting.set(id, { resolve: settle(resolve), reject: settle(reject) });
      this.input.write(JSON.stringify({ id, method, params, sessionId }) + "\0");
    });
  }
}

// helper: { serverDir, home, tmp } registers the native helper in the throwaway profile and nowhere
// else. home and tmp are the test server's, where the helper finds that server's token; without a helper
// the extension links to nothing. incognito: the user has allowed the extension in incognito.
export async function launch({ extensionDir, helper, incognito = false, headed = false, binary = process.env.CHROME_BIN || DEFAULT_BINARY, args = [] }) {
  assertTestCopy(extensionDir);
  for (const dir of SYSTEM_HELPER_DIRS) {
    if (existsSync(join(dir, `${NATIVE_HELPER}.json`))) throw new Error(`${NATIVE_HELPER} is registered in ${dir}; a test browser would reach it`);
  }
  const profile = tempDir("autodom-e2e-chrome-");
  const home = join(profile, "home");
  const downloads = join(profile, "downloads");
  mkdirSync(home);
  mkdirSync(join(profile, "Default"), { recursive: true });
  mkdirSync(downloads);
  writeFileSync(
    join(profile, "Default", "Preferences"),
    JSON.stringify({
      download: { default_directory: downloads, prompt_for_download: false },
      // Several downloads from one site, without the prompt nobody could answer.
      profile: {
        default_content_setting_values: { automatic_downloads: 1 },
        // As a user who lets one site open windows. The cases use 127.0.0.1, but for this.
        content_settings: { exceptions: { popups: { "http://localhost:*,*": { setting: 1 } } } },
      },
    }),
  );

  if (helper) {
    const host = join(profile, "native-host");
    mkdirSync(host);
    installNativeHost({
      serverDir: helper.serverDir,
      env: { ...process.env, AUTODOM_TEST_ROOT: process.env.AUTODOM_TEST_ROOT || profile, AUTODOM_NATIVE_HOST_HOME: host, AUTODOM_BROWSER_DIRS: profile },
    });
  }

  let child;
  let pipe;
  let extensionId;
  let userId; // see asUser()
  let version;

  async function start() {
    child = track(
      spawn(
        binary,
        [
          "--remote-debugging-pipe",
          "--enable-unsafe-extension-debugging",
          `--user-data-dir=${profile}`,
          "--no-first-run",
          "--no-default-browser-check",
          "--use-mock-keychain",
          "--password-store=basic",
          "--mute-audio",
          "--autoplay-policy=no-user-gesture-required",
          "--window-size=1280,900",
          // Nothing leaves the machine.
          "--host-resolver-rules=MAP * ~NOTFOUND , EXCLUDE 127.0.0.1 , EXCLUDE localhost , EXCLUDE xyzzy.localhost",
          ...(headed ? [] : ["--headless=new"]),
          ...args,
          "about:blank",
        ],
        {
          detached: true,
          stdio: ["ignore", "ignore", "ignore", "pipe", "pipe"],
          // CFFIXED_USER_HOME: macOS ignores HOME when it looks for ~/Library.
          env: { ...process.env, HOME: helper?.home || home, CFFIXED_USER_HOME: home, AUTODOM_TEST_ROOT: process.env.AUTODOM_TEST_ROOT || profile, ...(helper && { TMPDIR: helper.tmp }) },
        },
      ),
    );
    pipe = new Pipe(child);
    version = (await pipe.send("Browser.getVersion", {}, undefined, 40000)).product;
    await pipe.send("Browser.grantPermissions", { permissions: ["geolocation"] });
    extensionId = await load(extensionDir, incognito);
    userId = null;
  }

  const load = async (path, enableInIncognito) => (await pipe.send("Extensions.loadUnpacked", { path, enableInIncognito }, undefined, 20000)).id;

  async function evaluate(targetId, expression, timeout, userGesture = false) {
    const { sessionId } = await pipe.send("Target.attachToTarget", { targetId, flatten: true });
    try {
      const reply = await pipe.send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true, userGesture }, sessionId, timeout);
      if (reply.exceptionDetails) {
        throw new Error(reply.exceptionDetails.exception?.description || reply.exceptionDetails.text);
      }
      return reply.result.value ?? null; // as Firefox reports undefined
    } finally {
      await pipe.send("Target.detachFromTarget", { sessionId }).catch(() => {});
    }
  }

  async function find(urlPart) {
    const { targetInfos } = await pipe.send("Target.getTargets");
    return targetInfos.find((t) => t.type === "page" && t.url.includes(urlPart));
  }

  // Runs an expression in a page of its own at `url`, once `ready` is true there.
  async function evaluateAt(url, ready, js) {
    const { targetId } = await pipe.send("Target.createTarget", { url, background: true });
    try {
      for (let i = 0; i < 50 && !(await evaluate(targetId, `Boolean(${ready})`)); i++) await sleep(50);
      return await evaluate(targetId, js);
    } finally {
      await pipe.send("Target.closeTarget", { targetId }).catch(() => {});
    }
  }

  // What the user does with their windows, private ones too: from a second extension that
  // may see them all, so it does not depend on what AutoDOM may do.
  async function asUser(js) {
    if (!userId) {
      const dir = join(profile, "user-extension");
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, "manifest.json"), JSON.stringify({ manifest_version: 3, name: "The user", version: "1", permissions: ["tabs", "tabGroups", "contentSettings"] }));
      writeFileSync(join(dir, "blank.html"), "<!doctype html><title>user</title>");
      userId = await load(dir, true);
    }
    return evaluateAt(`chrome-extension://${userId}/blank.html`, "globalThis.chrome?.windows", js);
  }

  const driver = {
    name: "chrome",
    get version() {
      return version;
    },
    downloads,
    page: (urlPart) => ({
      exists: async () => Boolean(await find(urlPart)),
      eval: async (js, { timeout = 8000 } = {}) => {
        const target = await find(urlPart);
        if (!target) throw new Error(`no page with ${urlPart} in its URL`);
        return evaluate(target.targetId, js, timeout);
      },
      // A click the browser takes as the user's own, so popups and downloads are allowed.
      userClick: async (id) => {
        const target = await find(urlPart);
        await evaluate(target.targetId, `document.getElementById(${JSON.stringify(id)}).click()`, 8000, true);
      },
      // The user's mouse: real input, which the page sees as trusted. Its tab has to be in front.
      userPress: async (id) => {
        const { targetId } = await find(urlPart);
        const at = await evaluate(targetId, `(({ x, y, width, height }) => ({ x: x + width / 2, y: y + height / 2 }))(document.getElementById(${JSON.stringify(id)}).getBoundingClientRect())`, 8000);
        const { sessionId } = await pipe.send("Target.attachToTarget", { targetId, flatten: true });
        for (const type of ["mousePressed", "mouseReleased"]) await pipe.send("Input.dispatchMouseEvent", { type, ...at, button: "left", clickCount: 1 }, sessionId);
        await pipe.send("Target.detachFromTarget", { sessionId }).catch(() => {});
      },
    }),
    // Real input, which the page sees as the user's (isTrusted). The answer to the
    // release may never come: the page can be gone by then.
    async press(urlPart, id, { key, modifiers = 0 } = {}) {
      const target = await find(urlPart);
      const { sessionId } = await pipe.send("Target.attachToTarget", { targetId: target.targetId, flatten: true });
      const [x, y] = await evaluate(target.targetId, `(() => { const e = document.getElementById(${JSON.stringify(id)}); ${key ? "e.focus();" : ""} const r = e.getBoundingClientRect(); return [r.x + r.width / 2, r.y + r.height / 2]; })()`);
      const events = key
        ? ["keyDown", "keyUp"].map((type) => ["Input.dispatchKeyEvent", { type, key, code: key, windowsVirtualKeyCode: 13, text: type === "keyDown" ? "\r" : undefined }])
        : ["mousePressed", "mouseReleased"].map((type) => ["Input.dispatchMouseEvent", { type, x, y, button: "left", clickCount: 1, modifiers }]);
      for (const [method, params] of events) await Promise.race([pipe.send(method, params, sessionId).catch(() => {}), sleep(150)]);
      await pipe.send("Target.detachFromTarget", { sessionId }).catch(() => {});
    },
    // As the address bar opens it.
    async type(urlPart, url) {
      const target = await find(urlPart);
      const { sessionId } = await pipe.send("Target.attachToTarget", { targetId: target.targetId, flatten: true });
      await Promise.race([pipe.send("Page.navigate", { url, transitionType: "address_bar" }, sessionId).catch(() => {}), sleep(1500)]);
      await pipe.send("Target.detachFromTarget", { sessionId }).catch(() => {});
    },
    allowPopups: async () => {}, // on localhost, in the profile
    // As for anybody who loaded AutoDOM unpacked. Without it Chrome turns the extension off
    // when it reloads itself.
    async developerMode() {
      const { targetId } = await pipe.send("Target.createTarget", { url: "chrome://extensions/", background: true });
      const on = `new Promise((r) => chrome.developerPrivate.updateProfileConfiguration({ inDeveloperMode: true }, () => r(true)))`;
      try {
        for (let i = 0; i < 40 && !(await evaluate(targetId, "Boolean(globalThis.chrome?.developerPrivate)")); i++) await sleep(50);
        await evaluate(targetId, on);
      } finally {
        await pipe.send("Target.closeTarget", { targetId }).catch(() => {});
      }
    },
    // The switch "Allow in Incognito" on the extension's page. Chrome reloads the extension for it.
    async allowIncognito(on) {
      await driver.developerMode();
      const set = `new Promise((r) => chrome.developerPrivate.updateExtensionConfiguration({ extensionId: ${JSON.stringify(extensionId)}, incognitoAccess: ${on} }, () => r(chrome.runtime.lastError?.message ?? null)))`;
      const error = await evaluateAt("chrome://extensions/", "globalThis.chrome?.developerPrivate", set);
      if (error) throw new Error(error);
      incognito = on;
    },
    asUser,
    // A private window the user opens, in front. Resolves to { windowId, tabId }.
    openPrivate: (url) => asUser(`chrome.windows.create({ url: ${JSON.stringify(url)}, incognito: true, focused: true }).then((w) => ({ windowId: w.id, tabId: w.tabs[0].id }))`),
    // As a user who lets pages in private windows know their place. What the browser is told for
    // all its pages does not reach those.
    allowPrivateLocation: () => asUser(`chrome.contentSettings.location.set({ primaryPattern: "<all_urls>", setting: "allow", scope: "incognito_session_only" }).then(() => 1)`),
    // Headless Chrome cancels every download of a private window until it is told where to put it.
    async allowPrivateDownloads(urlPart) {
      const { targetId } = await find(urlPart);
      const { sessionId } = await pipe.send("Target.attachToTarget", { targetId, flatten: true });
      await pipe.send("Page.setDownloadBehavior", { behavior: "allow", downloadPath: downloads }, sessionId); // for as long as this session is attached
    },
    focusWindow: (windowId) => asUser(`chrome.windows.update(${windowId}, { focused: true }).then(() => 1)`),
    targets: async () => (await pipe.send("Target.getTargets")).targetInfos,
    // Runs an expression in the extension's service worker.
    async worker(js) {
      const { targetInfos } = await pipe.send("Target.getTargets");
      const target = targetInfos.find((t) => t.type === "service_worker" && t.url.includes(extensionId));
      if (!target) throw new Error("the service worker is not running");
      return evaluate(target.targetId, js);
    },
    // A tab the user opens with the browser's own means, in front.
    openTab: async (url) => void (await pipe.send("Target.createTarget", { url })),
    // Runs an expression in a page of the extension, where chrome.* works.
    async extension(js) {
      const url = `chrome-extension://${extensionId}/${EXTENSION_PAGE}`;
      const { targetId } = await pipe.send("Target.createTarget", { url, background: true });
      try {
        for (let i = 0; i < 50 && !(await evaluate(targetId, "Boolean(globalThis.chrome?.storage)")); i++) await sleep(50);
        return await evaluate(targetId, js);
      } finally {
        await pipe.send("Target.closeTarget", { targetId }).catch(() => {});
      }
    },
    // Sends a message as the user's side panel does, the only place that may answer for
    // the user. The same page in a tab is refused, so the panel itself is opened.
    async panel(message) {
      const url = `chrome-extension://${extensionId}/sidepanel/index.html`;
      const open = async () => (await pipe.send("Target.getTargets")).targetInfos.find((t) => t.url.startsWith(url));
      if (!(await open())) {
        const { targetId } = await pipe.send("Target.createTarget", { url: `chrome-extension://${extensionId}/${EXTENSION_PAGE}`, background: true });
        try {
          for (let i = 0; i < 50 && !(await evaluate(targetId, "Boolean(globalThis.chrome?.sidePanel)")); i++) await sleep(50);
          const windowId = await evaluate(targetId, "chrome.windows.getLastFocused().then(({ id }) => id)");
          await evaluate(targetId, `chrome.sidePanel.open({ windowId: ${windowId} })`, undefined, true);
        } finally {
          await pipe.send("Target.closeTarget", { targetId }).catch(() => {});
        }
      }
      let target;
      const ready = () => evaluate(target.targetId, "Boolean(globalThis.chrome?.runtime?.id && document.body)").catch(() => false);
      for (let i = 0; i < 100 && !((target = await open()) && (await ready())); i++) await sleep(50);
      if (!target) throw new Error("the side panel did not open");
      return evaluate(target.targetId, `chrome.runtime.sendMessage(${JSON.stringify(message)})`);
    },
    // Loads the extension again, as its Reload button does. chrome.runtime.reload()
    // leaves it disabled in a throwaway profile.
    async reloadExtension() {
      extensionId = await load(extensionDir, incognito);
    },
    // Stops the extension's service worker, as Chrome does when it is idle.
    async stopWorker() {
      const { targetInfos } = await pipe.send("Target.getTargets");
      const worker = targetInfos.find((t) => t.type === "service_worker" && t.url.includes(extensionId));
      if (!worker) throw new Error("the extension has no running worker");
      await pipe.send("Target.closeTarget", { targetId: worker.targetId });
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

  async function quit() {
    await pipe.send("Browser.close").catch(() => {});
    await stop(child);
    // The crash handler, a process group of its own, writes its database in this home
    // once more after the browser exits: the folder would be back after its removal.
    const handlerRuns = () => execFileSync("ps", ["-axo", "command="], { encoding: "utf8" }).includes(`--database=${home}`);
    for (let i = 0; i < 30 && handlerRuns(); i++) await sleep(100);
  }

  try {
    await start();
  } catch (error) {
    if (child) await stop(child, 0);
    removeDir(profile);
    throw error;
  }
  return driver;
}
