/**
 * AutoDOM — Ask Before Act (ActionGate)
 *
 * Middleware between the agent's tool-call planner and the DOM executor.
 * Classifies every tool call into a risk tier, consults per-site permissions,
 * and — when unresolved — asks in the side panel to confirm before the
 * action fires. All storage is local; there is no cloud/server enforcement.
 *
 * Exposed as globalThis.AutoDOMActionGate via importScripts() in the SW.
 *
 * Decision flow:
 *   classify(tool, params?) → one of "safe-read" | "debug-read" |
 *                             "mutating" | "destructive"
 *   resolveDecision(origin, category, settings) → "allow" | "ask" | "deny"
 *   requestDecision({ notify, origin, pageUrl, targetUrl, toolName, params, batchOrigin }):
 *     1. administrator policy (managed blockedUrlPatterns) on the page or
 *        navigation target → deny, even with the gate switched off
 *     2. gate disabled → allow
 *     3. navigation to another host → domain-transition grant
 *        (from → to), else ask
 *     4. batch step on the origin the batch was approved for → allow
 *     5. per-origin category policy; ask → send ACTION_GATE_REQUEST to
 *        the side panel, await an ACTION_GATE_DECISION reply,
 *        persist if the user opted to, and append to the audit log.
 */
(function () {
  const STORAGE_KEYS = {
    permissions: "autodomSitePermissions",
    transitions: "autodomDomainTransitions",
    audit: "autodomAuditLog",
    settings: "autodomActionGateSettings",
  };

  // chrome.storage.managed key set by enterprise policy (managed_schema.json).
  const POLICY_BLOCKLIST_KEY = "blockedUrlPatterns";

  const DEFAULT_SETTINGS = {
    enabled: true,
    silentReads: true, // skip prompts for safe-read actions
  };

  const AUDIT_LIMIT = 500;

  // ── How risky each tool is ──────────────────────────────────
  // Kept word for word in step with server/tool-tiers.js
  // (tests/tool-tiers.test.mjs). A new tool goes into both.
  const TOOLS = {
    // Looks only. Nothing on the page, the site or this machine changes.
    read: `
      get_dom_state get_page_info get_tool_tiers deep_query list_iframes list_shadow_roots list_popups
      code_api script_list script_get take_screenshot take_snapshot media_list media_get_captions
      media_capture_frame media_sample_frames media_verify_playback media_read_chunk image_list
      image_get_data query_elements extract_text extract_data get_html check_element_state get_cookies
      get_storage fetch_page_source browser_fetch_raw verify_artifact_counts list_tabs list_downloads
      wait_for_download get_pinned_tab autodom_diagnostics recall token_stats get_recording
      get_session_summary wait_for_text wait_for_element wait_for_navigation wait_for_new_tab
      wait_for_network_idle wait_for_popup get_pending_chat_requests browser_snapshot
      browser_take_screenshot browser_wait_for get_bounding_box get_dom_details get_computed_style
      workflow_list workflow_get workflow_export workflow_record_stop workflow_view run_list run_get
      run_report_view schedule_list webmcp_list_tools audit_query step_trail approval_rules
      cancel_action macro_record_stop tab_recording_status`,
    // Reads that can show tokens and personal data: console output and network traffic.
    "debug-read": `
      get_network_requests get_console_logs har_status har_stop har_entries wait_for_request
      browser_console_messages browser_network_requests`,
    // Changes this page or AutoDOM's own records, and can be undone.
    write: `
      click click_by_index click_at_coordinates double_click middle_click right_click force_click hover
      type_text type_by_index press_key key_down key_up scroll select_option set_attribute drag_and_drop
      iframe_interact shadow_interact canvas_interact media_control browser_click browser_type
      browser_hover browser_press_key browser_select_option browser_drag set_geolocation emulate_media
      performance_start_trace performance_stop_trace har_start pin_tab unpin_tab finish_session
      confirm_action workflow_save workflow_delete workflow_from_recording run_cancel schedule_delete
      script_delete site_notes`,
    // Leaves the page, sends or stores something, runs code, reaches files, or runs other tools.
    destructive: `
      navigate open_new_tab close_tab switch_tab switch_to_popup close_popup handle_dialog fill_form
      upload_file set_cookie delete_cookie clear_cookies set_storage network_rules emulate set_viewport
      print_to_pdf execute_code evaluate_script execute_async_script run_automation_script
      browser_navigate browser_navigate_back browser_tabs browser_resize browser_handle_dialog
      browser_evaluate browser_close batch_actions run_code use_tool script_save respond_to_chat
      start_recording stop_recording workflow_record_start workflow_run workflow_run_many run_undo
      schedule_create schedule_update schedule_run_now macro_record_start macro_replay
      tab_recording_start tab_recording_stop webmcp_call_tool`,
  };
  const RISKS = new Map(
    Object.entries(TOOLS).flatMap(([risk, names]) => names.trim().split(/\s+/).map((name) => [name, risk])),
  );
  const FETCH_TOOLS = new Set(["fetch_page_source", "browser_fetch_raw", "verify_artifact_counts"]);
  const INTERACT_READS = new Set(["query", "query_all", "extract_text", "get_dom_state", "check_element_state"]);

  /** "read" | "debug-read" | "write" | "destructive". An unlisted tool counts as "write". */
  function toolRisk(tool, params) {
    // The server's own calls: __pin_tab is pin_tab, and its questions only look.
    if (["__session_live", "__diagnostics", "__approval_page"].includes(tool)) return "read";
    if (String(tool).startsWith("__")) return toolRisk(tool.slice(2), params);
    const p = params || {};
    const action = String(p.action || "").toLowerCase();
    if (FETCH_TOOLS.has(tool)) {
      const method = String(p.method || "GET").toUpperCase();
      return (method === "GET" || method === "HEAD") && p.body === undefined ? "read" : "destructive";
    }
    if (tool === "get_cookies") return p.values === true ? "destructive" : "read";
    if (tool === "har_start" && p.includeSensitive === true) return "destructive";
    if (tool === "network_rules" && (action || "list") === "list") return "read";
    if (tool === "iframe_interact" || tool === "shadow_interact") {
      return INTERACT_READS.has(String(p.action || "query")) ? "read" : "write";
    }
    if (tool === "browser_tabs" && (action || "list") === "list") return "read";
    if (tool === "browser_tabs" && action === "select") return "write";
    return RISKS.get(tool) || "write";
  }

  // Tools whose `url` param moves the page (or a new tab) to another site.
  const NAVIGATING_TOOLS = new Set(["navigate", "browser_navigate", "open_new_tab", "har_start"]);

  // "safe-read" never asks (silentReads). "debug-read" asks once per site.
  // "mutating" asks and can be allowed for a site. "destructive" always asks.
  const CATEGORIES = { read: "safe-read", "debug-read": "debug-read", write: "mutating", destructive: "destructive" };

  function classify(toolName, params = {}) {
    return CATEGORIES[toolRisk(toolName, params)];
  }

  function normalizeOrigin(url) {
    if (!url) return "unknown";
    try {
      const u = new URL(url);
      return `${u.protocol}//${u.host}`;
    } catch (_) {
      return "unknown";
    }
  }

  // ── Domain transitions ──────────────────────────────────────
  // A navigation that leaves the current host is its own decision
  // (from → to), separate from what is allowed on either site.

  function _webHost(url, base) {
    try {
      const u = base ? new URL(url, base) : new URL(url);
      if (u.protocol !== "http:" && u.protocol !== "https:") return "";
      return u.host.toLowerCase().replace(/^www\./, "");
    } catch (_) {
      return "";
    }
  }

  // The URL a navigating tool is about to load, or null.
  function navigationTarget(toolName, params) {
    if (!NAVIGATING_TOOLS.has(toolName)) return null;
    const url = params?.url;
    return typeof url === "string" && url ? url : null;
  }

  // { from, to } hosts when targetUrl leaves pageUrl's host. Pages without
  // a web host (new tab, chrome://, about:blank) have nothing to leave.
  function transitionOf(pageUrl, targetUrl) {
    if (!targetUrl) return null;
    const from = _webHost(pageUrl);
    const to = _webHost(targetUrl, pageUrl || undefined);
    if (!from || !to || from === to) return null;
    return { from, to };
  }

  // ── Administrator policy: blockedUrlPatterns ────────────────
  // Patterns match "host/path" (case-insensitive; scheme and "www." are
  // ignored; "*" matches any run of characters). A bare domain means
  // "<domain>/*"; use "*.example.com" for subdomains.

  function compileBlockPattern(pattern) {
    let p = String(pattern || "").trim().toLowerCase();
    if (!p) return null;
    p = p.replace(/^[a-z][a-z0-9+.-]*:\/\//, "").replace(/^www\./, "");
    if (!p.includes("/")) p += "/*";
    const body = p
      .split("*")
      .map((part) => part.replace(/[.+?^${}()|[\]\\]/g, "\\$&"))
      .join(".*");
    try {
      return new RegExp(`^${body}$`);
    } catch (_) {
      return null;
    }
  }

  function matchBlockedPattern(patterns, url) {
    let subject;
    try {
      const u = new URL(url);
      if (u.protocol !== "http:" && u.protocol !== "https:") return null;
      subject = u.host.toLowerCase().replace(/^www\./, "") + (u.pathname || "/");
    } catch (_) {
      return null;
    }
    for (const pattern of patterns || []) {
      const re = compileBlockPattern(pattern);
      if (re && re.test(subject)) return pattern;
    }
    return null;
  }

  let _policyBlocklist = null;

  async function getPolicyBlocklist() {
    if (_policyBlocklist) return _policyBlocklist;
    let list = [];
    try {
      const out = await chrome.storage.managed.get(POLICY_BLOCKLIST_KEY);
      const raw = out ? out[POLICY_BLOCKLIST_KEY] : undefined;
      if (Array.isArray(raw)) list = raw.map(String).filter(Boolean);
    } catch (_) {
      // No managed storage (Firefox without policy, tests): no blocklist.
    }
    _policyBlocklist = list;
    return list;
  }

  // The administrator pattern that blocks any of the given URLs, or null.
  async function policyBlockFor(...urls) {
    const patterns = await getPolicyBlocklist();
    if (!patterns.length) return null;
    for (const url of urls) {
      if (!url) continue;
      const hit = matchBlockedPattern(patterns, url);
      if (hit) return hit;
    }
    return null;
  }

  // Pure decision function — unit-testable. Given the stored permission
  // record for an origin + the risk category + settings, return the policy.
  function resolveDecision(perm, category, settings) {
    const s = { ...DEFAULT_SETTINGS, ...(settings || {}) };
    if (!s.enabled) return "allow";
    if (category === "safe-read" && s.silentReads) return "allow";
    if (!perm || !perm.categories) return "ask";
    // Destructive is always "ask" unless the origin has explicit
    // destructive=always (reserved for Full Trust, not yet exposed).
    if (category === "destructive") {
      return perm.categories.destructive === "always" ? "allow" : "ask";
    }
    const rule = perm.categories[category];
    if (rule === "always") return "allow";
    if (rule === "never") return "deny";
    return "ask";
  }

  // ── Storage helpers ─────────────────────────────────────────
  // Settings, site permissions and approval rules are read on every tool
  // call, so they are cached in memory and dropped on storage.onChanged
  // (popup edits, other contexts). Without onChanged there is no way to
  // invalidate, so nothing is cached. Callers get a copy, never the cache.
  const APPROVAL_RULES_KEY = "autodom.approvalRules";
  const CACHED_KEYS = new Set([
    STORAGE_KEYS.settings,
    STORAGE_KEYS.permissions,
    STORAGE_KEYS.transitions,
    APPROVAL_RULES_KEY,
  ]);
  const _cache = new Map();
  let _cacheable = false;
  try {
    if (chrome.storage && chrome.storage.onChanged && typeof chrome.storage.onChanged.addListener === "function") {
      chrome.storage.onChanged.addListener((changes, area) => {
        if (area === "managed") {
          _policyBlocklist = null;
          return;
        }
        if (area && area !== "local") return;
        for (const key of Object.keys(changes || {})) _cache.delete(key);
      });
      _cacheable = true;
    }
  } catch (_) {}

  // Drops the in-memory copies; the next read reloads from storage.
  function clearCaches() {
    _cache.clear();
    _policyBlocklist = null;
  }

  function _copy(v) {
    if (v == null || typeof v !== "object") return v;
    try {
      return JSON.parse(JSON.stringify(v));
    } catch (_) {
      return v;
    }
  }

  async function _readKey(key) {
    if (_cacheable && CACHED_KEYS.has(key) && _cache.has(key)) return _copy(_cache.get(key));
    const out = await chrome.storage.local.get(key);
    const value = out ? out[key] : undefined;
    if (_cacheable && CACHED_KEYS.has(key)) _cache.set(key, _copy(value));
    return value;
  }

  async function getStorage(key, fallback) {
    try {
      return (await _readKey(key)) ?? fallback;
    } catch (_) {
      return fallback;
    }
  }

  async function setStorage(key, value) {
    try {
      await chrome.storage.local.set({ [key]: value });
      if (_cacheable && CACHED_KEYS.has(key)) _cache.set(key, _copy(value));
    } catch (_) {
      _cache.delete(key);
    }
  }

  async function getSettings() {
    return { ...DEFAULT_SETTINGS, ...(await getStorage(STORAGE_KEYS.settings, {})) };
  }

  async function setSettings(patch) {
    const next = { ...(await getSettings()), ...(patch || {}) };
    await setStorage(STORAGE_KEYS.settings, next);
    return next;
  }

  async function getPermissions() {
    return (await getStorage(STORAGE_KEYS.permissions, {})) || {};
  }

  async function getPermissionFor(origin) {
    const all = await getPermissions();
    return all[origin] || null;
  }

  async function setPermission(origin, patch) {
    const all = await getPermissions();
    const existing = all[origin] || { origin, categories: {} };
    const next = {
      ...existing,
      origin,
      categories: { ...(existing.categories || {}), ...(patch?.categories || {}) },
      updatedAt: Date.now(),
    };
    all[origin] = next;
    await setStorage(STORAGE_KEYS.permissions, all);
    return next;
  }

  async function revokePermission(origin) {
    const all = await getPermissions();
    delete all[origin];
    await setStorage(STORAGE_KEYS.permissions, all);
  }

  async function clearAllPermissions() {
    await setStorage(STORAGE_KEYS.permissions, {});
    await setStorage(STORAGE_KEYS.transitions, {});
  }

  // Domain-transition grants: { "<from>-><to>": { from, to, action, updatedAt } }
  function _transitionKey(from, to) {
    return `${from}->${to}`;
  }

  async function getTransitions() {
    return (await getStorage(STORAGE_KEYS.transitions, {})) || {};
  }

  async function getTransitionFor(from, to) {
    const all = await getTransitions();
    return all[_transitionKey(from, to)] || null;
  }

  async function setTransition(from, to, action) {
    if (action !== "allow" && action !== "deny") {
      throw new Error('transition action must be "allow" or "deny"');
    }
    const all = await getTransitions();
    const next = { from, to, action, updatedAt: Date.now() };
    all[_transitionKey(from, to)] = next;
    await setStorage(STORAGE_KEYS.transitions, all);
    return next;
  }

  async function revokeTransition(from, to) {
    const all = await getTransitions();
    delete all[_transitionKey(from, to)];
    await setStorage(STORAGE_KEYS.transitions, all);
  }

  // ── Audit log (bounded ring buffer) ─────────────────────────
  // Calls now run in parallel, so concurrent read-modify-write appends
  // would drop entries. Appends are buffered for AUDIT_FLUSH_MS and
  // written by one serialized chain; reads flush first.
  const AUDIT_FLUSH_MS = 500;
  let _auditBuffer = [];
  let _auditTimer = null;
  let _auditChain = Promise.resolve();

  function _flushAudit() {
    if (_auditTimer) {
      clearTimeout(_auditTimer);
      _auditTimer = null;
    }
    const batch = _auditBuffer;
    _auditBuffer = [];
    if (!batch.length) return _auditChain;
    _auditChain = _auditChain
      .then(async () => {
        const log = (await getStorage(STORAGE_KEYS.audit, [])) || [];
        log.push(...batch);
        if (log.length > AUDIT_LIMIT) log.splice(0, log.length - AUDIT_LIMIT);
        await setStorage(STORAGE_KEYS.audit, log);
      })
      .catch(() => {});
    return _auditChain;
  }

  async function appendAudit(entry) {
    _auditBuffer.push({ ...entry, t: Date.now() });
    if (!_auditTimer) _auditTimer = setTimeout(_flushAudit, AUDIT_FLUSH_MS);
  }

  async function getAuditLog() {
    await _flushAudit();
    return (await getStorage(STORAGE_KEYS.audit, [])) || [];
  }

  async function clearAuditLog() {
    if (_auditTimer) {
      clearTimeout(_auditTimer);
      _auditTimer = null;
    }
    _auditBuffer = [];
    _auditChain = _auditChain
      .then(() => setStorage(STORAGE_KEYS.audit, []))
      .catch(() => {});
    await _auditChain;
  }

  // ── Interactive request flow ────────────────────────────────
  const _pending = new Map(); // requestId → { resolve, timer }
  let _reqIdCounter = 0;

  function _nextId() {
    _reqIdCounter += 1;
    return `gate-${Date.now().toString(36)}-${_reqIdCounter}`;
  }

  // Resolve a pending decision (called from the chat panel via a runtime
  // message; see service-worker message router).
  function deliverDecision(requestId, decision) {
    const pending = _pending.get(requestId);
    if (!pending) return false;
    _pending.delete(requestId);
    clearTimeout(pending.timer);
    pending.resolve(decision || { allowed: false, reason: "Empty decision" });
    return true;
  }

  async function requestDecision({
    notify,
    origin,
    pageUrl,
    targetUrl,
    toolName,
    params,
    category,
    batchOrigin,
    tabId = null,
    incognito = false, // the tab is: then only the tool's name is noted, and no answer is kept
  }) {
    const audit = (entry) => appendAudit(incognito ? { toolName, incognito: true } : entry);
    // Cookie values and other sites' logged-in data: always asked, never remembered.
    const cat = category || (siteDataNeed(toolName, params, pageUrl || origin) ? "destructive" : classify(toolName, params));
    const target = targetUrl === undefined ? navigationTarget(toolName, params) : targetUrl;

    // 1. Administrator policy beats every user setting, including the
    //    master toggle.
    const blockedBy = await policyBlockFor(pageUrl || origin, target, callUrl(toolName, params));
    if (blockedBy) {
      await audit({ origin, toolName, category: cat, decision: "deny-policy", reason: blockedBy });
      return {
        allowed: false,
        policyBlocked: true,
        reason: `Blocked by administrator policy (${blockedBy})`,
      };
    }

    // Read in parallel: this runs for every tool call of the agent loop.
    const [settings, perm] = await Promise.all([
      getSettings(),
      getPermissionFor(origin),
    ]);
    if (!settings.enabled) {
      await audit({ origin, toolName, category: cat, decision: "allow-preapproved" });
      return { allowed: true, reason: "pre-approved" };
    }

    // 2. Leaving the current site is decided per from → to pair.
    const transition = transitionOf(pageUrl || origin, target);
    if (transition) {
      const grant = await getTransitionFor(transition.from, transition.to);
      if (grant?.action === "deny") {
        await audit({ origin, toolName, category: cat, decision: "deny-transition", transition });
        return {
          allowed: false,
          reason: `Navigation from ${transition.from} to ${transition.to} is blocked by your site rule`,
        };
      }
      if (grant?.action === "allow") {
        await audit({ origin, toolName, category: cat, decision: "allow-transition", transition });
        return { allowed: true, reason: "pre-approved transition" };
      }
      return _promptAndRecord({ audit, tabId, incognito, notify, origin, toolName, params, category: cat, transition });
    }

    // 3. Steps of an approved batch run on that batch's origin. A step on
    //    any other origin (the batch navigated away) is decided below.
    if (batchOrigin && batchOrigin === origin) {
      await audit({ origin, toolName, category: cat, decision: "allow-batch" });
      return { allowed: true, reason: "approved batch" };
    }

    // 4. Per-origin category policy.
    const policy = resolveDecision(perm, cat, settings);

    if (policy === "allow") {
      await audit({ origin, toolName, category: cat, decision: "allow-preapproved" });
      return { allowed: true, reason: "pre-approved" };
    }
    if (policy === "deny") {
      await audit({ origin, toolName, category: cat, decision: "deny-preset" });
      return { allowed: false, reason: `Blocked by site rule on ${origin}` };
    }

    return _promptAndRecord({ audit, tabId, incognito, notify, origin, toolName, params, category: cat });
  }

  // policy === "ask" → prompt in the side panel, persist what the
  // user chose, audit, and return the decision.
  async function _promptAndRecord({ audit, tabId, incognito, notify, origin, toolName, params, category: cat, transition }) {
    if (!notify) {
      // No UI available — fail closed.
      await audit({ origin, toolName, category: cat, decision: "deny-no-ui", transition });
      return { allowed: false, reason: "No chat panel available to confirm action" };
    }

    const requestId = _nextId();
    const request = {
      type: "ACTION_GATE_REQUEST",
      requestId,
      origin,
      toolName,
      category: cat,
      params: _safeParamsPreview(params),
      ...(transition && { transition }),
      ...(tabId !== null && { tabId }),
      ...(incognito && { incognito }),
      ts: Date.now(),
    };

    const decision = await new Promise((resolve) => {
      const timer = setTimeout(() => {
        if (_pending.has(requestId)) {
          _pending.delete(requestId);
          resolve({ allowed: false, reason: "Confirmation timed out" });
        }
      }, 120_000);
      _pending.set(requestId, { resolve, timer });
      try {
        // Never into the page: a page could answer for the user.
        notify(request).catch?.(() => {
          deliverDecision(requestId, {
            allowed: false,
            reason: "AutoDOM's side panel could not be reached to ask you",
          });
        });
      } catch (err) {
        deliverDecision(requestId, {
          allowed: false,
          reason: err?.message || "Failed to deliver confirmation request",
        });
      }
    });

    // Persist "Allow on origin" / "Always allow from → to" decisions.
    if (incognito) {
      // Not kept: it would name the site.
    } else if (transition) {
      if (decision.allowed && decision.persist === "transition") {
        await setTransition(transition.from, transition.to, "allow");
      }
      if (!decision.allowed && decision.persist === "transition-deny") {
        await setTransition(transition.from, transition.to, "deny");
      }
    } else {
      if (decision.allowed && decision.persist === "origin" && cat !== "destructive") {
        await setPermission(origin, { categories: { [cat]: "always" } });
      }
      if (!decision.allowed && decision.persist === "origin-deny") {
        await setPermission(origin, { categories: { [cat]: "never" } });
      }
    }

    const persisted = ["origin", "transition"].includes(decision.persist);
    const persistedDeny = ["origin-deny", "transition-deny"].includes(decision.persist);
    await audit({
      origin,
      toolName,
      category: cat,
      decision: decision.allowed
        ? persisted
          ? "allow-persisted"
          : "allow-once"
        : persistedDeny
          ? "deny-persisted"
          : "deny-once",
      reason: decision.reason || null,
      transition,
    });

    return { ...decision, asked: true };
  }

  function _safeParamsPreview(params) {
    try {
      const s = JSON.stringify(params ?? {});
      return s.length > 600 ? s.slice(0, 600) + "…" : s;
    } catch (_) {
      return "[unserializable]";
    }
  }

  // ── Per-site approval rules for bridge (IDE agent) calls ──
  // [{ match: "*.bank.com" | "github.com" | "*", tier: "any"|"write"|"destructive",
  //    policy: "allow"|"ask"|"deny", tools?: ["navigate", ...] }]
  // First matching rule wins. No match = the default behaviour.
  const RULE_TIERS = new Set(["any", "write", "destructive"]);
  const RULE_POLICIES = new Set(["allow", "ask", "deny"]);

  function tierOf(toolName, params) {
    const risk = toolRisk(toolName, params);
    return risk === "debug-read" ? "read" : risk;
  }

  function hostMatches(pattern, host) {
    const p = String(pattern || "").trim().toLowerCase();
    const h = String(host || "").toLowerCase();
    if (!p) return false;
    if (p === "*") return true;
    if (!h) return false;
    const bare = p.startsWith("*.") ? p.slice(2) : p;
    return h === bare || h.endsWith("." + bare);
  }

  function normalizeRules(rules) {
    const out = [];
    const errors = [];
    (Array.isArray(rules) ? rules : []).forEach((r, i) => {
      const rule = {
        match: String((r && r.match) || "").trim().toLowerCase(),
        tier: String((r && r.tier) || "write").toLowerCase(),
        policy: String((r && r.policy) || "").toLowerCase(),
      };
      if (Array.isArray(r && r.tools) && r.tools.length) rule.tools = r.tools.map(String);
      if (!rule.match || !/^(\*|(\*\.)?[a-z0-9.-]+)$/.test(rule.match)) errors.push(`rule ${i + 1}: match must be "*", "example.com" or "*.example.com"`);
      if (!RULE_TIERS.has(rule.tier)) errors.push(`rule ${i + 1}: tier must be any, write or destructive`);
      if (!RULE_POLICIES.has(rule.policy)) errors.push(`rule ${i + 1}: policy must be allow, ask or deny`);
      out.push(rule);
    });
    return { rules: out, errors };
  }

  function matchApprovalRule(rules, { host, tier, tool }) {
    for (const r of rules || []) {
      if (!hostMatches(r.match, host)) continue;
      if (r.tools && r.tools.length && !r.tools.includes(tool)) continue;
      if (r.tier === "write" && tier === "read") continue;
      if (r.tier === "destructive" && tier !== "destructive") continue;
      return r;
    }
    return null;
  }

  async function getApprovalRules() {
    try {
      return (await _readKey(APPROVAL_RULES_KEY)) || [];
    } catch (_) {
      return [];
    }
  }

  async function setApprovalRules(rules) {
    const { rules: clean, errors } = normalizeRules(rules);
    if (errors.length) return { ok: false, error: errors.join("; ") };
    await chrome.storage.local.set({ [APPROVAL_RULES_KEY]: clean });
    if (_cacheable) _cache.set(APPROVAL_RULES_KEY, _copy(clean));
    return { ok: true, rules: clean };
  }

  // ── Domain limits set on the MCP server ─────────────────────
  // AUTODOM_ALLOWED_DOMAINS / AUTODOM_BLOCKED_DOMAINS arrive on each TOOL_CALL
  // ({ allow, block }); this side knows which page the tab shows. Kept word for
  // word in step with server/domain-policy.js (tests/domain-policy.test.mjs).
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
  function limitTarget(tool, params) {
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
  function normalizeLimits(value) {
    if (!value || typeof value !== "object" || Array.isArray(value)) return null;
    const clean = (v) => (Array.isArray(v) ? v.filter((d) => typeof d === "string" && d) : []);
    return { allow: clean(value.allow), block: clean(value.block) };
  }

  function limitsActive(limits) {
    return !!limits && (limits.allow.length > 0 || limits.block.length > 0);
  }

  /** False for a plain read, which runs everywhere. */
  function limitsCover(tool, tier) {
    return tier !== "read" || SITE_DATA_READS.has(tool);
  }

  /**
   * null when the call may run, else { error, blocked, domain, tier }. Without a
   * tabUrl a call that needs one passes: the caller cannot judge it.
   */
  function checkCall(limits, { tool, params, tier, tabUrl }) {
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

  // ── Calls that reach a site through the user's login ────────
  const COOKIE_TOOLS = new Set(["get_cookies", "set_cookie", "delete_cookie", "clear_cookies"]);

  /** Does a call act on whatever page is there, rather than on a URL it names or on none? */
  const PAGE_TOOLS = new Set(["close_tab", "browser_close", "close_popup", "browser_navigate_back"]);
  function actsOnPage(tool, params) {
    if (PAGE_TOOLS.has(tool) || (tool === "browser_tabs" && String(params?.action || "").toLowerCase() === "close")) return true;
    if (/^(script|schedule)_/.test(tool)) return false; // files of the server, not the page
    if (tool === "navigate" || tool === "browser_navigate") return limitTarget(tool, params).kind !== "url";
    return ["tab", "steps"].includes(limitTarget(tool, params).kind);
  }

  /** The URL a call acts on when it names one, else null (it acts on the page). */
  function callUrl(tool, params) {
    const t = limitTarget(tool, params);
    return t.kind === "url" ? t.url : null;
  }

  /**
   * null when the call may run without asking, else { key, host, why, hint }: it
   * shows cookie values or unmasked traffic, or uses the user's login on a site other than the page's.
   * `key` names what an approval covers.
   */
  function siteDataNeed(tool, params, pageUrl) {
    if (tool === "har_start" && params?.includeSensitive === true) {
      const host = limitHost(callUrl(tool, params) || pageUrl) || "";
      return {
        key: `har:${host}`,
        host,
        why: "This records what the tab sends and receives with nothing masked: login cookies, tokens and passwords.",
        hint: "Leave out includeSensitive to record with secrets masked.",
      };
    }
    const fetches = FETCH_TOOLS.has(tool);
    if (!fetches && !COOKIE_TOOLS.has(tool)) return null;
    // Without credentials a fetch sees what anybody sees.
    if (fetches && params?.credentials && params.credentials !== "include") return null;
    const page = limitHost(pageUrl) || "";
    const url = callUrl(tool, params);
    const host = (url ? limitHost(url) : page) || "";
    if (tool === "get_cookies" && params?.values === true) {
      return {
        key: `values:${host}`,
        host,
        why: `This shows the values of your cookies for ${host || "this page"}, login cookies included.`,
        hint: "Leave out values:true to see the cookies' names only.",
      };
    }
    const own = page && host && (host === page || host.endsWith(`.${page}`) || page.endsWith(`.${host}`));
    if (!url || own) return null;
    return {
      key: `site:${host}`,
      host,
      why: `${tool} uses your login on ${host || url}, which is not the site this session is on (${page || "no page is open"}).`,
      hint: fetches
        ? 'To avoid asking: navigate to that site first, or pass credentials:"omit" to fetch without the login.'
        : "To avoid asking: navigate to that site first.",
    };
  }

  // ── Uploads ─────────────────────────────────────────────────
  // The server resolves the path and checks the folder (server/file-access.js).
  // This holds for every caller, the chat agent included: nothing hidden, no keys.
  const PRIVATE_NAME =
    /^\.|\.(pem|key|p12|pfx|p8|ppk|jks|keystore|kdbx?|ovpn)$|^id_(rsa|dsa|ecdsa|ed25519)|^(credentials?|secrets?|passwords?|tokens?)(\.[a-z0-9]+)?$|service[-_]?account.*\.json$|^autodom-bridge-|^(login data|cookies|web data|logins\.json|key[34]\.db|cookies\.sqlite|wallet\.dat|known_hosts|authorized_keys)$/i;

  function uploadFiles(params) {
    return Array.isArray(params?.files) && params.files.length ? params.files.map(String) : params?.filePath ? [String(params.filePath)] : [];
  }

  /** A hidden file or folder in the path, or a name that a key or a login has. */
  function privateFile(path) {
    const parts = String(path).split(/[\\/]+/).filter(Boolean);
    return parts.some((p) => /^\.[^.]/.test(p)) || PRIVATE_NAME.test(parts.at(-1) || "");
  }

  /** Why these files may not be uploaded, or null. */
  function uploadRefusal(params) {
    for (const file of uploadFiles(params)) {
      if (privateFile(file)) {
        return `${file} is hidden or looks like a private file (a key or a login), so AutoDOM does not upload it.`;
      }
    }
    return null;
  }

  globalThis.AutoDOMActionGate = {
    privateFile,
    uploadFiles,
    uploadRefusal,
    domainLimits: { limitTarget, actsOnPage, normalizeLimits, limitsActive, limitsCover, checkCall },
    siteDataNeed,
    isFetch: (tool) => FETCH_TOOLS.has(tool),
    callUrl,
    toolRisk: { TOOLS, toolRisk },
    classify,
    tierOf,
    hostMatches,
    normalizeRules,
    matchApprovalRule,
    getApprovalRules,
    setApprovalRules,
    normalizeOrigin,
    navigationTarget,
    transitionOf,
    matchBlockedPattern,
    policyBlockFor,
    resolveDecision,
    requestDecision,
    deliverDecision,
    getSettings,
    setSettings,
    getPermissions,
    getPermissionFor,
    setPermission,
    revokePermission,
    clearAllPermissions,
    getTransitions,
    getTransitionFor,
    setTransition,
    revokeTransition,
    getAuditLog,
    clearAuditLog,
    clearCaches,
    _STORAGE_KEYS: STORAGE_KEYS,
    _DEFAULT_SETTINGS: DEFAULT_SETTINGS,
  };
})();
