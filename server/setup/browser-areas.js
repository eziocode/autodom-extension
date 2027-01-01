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
// For Firefox (firefox.js, firefox-dev.js, mozilla.js):
//   files          { list, read, real }: how its programs are looked at
//   findSigned(), fetchSigned(found, dir)   the add-on with Mozilla's signature
//   buildFirefox(root) -> the unsigned add-on, built from the clone
//   firefoxMode    from the command line; firefox: what `ask` found out; dryRun
import { existsSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { installNativeHost, NAMED_FOLDERS, nativeHostState, nativeHostTargets, uninstallNativeHost } from "../native-host-install.js";
import { Usage } from "./args.js";
import { EDITIONS, findFirefoxes, FIREFOX_MIN, firefoxAt, modesFor, nameOf, takesUnsigned, whyNot } from "./firefox.js";
import { devProfile, devStart, makeDevProfile, modeInUse, removeDevProfile } from "./firefox-dev.js";
import { FIREFOX_XPI_URL } from "./mozilla.js";
import {
  BROWSERS, clipboardCommand, clipboardInput, detectBrowsers, EXTENSIONS_PAGE, extensionsPageCommand, revealCommand,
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

// What status calls a mode, and what --firefox-mode does.
const SETUP_MODE = { temporary: "dev", signed: "signed", "unsigned-dev": "dev-persistent" };
const IN_USE = {
  temporary: "linked, as a temporary add-on: only until Firefox restarts",
  signed: "linked, and installed for good: signed",
  "unsigned-dev": "linked, and installed for good: unsigned, in the dev profile",
  unsigned: "linked, and installed for good: unsigned, in another profile than the dev profile",
};

function browserArea(browser) {
  const { id, name } = browser;
  const area = { kind: "browser", id, name };
  const firefox = browser.firefox === true;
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

  // A share bundle is no npm install, but it cannot build the add-on either.
  const isClone = (ctx) => !ctx.owned && ctx.exists(join(ctx.root, "scripts", "build-extensions.mjs"));

  // The ways into this Firefox, and the one that is taken: ctx.firefox = { program, mode, start, signed, chosen }.
  // start: setup starts a throwaway Firefox for the mode dev. chosen: the user named the mode. Without a prompt the first way is taken.
  async function askFirefox(ctx, { prompt, old }) {
    if (ctx.env.FIREFOX_BIN && !firefoxAt(ctx, ctx.env.FIREFOX_BIN)) throw new Usage(`FIREFOX_BIN names ${ctx.env.FIREFOX_BIN}, which is not there`);
    const wanted = ctx.firefoxMode;
    const found = findFirefoxes(ctx);
    const programs = found.length ? found : [{ path: null, edition: "unknown", version: null, old: false }];
    // A dry run makes no request, so it takes a signed add-on that was asked for as there.
    const signed = ctx.dryRun ? { state: wanted === "signed" ? "there" : "unknown" } : await ctx.findSigned();
    const facts = (p) => ({ ...p, signed: signed.state === "there", clone: isClone(ctx) });
    const modes = (p) => modesFor(facts(p)).filter((m) => (!wanted || m === wanted) && !(old && m === "dev-persistent"));
    for (const p of found) ctx.say(`  ${nameOf(p)} in ${p.app ?? p.path}${p.old ? `: too old, AutoDOM needs ${FIREFOX_MIN} or newer` : p.closed ? ` (${p.closed})` : ""}`);

    const usable = programs.filter((p) => modes(p).length);
    if (wanted && !usable.length) {
      const reasons = [...new Set(programs.map((p) => whyNot(wanted, facts(p))))];
      throw new Usage(`--firefox-mode ${wanted} does not work here: ${reasons.join("; ")}${wanted === "signed" && signed.state === "unknown" ? " that could be looked up" : ""}`);
    }
    let program = usable[0] ?? programs.find((p) => !p.old) ?? programs[0];
    if (prompt && usable.length > 1) {
      const answer = await prompt.select("Which Firefox?", usable.map((p) => ({ label: nameOf(p), hint: p.app ?? p.path })));
      if (answer === null) return false;
      program = usable[answer];
    }
    const ways = modes(program).flatMap((mode) =>
      mode === "signed" ? [{ mode, label: "signed: installed for good", hint: `version ${signed.version}, the signed add-on of this release; Firefox checks the signature` }]
      : mode === "dev-persistent" ? [{ mode, label: "dev-persistent: unsigned, in a Firefox profile of its own", hint: "stays after a restart" }]
      : [
          ...(program.path && !program.closed ? [{ mode, start: true, label: "dev: in a new Firefox profile that is thrown away", hint: "gone when that Firefox closes" }] : []),
          { mode, label: "dev: load it yourself in your own Firefox, as a temporary add-on", hint: "gone when Firefox restarts" },
        ],
    );
    let way = ways.find((w) => !w.start) ?? null;
    if (prompt && ways.length > 1) {
      const answer = await prompt.select(`How should ${nameOf(program)} get AutoDOM?`, ways.map(({ label, hint }) => ({ label, hint })));
      if (answer === null) return false;
      way = ways[answer];
    }
    if (ctx.dryRun && !wanted) ctx.say("  Whether there is a signed add-on is looked up when you run this without --dry-run.");
    ctx.firefox = { program, mode: way?.mode ?? null, start: way?.start === true, signed, chosen: Boolean(wanted || (prompt && ways.length > 1)) };
    return true;
  }

  // Release and Beta keep a signed add-on only; what it takes is said wherever that cannot be had.
  function permanent(ctx) {
    const { program, signed } = ctx.firefox;
    return [
      signed.state === "unknown" ? "Whether there is an AutoDOM for Firefox with Mozilla's signature could not be looked up. Run this again when you are online."
      : signed.version ? `The signed AutoDOM for Firefox there is, version ${signed.version}, is too old for this AutoDOM.`
      : "There is no AutoDOM for Firefox with Mozilla's signature at the moment.",
      takesUnsigned(program.edition) && !program.closed
        ? `To keep it in ${EDITIONS[program.edition]} without a signature: ${setup} --firefox-mode dev-persistent${isClone(ctx) ? "" : ", from a clone of the repository"}`
        : `To keep an add-on, ${program.edition === "unknown" ? "Firefox Release and Beta need" : `${EDITIONS[program.edition]} needs`} that signature. No setting changes that. Once there is a signed file, setup installs it. Firefox ESR, Developer Edition and Nightly can keep the unsigned one, from a clone: --firefox-mode dev-persistent.`,
    ];
  }

  async function addonGuide(ctx) {
    const { program, mode, start, signed } = ctx.firefox;
    const access = `${ACCESS} (when it is off, AutoDOM can do nothing on a page)`;
    if (mode === "signed") {
      const dir = mkdtempSync(join(tmpdir(), "autodom-xpi-"));
      const done = () => rmSync(dir, { recursive: true, force: true });
      let file;
      try {
        file = await ctx.fetchSigned(signed, dir);
      } catch (err) {
        done();
        return { open: [], lines: [], blocked: true, failed: `the signed add-on was not used: ${err.message}` };
      }
      const open =
        !program.path || program.closed ? []
        : program.app && ctx.platform === "darwin" ? [{ cmd: "open", args: ["-a", program.app, file], ok: `${nameOf(program)} was opened with the signed add-on` }]
        : [{ cmd: program.path, args: [file], options: { detached: true }, ok: `${nameOf(program)} was opened with the signed add-on` }];
      return {
        open,
        done, // the file is Firefox's once it is installed
        lines: numbered([
          ["Firefox checks Mozilla's signature and asks you: press Add", `(If no Firefox asks, open this address in it: ${FIREFOX_XPI_URL})`],
          access,
          ...portStep(ctx),
        ]),
      };
    }
    if (mode === "dev-persistent") {
      const { command, problem } = devStart(ctx);
      if (problem) return { open: [], lines: [], blocked: true, failed: problem };
      return {
        open: [{ ...command, ok: `${nameOf(program)} was started with its own profile for AutoDOM` }],
        lines: [
          ...numbered(["Work in the Firefox window with that profile. To open it, now and later: autodom firefox", access, ...portStep(ctx)]),
          "The add-on is unsigned, and stays after a restart. After an update of this clone, run this setup again to renew it.",
        ],
      };
    }
    if (mode !== "dev") {
      if (program.old) return { open: [], blocked: true, lines: [`Firefox ${program.version} is too old: AutoDOM needs ${FIREFOX_MIN} or newer.`] };
      return {
        open: [],
        blocked: true,
        lines: [
          ...permanent(ctx),
          "For one session, any Firefox takes it from a clone of the repository: --firefox-mode dev.",
          "INSTALL.md describes the ways: https://github.com/eziocode/autodom-extension/blob/main/INSTALL.md#firefox",
        ],
      };
    }
    const script = join(ctx.root, "scripts", "dev-firefox.mjs");
    const again = `node ${/\s/.test(script) ? `"${script}"` : script}`;
    const stays = signed.state === "there" ? [] : permanent(ctx);
    if (start) {
      return {
        open: [{ cmd: process.execPath, args: [script], options: { detached: true, env: { FIREFOX_BIN: program.path } }, ok: "Firefox is being started, in a new profile that is thrown away" }],
        lines: [
          "This is a temporary add-on: it is removed when that Firefox closes or restarts.",
          `To start it again later, or to see why no window opens: ${again}`,
          ...portStep(ctx),
          ...stays,
        ],
      };
    }
    return {
      open: [],
      lines: [
        "From this clone it can be loaded for one session:",
        ...numbered([
          "Build it: node scripts/build-extensions.mjs",
          "Open about:debugging#/runtime/this-firefox in Firefox and press Load Temporary Add-on…",
          `Pick ${join(ctx.root, "dist", "firefox", "manifest.json")}`,
          access,
          ...portStep(ctx),
        ]),
        "This is a temporary add-on: it is removed when Firefox restarts.",
        `Or in a Firefox profile of its own that is thrown away afterwards: ${again}`,
        ...stays,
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

  // Registers the helper: [{ target, created }].
  function register(ctx, before) {
    if (before.state === "current" && !given(ctx)) return [];
    if (!before.targets.length && id !== NAMED_FOLDERS) throw new Error(`it is not known where ${name} looks for the helper on this system. Give its own folder: --browser-dir <folder>`);
    const was = new Set(before.targets.filter((t) => t.registered).map((t) => t.target));
    const { extensionIds, browserDirs } = ctx;
    installNativeHost({ serverDir: serverDir(ctx), browsers: [id], browserDirs, extensionIds, ...where(ctx) });
    const after = registration(ctx);
    return after.targets.filter((t) => t.registered).map(({ target }) => ({ target, created: !was.has(target) }));
  }

  return Object.assign(area, {
    detect(ctx) {
      const { state } = registration(ctx);
      if (named) return { present: ctx.browserDirs.length > 0 || state !== "none", state };
      if (firefox) {
        const found = findFirefoxes(ctx);
        const tooOld = found.length > 0 && found.every((p) => p.old);
        return { present: found.length > 0, state, ...(tooOld && { hint: `only version ${found[0].version}, AutoDOM needs ${FIREFOX_MIN}` }) };
      }
      return { present: detectBrowsers({ platform: ctx.platform, exists: ctx.exists, has: ctx.has, env: ctx.env }).some((b) => b.id === id), state };
    },

    ...(firefox && { ask: askFirefox }),

    plan(ctx) {
      const { state, targets, wrapper } = registration(ctx);
      const what = state === "old" ? "point the helper to this AutoDOM" : "let the browser start the helper";
      const dev = ctx.firefox?.mode === "dev-persistent" && firefox ? devProfile(ctx) : null;
      const profile = dev ? [{ do: dev.state === "ours" ? "change" : "create", target: dev.dir, what: "a Firefox profile of its own. Only there, unsigned add-ons are allowed" }] : [];
      const own = named ? ctx.browserDirs.map((d) => ({ target: join(d, "NativeMessagingHosts"), registered: false })) : [];
      if (state === "current" && !given(ctx)) return [...targets.map((t) => ({ do: "none", target: t.target, what })), ...profile];
      return [...[...targets, ...own].map((t) => ({ do: "register", target: t.target, what })), { do: "register", target: wrapper, what: "the file that starts the helper" }, ...profile];
    },

    apply(ctx) {
      const before = registration(ctx);
      if (ctx.firefox?.mode === "dev-persistent" && firefox) {
        const made = makeDevProfile(ctx, ctx.firefox.program);
        return { changed: [made, ...register(ctx, before)] };
      }
      return { changed: register(ctx, before) };
    },

    /** Its extension is linked already. After a move the one that is linked may be the one of the old folder. */
    isDone: (ctx) => Boolean(link(ctx)) && !ctx.moved && (!ctx.firefox?.chosen || !firefox || ctx.firefox.mode === SETUP_MODE[modeInUse(ctx, link(ctx))]),

    /**
     * null: nothing to do. { lines, open: commands that help, blocked: it cannot be done now, failed: why it
     * went wrong, done(): to call when the user is through }.
     */
    async guide(ctx) {
      if (area.isDone(ctx)) return null;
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
            ? [
                ...(devProfile(ctx).state === "ours" ? ["To open the Firefox with the dev profile: autodom firefox"] : []),
                `Start Firefox and look in about:addons whether AutoDOM is there and turned on. To add it: ${setup}`,
              ]
            : [`Start ${name} and look on ${EXTENSIONS_PAGE} whether AutoDOM is there and turned on. To add it: ${setup}`, 'When its popup says "Set up AutoDOM", restart the browser once'],
        };
      }
      if (!firefox) return { state: "ready", text: "linked" };
      const kind =
        IN_USE[modeInUse(ctx, b)] ??
        (b.install === "installed" ? "linked, and installed for good. Whether it is signed is not known" : "linked. Whether it is installed for good is not known: the add-on is older than 10.1");
      if (b.siteAccess === false) return { state: "action", text: `${kind}. It may not use websites`, fix: [ACCESS] };
      return { state: "ready", text: kind };
    },

    remove(ctx) {
      const dev = firefox ? removeDevProfile(ctx, ctx.dry === true) : { removed: [], left: [] };
      return { removed: [...uninstallNativeHost({ browsers: [id], dry: ctx.dry === true, ...where(ctx) }).removed, ...dev.removed], left: dev.left, backups: [] };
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
