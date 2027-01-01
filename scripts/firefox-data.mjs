// What the add-on tells Firefox's users about data (data_collection_permissions in its manifest), against
// what AutoDOM can do. The kinds are Mozilla's:
// https://extensionworkshop.com/documentation/develop/firefox-builtin-data-consent/
//
// A kind has to be declared when one of its permissions is in the manifest or one of its tools exists, and
// may not be declared otherwise. A permission that is in no row stops a release until somebody has decided
// what it means: put it into a row here, or into NO_DATA.

export const DATA = {
  // Page text and pictures, for the AI tool that asked.
  websiteContent: {
    permissions: ["<all_urls>", "activeTab", "scripting", "webRequestFilterResponse"],
    tools: ["get_dom_state", "extract_text", "get_html", "take_screenshot", "take_snapshot", "fetch_page_source"],
  },
  // Clicks, typing, and the requests of the pages worked on.
  websiteActivity: {
    permissions: ["webRequest", "webRequestBlocking"],
    tools: ["get_network_requests", "get_console_logs", "har_entries", "get_recording", "step_trail"],
  },
  // Addresses and titles of tabs, and what was downloaded.
  browsingActivity: {
    permissions: ["tabs", "webNavigation", "downloads", "history", "topSites", "sessions"],
    tools: ["list_tabs", "list_downloads"],
  },
  // Cookies; a recording can hold them too.
  authenticationInfo: {
    permissions: ["cookies"],
    tools: ["get_cookies", "har_stop"],
  },
  bookmarksInfo: { permissions: ["bookmarks"], tools: [] },
  locationInfo: { permissions: ["geolocation"], tools: [] },
};

// These give AutoDOM nothing about the user that it hands on.
export const NO_DATA = ["alarms", "tabGroups", "storage", "clipboardWrite", "notifications", "nativeMessaging"];

/** What is wrong with the declaration of a Firefox manifest, one sentence each; [] when it is right. tools: the names of all. */
export function checkDeclaration(manifest, tools) {
  const permissions = new Set([manifest.permissions, manifest.optional_permissions, manifest.host_permissions, manifest.optional_host_permissions].flatMap((list) => list ?? []));
  const names = new Set(tools);
  const { required = [], optional = [] } = manifest.browser_specific_settings?.gecko?.data_collection_permissions ?? {};
  const declared = new Set([...required, ...optional]);
  const wrong = [];
  if (!declared.size) wrong.push("the manifest declares no kind of data");
  for (const [kind, row] of Object.entries(DATA)) {
    const signs = [...row.permissions.filter((p) => permissions.has(p)).map((p) => `the permission ${p}`), ...row.tools.filter((t) => names.has(t)).map((t) => `the tool ${t}`)];
    if (signs.length && !declared.has(kind)) wrong.push(`${kind} is not declared, but there is ${signs.join(", ")}`);
    if (!signs.length && declared.has(kind)) wrong.push(`${kind} is declared, but no permission and no tool stands for it`);
  }
  for (const kind of declared) if (!Object.hasOwn(DATA, kind)) wrong.push(`${kind} is declared, but scripts/firefox-data.mjs does not know it`);
  const known = new Set([...NO_DATA, ...Object.values(DATA).flatMap((row) => row.permissions)]);
  for (const p of permissions) if (!known.has(p)) wrong.push(`the permission ${p} is not in scripts/firefox-data.mjs: decide which kind of data it stands for`);
  for (const t of Object.values(DATA).flatMap((row) => row.tools)) if (!names.has(t)) wrong.push(`scripts/firefox-data.mjs names the tool ${t}, which does not exist`);
  return wrong;
}
