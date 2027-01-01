// The command line of setup, status and uninstall. Anything unknown is an error that names what is
// known, before anything was changed.

import { MODES as FIREFOX_MODES } from "./firefox.js";

export class Usage extends Error {}

const LISTS = ["--browsers", "--clients", "--skills"];
const ALLOWED = {
  setup: [...LISTS, "--browser", "--browser-dir", "--extension-id", "--firefox-mode", "--scope", "--port", "--name", "--yes", "--dry-run", "--no-wait"],
  status: ["--port", "--name"],
  uninstall: [...LISTS, "--all", "--scope", "--name", "--yes", "--dry-run"],
  revoke: ["--port"],
  firefox: [],
};
const SWITCHES = { "--yes": "yes", "--dry-run": "dryRun", "--all": "all" };
const MODES = { "--status": "status", "--uninstall": "uninstall", "--revoke": "revoke", "--firefox": "firefox" };
const KINDS = { "--browsers": "browser", "--clients": "client", "--skills": "skill" };

export const EXAMPLE = "autodom setup --browsers chrome,firefox --clients claude-code,cursor --skills claude-code --yes";

/**
 * lists: { browser, client, skill }, each a list of areas, "all", or undefined when not given.
 * only: the area of the old --browser, "none" for --browser none, undefined without it.
 */
export function parseArgs(argv, areas) {
  const out = { mode: "setup", lists: {}, only: undefined, browserDirs: [], extensionIds: [], firefoxMode: null, scope: null, port: 9876, portGiven: false, name: "autodom", yes: false, dryRun: false, all: false, wait: true };
  const used = [];
  const known = (kind) => areas.filter((a) => a.kind === kind && a.id !== "folder");
  const areaOf = (kind, id) => {
    const area = known(kind).find((a) => a.id === id || a.aliases?.includes(id));
    if (!area) throw new Usage(`There is no ${kind === "skill" ? "place for the skill file" : kind} "${id}". Known: ${known(kind).map((a) => a.id).join(", ")}`);
    return area;
  };
  for (let i = 0; i < argv.length; i++) {
    const at = argv[i].startsWith("--") ? argv[i].indexOf("=") : -1;
    const flag = at > 0 ? argv[i].slice(0, at) : argv[i] === "-y" ? "--yes" : argv[i];
    const value = (what) => {
      const v = at > 0 ? argv[i].slice(at + 1) : argv[++i];
      if (v === undefined || v === "" || (at < 0 && v.startsWith("--"))) throw new Usage(`${flag} needs ${what}`);
      return v;
    };
    if (flag === "--check") {
      out.check = true; // setup.sh and setup.ps1: are the options right, and is there a terminal where one is needed?
      continue;
    }
    if (flag === "--help" || flag === "-h") return { ...out, mode: "help" };
    if (MODES[flag]) {
      out.mode = MODES[flag];
      continue;
    }
    used.push(flag);
    if (KINDS[flag]) {
      const kind = KINDS[flag];
      const ids = value("a list, like all, none or " + known(kind).slice(0, 2).map((a) => a.id).join(",")).toLowerCase().split(",").map((x) => x.trim()).filter(Boolean);
      if (ids.length > 1 && (ids.includes("all") || ids.includes("none"))) throw new Usage(`${flag}: all and none stand alone`);
      const before = Array.isArray(out.lists[kind]) ? out.lists[kind] : [];
      out.lists[kind] = ids[0] === "all" ? "all" : ids[0] === "none" ? [] : [...new Set([...before, ...ids.map((id) => areaOf(kind, id))])];
    } else if (flag === "--browser") {
      const id = value("a browser, or none").toLowerCase();
      out.only = id === "none" ? "none" : areaOf("browser", id);
    } else if (flag === "--browser-dir") out.browserDirs.push(value("the folder of a browser"));
    else if (flag === "--extension-id") {
      const id = value("an extension ID");
      if (!/^[a-p]{32}$/.test(id)) throw new Usage(`Invalid extension ID '${id}': it has 32 letters from a to p`);
      out.extensionIds.push(id);
    } else if (flag === "--firefox-mode") {
      out.firefoxMode = value(`one of ${FIREFOX_MODES.join(", ")}`).toLowerCase();
      if (!FIREFOX_MODES.includes(out.firefoxMode)) throw new Usage(`--firefox-mode is ${FIREFOX_MODES.join(", ")}`);
    } else if (flag === "--scope") {
      out.scope = value("user or project");
      if (out.scope !== "user" && out.scope !== "project") throw new Usage("--scope is user (for all projects) or project (for this folder)");
    } else if (flag === "--port") {
      const text = value("a number");
      const n = Number(text);
      if (!/^\d+$/.test(text) || n < 1 || n > 65535) throw new Usage("--port is a number from 1 to 65535");
      Object.assign(out, { port: n, portGiven: true });
    } else if (flag === "--name") {
      out.name = value("a name");
      if (!/^[A-Za-z0-9._-]{1,64}$/.test(out.name)) throw new Usage("--name has up to 64 letters, digits, dots, - and _");
    } else if (flag === "--no-wait") out.wait = false;
    else if (SWITCHES[flag]) out[SWITCHES[flag]] = true;
    else throw new Usage(`Unknown option ${flag}. Known for ${out.mode}: ${ALLOWED[out.mode].join(", ") || "none"}`);
  }
  const odd = used.find((f) => !ALLOWED[out.mode].includes(f));
  if (odd) throw new Usage(`${odd} does not go with ${out.mode}. Known: ${ALLOWED[out.mode].join(", ") || "none"}`);
  if (out.only !== undefined && Object.keys(out.lists).length) throw new Usage("--browser is the old way for one browser: use --browsers with the other lists");
  return out;
}

export function helpText(areas) {
  const ids = (kind) => areas.filter((a) => a.kind === kind && a.id !== "folder").map((a) => a.id).join(", ");
  return [
    "AutoDOM setup: choose browsers and AI tools, and set them up. Run it again at any time.",
    "",
    "  autodom setup                  asks what to set up",
    "  autodom setup --dry-run        shows what would be changed, and changes nothing",
    "  autodom status                 what is set up, what is broken, and how to mend it",
    "  autodom uninstall              takes out what setup added",
    "  autodom firefox                opens the Firefox that dev-persistent made (below)",
    "",
    `  --browsers <list>   ${ids("browser")}`,
    `  --clients <list>    ${ids("client")}`,
    `  --skills <list>     ${ids("skill")}`,
    "                      each list: names with commas, all (what is on this computer) or none",
    "  --scope user|project   skill files for all projects, or for this folder",
    "  --port <n>          another port than 9876",
    "  --name <name>       another name for the entry than autodom",
    "  --browser-dir <folder>, --extension-id <id>   a browser or an extension of your own",
    "  --firefox-mode signed           the add-on with Mozilla's signature, for good, in any Firefox (not tested yet)",
    "  --firefox-mode dev-persistent   unsigned, for good, in a profile of its own: Firefox ESR, Developer Edition",
    "                                  or Nightly, from a clone",
    "  --firefox-mode dev              unsigned, until Firefox restarts, from a clone",
    "  --yes               do not ask",
    "  --no-wait           do not wait until the browser is linked",
    "  --all               (uninstall) everything that setup added",
    "",
    `Without a terminal: ${EXAMPLE}`,
    "Exit codes: 0 all ready, 1 something failed, 2 something is left for you to do, 3 wrong option, 130 stopped",
  ];
}
