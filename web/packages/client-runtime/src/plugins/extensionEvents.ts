/**
 * Unified server extension/app event decoder for both Web and Mobile.
 * Includes full coverage of `extension_reload`, `theme_changed`, `mode_changed`, and `request_resolved`.
 */
export type ExtensionEventName =
  | "extension_updated"
  | "extension_reload"
  | "extensions_reloaded"
  | "marks_updated"
  | "ext_kv_updated"
  | "ext_ui_updated"
  | "theme_updated"
  | "theme_changed"
  | "mode_open"
  | "mode_changed"
  | "request_resolved"
  | "system_pressure_updated"
  | "routine_alert"
  | "mcp_tools_changed"
  | "mcp_reloaded"
  | "config_reloaded"
  | "extensions_build_error"
  | "ext_push_notice"
  | "thread_issue_linked"
  /** The socket came back: events may have been missed. */
  | "reconnected";

export type MobileExtensionEventName = ExtensionEventName;

export interface ExtensionEvent {
  readonly name: ExtensionEventName;
  readonly data: unknown;
}

export type MobileExtensionEvent = ExtensionEvent;

const SERVER_EVENTS: readonly ExtensionEventName[] = [
  "extension_updated",
  "extension_reload",
  "extensions_reloaded",
  "marks_updated",
  "ext_kv_updated",
  "ext_ui_updated",
  "theme_updated",
  "theme_changed",
  "mode_open",
  "mode_changed",
  "request_resolved",
  "system_pressure_updated",
  "routine_alert",
  "mcp_tools_changed",
  "mcp_reloaded",
  "config_reloaded",
  "extensions_build_error",
  "ext_push_notice",
  "thread_issue_linked",
];

const listeners = new Set<(event: ExtensionEvent) => void>();

export function onExtensionEvent(listener: (event: ExtensionEvent) => void): () => void {
  listeners.add(listener);
  return () => void listeners.delete(listener);
}

export function emitExtensionEvent(event: ExtensionEvent): void {
  for (const listener of Array.from(listeners)) listener(event);
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** Finds an extension event in a frame, however the server wraps it: `{event, data}` or a delta. */
function findEvent(value: unknown, depth = 0): ExtensionEvent | null {
  if (!isRecord(value) || depth > 4) return null;
  for (const key of ["event", "type", "kind", "name", "method"]) {
    const name = SERVER_EVENTS.find((candidate) => candidate === value[key]);
    if (name) return { name, data: value.data ?? value.payload ?? value.params ?? value };
  }
  for (const key of ["event", "data", "payload", "params", "message"]) {
    const found = findEvent(value[key], depth + 1);
    if (found) return found;
  }
  return null;
}

/** The extension event in a text frame, or null. Every frame passes here, so most stop early. */
export function readExtensionEvent(frame: unknown): ExtensionEvent | null {
  if (typeof frame !== "string" || !SERVER_EVENTS.some((name) => frame.includes(`"${name}"`))) {
    return null;
  }
  try {
    return findEvent(JSON.parse(frame));
  } catch {
    return null;
  }
}

/** Parses either a raw JSON string frame or an already-decoded WS object for mobile/web listeners. */
export function parseMobileExtensionEvent(frame: unknown): MobileExtensionEvent | null {
  if (typeof frame === "string") {
    return readExtensionEvent(frame);
  }
  return findEvent(frame);
}

let opened = false;

/** Reports extension events of a socket the app opened for itself. It never changes the socket. */
export function observeExtensionEvents(socket: WebSocket): void {
  socket.addEventListener("open", () => {
    if (opened) emitExtensionEvent({ name: "reconnected", data: null });
    opened = true;
  });
  socket.addEventListener("message", ({ data }: MessageEvent<unknown>) => {
    const event = readExtensionEvent(data);
    if (event) emitExtensionEvent(event);
  });
}
