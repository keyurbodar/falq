import { Android, type HybridObject } from "nitro-core";

export * from "#nitro/FalqOS";

/**
 * Native Android OS integration module for Falq:
 * pinned mode shortcuts, floating overlay capsule, Quick Settings tile,
 * digital assistant voice interaction, accessibility UI tree & actions,
 * permission-checked OS data/biometrics, and per-mode local SQLite storage.
 */
@Android({
  language: "kotlin",
  implementation: { className: "HybridFalqOS" },
})
export declare class FalqOS extends HybridObject {
  public constructor();

  // Home Screen pinned mode shortcuts
  canPinShortcuts(): boolean;
  pinModeShortcut(modeId: string, label: string, subtitle: string): boolean;

  // Floating edge-docked overlay capsule
  canDrawOverlays(): boolean;
  openOverlaySettings(): void;
  showOverlay(modeId: string, label: string, expanded: boolean): boolean;
  hideOverlay(): void;
  isOverlayVisible(): boolean;
  setOverlayExpanded(expanded: boolean): boolean;

  // Quick Settings tile
  requestAddQuickSettingsTile(): boolean;

  // Default Digital Assistant / Voice Interaction
  isDefaultAssistant(): boolean;
  openAssistantSettings(): void;
  getLastAssistContextJson(): string;

  // Accessibility UI tree, screen capture & actions
  isAccessibilityEnabled(): boolean;
  openAccessibilitySettings(): void;
  getAccessibilityTreeJson(): Promise<string>;
  captureScreen(displayId?: number): Promise<string>;
  performAction(actionJson: string): boolean;
  tapNode(nodeId: number): boolean;
  scroll(direction: string): boolean;
  inputText(nodeId: number, text: string): boolean;
  globalAction(action: string): boolean;

  // Deep Android OS context sensors (runtime-permission-guarded JSON)
  readNotifications(limit: number): Promise<string>;
  readSms(limit: number): Promise<string>;
  readCallLogs(limit: number): Promise<string>;
  getClipboard(): string;
  setClipboard(text: string): boolean;
  getLocation(): Promise<string>;
  queryRecentPhotos(limit: number): Promise<string>;
  createAlarm(hour: number, minute: number, label: string): boolean;
  probeHealthConnect(): Promise<string>;
  probeAppFunctions(): string;

  // Network connectivity & APK installation
  getNetworkType(): string;
  installApk(localPath: string): boolean;

  // OS data & biometrics
  getGrantedCapabilitiesJson(): string;
  readClipboard(): string | undefined;
  writeClipboard(text: string): boolean;
  listCalendarEventsJson(hoursAhead: number): Promise<string>;
  getRecentNotificationsJson(): Promise<string>;
  authenticateBiometric(title: string, subtitle: string): Promise<boolean>;

  // Isolated per-mode local SQLite (WAL)
  queryModeDb(modeId: string, sql: string, paramsJson: string): Promise<string>;
  execModeDb(modeId: string, sql: string, paramsJson: string): Promise<string>;
  closeModeDb(modeId: string): void;
}
