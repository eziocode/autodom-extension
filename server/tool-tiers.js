// How risky each tool is. Used by confirm mode, domain limits, run_code's `allow`,
// dry runs and the audit log.
//
// The extension needs the same answer for approval rules and the chat agent's
// prompts, and neither side can load the other's files, so TOOLS and toolRisk are
// kept word for word in extension/background/action-gate.js
// (tests/tool-tiers.test.mjs compares them). A new tool goes into both.

export const TOOLS = {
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
export function toolRisk(tool, params) {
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

const tierOfRisk = (risk) => (risk === "debug-read" ? "read" : risk);

/** tool -> "read" | "write" | "destructive", for the tool without parameters. */
export const TOOL_TIERS = new Map([...RISKS.keys()].map((name) => [name, tierOfRisk(toolRisk(name))]));

export function getToolTier(tool, params) {
  return tierOfRisk(toolRisk(tool, params));
}
