# Tab size: results of the real-browser check

Run on 2026-12-30 with `tests/e2e/size.mjs`: Chrome 159, macOS, density 2, a throwaway profile.
Sizes are `inner width x height @density painted pixels`. `same`: nothing changed. `bar`: only
the 56 px of Chrome's debugger bar.

Not run: Ulaa, Windows, Linux.

## Every tool, on a tab the user already had open

154 tools: 14 same, 140 bar, 0 changed. 33 of the calls returned an error (a made-up id, no
media on the page, nothing to wait for), so for those only the refusal was tested. `set_viewport`,
`browser_resize` and `finish_session` are in the next section.

| Tool | Size before | Size after | Result |
|---|---|---|---|
| approval_rules | 1280x813 @2 painted 2560x1626 | 1280x757 @2 painted 2560x1514 | bar |
| audit_query | 1280x813 @2 painted 2560x1626 | 1280x757 @2 painted 2560x1514 | bar |
| autodom_diagnostics | 1280x813 @2 painted 2560x1626 | 1280x757 @2 painted 2560x1514 | bar |
| batch_actions | 1280x813 @2 painted 2560x1626 | 1280x757 @2 painted 2560x1514 | bar |
| browser_click | 1280x813 @2 painted 2560x1626 | 1280x757 @2 painted 2560x1514 | bar |
| browser_close | 1280x813 @2 painted 2560x1626 | 1280x757 @2 painted 2560x1514 | bar |
| browser_console_messages | 1280x813 @2 painted 2560x1626 | 1280x757 @2 painted 2560x1514 | bar |
| browser_drag | 1280x813 @2 painted 2560x1626 | 1280x757 @2 painted 2560x1514 | bar |
| browser_evaluate | 1280x813 @2 painted 2560x1626 | 1280x757 @2 painted 2560x1514 | bar |
| browser_fetch_raw | 1280x813 @2 painted 2560x1626 | 1280x757 @2 painted 2560x1514 | bar |
| browser_handle_dialog | 1280x813 @2 painted 2560x1626 | 1280x757 @2 painted 2560x1514 | bar (call returned an error) |
| browser_hover | 1280x813 @2 painted 2560x1626 | 1280x757 @2 painted 2560x1514 | bar |
| browser_navigate | 1280x813 @2 painted 2560x1626 | 1280x757 @2 painted 2560x1514 | bar |
| browser_navigate_back | 1280x813 @2 painted 2560x1626 | 1280x757 @2 painted 2560x1514 | bar (call returned an error) |
| browser_network_requests | 1280x813 @2 painted 2560x1626 | 1280x757 @2 painted 2560x1514 | bar |
| browser_press_key | 1280x813 @2 painted 2560x1626 | 1280x757 @2 painted 2560x1514 | bar |
| browser_select_option | 1280x813 @2 painted 2560x1626 | 1280x757 @2 painted 2560x1514 | bar |
| browser_snapshot | 1280x813 @2 painted 2560x1626 | 1280x757 @2 painted 2560x1514 | bar |
| browser_tabs | 1280x813 @2 painted 2560x1626 | 1280x757 @2 painted 2560x1514 | bar |
| browser_take_screenshot | 1280x813 @2 painted 2560x1626 | 1280x757 @2 painted 2560x1514 | bar |
| browser_type | 1280x813 @2 painted 2560x1626 | 1280x757 @2 painted 2560x1514 | bar |
| browser_wait_for | 1280x813 @2 painted 2560x1626 | 1280x757 @2 painted 2560x1514 | bar |
| cancel_action | 1280x813 @2 painted 2560x1626 | 1280x757 @2 painted 2560x1514 | bar (call returned an error) |
| check_element_state | 1280x813 @2 painted 2560x1626 | 1280x757 @2 painted 2560x1514 | bar |
| clear_cookies | 1280x813 @2 painted 2560x1626 | 1280x757 @2 painted 2560x1514 | bar |
| click | 1280x813 @2 painted 2560x1626 | 1280x757 @2 painted 2560x1514 | bar |
| click_at_coordinates | 1280x813 @2 painted 2560x1626 | 1280x757 @2 painted 2560x1514 | bar |
| click_by_index | 1280x813 @2 painted 2560x1626 | 1280x757 @2 painted 2560x1514 | bar |
| close_popup | 1280x813 @2 painted 2560x1626 | 1280x757 @2 painted 2560x1514 | bar (call returned an error) |
| close_tab | 1280x813 @2 painted 2560x1626 | 1280x757 @2 painted 2560x1514 | bar (call returned an error) |
| code_api | 1280x813 @2 painted 2560x1626 | 1280x757 @2 painted 2560x1514 | bar |
| confirm_action | 1280x813 @2 painted 2560x1626 | 1280x757 @2 painted 2560x1514 | bar (call returned an error) |
| deep_query | 1280x813 @2 painted 2560x1626 | 1280x757 @2 painted 2560x1514 | bar |
| delete_cookie | 1280x813 @2 painted 2560x1626 | 1280x757 @2 painted 2560x1514 | bar |
| double_click | 1280x813 @2 painted 2560x1626 | 1280x757 @2 painted 2560x1514 | bar |
| drag_and_drop | 1280x813 @2 painted 2560x1626 | 1280x757 @2 painted 2560x1514 | bar |
| emulate | 1280x813 @2 painted 2560x1626 | 1280x757 @2 painted 2560x1514 | bar |
| emulate_media | 1280x813 @2 painted 2560x1626 | 1280x757 @2 painted 2560x1514 | bar |
| evaluate_script | 1280x813 @2 painted 2560x1626 | 1280x757 @2 painted 2560x1514 | bar |
| execute_async_script | 1280x813 @2 painted 2560x1626 | 1280x757 @2 painted 2560x1514 | bar |
| execute_code | 1280x813 @2 painted 2560x1626 | 1280x757 @2 painted 2560x1514 | bar |
| extract_data | 1280x813 @2 painted 2560x1626 | 1280x757 @2 painted 2560x1514 | bar |
| extract_text | 1280x813 @2 painted 2560x1626 | 1280x757 @2 painted 2560x1514 | bar |
| fetch_page_source | 1280x813 @2 painted 2560x1626 | 1280x757 @2 painted 2560x1514 | bar |
| fill_form | 1280x813 @2 painted 2560x1626 | 1280x757 @2 painted 2560x1514 | bar |
| force_click | 1280x813 @2 painted 2560x1626 | 1280x757 @2 painted 2560x1514 | bar |
| get_bounding_box | 1280x813 @2 painted 2560x1626 | 1280x757 @2 painted 2560x1514 | bar |
| get_computed_style | 1280x813 @2 painted 2560x1626 | 1280x757 @2 painted 2560x1514 | bar |
| get_console_logs | 1280x813 @2 painted 2560x1626 | 1280x757 @2 painted 2560x1514 | bar |
| get_cookies | 1280x813 @2 painted 2560x1626 | 1280x813 @2 painted 2560x1626 | same |
| get_dom_details | 1280x813 @2 painted 2560x1626 | 1280x757 @2 painted 2560x1514 | bar |
| get_dom_state | 1280x813 @2 painted 2560x1626 | 1280x757 @2 painted 2560x1514 | bar |
| get_html | 1280x813 @2 painted 2560x1626 | 1280x757 @2 painted 2560x1514 | bar |
| get_network_requests | 1280x813 @2 painted 2560x1626 | 1280x757 @2 painted 2560x1514 | bar |
| get_page_info | 1280x813 @2 painted 2560x1626 | 1280x757 @2 painted 2560x1514 | bar |
| get_pending_chat_requests | 1280x813 @2 painted 2560x1626 | 1280x757 @2 painted 2560x1514 | bar |
| get_pinned_tab | 1280x813 @2 painted 2560x1626 | 1280x813 @2 painted 2560x1626 | same |
| get_recording | 1280x813 @2 painted 2560x1626 | 1280x813 @2 painted 2560x1626 | same |
| get_session_summary | 1280x813 @2 painted 2560x1626 | 1280x757 @2 painted 2560x1514 | bar |
| get_storage | 1280x813 @2 painted 2560x1626 | 1280x757 @2 painted 2560x1514 | bar |
| get_tool_tiers | 1280x813 @2 painted 2560x1626 | 1280x757 @2 painted 2560x1514 | bar |
| handle_dialog | 1280x813 @2 painted 2560x1626 | 1280x757 @2 painted 2560x1514 | bar (call returned an error) |
| har_entries | 1280x813 @2 painted 2560x1626 | 1280x813 @2 painted 2560x1626 | same (call returned an error) |
| har_start | 1280x813 @2 painted 2560x1626 | 1280x757 @2 painted 2560x1514 | bar |
| har_status | 1280x813 @2 painted 2560x1626 | 1280x757 @2 painted 2560x1514 | bar |
| har_stop | 1280x813 @2 painted 2560x1626 | 1280x757 @2 painted 2560x1514 | bar |
| hover | 1280x813 @2 painted 2560x1626 | 1280x757 @2 painted 2560x1514 | bar |
| iframe_interact | 1280x813 @2 painted 2560x1626 | 1280x757 @2 painted 2560x1514 | bar |
| image_get_data | 1280x813 @2 painted 2560x1626 | 1280x757 @2 painted 2560x1514 | bar (call returned an error) |
| image_list | 1280x813 @2 painted 2560x1626 | 1280x813 @2 painted 2560x1626 | same |
| key_down | 1280x813 @2 painted 2560x1626 | 1280x757 @2 painted 2560x1514 | bar |
| key_up | 1280x813 @2 painted 2560x1626 | 1280x757 @2 painted 2560x1514 | bar |
| list_downloads | 1280x813 @2 painted 2560x1626 | 1280x757 @2 painted 2560x1514 | bar |
| list_iframes | 1280x813 @2 painted 2560x1626 | 1280x757 @2 painted 2560x1514 | bar |
| list_popups | 1280x813 @2 painted 2560x1626 | 1280x757 @2 painted 2560x1514 | bar |
| list_shadow_roots | 1280x813 @2 painted 2560x1626 | 1280x757 @2 painted 2560x1514 | bar |
| list_tabs | 1280x813 @2 painted 2560x1626 | 1280x757 @2 painted 2560x1514 | bar |
| media_capture_frame | 1280x813 @2 painted 2560x1626 | 1280x813 @2 painted 2560x1626 | same (call returned an error) |
| media_control | 1280x813 @2 painted 2560x1626 | 1280x757 @2 painted 2560x1514 | bar (call returned an error) |
| media_get_captions | 1280x813 @2 painted 2560x1626 | 1280x757 @2 painted 2560x1514 | bar (call returned an error) |
| media_list | 1280x813 @2 painted 2560x1626 | 1280x757 @2 painted 2560x1514 | bar |
| media_read_chunk | 1280x813 @2 painted 2560x1626 | 1280x757 @2 painted 2560x1514 | bar |
| media_sample_frames | 1280x813 @2 painted 2560x1626 | 1280x757 @2 painted 2560x1514 | bar (call returned an error) |
| media_verify_playback | 1280x813 @2 painted 2560x1626 | 1280x757 @2 painted 2560x1514 | bar (call returned an error) |
| middle_click | 1280x813 @2 painted 2560x1626 | 1280x757 @2 painted 2560x1514 | bar |
| navigate | 1280x813 @2 painted 2560x1626 | 1280x757 @2 painted 2560x1514 | bar |
| network_rules | 1280x813 @2 painted 2560x1626 | 1280x757 @2 painted 2560x1514 | bar |
| open_new_tab | 1280x813 @2 painted 2560x1626 | 1280x757 @2 painted 2560x1514 | bar |
| performance_start_trace | 1280x813 @2 painted 2560x1626 | 1280x757 @2 painted 2560x1514 | bar |
| performance_stop_trace | 1280x813 @2 painted 2560x1626 | 1280x757 @2 painted 2560x1514 | bar (call returned an error) |
| pin_tab | 1280x813 @2 painted 2560x1626 | 1280x757 @2 painted 2560x1514 | bar (call returned an error) |
| press_key | 1280x813 @2 painted 2560x1626 | 1280x757 @2 painted 2560x1514 | bar |
| print_to_pdf | 1280x813 @2 painted 2560x1626 | 1280x757 @2 painted 2560x1514 | bar |
| query_elements | 1280x813 @2 painted 2560x1626 | 1280x757 @2 painted 2560x1514 | bar |
| recall | 1280x813 @2 painted 2560x1626 | 1280x757 @2 painted 2560x1514 | bar |
| respond_to_chat | 1280x813 @2 painted 2560x1626 | 1280x757 @2 painted 2560x1514 | bar (call returned an error) |
| right_click | 1280x813 @2 painted 2560x1626 | 1280x757 @2 painted 2560x1514 | bar |
| run_cancel | 1280x813 @2 painted 2560x1626 | 1280x757 @2 painted 2560x1514 | bar |
| run_code | 1280x813 @2 painted 2560x1626 | 1280x757 @2 painted 2560x1514 | bar |
| run_get | 1280x813 @2 painted 2560x1626 | 1280x757 @2 painted 2560x1514 | bar (call returned an error) |
| run_list | 1280x813 @2 painted 2560x1626 | 1280x757 @2 painted 2560x1514 | bar |
| run_report_view | 1280x813 @2 painted 2560x1626 | 1280x813 @2 painted 2560x1626 | same (call returned an error) |
| run_undo | 1280x813 @2 painted 2560x1626 | 1280x757 @2 painted 2560x1514 | bar |
| schedule_create | 1280x813 @2 painted 2560x1626 | 1280x757 @2 painted 2560x1514 | bar (call returned an error) |
| schedule_delete | 1280x813 @2 painted 2560x1626 | 1280x757 @2 painted 2560x1514 | bar |
| schedule_list | 1280x813 @2 painted 2560x1626 | 1280x757 @2 painted 2560x1514 | bar |
| schedule_update | 1280x813 @2 painted 2560x1626 | 1280x813 @2 painted 2560x1626 | same |
| script_delete | 1280x813 @2 painted 2560x1626 | 1280x757 @2 painted 2560x1514 | bar (call returned an error) |
| script_get | 1280x813 @2 painted 2560x1626 | 1280x757 @2 painted 2560x1514 | bar (call returned an error) |
| script_list | 1280x813 @2 painted 2560x1626 | 1280x757 @2 painted 2560x1514 | bar |
| script_save | 1280x813 @2 painted 2560x1626 | 1280x757 @2 painted 2560x1514 | bar |
| scroll | 1280x813 @2 painted 2560x1626 | 1280x757 @2 painted 2560x1514 | bar |
| select_option | 1280x813 @2 painted 2560x1626 | 1280x757 @2 painted 2560x1514 | bar |
| set_attribute | 1280x813 @2 painted 2560x1626 | 1280x813 @2 painted 2560x1626 | same |
| set_cookie | 1280x813 @2 painted 2560x1626 | 1280x757 @2 painted 2560x1514 | bar |
| set_geolocation | 1280x813 @2 painted 2560x1626 | 1280x757 @2 painted 2560x1514 | bar |
| set_storage | 1280x813 @2 painted 2560x1626 | 1280x757 @2 painted 2560x1514 | bar |
| shadow_interact | 1280x813 @2 painted 2560x1626 | 1280x757 @2 painted 2560x1514 | bar (call returned an error) |
| site_notes | 1280x813 @2 painted 2560x1626 | 1280x757 @2 painted 2560x1514 | bar |
| start_recording | 1280x813 @2 painted 2560x1626 | 1280x757 @2 painted 2560x1514 | bar |
| step_trail | 1280x813 @2 painted 2560x1626 | 1280x757 @2 painted 2560x1514 | bar |
| stop_recording | 1280x813 @2 painted 2560x1626 | 1280x757 @2 painted 2560x1514 | bar (call returned an error) |
| switch_tab | 1280x813 @2 painted 2560x1626 | 1280x757 @2 painted 2560x1514 | bar (call returned an error) |
| switch_to_popup | 1280x813 @2 painted 2560x1626 | 1280x757 @2 painted 2560x1514 | bar (call returned an error) |
| take_screenshot | 1280x813 @2 painted 2560x1626 | 1280x757 @2 painted 2560x1514 | bar (call returned an error) |
| take_snapshot | 1280x813 @2 painted 2560x1626 | 1280x813 @2 painted 2560x1626 | same |
| token_stats | 1280x813 @2 painted 2560x1626 | 1280x757 @2 painted 2560x1514 | bar |
| type_by_index | 1280x813 @2 painted 2560x1626 | 1280x757 @2 painted 2560x1514 | bar |
| type_text | 1280x813 @2 painted 2560x1626 | 1280x757 @2 painted 2560x1514 | bar |
| unpin_tab | 1280x813 @2 painted 2560x1626 | 1280x757 @2 painted 2560x1514 | bar |
| upload_file | 1280x813 @2 painted 2560x1626 | 1280x757 @2 painted 2560x1514 | bar |
| use_tool | 1280x813 @2 painted 2560x1626 | 1280x757 @2 painted 2560x1514 | bar |
| verify_artifact_counts | 1280x813 @2 painted 2560x1626 | 1280x757 @2 painted 2560x1514 | bar |
| wait_for_download | 1280x813 @2 painted 2560x1626 | 1280x757 @2 painted 2560x1514 | bar (call returned an error) |
| wait_for_element | 1280x813 @2 painted 2560x1626 | 1280x757 @2 painted 2560x1514 | bar |
| wait_for_navigation | 1280x813 @2 painted 2560x1626 | 1280x757 @2 painted 2560x1514 | bar |
| wait_for_network_idle | 1280x813 @2 painted 2560x1626 | 1280x757 @2 painted 2560x1514 | bar |
| wait_for_new_tab | 1280x813 @2 painted 2560x1626 | 1280x757 @2 painted 2560x1514 | bar |
| wait_for_popup | 1280x813 @2 painted 2560x1626 | 1280x757 @2 painted 2560x1514 | bar |
| wait_for_request | 1280x813 @2 painted 2560x1626 | 1280x757 @2 painted 2560x1514 | bar (call returned an error) |
| wait_for_text | 1280x813 @2 painted 2560x1626 | 1280x757 @2 painted 2560x1514 | bar |
| webmcp_call_tool | 1280x813 @2 painted 2560x1626 | 1280x757 @2 painted 2560x1514 | bar (call returned an error) |
| webmcp_list_tools | 1280x813 @2 painted 2560x1626 | 1280x813 @2 painted 2560x1626 | same |
| workflow_delete | 1280x813 @2 painted 2560x1626 | 1280x757 @2 painted 2560x1514 | bar |
| workflow_export | 1280x813 @2 painted 2560x1626 | 1280x757 @2 painted 2560x1514 | bar |
| workflow_from_recording | 1280x813 @2 painted 2560x1626 | 1280x813 @2 painted 2560x1626 | same (call returned an error) |
| workflow_get | 1280x813 @2 painted 2560x1626 | 1280x757 @2 painted 2560x1514 | bar |
| workflow_list | 1280x813 @2 painted 2560x1626 | 1280x757 @2 painted 2560x1514 | bar |
| workflow_record_start | 1280x813 @2 painted 2560x1626 | 1280x757 @2 painted 2560x1514 | bar |
| workflow_record_stop | 1280x813 @2 painted 2560x1626 | 1280x757 @2 painted 2560x1514 | bar |
| workflow_run | 1280x813 @2 painted 2560x1626 | 1280x813 @2 painted 2560x1626 | same |
| workflow_run_many | 1280x813 @2 painted 2560x1626 | 1280x757 @2 painted 2560x1514 | bar (call returned an error) |
| workflow_save | 1280x813 @2 painted 2560x1626 | 1280x813 @2 painted 2560x1626 | same (call returned an error) |
| workflow_view | 1280x813 @2 painted 2560x1626 | 1280x757 @2 painted 2560x1514 | bar |

## Interruptions, windows, zoom, two sessions, explicit sizes

| Tool | Size before | Size after | Result |
|---|---|---|---|
| 8 clicks, slow page | 1280x757 @2 painted 2560x1514 | 1280x757 @2 painted 2560x1514 | same |
| 8 clicks, slow page, then navigate | 1280x757 @2 painted 2560x1514 | 1280x757 @2 painted 2560x1514 | same |
| 4 clicks and 4 full-page screenshots, slow page | 1280x757 @2 painted 2560x1514 | 1280x757 @2 painted 2560x1514 | same |
| 4 clicks and 4 full-page screenshots, slow page, then navigate | 1280x757 @2 painted 2560x1514 | 1280x757 @2 painted 2560x1514 | same |
| session A's own tab is 800 wide | - | - | ok (800) |
| session B's tab while A is at 800x600 | 1280x757 @2 painted 2560x1514 | 1280x757 @2 painted 2560x1514 | same |
| the user's tab while A is at 800x600 | 1280x813 @2 painted 2560x1626 | 1280x757 @2 painted 2560x1514 | bar |
| session B's tab after A finished | 1280x757 @2 painted 2560x1514 | 1280x757 @2 painted 2560x1514 | same |
| session B still works | - | - | ok |
| click that fails | 1280x757 @2 painted 2560x1514 | 1280x757 @2 painted 2560x1514 | same |
| full-page screenshot cancelled after 60 ms, 3 times | 1280x757 @2 painted 2560x1514 | 1280x757 @2 painted 2560x1514 | same |
| debugger detached during a full-page screenshot | 1280x757 @2 painted 2560x1514 | 1280x757 @2 painted 2560x1514 | same (detached; the screenshot was cut off) |
| extension reloaded during a full-page screenshot | 1280x757 @2 painted 2560x1514 | 1280x813 @2 painted 2560x1626 | bar (the screenshot was cut off; 1.3 s to settle) |
| server killed with set_viewport 800x600 in force | 1280x813 @2 painted 2560x1626 | 1280x757 @2 painted 2560x1514 | bar |
| extension reloaded with set_viewport 800x600 in force | 1280x813 @2 painted 2560x1626 | 1280x757 @2 painted 2560x1514 | bar |
| worker stopped at 800x600, then finish_session, isolation on | 1280x813 @2 painted 2560x1626 | 1280x757 @2 painted 2560x1514 | bar (800 wide after the restart) |
| worker stopped at 800x600, then emulate reset, isolation on | 1280x757 @2 painted 2560x1514 | 1280x757 @2 painted 2560x1514 | same (800 wide after the restart) |
| worker stopped at 800x600, then finish_session, isolation off | 1280x757 @2 painted 2560x1514 | 1280x757 @2 painted 2560x1514 | same (800 wide after the restart) |
| worker stopped at 800x600, then emulate reset, isolation off | 1280x757 @2 painted 2560x1514 | 1280x757 @2 painted 2560x1514 | same (800 wide after the restart) |
| isolation off: size and debugger bar are gone 7 s after the session | - | - | ok (1280x813 -> 1280x813) |
| click, screenshots, set_viewport, finish: normal, zoom 100% | 1280x813 @2 painted 2560x1626 | 1280x757 @2 painted 2560x1514 | bar (800 wide while set; window 1280 900 normal) |
| click, screenshots, set_viewport, finish: normal, zoom 150% | 853x504 @3 painted 2560x1514 | 853x504 @3 painted 2560x1514 | same (800 wide while set; window 1280 900 normal) |
| click, screenshots, set_viewport, finish: maximized, zoom 100% | 400x157 @2 painted 800x314 | 400x157 @2 painted 800x314 | same (800 wide while set; window 400 300 maximized) |
| click, screenshots, set_viewport, finish: maximized, zoom 150% | 266x104 @3 painted 800x314 | 266x104 @3 painted 800x314 | same (800 wide while set; window 400 300 maximized) |
| click, screenshots, set_viewport, finish: fullscreen, zoom 100% | 400x244 @2 painted 800x488 | 400x244 @2 painted 800x488 | same (800 wide while set; window 400 300 fullscreen) |
| click, screenshots, set_viewport, finish: fullscreen, zoom 150% | 266x162 @3 painted 800x488 | 266x162 @3 painted 800x488 | same (800 wide while set; window 400 300 fullscreen) |
| Chrome's debugger bar comes and is gone 7 s after the session | - | - | ok (813 -> 757 -> 813) |
| set_viewport 800x600 works and survives a full-page screenshot | - | - | ok (800x600 @2) |
| set_viewport 800x600, then finish_session | 1280x813 @2 painted 2560x1626 | 1280x813 @2 painted 2560x1626 | same |
| set_viewport 800x600 works and survives a full-page screenshot | - | - | ok (800x600 @2) |
| set_viewport 800x600, then emulate reset | 1280x757 @2 painted 2560x1514 | 1280x757 @2 painted 2560x1514 | same |
| browser_resize 800x600 works and survives a full-page screenshot | - | - | ok (800x600 @2) |
| browser_resize 800x600, then finish_session | 1280x757 @2 painted 2560x1514 | 1280x757 @2 painted 2560x1514 | same |
| browser_resize 800x600 works and survives a full-page screenshot | - | - | ok (800x600 @2) |
| browser_resize 800x600, then emulate reset | 1280x757 @2 painted 2560x1514 | 1280x757 @2 painted 2560x1514 | same |
| emulate 800x600 works and survives a full-page screenshot | - | - | ok (800x600 @2) |
| emulate 800x600, then finish_session | 1280x757 @2 painted 2560x1514 | 1280x757 @2 painted 2560x1514 | same |
| emulate 800x600 works and survives a full-page screenshot | - | - | ok (800x600 @2) |
| emulate 800x600, then emulate reset | 1280x757 @2 painted 2560x1514 | 1280x757 @2 painted 2560x1514 | same |

Real maximised and full-screen windows (`--headed`; the rows above are headless, where these states
have a made-up size). Run before the last two commits:

| Tool | Size before | Size after | Result |
|---|---|---|---|
| click, screenshots, set_viewport, finish: normal, zoom 100% | 1280x803 @2 painted 2560x1606 | 1280x747 @2 painted 2560x1494 | bar (800 wide while set; window 1280 890 normal) |
| click, screenshots, set_viewport, finish: normal, zoom 150% | 853x498 @3 painted 2560x1494 | 853x498 @3 painted 2560x1494 | same (800 wide while set; window 1280 890 normal) |
| click, screenshots, set_viewport, finish: maximized, zoom 100% | 1512x747 @2 painted 3024x1494 | 1512x747 @2 painted 3024x1494 | same (800 wide while set; window 1512 890 maximized) |
| click, screenshots, set_viewport, finish: maximized, zoom 150% | 1008x498 @3 painted 3024x1494 | 1008x498 @3 painted 3024x1494 | same (800 wide while set; window 1512 890 maximized) |
| click, screenshots, set_viewport, finish: fullscreen, zoom 100% | 1512x893 @2 painted 3024x1786 | 1512x893 @2 painted 3024x1786 | same (800 wide while set; window 1512 949 fullscreen) |
| click, screenshots, set_viewport, finish: fullscreen, zoom 150% | 1008x595 @3 painted 3024x1786 | 1008x595 @3 painted 3024x1786 | same (800 wide while set; window 1512 949 fullscreen) |

## Screenshots and clicks taken from them

| Tool | Size before | Size after | Result |
|---|---|---|---|
| take_screenshot viewport, visible, zoom 100%: marker | - | - | ok (1280x757, off by 0.01 px) |
| click_at_coordinates from viewport, synthetic, visible, zoom 100% | - | - | ok |
| click_at_coordinates from viewport, trusted, visible, zoom 100% | - | - | ok |
| take_screenshot element, visible, zoom 100%: marker | - | - | ok (56x56, off by 0.07 px) |
| click_at_coordinates from element, synthetic, visible, zoom 100% | - | - | ok |
| click_at_coordinates from element, trusted, visible, zoom 100% | - | - | ok |
| take_screenshot full page, visible, zoom 100%: marker | - | - | ok (1280x2421, off by 0.02 px) |
| click_at_coordinates from full page, synthetic, visible, zoom 100% | - | - | ok |
| click_at_coordinates from full page, trusted, visible, zoom 100% | - | - | ok |
| take_screenshot png, visible, zoom 100%: marker | - | - | ok (1280x757, off by 0.00 px) |
| click_at_coordinates from png, synthetic, visible, zoom 100% | - | - | ok |
| click_at_coordinates from png, trusted, visible, zoom 100% | - | - | ok |
| after screenshots, visible, zoom 100% | 1280x757 @2 painted 2560x1514 | 1280x757 @2 painted 2560x1514 | same |
| take_screenshot viewport, background, zoom 100%: marker | - | - | ok (1280x757, off by 0.01 px) |
| click_at_coordinates from viewport, synthetic, background, zoom 100% | - | - | ok |
| click_at_coordinates from viewport, trusted, background, zoom 100% | - | - | ok |
| take_screenshot element, background, zoom 100%: marker | - | - | ok (56x56, off by 0.07 px) |
| click_at_coordinates from element, synthetic, background, zoom 100% | - | - | ok |
| click_at_coordinates from element, trusted, background, zoom 100% | - | - | ok |
| take_screenshot full page, background, zoom 100%: marker | - | - | ok (1280x2421, off by 0.02 px) |
| click_at_coordinates from full page, synthetic, background, zoom 100% | - | - | ok |
| click_at_coordinates from full page, trusted, background, zoom 100% | - | - | ok |
| take_screenshot png, background, zoom 100%: marker | - | - | ok (1280x757, off by 0.00 px) |
| click_at_coordinates from png, synthetic, background, zoom 100% | - | - | ok |
| click_at_coordinates from png, trusted, background, zoom 100% | - | - | ok |
| after screenshots, background, zoom 100% | 1280x757 @2 painted 2560x1514 | 1280x757 @2 painted 2560x1514 | same |
| take_screenshot viewport, visible, zoom 150%: marker | - | - | ok (853x504, off by 0.44 px) |
| click_at_coordinates from viewport, synthetic, visible, zoom 150% | - | - | ok |
| click_at_coordinates from viewport, trusted, visible, zoom 150% | - | - | ok |
| take_screenshot element, visible, zoom 150%: marker | - | - | ok (56x56, off by 0.02 px) |
| click_at_coordinates from element, synthetic, visible, zoom 150% | - | - | ok |
| click_at_coordinates from element, trusted, visible, zoom 150% | - | - | ok |
| take_screenshot full page, visible, zoom 150%: marker | - | - | ok (853x2421, off by 0.02 px) |
| click_at_coordinates from full page, synthetic, visible, zoom 150% | - | - | ok |
| click_at_coordinates from full page, trusted, visible, zoom 150% | - | - | ok |
| take_screenshot png, visible, zoom 150%: marker | - | - | ok (853x504, off by 0.50 px) |
| click_at_coordinates from png, synthetic, visible, zoom 150% | - | - | ok |
| click_at_coordinates from png, trusted, visible, zoom 150% | - | - | ok |
| after screenshots, visible, zoom 150% | 853x504 @3 painted 2560x1514 | 853x504 @3 painted 2560x1514 | same |
| take_screenshot viewport, background, zoom 150%: marker | - | - | ok (853x504, off by 0.44 px) |
| click_at_coordinates from viewport, synthetic, background, zoom 150% | - | - | ok |
| click_at_coordinates from viewport, trusted, background, zoom 150% | - | - | ok |
| take_screenshot element, background, zoom 150%: marker | - | - | ok (56x56, off by 0.02 px) |
| click_at_coordinates from element, synthetic, background, zoom 150% | - | - | ok |
| click_at_coordinates from element, trusted, background, zoom 150% | - | - | ok |
| take_screenshot full page, background, zoom 150%: marker | - | - | ok (853x2421, off by 0.02 px) |
| click_at_coordinates from full page, synthetic, background, zoom 150% | - | - | ok |
| click_at_coordinates from full page, trusted, background, zoom 150% | - | - | ok |
| take_screenshot png, background, zoom 150%: marker | - | - | ok (853x504, off by 0.50 px) |
| click_at_coordinates from png, synthetic, background, zoom 150% | - | - | ok |
| click_at_coordinates from png, trusted, background, zoom 150% | - | - | ok |
| after screenshots, background, zoom 150% | 853x504 @3 painted 2560x1514 | 853x504 @3 painted 2560x1514 | same |
