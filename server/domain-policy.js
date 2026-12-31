// The operator's domain limits: AUTODOM_ALLOWED_DOMAINS and AUTODOM_BLOCKED_DOMAINS.
//
// They cover every tool that is not read-only, and the reads that can reach a site no
// tab shows (cookies, raw fetches). What a call is checked against:
//
//   url    the target the tool names (navigate, open_new_tab, a cookie or fetch URL)
//   tab    the page in the tab, for everything that acts on a page
//   steps  a container (batch_actions, workflow_run): each step is checked by itself
//   none   closing, switching or leaving a tab, and AutoDOM's own records
//
// Only the browser knows which page a tab shows, so the limits travel on each
// TOOL_CALL and the extension does the "tab" checks. checkCall and what it uses are
// kept word for word in extension/background/action-gate.js (domainLimits);
// tests/domain-policy.test.mjs runs one table against both.

const NO_CHECK_TOOLS = new Set([
  "close_tab", "browser_close", "switch_tab", "switch_to_popup", "close_popup", "browser_navigate_back",
  "pin_tab", "unpin_tab", "finish_session", "start_recording", "stop_recording", "macro_record_stop",
  "workflow_save", "workflow_delete", "workflow_record_stop", "workflow_from_recording", "run_cancel",
  "schedule_create", "schedule_update", "schedule_delete", "schedule_run_now", "shortcut_save", "shortcut_delete",
  "tab_recording_stop",
]);
const STEP_TOOLS = new Set(["batch_actions", "workflow_run", "workflow_run_many"]);
// Tools that act on the URL they are given, or on the page when they get none.
const URL_TOOLS = new Set([
  "get_cookies", "set_cookie", "delete_cookie", "clear_cookies", "har_start", "workflow_record_start",
  "fetch_page_source", "browser_fetch_raw", "verify_artifact_counts",
]);
// Reads that can reach a site no tab shows, with the user's login. Limits cover them too.
const SITE_DATA_READS = new Set(["get_cookies", "fetch_page_source", "browser_fetch_raw", "verify_artifact_counts"]);

/** What a call must be checked against: { kind: "url"|"tab"|"steps"|"none", url? }. */
export function limitTarget(tool, params) {
  const p = params || {};
  const url = typeof p.url === "string" && p.url.trim() ? p.url : null;
  if (tool === "navigate" || tool === "browser_navigate") {
    if (p.action === "back" || p.action === "forward") return { kind: "none" };
    return url && p.action !== "reload" ? { kind: "url", url } : { kind: "tab" };
  }
  if (tool === "open_new_tab" || (tool === "browser_tabs" && String(p.action || "").toLowerCase() === "new")) {
    return url ? { kind: "url", url } : { kind: "none" };
  }
  if (tool === "browser_tabs" || NO_CHECK_TOOLS.has(tool)) return { kind: "none" };
  if (STEP_TOOLS.has(tool)) return { kind: "steps" };
  return url && URL_TOOLS.has(tool) ? { kind: "url", url } : { kind: "tab" };
}

// The host a URL leads to. "" for no page at all (about:blank, a new tab), null for
// something that is not a web page (file:, data:, chrome:).
function limitHost(raw) {
  const text = String(raw || "").trim();
  if (!text || /^about:/i.test(text) || /^(chrome|edge|brave):\/\/newtab\/?$/i.test(text)) return "";
  const inner = /^(?:view-source|blob|filesystem):(.+)$/is.exec(text);
  if (inner) return limitHost(inner[1]);
  // "site.test" and "site.test:8080/x" are hosts, not schemes.
  const bare = !/^[a-z][a-z0-9+.-]*:/i.test(text) || /^[a-z0-9.-]+:\d+(?:[/?#]|$)/i.test(text);
  try {
    const u = new URL(bare ? `https://${text}` : text);
    if (!/^(https?|wss?|ftp):$/.test(u.protocol)) return null;
    return u.hostname.toLowerCase().replace(/\.+$/, "");
  } catch {
    return null;
  }
}

const listed = (list, host) => list.some((d) => d === "*" || host === d || host.endsWith(`.${d}`));

/** Limits that came from another process, or null when they are not limits at all. */
export function normalizeLimits(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const clean = (v) => (Array.isArray(v) ? v.filter((d) => typeof d === "string" && d) : []);
  return { allow: clean(value.allow), block: clean(value.block) };
}

export function limitsActive(limits) {
  return !!limits && (limits.allow.length > 0 || limits.block.length > 0);
}

/** False for a plain read, which runs everywhere. */
export function limitsCover(tool, tier) {
  return tier !== "read" || SITE_DATA_READS.has(tool);
}

/**
 * null when the call may run, else { error, blocked, domain, tier }. Without a
 * tabUrl a call that needs one passes: the caller cannot judge it.
 */
export function checkCall(limits, { tool, params, tier, tabUrl }) {
  if (!limitsActive(limits) || !limitsCover(tool, tier)) return null;
  const target = limitTarget(tool, params);
  if (target.kind === "none" || target.kind === "steps") return null;
  const url = target.kind === "url" ? target.url : tabUrl;
  if (target.kind === "tab" && tabUrl === undefined) return null;
  const host = limitHost(url);
  if (host === "") return null;
  const refuse = (error) => ({ error, blocked: true, domain: host, tier });
  if (host !== null && listed(limits.block, host)) {
    return refuse(`Domain "${host}" is blocked for ${tier} operations (AUTODOM_BLOCKED_DOMAINS: ${limits.block.join(", ")}).`);
  }
  if (limits.allow.length && (host === null || !listed(limits.allow, host))) {
    return refuse(
      `${host === null ? "This page is not a website, so it" : `Domain "${host}"`} is not in the allowed list for ${tier} operations (AUTODOM_ALLOWED_DOMAINS: ${limits.allow.join(", ")}).`,
    );
  }
  return null;
}

/**
 * A comma-separated list as a person writes it. "*.site.test", "https://site.test/x"
 * and "site.test:8080" all mean site.test and its subdomains; "*" means every site.
 */
export function parseDomainList(text) {
  const domains = [];
  const ignored = [];
  for (const raw of String(text || "").split(",")) {
    const entry = raw.trim();
    if (!entry) continue;
    if (entry === "*") {
      domains.push("*");
      continue;
    }
    const host = /\s/.test(entry) ? null : limitHost(entry.replace(/^\*?\./, ""));
    if (host && /^[a-z0-9.:[\]_-]+$/.test(host)) domains.push(host);
    else ignored.push(entry);
  }
  return { domains, ignored };
}

/**
 * The limits written in the two variables, and the entries that are not domains.
 * An allowlist with only such entries allows nothing: a typo must not lift it.
 */
export function limitsFromText(allowText, blockText) {
  const allow = parseDomainList(allowText);
  const block = parseDomainList(blockText);
  return {
    limits: {
      allow: allow.ignored.length && !allow.domains.length ? ["(no valid domain)"] : allow.domains,
      block: block.domains,
    },
    ignored: [...allow.ignored, ...block.ignored],
  };
}
