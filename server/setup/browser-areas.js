// The browser areas of setup (areas.js says what an area is): the native helper is registered here; the
// extension itself has to be added by the user, in the browser, so there is a guide for that.
//
// Of ctx they use, besides what every area does:
//   extensionDir   the folder a Chromium browser loads
//   browserDirs, extensionIds   from the command line: folders and IDs of the user's own
//   moved          an AutoDOM of another folder was in use before: its extension has to go
//   bridge         the server's status, { browsers: [{ instanceId, label, install?, siteAccess? }] }, or
//                  null when none runs
//   links          Map of browser id to the instanceId that appeared while its steps were shown
//   askHelper(wrapper) -> the helper's answer to "version", or null
//   isPublished(url)   what Mozilla's page has (mozilla.js)
import { existsSync, realpathSync } from "node:fs";
import { dirname, join } from "node:path";
import { installNativeHost, NAMED_FOLDERS, nativeHostState, nativeHostTargets, uninstallNativeHost } from "../native-host-install.js";
import {
  BROWSERS, clipboardCommand, clipboardInput, detectBrowsers, EXTENSIONS_PAGE, extensionsPageCommand, FIREFOX_ADDON_MIN, revealCommand,
} from "./platform.js";

// The id the bridge links an extension under until its real id arrives (then renamed).
const PLACEHOLDER_ID = "legacy";
const withoutNumber = (label) => String(label ?? "").trim().replace(/ \d+$/, "");

/** The browser behind a label of the server's list, by its id; null when it says none we know. */
export const browserOf = (label) => BROWSERS.find((b) => b.label.test(withoutNumber(label)))?.id ?? null;
const isNameless = (label) => /^(browser|chromium)?$/i.test(withoutNumber(label));

/** The linked browsers of a server's status; one without an id, or under the placeholder, does not count. */
export const linkedIn = (bridge) =>
  (Array.isArray(bridge?.browsers) ? bridge.browsers : []).filter((b) => typeof b?.instanceId === "string" && b.instanceId !== "" && b.instanceId !== PLACEHOLDER_ID);

const real = (path) => {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
};

const ACCESS = "In Firefox open about:addons, click AutoDOM, then Permissions, and turn on Access your data for all websites";

function browserArea(browser) {
  const { id, name } = browser;
  const area = { kind: "browser", id, name };
  const firefox = Boolean(browser.addonUrl);
  const named = id === NAMED_FOLDERS;
  const setup = named ? "autodom setup --browser-dir <its folder>" : `autodom setup --browsers ${id}`;
  const serverDir = (ctx) => join(ctx.root, "server");
  const where = (ctx) => ({ env: ctx.env, platform: ctx.platform, home: ctx.home, ...(ctx.reg && { reg: ctx.reg }) });
  const registration = (ctx) => nativeHostState({ serverDir: serverDir(ctx), browser: id, ...where(ctx) });
  const given = (ctx) => ctx.browserDirs.length + ctx.extensionIds.length > 0;
  const link = (ctx) =>
    linkedIn(ctx.bridge).find((b) => b.instanceId === ctx.links?.get(id)) ??
    linkedIn(ctx.bridge).find((b) => browserOf(b.label) === id) ??
    (browser.noBrand ? linkedIn(ctx.bridge).find((b) => isNameless(b.label) || (named && browserOf(b.label) === null)) : undefined);

  const portStep = (ctx) => (ctx.port === 9876 ? [] : [`Open AutoDOM's popup and set the port to ${ctx.port}`]);
  const numbered = (steps) => steps.flatMap((s, i) => [].concat(s).map((line, j) => (j ? `   ${line}` : `${i + 1}. ${line}`)));

  async function addonGuide(ctx) {
    const onPage = await ctx.isPublished(browser.addonApi);
    const access = `${ACCESS} (when it is off, AutoDOM can do nothing on a page)`;
    if (onPage.published !== false) {
      return {
        open: [],
        lines: numbered([
          [
            `Open this page in Firefox and press Add to Firefox: ${browser.addonUrl}`,
            ...(onPage.published === null ? [`(It has to be version ${FIREFOX_ADDON_MIN} or newer. An older one does not work with this AutoDOM.)`] : []),
            "If AutoDOM is there already, open about:addons, press the gear button and choose Check for Updates.",
          ],
          access,
          ...portStep(ctx),
        ]),
      };
    }
    const none = [
      "AutoDOM for Firefox is not available from Mozilla's page at the moment.",
      ...(onPage.version ? [`The page still has version ${onPage.version}, which does not work with this AutoDOM.`] : []),
    ];
    if (ctx.owned) {
      return {
        open: [],
        blocked: true,
        lines: [
          ...none,
          "There are two other ways, both from a clone of the repository: for one session in any Firefox, or for good in Firefox ESR.",
          "INSTALL.md describes them: https://github.com/eziocode/autodom-extension/blob/main/INSTALL.md#firefox",
        ],
      };
    }
    return {
      open: [],
      lines: [
        ...none,
        "From this clone it can be loaded for one session:",
        ...numbered([
          "Build it: node scripts/build-extensions.mjs",
          "Open about:debugging#/runtime/this-firefox in Firefox and press Load Temporary Add-on…",
          `Pick ${join(ctx.root, "dist", "firefox", "manifest.json")}`,
          access,
          ...portStep(ctx),
        ]),
        "It is gone after a restart of Firefox. To keep it, for testers, there is Firefox ESR: INSTALL.md, \"for good, in Firefox ESR\".",
      ],
    };
  }

  function folderGuide(ctx) {
    const { platform, extensionDir, has, env, exists } = ctx;
    const reveal = revealCommand(platform, extensionDir);
    const clip = clipboardCommand(platform, has);
    const page = extensionsPageCommand(platform, browser, has, { env, exists });
    return {
      open: [
        // explorer.exe exits 1 even when it opened the window: starting it is the success.
        reveal && { ...reveal, options: { ...(platform === "win32" && { detached: true }), ...(reveal.verbatim && { verbatim: true }) }, ok: "Folder opened" },
        clip && { ...clip, options: { input: clipboardInput(platform, extensionDir) }, ok: "Path copied" },
        // A browser binary keeps running as the browser; `open` returns at once.
        page && { ...page, options: page.cmd === "open" ? {} : { detached: true }, ok: `${name} extensions page opened` },
      ].filter(Boolean),
      lines: numbered([
        `Open this page in ${named ? "that browser" : name}, if it is not open yet: ${EXTENSIONS_PAGE}`,
        "Turn on Developer mode (top right)",
        ...(ctx.moved ? [["Remove the AutoDOM you loaded from the old folder", "(An AutoDOM installed by your company stays as it is.)"]] : []),
        ['Drag the "extension" folder onto the page', `(or press Load unpacked and choose: ${extensionDir})`],
        ...portStep(ctx),
      ]),
    };
  }

  return Object.assign(area, {
    detect(ctx) {
      const { state } = registration(ctx);
      if (named) return { present: ctx.browserDirs.length > 0 || state !== "none", state };
      return { present: detectBrowsers({ platform: ctx.platform, exists: ctx.exists, has: ctx.has, env: ctx.env }).some((b) => b.id === id), state };
    },

    plan(ctx) {
      const { state, targets, wrapper } = registration(ctx);
      const what = state === "old" ? "point the helper to this AutoDOM" : "let the browser start the helper";
      const own = named ? ctx.browserDirs.map((d) => ({ target: join(d, "NativeMessagingHosts"), registered: false })) : [];
      if (state === "current" && !given(ctx)) return targets.map((t) => ({ do: "none", target: t.target, what }));
      return [...[...targets, ...own].map((t) => ({ do: "register", target: t.target, what })), { do: "register", target: wrapper, what: "the file that starts the helper" }];
    },

    apply(ctx) {
      const before = registration(ctx);
      if (before.state === "current" && !given(ctx)) return { changed: [] };
      if (!before.targets.length && id !== NAMED_FOLDERS) throw new Error(`it is not known where ${name} looks for the helper on this system. Give its own folder: --browser-dir <folder>`);
      const was = new Set(before.targets.filter((t) => t.registered).map((t) => t.target));
      const { extensionIds, browserDirs } = ctx;
      installNativeHost({ serverDir: serverDir(ctx), browsers: [id], browserDirs, extensionIds, ...where(ctx) });
      const after = registration(ctx);
      return { changed: after.targets.filter((t) => t.registered).map(({ target }) => ({ target, created: !was.has(target) })) };
    },

    /** null: nothing to do. { lines, open: commands that help, blocked: it cannot be done now }. */
    async guide(ctx) {
      // After a move the one that is linked may be the extension of the old folder.
      if (link(ctx) && !ctx.moved) return null;
      return firefox ? addonGuide(ctx) : folderGuide(ctx);
    },

    isLink: (b) => browserOf(b.label) === id || isNameless(b.label) || browserOf(b.label) === null,

    async verify(ctx) {
      const { state, wrapper, runs, targets } = registration(ctx);
      if (!targets.length && id !== NAMED_FOLDERS) return { state: "action", text: `it is not known where ${name} looks for the helper on this system`, fix: ["autodom setup --browser-dir <its own folder>"] };
      if (state === "none") return { state: "action", text: "not set up", fix: [setup] };
      if (state === "old" && runs && real(runs) !== real(serverDir(ctx))) return { state: "action", text: `its helper belongs to the AutoDOM in ${runs}`, fix: [`To use this one: ${setup}`] };
      if (state === "old") return { state: "action", text: "its helper is not registered as it should be", fix: [setup] };
      const answer = await ctx.askHelper(wrapper);
      if (!answer?.ok) return { state: "failed", text: "the helper does not start", fix: [`Run ${setup} again. If that does not help, look whether Node.js was moved or removed`] };
      if (real(answer.serverDir) !== real(serverDir(ctx))) return { state: "action", text: `its helper belongs to the AutoDOM in ${answer.serverDir}`, fix: [`To use this one: ${setup}`] };
      if (!ctx.bridge) return { state: "ready", text: "the helper works. The extension was not checked, because no AutoDOM server is running: start an AI tool that uses it, or run autodom setup" };
      const b = link(ctx);
      // A browser does not tell its folder, so one that says it is Chrome may well be this one.
      if (!b && named) return { state: "ready", text: "the helper works. Which linked browser is in such a folder cannot be told" };
      if (!b) {
        return {
          state: "action",
          idle: true, // it may just be closed
          text: `the helper works, but ${firefox ? "the add-on" : "the extension"} is not linked`,
          fix: firefox
            ? [`Start Firefox and look in about:addons whether AutoDOM is there and turned on. To add it: ${setup}`]
            : [`Start ${name} and look on ${EXTENSIONS_PAGE} whether AutoDOM is there and turned on. To add it: ${setup}`, 'When its popup says "Set up AutoDOM", restart the browser once'],
        };
      }
      if (!firefox) return { state: "ready", text: "linked" };
      const kind =
        b.install === "temporary" ? "linked, as a temporary add-on: only until Firefox restarts"
        : b.install === "installed" ? "linked, and installed for good"
        : "linked. Whether it is installed for good is not known: the add-on is older than 10.1";
      if (b.siteAccess === false) return { state: "action", text: `${kind}. It may not use websites`, fix: [ACCESS] };
      return { state: "ready", text: kind };
    },

    remove(ctx) {
      return { removed: uninstallNativeHost({ browsers: [id], dry: ctx.dry === true, ...where(ctx) }).removed, left: [], backups: [] };
    },
  });
}

/** For the old `--browser none`: the helper for every browser that is there, and steps for any of them. */
export const ANY_BROWSER = {
  ...browserArea({ id: NAMED_FOLDERS, name: "Your browser", label: /(?!)/, noBrand: true }),
  id: "none",
  detect: () => ({ present: true, state: "none" }),
  plan: (ctx) => nativeHostTargets({ env: ctx.env, platform: ctx.platform, home: ctx.home }).manifests.filter((m) => existsSync(dirname(dirname(m))) || /mozilla/i.test(m)).map((target) => ({ do: "register", target, what: "let the browser start the helper" })),
  apply(ctx) {
    const { registered } = installNativeHost({ serverDir: join(ctx.root, "server"), browserDirs: ctx.browserDirs, extensionIds: ctx.extensionIds, env: ctx.env, platform: ctx.platform, home: ctx.home, ...(ctx.reg && { reg: ctx.reg }) });
    return { changed: registered.map((target) => ({ target, created: true })) };
  },
  isLink: () => true,
  async verify(ctx) {
    const b = linkedIn(ctx.bridge).find((x) => x.instanceId === ctx.links?.get("none"));
    return b ? { state: "ready", text: `linked: ${b.label}` } : { state: "action", text: "no browser has linked yet", fix: ["autodom setup"] };
  },
};

export const BROWSER_AREAS = [...BROWSERS, { id: NAMED_FOLDERS, name: "Browsers in folders of your own", label: /(?!)/, noBrand: true }].map(browserArea);
