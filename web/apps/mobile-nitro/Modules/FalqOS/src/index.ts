import { FalqOS } from "./FalqOS.nitro";

export { FalqOS };

export interface FalqAccessibilityNode {
  readonly id: number;
  readonly text: string;
  readonly desc: string;
  readonly bounds: readonly [number, number, number, number];
  readonly clickable: boolean;
  readonly editable?: boolean;
  readonly scrollable?: boolean;
}

export interface FalqOsCapabilities {
  readonly overlay: boolean;
  readonly accessibility: boolean;
  readonly calendarRead: boolean;
  readonly notifications: boolean;
  readonly notificationListener: boolean;
  readonly biometric: boolean;
  readonly pinShortcut: boolean;
  readonly defaultAssistant: boolean;
}

export interface FalqCalendarEvent {
  readonly id: number;
  readonly title: string;
  readonly startMs: number;
  readonly endMs: number;
  readonly location: string;
  readonly allDay: boolean;
}

export interface FalqNotificationEntry {
  readonly id: number;
  readonly pkg: string;
  readonly title: string;
  readonly text: string;
  readonly postTime: number;
}

export interface FalqModeDbExecResult {
  readonly ok: boolean;
  readonly changes: number;
  readonly lastInsertRowId: number;
}

let cachedOs: FalqOS | null | undefined;

export function getFalqOSNative(): FalqOS | null {
  if (cachedOs !== undefined) return cachedOs;
  try {
    cachedOs = new FalqOS();
  } catch {
    cachedOs = null;
  }
  return cachedOs;
}

export function getOsCapabilities(): FalqOsCapabilities | null {
  const native = getFalqOSNative();
  if (!native) return null;
  try {
    return JSON.parse(native.getGrantedCapabilitiesJson()) as FalqOsCapabilities;
  } catch {
    return null;
  }
}

export function getAccessibilityTree(): ReadonlyArray<FalqAccessibilityNode> {
  const native = getFalqOSNative();
  if (!native) return [];
  try {
    return JSON.parse(native.getAccessibilityTreeJson()) as ReadonlyArray<FalqAccessibilityNode>;
  } catch {
    return [];
  }
}

export function listCalendarEvents(hoursAhead = 24): ReadonlyArray<FalqCalendarEvent> {
  const native = getFalqOSNative();
  if (!native) return [];
  try {
    return JSON.parse(native.listCalendarEventsJson(hoursAhead)) as ReadonlyArray<FalqCalendarEvent>;
  } catch {
    return [];
  }
}

export function getRecentNotifications(): ReadonlyArray<FalqNotificationEntry> {
  const native = getFalqOSNative();
  if (!native) return [];
  try {
    return JSON.parse(native.getRecentNotificationsJson()) as ReadonlyArray<FalqNotificationEntry>;
  } catch {
    return [];
  }
}

export function queryModeDb<T = Record<string, unknown>>(
  modeId: string,
  sql: string,
  params: ReadonlyArray<unknown> = [],
): ReadonlyArray<T> {
  const native = getFalqOSNative();
  if (!native) return [];
  const raw = native.queryModeDb(modeId, sql, JSON.stringify(params));
  try {
    return JSON.parse(raw) as ReadonlyArray<T>;
  } catch {
    return [];
  }
}

export function execModeDb(
  modeId: string,
  sql: string,
  params: ReadonlyArray<unknown> = [],
): FalqModeDbExecResult | null {
  const native = getFalqOSNative();
  if (!native) return null;
  const raw = native.execModeDb(modeId, sql, JSON.stringify(params));
  try {
    return JSON.parse(raw) as FalqModeDbExecResult;
  } catch {
    return null;
  }
}
