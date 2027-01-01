// Derives the Firefox manifest from extension/manifest.json, which stays the Chromium one.

// Never change it: with another one this would be a second add-on at Mozilla, and the native helper lets only this one in.
export const FIREFOX_ID = "aswin2kumarforme@gmail.com";
export const FIREFOX_MIN_VERSION = "153.0";

// The service worker's importScripts() files, in order.
const IMPORTED_SCRIPTS = [
  "browser-adapter.js",
  "feature-flags.js",
  "providers.js",
  "playback.js",
  "media-tools.js",
  "context-targets.js",
  "workflow-engine.js",
  "pointer-input.js",
  "tab-size.js",
  "step-trail.js",
  "agent-tools.js",
  "action-gate.js",
  "secret-fields.js",
  "link-proof.js",
  "senders.js",
  "approvals.js",
  "tab-isolation.js",
  "tab-guard.js",
  "tool-lanes.js",
  "link-status.js",
  "scheduler.js",
  "debug-capture.js",
  "har-recorder.js",
  "request-watch.js",
  "user-input.js",
  "blocked-popups.js",
].map((name) => `background/${name}`);

// What only Firefox's background page loads, right after the browser adapter. In Chromium
// common/tab-recorder.js belongs to the offscreen page.
export const FIREFOX_SCRIPTS = [
  "firefox/adapter.js",
  "firefox/site-access.js",
  "firefox/cdp-shim.js",
  "firefox/page-domain.js",
  "firefox/dialogs.js",
  "firefox/emulation-domain.js",
  "firefox/page-hooks.js",
  "firefox/page-records.js",
  "firefox/net-domain.js",
  "firefox/fetch-domain.js",
  "common/tab-recorder.js",
  "firefox/recorder.js",
];

const CHROMIUM_ONLY_KEYS = ["key", "update_url", "side_panel", "storage"];
const CHROMIUM_ONLY_PERMISSIONS = ["debugger", "sidePanel", "offscreen", "tabCapture"];

function backgroundScripts() {
  const scripts = [...IMPORTED_SCRIPTS, "background/service-worker.js"];
  scripts.splice(scripts.indexOf("background/browser-adapter.js") + 1, 0, ...FIREFOX_SCRIPTS);
  return scripts;
}

export function toFirefoxManifest(chromeManifest) {
  const m = structuredClone(chromeManifest);
  for (const key of CHROMIUM_ONLY_KEYS) delete m[key];

  const supported = (p) => !CHROMIUM_ONLY_PERMISSIONS.includes(p);
  m.permissions = [...m.permissions.filter(supported), "webRequestBlocking", "webRequestFilterResponse"];
  m.optional_permissions = (m.optional_permissions ?? []).filter(supported);
  if (!m.optional_permissions.length) delete m.optional_permissions;

  m.background = { scripts: backgroundScripts() };
  // The Chromium policy as it is. It has to be named: Firefox's default one upgrades ws://
  // to wss://, which would cut off the local bridge.
  if (!m.content_security_policy?.extension_pages) throw new Error("extension/manifest.json has no content security policy");
  m.sidebar_action = {
    default_panel: chromeManifest.side_panel.default_path,
    default_title: "AutoDOM",
    default_icon: m.icons,
    open_at_install: false,
  };
  // Without it Firefox puts the button inside its Extensions menu, not in the toolbar.
  m.action.default_area = "navbar";
  // The icon is nearly black. `light` is the one for a dark toolbar, which has light text.
  m.action.theme_icons = [[16, "icons/icon16.png"], [32, "icons/icon48.png"]].map(([size, dark]) => ({ light: "firefox/icon-on-dark.svg", dark, size }));
  // Ctrl+Shift+K belongs to Firefox's Web Console, and it cannot be overridden.
  m.commands["toggle-chat-panel"].suggested_key = { default: "Alt+Shift+K" };
  m.commands["toggle-inline-ai"].suggested_key = { default: "Alt+Shift+L" };
  // Where Firefox looks for updates of the add-on that is signed for our own distribution. An add-on for the
  // page at Mozilla must not have it.
  m.browser_specific_settings = {
    gecko: {
      id: FIREFOX_ID,
      strict_min_version: FIREFOX_MIN_VERSION,
      update_url: "https://eziocode.github.io/autodom-extension/firefox-updates.json",
      data_collection_permissions: {
        required: ["websiteContent", "websiteActivity", "browsingActivity", "authenticationInfo"],
      },
    },
  };
  return m;
}
