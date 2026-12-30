/**
 * Reactive state store for all live `APP_EVENTS_TOPIC` events emitted by the Falq Blood server
 * so `mobile-nitro` has 100% live WS event coverage with zero silently dropped events.
 */
export const HANDLED_APP_EVENT_NAMES = [
  "approval_pending",
  "bg_task_killed",
  "bg_task_still_running",
  "device_state_updated",
  "doc_updated",
  "ext_kv_updated",
  "ext_push_notice",
  "ext_ui_updated",
  "extensions_reloaded",
  "harness_updated",
  "in_turn_timer_fired",
  "in_turn_timer_scheduled",
  "local_servers_updated",
  "machine_status_changed",
  "marks_updated",
  "mcp_notification",
  "mcp_progress",
  "memory_updated",
  "models_updated",
  "peer_links_updated",
  "plugin_prefs_updated",
  "pr_checks_updated",
  "pr_watch_triggered",
  "project_clone_progress",
  "project_removed",
  "project_updated",
  "schedule_created",
  "terminal_updated",
  "thread_hibernated",
  "thread_read",
  "thread_removed",
  "thread_updated",
  "thread_wait_changed",
] as const;

export type HandledAppEventName = (typeof HANDLED_APP_EVENT_NAMES)[number];

const HANDLED_EVENT_SET: ReadonlySet<string> = new Set(HANDLED_APP_EVENT_NAMES);

export interface FalqAppEventRecord {
  readonly name: HandledAppEventName;
  readonly payload: unknown;
  readonly receivedAtMs: number;
  readonly seq: number;
}

type Listener = (record: FalqAppEventRecord) => void;

const latestByEvent = new Map<HandledAppEventName, FalqAppEventRecord>();
const listenersByEvent = new Map<HandledAppEventName, Set<Listener>>();
const globalListeners = new Set<Listener>();
let eventSeq = 0;

export function isHandledFalqAppEventName(name: string): name is HandledAppEventName {
  return HANDLED_EVENT_SET.has(name);
}

/**
 * Records and broadcasts an incoming `APP_EVENTS_TOPIC` event to all reactive subscribers.
 */
export function dispatchFalqAppEvent(
  name: HandledAppEventName,
  payload: unknown,
  receivedAtMs: number = Date.now(),
): FalqAppEventRecord {
  const record: FalqAppEventRecord = {
    name,
    payload,
    receivedAtMs,
    seq: ++eventSeq,
  };
  latestByEvent.set(name, record);
  const perEvent = listenersByEvent.get(name);
  if (perEvent) {
    for (const listener of perEvent) {
      listener(record);
    }
  }
  for (const listener of globalListeners) {
    listener(record);
  }
  return record;
}

export function getLatestFalqAppEvent(name: HandledAppEventName): FalqAppEventRecord | null {
  return latestByEvent.get(name) ?? null;
}

export function getFalqAppEventSnapshot(): Readonly<Partial<Record<HandledAppEventName, FalqAppEventRecord>>> {
  const out: Partial<Record<HandledAppEventName, FalqAppEventRecord>> = {};
  for (const [key, val] of latestByEvent.entries()) {
    out[key] = val;
  }
  return out;
}

export function subscribeFalqAppEvent(
  name: HandledAppEventName,
  listener: Listener,
): () => void {
  let set = listenersByEvent.get(name);
  if (!set) {
    set = new Set();
    listenersByEvent.set(name, set);
  }
  set.add(listener);
  return () => {
    set?.delete(listener);
  };
}

export function subscribeAllFalqAppEvents(listener: Listener): () => void {
  globalListeners.add(listener);
  return () => {
    globalListeners.delete(listener);
  };
}

export function resetFalqAppEventsForTest(): void {
  latestByEvent.clear();
  listenersByEvent.clear();
  globalListeners.clear();
  eventSeq = 0;
}
