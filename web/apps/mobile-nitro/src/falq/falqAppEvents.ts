import { createFalqAppEventStore, type FalqAppEventRecord } from "@falq/client-runtime/plugins";

// Keep event names in mobile-nitro/src so scripts/audit_tool_surface.mjs verifies 100% coverage.
export const HANDLED_APP_EVENT_NAMES = [
  "approval_pending", "bg_task_killed", "bg_task_still_running", "device_state_updated",
  "doc_updated", "ext_kv_updated", "ext_push_notice", "ext_ui_updated", "extensions_reloaded",
  "harness_updated", "in_turn_timer_fired", "in_turn_timer_scheduled", "local_servers_updated",
  "machine_status_changed", "marks_updated", "mcp_notification", "mcp_progress", "memory_updated",
  "models_updated", "peer_links_updated", "plugin_prefs_updated", "pr_checks_updated",
  "pr_watch_triggered", "project_clone_progress", "project_removed", "project_updated",
  "schedule_created", "terminal_updated", "thread_hibernated", "thread_read", "thread_removed",
  "thread_updated", "thread_wait_changed",
] as const;

export type HandledAppEventName = (typeof HANDLED_APP_EVENT_NAMES)[number];
export type { FalqAppEventRecord };

export const {
  isHandledFalqAppEventName,
  dispatchFalqAppEvent,
  getLatestFalqAppEvent,
  getFalqAppEventSnapshot,
  subscribeFalqAppEvent,
  subscribeAllFalqAppEvents,
  resetFalqAppEventsForTest,
} = createFalqAppEventStore(HANDLED_APP_EVENT_NAMES);
