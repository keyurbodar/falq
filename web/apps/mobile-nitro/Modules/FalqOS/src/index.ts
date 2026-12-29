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

export type FalqNetworkType = "wifi" | "cellular" | "ethernet" | "offline";

export interface FalqSensorError {
  readonly ok: false;
  readonly reason: string;
  readonly detail?: string;
}

export interface FalqBufferedNotification {
  readonly id: string;
  readonly packageName: string;
  readonly title: string;
  readonly text: string;
  readonly timestampMs: number;
  readonly otp: string | null;
}

export type FalqReadNotificationsResult =
  | {
      readonly ok: true;
      readonly connected: boolean;
      readonly count: number;
      readonly notifications: ReadonlyArray<FalqBufferedNotification>;
    }
  | FalqSensorError;

export interface FalqSmsMessage {
  readonly id: number;
  readonly address: string;
  readonly body: string;
  readonly timestampMs: number;
  readonly type: string;
  readonly read: boolean;
  readonly otp: string | null;
}

export type FalqReadSmsResult =
  | {
      readonly ok: true;
      readonly count: number;
      readonly messages: ReadonlyArray<FalqSmsMessage>;
    }
  | FalqSensorError;

export interface FalqCallLogEntry {
  readonly id: number;
  readonly number: string;
  readonly name: string;
  readonly type: string;
  readonly timestampMs: number;
  readonly durationSeconds: number;
}

export type FalqReadCallLogsResult =
  | {
      readonly ok: true;
      readonly count: number;
      readonly calls: ReadonlyArray<FalqCallLogEntry>;
    }
  | FalqSensorError;

export type FalqClipboardResult =
  | {
      readonly ok: true;
      readonly hasClip: boolean;
      readonly text: string;
      readonly mimeType: string;
    }
  | FalqSensorError;

export type FalqLocationResult =
  | {
      readonly ok: true;
      readonly latitude: number;
      readonly longitude: number;
      readonly accuracyMeters: number;
      readonly altitudeMeters: number | null;
      readonly bearing: number | null;
      readonly speedMps: number | null;
      readonly provider: string;
      readonly timestampMs: number;
    }
  | FalqSensorError;

export interface FalqPhotoMetadata {
  readonly id: number;
  readonly uri: string;
  readonly displayName: string;
  readonly mimeType: string;
  readonly sizeBytes: number;
  readonly timestampMs: number;
  readonly width: number;
  readonly height: number;
  readonly relativePath?: string;
  readonly ocrText: string | null;
}

export type FalqRecentPhotosResult =
  | {
      readonly ok: true;
      readonly ocrAvailable: boolean;
      readonly count: number;
      readonly photos: ReadonlyArray<FalqPhotoMetadata>;
    }
  | FalqSensorError;

export interface FalqHealthConnectProbeResult {
  readonly ok: boolean;
  readonly available: boolean;
  readonly status: "available" | "provider_update_required" | "unavailable";
  readonly provider: "platform" | "healthdata_app" | "sdk" | "none";
  readonly sdkPresent: boolean;
  readonly apiLevel: number;
}

export interface FalqAppFunctionsProbeResult {
  readonly ok: boolean;
  readonly supported: boolean;
  readonly apiLevel: number;
  readonly managerClass?: string;
  readonly serviceAvailable?: boolean;
  readonly methods?: ReadonlyArray<string>;
  readonly reason?: string;
}

export type FalqScreenCaptureResult =
  | {
      readonly ok: true;
      readonly displayId: number;
      readonly width: number;
      readonly height: number;
      readonly mimeType: string;
      readonly base64: string;
    }
  | {
      readonly ok: false;
      readonly reason: string;
      readonly errorCode?: number;
      readonly displayId?: number;
    };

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

export async function getAccessibilityTree(): Promise<ReadonlyArray<FalqAccessibilityNode>> {
  const native = getFalqOSNative();
  if (!native) return [];
  try {
    return JSON.parse(await native.getAccessibilityTreeJson()) as ReadonlyArray<FalqAccessibilityNode>;
  } catch {
    return [];
  }
}

export async function listCalendarEvents(hoursAhead = 24): Promise<ReadonlyArray<FalqCalendarEvent>> {
  const native = getFalqOSNative();
  if (!native) return [];
  try {
    return JSON.parse(await native.listCalendarEventsJson(hoursAhead)) as ReadonlyArray<FalqCalendarEvent>;
  } catch {
    return [];
  }
}

export async function getRecentNotifications(): Promise<ReadonlyArray<FalqNotificationEntry>> {
  const native = getFalqOSNative();
  if (!native) return [];
  try {
    return JSON.parse(await native.getRecentNotificationsJson()) as ReadonlyArray<FalqNotificationEntry>;
  } catch {
    return [];
  }
}

export async function queryModeDb<T = Record<string, unknown>>(
  modeId: string,
  sql: string,
  params: ReadonlyArray<unknown> = [],
): Promise<ReadonlyArray<T>> {
  const native = getFalqOSNative();
  if (!native) return [];
  const raw = await native.queryModeDb(modeId, sql, JSON.stringify(params));
  try {
    return JSON.parse(raw) as ReadonlyArray<T>;
  } catch {
    return [];
  }
}

export async function execModeDb(
  modeId: string,
  sql: string,
  params: ReadonlyArray<unknown> = [],
): Promise<FalqModeDbExecResult | null> {
  const native = getFalqOSNative();
  if (!native) return null;
  const raw = await native.execModeDb(modeId, sql, JSON.stringify(params));
  try {
    return JSON.parse(raw) as FalqModeDbExecResult;
  } catch {
    return null;
  }
}

export async function readNotifications(limit = 20): Promise<FalqReadNotificationsResult> {
  const native = getFalqOSNative();
  if (!native) return { ok: false, reason: "unavailable" };
  try {
    return JSON.parse(await native.readNotifications(limit)) as FalqReadNotificationsResult;
  } catch {
    return { ok: false, reason: "parse_error" };
  }
}

export async function readSms(limit = 20): Promise<FalqReadSmsResult> {
  const native = getFalqOSNative();
  if (!native) return { ok: false, reason: "unavailable" };
  try {
    return JSON.parse(await native.readSms(limit)) as FalqReadSmsResult;
  } catch {
    return { ok: false, reason: "parse_error" };
  }
}

export async function readCallLogs(limit = 20): Promise<FalqReadCallLogsResult> {
  const native = getFalqOSNative();
  if (!native) return { ok: false, reason: "unavailable" };
  try {
    return JSON.parse(await native.readCallLogs(limit)) as FalqReadCallLogsResult;
  } catch {
    return { ok: false, reason: "parse_error" };
  }
}

export function getClipboard(): FalqClipboardResult {
  const native = getFalqOSNative();
  if (!native) return { ok: false, reason: "unavailable" };
  try {
    return JSON.parse(native.getClipboard()) as FalqClipboardResult;
  } catch {
    return { ok: false, reason: "parse_error" };
  }
}

export function setClipboard(text: string): boolean {
  const native = getFalqOSNative();
  return native ? native.setClipboard(text) : false;
}

export async function getLocation(): Promise<FalqLocationResult> {
  const native = getFalqOSNative();
  if (!native) return { ok: false, reason: "unavailable" };
  try {
    return JSON.parse(await native.getLocation()) as FalqLocationResult;
  } catch {
    return { ok: false, reason: "parse_error" };
  }
}

export async function queryRecentPhotos(limit = 10): Promise<FalqRecentPhotosResult> {
  const native = getFalqOSNative();
  if (!native) return { ok: false, reason: "unavailable" };
  try {
    return JSON.parse(await native.queryRecentPhotos(limit)) as FalqRecentPhotosResult;
  } catch {
    return { ok: false, reason: "parse_error" };
  }
}

export function createAlarm(hour: number, minute: number, label = ""): boolean {
  const native = getFalqOSNative();
  return native ? native.createAlarm(hour, minute, label) : false;
}

export async function probeHealthConnect(): Promise<FalqHealthConnectProbeResult | null> {
  const native = getFalqOSNative();
  if (!native) return null;
  try {
    return JSON.parse(await native.probeHealthConnect()) as FalqHealthConnectProbeResult;
  } catch {
    return null;
  }
}

export function probeAppFunctions(): FalqAppFunctionsProbeResult | null {
  const native = getFalqOSNative();
  if (!native) return null;
  try {
    return JSON.parse(native.probeAppFunctions()) as FalqAppFunctionsProbeResult;
  } catch {
    return null;
  }
}

export function getNetworkType(): FalqNetworkType {
  const native = getFalqOSNative();
  if (!native) return "offline";
  const value = native.getNetworkType();
  if (value === "wifi" || value === "cellular" || value === "ethernet") {
    return value;
  }
  return "offline";
}

export function installApk(localPath: string): boolean {
  const native = getFalqOSNative();
  return native ? native.installApk(localPath) : false;
}

export async function captureScreen(displayId?: number): Promise<FalqScreenCaptureResult> {
  const native = getFalqOSNative();
  if (!native) return { ok: false, reason: "unavailable" };
  try {
    const raw = await native.captureScreen(displayId);
    return JSON.parse(raw) as FalqScreenCaptureResult;
  } catch {
    return { ok: false, reason: "parse_error" };
  }
}

export function performAction(action: Record<string, unknown>): boolean {
  const native = getFalqOSNative();
  return native ? native.performAction(JSON.stringify(action)) : false;
}
