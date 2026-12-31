// Hand-written result types and areas for the Code Mode API.
//
// Result types describe what a script receives on success (a failed call
// throws instead), after Code Mode's own normalisation: JSON parsed, image
// bytes swapped for an imageRef, an appended snapshot split into `snapshot`.
// They mirror the extension handlers in extension/background/service-worker.js
// (toolGetDomState, toolListTabs, ...); keep them in step when those change.
// Objects stay open (`[k: string]: any`) where a handler adds fields by mode.

// Set by the extension on tools that act on the page, after it settles.
const PAGE_CHANGES_FIELD = `/** What the page did in response; absent when nothing changed. Handle it before the next action. */
    page_changes?: { overlays?: Array<{ change: "opened" | "closed"; kind: "dialog" | "alertdialog" | "toast" | "popover" | "menu";
      label?: string; text?: string; modal?: boolean; buttons?: Array<{ ref: string; label: string }> }>;
      navigation?: { from: string; to: string }; new_tabs?: Array<{ tabId: number; url: string }>;
      /** The browser blocked a window the page tried to open; hint says what to do. */ popup_blocked?: { url: string };
      dialog?: { type: string; message: string }; validation?: Array<{ ref: string; label: string; message: string }>;
      settled?: false }`;
const SNAPSHOT_FIELD = "/** Present when called with snapshot: \"diff\" | \"full\" */ snapshot?: string";

export const RESULT_TYPES = {
  get_dom_state: `{
    title: string; url: string;
    scope?: { strategy: string; label: string };
    elementCount: number;
    /** Use index with click_by_index / type_by_index. */
    elements: Array<{ index: number; tag: string; text?: string; type?: string; name?: string; placeholder?: string;
      href?: string; role?: string; ariaLabel?: string; value?: string; [k: string]: any }>;
    contextHighlights?: Array<Record<string, any>>; autoScrolled?: boolean; diagnostics?: Record<string, any>;
  }`,
  get_page_info: `{ title: string; url: string; lang?: string; readyState?: string; forms?: number; links?: number;
    images?: number; tabId: number; windowId: number; [k: string]: any }`,
  navigate: `{ success: true; url?: string; title?: string; action?: "back" | "forward" | "reload"; status?: string;
    ${SNAPSHOT_FIELD}; [k: string]: any }`,
  click: `{ success: true; tag?: string; text?: string; ${PAGE_CHANGES_FIELD}; ${SNAPSHOT_FIELD}; [k: string]: any }`,
  type_text: `{ success: true; value?: string; ${PAGE_CHANGES_FIELD}; ${SNAPSHOT_FIELD}; [k: string]: any }`,
  drag_and_drop: `{ success: true;
    /** cdp-mouse = real pointer; cdp-html5 = browser-started native drag continued over CDP; html5-synthetic = fallback events */
    path: "cdp-mouse" | "cdp-html5" | "html5-synthetic"; from: { x: number; y: number }; to: { x: number; y: number };
    steps?: number; moves?: number; source: { tag?: string; id?: string | null; overlay?: Record<string, any> };
    /** How far the source element moved on screen. null when it could not be re-measured. */
    moved: { dx: number; dy: number } | null;
    /** false = the gesture was delivered but nothing visibly changed (see hint). */
    effect: boolean; events: { down: number; move: number; up: number; dragstart: number; drop: number };
    selection: { suppressed: boolean; cleared?: boolean; before?: number; after?: number };
    hit: { source?: Record<string, any>; target?: Record<string, any> }; tabVisible: boolean; warnings?: string[]; hint?: string;
    ${PAGE_CHANGES_FIELD}; ${SNAPSHOT_FIELD}; [k: string]: any }`,
  hover: `{ success: true; path?: "cdp-mouse"; trusted?: true; tag?: string; id?: string;
    /** Is the target :hover now. Only with a real pointer. */ hovered?: boolean; point?: { x: number; y: number };
    /** When not hovered: what covers the target at the point (no retry was made). */ coveredBy?: { tag: string; id?: string };
    /** When not hovered: where the page's pointer is instead (usually the real mouse). */ pointerOn?: { tag: string; id?: string };
    attempts?: number; hint?: string; hit?: Record<string, any>; warnings?: string[]; ${PAGE_CHANGES_FIELD}; ${SNAPSHOT_FIELD}; [k: string]: any }`,
  get_dom_details: `{ success: true; url: string; title: string;
    root: { tag: string; id?: string; cls?: string; role?: string; name?: string; text?: string; state?: Record<string, any>; attrs?: Record<string, string>;
      visible: boolean; rect: { x: number; y: number; width: number; height: number } };
    counts: { elements: number; nodes: number; links: number; hiddenElements: number; hiddenLinks: number };
    /** The notable elements in document order; d is the depth among them. */
    nodes: { d: number; tag: string; id?: string; role?: string; name?: string; text?: string; state?: Record<string, any>; attrs?: Record<string, string>;
      options?: { text: string; value?: string; selected?: boolean; disabled?: boolean }[]; hidden?: boolean }[];
    links: { text: string; href: string; sameOrigin: boolean; rel?: string; target?: string; hidden?: boolean; in?: string }[];
    /** What the region controls (aria-controls, aria-owns, popovertarget, list): a dropdown's options and links. */
    related: { via: string; from: string; tag: string; id: string; visible: boolean; role?: string; name?: string; state?: Record<string, any>;
      itemCount: number; items: { tag: string; role?: string; name: string; state?: Record<string, any>; href?: string }[] }[];
    frames?: { src?: string; name?: string; visible: boolean; sameOrigin: boolean }[]; shadowHosts?: string[];
    pageLinks?: { rel: string; href: string; hreflang?: string; type?: string }[]; /** nodes: true when the tree stopped at maxNodes; links: how many more there were. */ truncated?: { nodes?: boolean; links?: number }; hint?: string }`,
  get_bounding_box: `{ x: number; y: number; width: number; height: number; top: number; right: number; bottom: number; left: number;
    center: { x: number; y: number }; visible: boolean; inViewport: boolean;
    /** Document coordinates (viewport rect + scroll). */ pageRect: { x: number; y: number; width: number; height: number };
    scroll: { x: number; y: number }; dpr: number; viewport: { w: number; h: number }; animating: boolean;
    /** Offset of this frame in the top page; null for a cross-origin frame. */ frameOffset: { x: number; y: number } | null;
    /** Is another element covering it. occluded is null for hidden or offscreen elements. */
    hit?: { occluded: boolean | null; tag?: string; id?: string | null; occludedBy?: Record<string, any>; reason?: string };
    overlay?: Record<string, any>; hint?: string; [k: string]: any }`,
  click_by_index: `{ success: true; index: number; tag: string; text: string; cached: boolean; ${PAGE_CHANGES_FIELD} }`,
  type_by_index: `{ success: true; index: number; tag: string; value: string; cached: boolean; ${PAGE_CHANGES_FIELD} }`,
  take_screenshot: `{ /** Pass to emitImage() to attach the image to the run_code result. */ imageRef: string;
    images: Array<{ imageRef: string; mimeType: string }>;
    /** Size, scale and page origin; the @eN legend with annotate, the diff with diff/saveBaseline */ text?: string }`,
  list_tabs: `{
    tabs: Array<{ id: number; listIndex: number; index: number; title: string; url: string; active: boolean;
      status: string; windowId: number; groupId?: number; autodomOwned?: boolean; autodomAdopted?: boolean }>;
    count: number; inUseByOtherSessions?: number; isolated?: boolean; scope?: "all" | "autodom-group";
  }`,
  open_new_tab: `{ success: true; tabId: number; url: string; title?: string; status?: string; windowId: number; [k: string]: any }`,
  switch_tab: `{ success: true; tabId: number; title?: string; url?: string; windowId?: number; [k: string]: any }`,
  query_elements: `{ count: number; items: Array<{ tag: string; text?: string; id?: string; className?: string;
    href?: string; src?: string; value?: string; visible: boolean }> }`,
  extract_text: `{ text: string }`,
  extract_data: `{ success: true; count: number; totalMatches: number; data: Array<Record<string, any>> }`,
  wait_for_element: `{ success: true; elapsed: number; state: string }`,
  wait_for_text: `{ success: true; found: true; elapsed: number }`,
  wait_for_navigation: `{ success: true; url: string; title: string; elapsed: number }`,
  get_cookies: `{ cookies: Array<{ name: string; value: string; domain: string; path: string; secure: boolean;
    httpOnly: boolean; expirationDate?: number; [k: string]: any }>; [k: string]: any }`,
  execute_code: `{ success: true; /** The script's JSON-serialized return value */ result: any }`,
  media_list: `{
    count: number; /** id of the largest visible video, or null */ primary: string | null;
    media: Array<{ id: string; index: number; tag: "video" | "audio"; src: string | null; srcType: "file" | "mse" | "stream" | "none";
      duration: number | null; live: boolean; currentTime: number; paused: boolean; readyState: number; width?: number; height?: number;
      visible: boolean; inViewport: boolean; drm: boolean; seekable: [number, number] | null; textTracks: number;
      frameId?: number; primary?: true; [k: string]: any }>;
    embeds?: Array<{ provider: string; src: string; visible: boolean; note: string }>;
  }`,
  media_get_captions: `{ ok: true; id: string; source: "track" | "youtube-transcript" | "dom-visible" | "none";
    tracks: Array<{ index: number; kind: string; label: string; language: string; mode: string }>; track: number;
    cues: Array<{ start: number; end: number | null; text: string }>; active: string[]; truncated?: true }`,
  media_verify_playback: `{ ok: true; verificationId: string; chunks: Array<{ chunkIndex: number; [k: string]: any }>;
    contextHighlights?: Array<Record<string, any>>; [k: string]: any }`,
  media_read_chunk: `{ ok: true; verificationId: string; chunkIndex: number; nextOffset: number | null;
    frames: Array<{ imageIndex?: number; [k: string]: any }>; images?: Array<{ imageRef: string; mimeType: string }>; [k: string]: any }`,
  media_sample_frames: `{ ok: true; video: { id: string; duration: number | null; width: number; height: number };
    /** images[i] is frames[i]; pass imageRef to emitImage() */ images: Array<{ imageRef: string; mimeType: string }>; imageRef: string;
    frames: Array<{ t: number; requestedT?: number; width: number; height: number; bytes: number; hash?: string; dark?: true }>;
    bytes?: number; dropped?: { blank: number; duplicate: number }; truncated?: string; source?: "viewport"; [k: string]: any }`,
  media_capture_frame: `{ ok: true; video: { id: string; duration: number | null; width: number; height: number };
    images: Array<{ imageRef: string; mimeType: string }>; imageRef: string;
    frames: Array<{ t: number; width: number; height: number; bytes: number }>; source?: "viewport"; [k: string]: any }`,
  image_get_data: `{ ok: true; src: string; naturalWidth: number; naturalHeight: number; width: number; height: number;
    images: Array<{ imageRef: string; mimeType: string }>; imageRef: string }`,
};

// Areas group the code_api index. Every bound tool should have one; the
// e2e test fails on any tool left in "other".
export const AREAS = [
  ["observe", ["take_snapshot", "get_dom_state", "query_elements", "deep_query", "extract_text", "extract_data", "get_html",
    "get_page_info", "take_screenshot", "get_bounding_box", "get_dom_details", "get_computed_style", "check_element_state", "verify_artifact_counts",
    "step_trail"]],
  ["act", ["click", "type_text", "fill_form", "select_option", "hover", "press_key", "scroll", "drag_and_drop", "double_click",
    "right_click", "middle_click", "force_click", "click_at_coordinates", "key_down", "key_up", "click_by_index",
    "type_by_index", "upload_file", "set_attribute"]],
  ["navigate", ["navigate", "wait_for_text", "wait_for_element", "wait_for_navigation", "wait_for_network_idle", "handle_dialog"]],
  ["tabs", ["list_tabs", "open_new_tab", "switch_tab", "close_tab", "pin_tab", "unpin_tab", "get_pinned_tab", "finish_session",
    "wait_for_new_tab", "wait_for_request", "list_popups", "switch_to_popup", "close_popup", "wait_for_popup", "list_iframes", "iframe_interact",
    "list_shadow_roots", "shadow_interact", "list_downloads", "wait_for_download"]],
  ["media", ["media_list", "media_control", "media_get_captions", "media_capture_frame", "media_sample_frames", "media_verify_playback", "media_read_chunk", "image_list",
    "image_get_data"]],
  ["script", ["execute_code", "browser_fetch_raw", "webmcp_list_tools", "webmcp_call_tool"]],
  ["debug", ["get_console_logs", "get_network_requests", "har_start", "har_status", "har_entries", "har_stop", "performance_start_trace",
    "performance_stop_trace", "network_rules", "emulate", "emulate_media", "set_viewport", "set_geolocation",
    "print_to_pdf"]],
  ["storage", ["get_cookies", "set_cookie", "delete_cookie", "clear_cookies", "get_storage", "set_storage"]],
  ["workflow", ["workflow_record_start", "workflow_record_stop", "workflow_save", "workflow_list", "workflow_get", "workflow_run",
    "workflow_run_many", "workflow_export", "workflow_delete", "workflow_from_recording", "run_list", "run_get", "run_cancel",
    "run_undo", "schedule_create", "schedule_list", "schedule_update", "schedule_delete", "start_recording", "stop_recording",
    "get_recording"]],
  ["audit", ["audit_query", "autodom_diagnostics", "get_session_summary", "site_notes"]],
];

const AREA_OF = new Map(AREAS.flatMap(([area, names]) => names.map((n) => [n, area])));

export function areaOf(name) {
  return AREA_OF.get(name) || "other";
}

export const AREA_NAMES = [...AREAS.map(([a]) => a), "other"];
