import * as Schema from "effect/Schema";
import { KeybindingShortcut } from "./keybindings.ts";
import * as SchemaTransformation from "effect/SchemaTransformation";
import {
  PreviewViewportSetting,
  FILL_PREVIEW_VIEWPORT,
  PreviewZoomFactor,
  DEFAULT_PREVIEW_ZOOM_FACTOR,
  PreviewAppearancePreference,
  DEFAULT_PREVIEW_APPEARANCE,
  BrowserRecordingFrameRate,
  DEFAULT_BROWSER_RECORDING_FRAME_RATE,
} from "./preview.ts";
import {
  TrimmedNonEmptyString,
  IsoDateTime,
  TrimmedString,
  ForwardCompatibleOptional,
  ProjectId,
  ForwardCompatibleNullable,
  OmittedWhenNull,
} from "./baseSchemas.ts";
import {
  ProviderInstanceId,
  ProviderInstanceConfig,
  ProviderDriverKind,
} from "./providerInstance.ts";
import * as Effect from "effect/Effect";
import { BrowserProfile, BrowserProfileId, DEFAULT_BROWSER_PROFILE_ID } from "./browserProfile.ts";
import { PullRequestMergeMethod } from "./pullRequest.ts";
import { ReadAloudPreference } from "./readAloud.ts";
import {
  SpeechLanguage,
  SpeechCustomWords,
  SpeechPostProcessingPromptSettings,
  SpeechCorrectionCue,
  SpeechAcceleration,
  SpeechModelUnloadTimeout,
} from "./speech.ts";
import * as Struct from "effect/Struct";
import {
  CustomModelSetting,
  DEFAULT_TEXT_GENERATION_MODEL,
  DEFAULT_TEXT_GENERATION_REASONING_EFFORT,
} from "./model.ts";
import { SettingsSecretValue } from "./settingsSecretValue.ts";
import { SecretProviderSlug, SecretProviderId } from "./secretReference.ts";
import * as Duration from "effect/Duration";
import { ModelSelection } from "./modelSelection.ts";
import { RuntimeMode, DEFAULT_RUNTIME_MODE } from "./providerPolicy.ts";
import {
  ThreadEnvMode,
  WorktreeSubmodules,
  EnvironmentMachineKind,
  EnvironmentName,
} from "./environment.ts";
import { ProjectScript } from "./project.ts";
import {
  McpServerProjectOverrides,
  DisabledSkillsProjectOverride,
  McpServers,
  DisabledSkills,
} from "./agentTools.ts";
import type {
  DatabaseStorageStatus,
  SparseServerSettings,
  ServerSettingsWirePatch,
} from "./settingsRpc.ts";
import { SshDeviceHostConfigs, EasDeviceHostConfigs, SimlockDeviceHostConfigs } from "./device.ts";
import { UsageLimitSourceId } from "./usageLimitSourceId.ts";
import { UsageModelFilter } from "./usage.ts";
import { canonicalJsonDigest } from "./canonicalDigest.ts";
import * as Option from "effect/Option";

export const TimestampFormat = /* @__PURE__ */ Schema.Literals(["locale", "12-hour", "24-hour"]);
export type TimestampFormat = typeof TimestampFormat.Type;
const DEFAULT_TIMESTAMP_FORMAT: TimestampFormat = "locale";

export const DiffLayout = /* @__PURE__ */ Schema.Literals(["stacked", "split"]);
export type DiffLayout = typeof DiffLayout.Type;
const DEFAULT_DIFF_LAYOUT: DiffLayout = "stacked";

export const SidebarProjectSortOrder = /* @__PURE__ */ Schema.Literals([
  "updated_at",
  "created_at",
  "manual",
]);
export type SidebarProjectSortOrder = typeof SidebarProjectSortOrder.Type;
export const DEFAULT_SIDEBAR_PROJECT_SORT_ORDER: SidebarProjectSortOrder = "updated_at";

export const SidebarThreadSortOrder = /* @__PURE__ */ Schema.Literals(["updated_at", "created_at"]);
export type SidebarThreadSortOrder = typeof SidebarThreadSortOrder.Type;
const DEFAULT_SIDEBAR_THREAD_SORT_ORDER: SidebarThreadSortOrder = "updated_at";

export const SidebarProjectGroupingMode = /* @__PURE__ */ Schema.Literals([
  "repository",
  "repository_path",
  "separate",
]);
export type SidebarProjectGroupingMode = typeof SidebarProjectGroupingMode.Type;
const DEFAULT_SIDEBAR_PROJECT_GROUPING_MODE: SidebarProjectGroupingMode = "repository";
export const MIN_SIDEBAR_AUTO_SETTLE_AFTER_DAYS = 1;
export const MAX_SIDEBAR_AUTO_SETTLE_AFTER_DAYS = 90;
export const SidebarAutoSettleAfterDays = /* @__PURE__ */ (() =>
  Schema.Number.check(
    Schema.isBetween({
      minimum: MIN_SIDEBAR_AUTO_SETTLE_AFTER_DAYS,
      maximum: MAX_SIDEBAR_AUTO_SETTLE_AFTER_DAYS,
    }),
  ))();
export type SidebarAutoSettleAfterDays = typeof SidebarAutoSettleAfterDays.Type;
const DEFAULT_SIDEBAR_AUTO_SETTLE_AFTER_DAYS: SidebarAutoSettleAfterDays = 7;

export const MAX_SNOOZE_PRESET_MINUTES = 30 * 24 * 60;
export const MAX_SNOOZE_PRESETS = 8;
export const SnoozePresetDay = /* @__PURE__ */ Schema.Literals([
  "today",
  "tomorrow",
  "monday",
  "tuesday",
  "wednesday",
  "thursday",
  "friday",
  "saturday",
  "sunday",
]);
export type SnoozePresetDay = typeof SnoozePresetDay.Type;
/** `after` wakes a fixed time from now. `at` wakes at a local time; a weekday is its next occurrence after today. */
export const SnoozePresetSetting = /* @__PURE__ */ (() =>
  Schema.Union([
    Schema.Struct({
      kind: Schema.Literal("after"),
      minutes: Schema.Int.check(
        Schema.isBetween({ minimum: 1, maximum: MAX_SNOOZE_PRESET_MINUTES }),
      ),
    }),
    Schema.Struct({
      kind: Schema.Literal("at"),
      day: SnoozePresetDay,
      time: Schema.String.check(Schema.isPattern(/^([01]\d|2[0-3]):[0-5]\d$/)),
    }),
  ]))();
export type SnoozePresetSetting = typeof SnoozePresetSetting.Type;
export const SnoozePresetSettings = /* @__PURE__ */ (() =>
  Schema.Array(SnoozePresetSetting).check(Schema.isMaxLength(MAX_SNOOZE_PRESETS)))();
export const DEFAULT_SNOOZE_PRESETS: ReadonlyArray<SnoozePresetSetting> = [
  { kind: "after", minutes: 60 },
  { kind: "after", minutes: 180 },
  { kind: "at", day: "today", time: "18:00" },
  { kind: "at", day: "tomorrow", time: "09:00" },
  { kind: "at", day: "monday", time: "09:00" },
];
/** A wake so far out it never comes; the thread stays snoozed until woken by hand. */
export const INDEFINITE_SNOOZE_UNTIL = "9999-12-31T23:59:59.000Z";

export const MIN_GLASS_OPACITY = 40;
export const MAX_GLASS_OPACITY = 100;
export const GlassOpacity = /* @__PURE__ */ (() =>
  Schema.Int.check(
    Schema.isBetween({
      minimum: MIN_GLASS_OPACITY,
      maximum: MAX_GLASS_OPACITY,
    }),
  ))();
export type GlassOpacity = typeof GlassOpacity.Type;
const DEFAULT_GLASS_OPACITY: GlassOpacity = 80;

export const MIN_APPEARANCE_CONTRAST = 50;
export const MAX_APPEARANCE_CONTRAST = 200;
export const AppearanceContrast = /* @__PURE__ */ (() =>
  Schema.Int.check(
    Schema.isBetween({ minimum: MIN_APPEARANCE_CONTRAST, maximum: MAX_APPEARANCE_CONTRAST }),
  ))();
export type AppearanceContrast = typeof AppearanceContrast.Type;
const DEFAULT_APPEARANCE_CONTRAST: AppearanceContrast = 100;
export const MIN_PANEL_ANIMATION_DURATION_MS = 0;
export const MAX_PANEL_ANIMATION_DURATION_MS = 400;
export const PanelAnimationDurationMs = /* @__PURE__ */ (() =>
  Schema.Int.check(
    Schema.isBetween({
      minimum: MIN_PANEL_ANIMATION_DURATION_MS,
      maximum: MAX_PANEL_ANIMATION_DURATION_MS,
    }),
  ))();
export type PanelAnimationDurationMs = typeof PanelAnimationDurationMs.Type;
const DEFAULT_PANEL_ANIMATION_DURATION_MS: PanelAnimationDurationMs = 0;

export const MIN_INTERFACE_FONT_SIZE = 12;
export const MAX_INTERFACE_FONT_SIZE = 20;
export const InterfaceFontSize = /* @__PURE__ */ (() =>
  Schema.Int.check(
    Schema.isBetween({ minimum: MIN_INTERFACE_FONT_SIZE, maximum: MAX_INTERFACE_FONT_SIZE }),
  ))();
export type InterfaceFontSize = typeof InterfaceFontSize.Type;
export const DEFAULT_INTERFACE_FONT_SIZE: InterfaceFontSize = 16;

export const MIN_PROMPT_FONT_SIZE = 12;
export const MAX_PROMPT_FONT_SIZE = 20;
export const PromptFontSize = /* @__PURE__ */ (() =>
  Schema.Int.check(
    Schema.isBetween({ minimum: MIN_PROMPT_FONT_SIZE, maximum: MAX_PROMPT_FONT_SIZE }),
  ))();
export type PromptFontSize = typeof PromptFontSize.Type;
export const DEFAULT_PROMPT_FONT_SIZE: PromptFontSize = 14;

export const MIN_CODE_FONT_SIZE = 10;
export const MAX_CODE_FONT_SIZE = 18;
export const CodeFontSize = /* @__PURE__ */ (() =>
  Schema.Int.check(
    Schema.isBetween({ minimum: MIN_CODE_FONT_SIZE, maximum: MAX_CODE_FONT_SIZE }),
  ))();
export type CodeFontSize = typeof CodeFontSize.Type;
export const DEFAULT_CODE_FONT_SIZE: CodeFontSize = 13;

export const MIN_TERMINAL_FONT_SIZE = 8;
export const MAX_TERMINAL_FONT_SIZE = 20;
export const TerminalFontSize = /* @__PURE__ */ (() =>
  Schema.Int.check(
    Schema.isBetween({ minimum: MIN_TERMINAL_FONT_SIZE, maximum: MAX_TERMINAL_FONT_SIZE }),
  ))();
export type TerminalFontSize = typeof TerminalFontSize.Type;
const DEFAULT_TERMINAL_FONT_SIZE: TerminalFontSize = 12;

// "artwork" follows the running channel and shows nothing on Latest. The fixed artwork
// modes let any channel opt into a specific channel's art.
export const EnvironmentIdentificationMode = /* @__PURE__ */ Schema.Literals([
  "artwork",
  "nightly-artwork",
  "dev-artwork",
  "pill",
  "none",
]);
export type EnvironmentIdentificationMode = typeof EnvironmentIdentificationMode.Type;
export const DEFAULT_ENVIRONMENT_IDENTIFICATION_MODE: EnvironmentIdentificationMode = "artwork";

export const SnapShotKeyChord = /* @__PURE__ */ (() =>
  KeybindingShortcut.check(
    Schema.makeFilter(
      (shortcut) =>
        shortcut.metaKey ||
        shortcut.ctrlKey ||
        shortcut.shiftKey ||
        shortcut.altKey ||
        shortcut.modKey ||
        "Snapshot shortcut requires a modifier.",
    ),
  ))();
export type SnapShotKeyChord = typeof SnapShotKeyChord.Type;
export const SNAP_SHOT_MODIFIERS = ["shift", "meta", "control", "alt"] as const;
export const SnapShotModifier = /* @__PURE__ */ Schema.Literals(SNAP_SHOT_MODIFIERS);
export type SnapShotModifier = typeof SnapShotModifier.Type;
export const SnapShotShortcut = /* @__PURE__ */ (() =>
  Schema.Union([
    Schema.Struct({ kind: Schema.Literal("both-shift-keys") }),
    Schema.Struct({ kind: Schema.Literal("modifier-pair"), modifier: SnapShotModifier }),
    SnapShotKeyChord,
  ]))();
export type SnapShotShortcut = typeof SnapShotShortcut.Type;
export const SnapShotSound = /* @__PURE__ */ Schema.Literals(["soft-pop", "camera-shutter"]);
export type SnapShotSound = typeof SnapShotSound.Type;
const DEFAULT_SNAP_SHOT_SOUND: SnapShotSound = "soft-pop";

export type SnapShotModifierPairShortcut = Extract<SnapShotShortcut, { readonly kind: string }>;
const DEFAULT_SNAP_SHOT_SHORTCUT: SnapShotShortcut = {
  kind: "both-shift-keys",
};

export const NotificationMode = /* @__PURE__ */ Schema.Literals([
  "off",
  "notifications",
  "sound",
  "notifications-and-sound",
]);
export type NotificationMode = typeof NotificationMode.Type;

export const QuitConfirmationMode = /* @__PURE__ */ Schema.Literals([
  "direct",
  "hold",
  "double-click",
]);
export type QuitConfirmationMode = typeof QuitConfirmationMode.Type;
const DEFAULT_QUIT_CONFIRMATION_MODE: QuitConfirmationMode = "hold";

const LegacyConfirmQuit = /* @__PURE__ */ (() =>
  Schema.Boolean.pipe(
    Schema.decodeTo(
      QuitConfirmationMode,
      SchemaTransformation.transform({
        decode: (confirmQuit): QuitConfirmationMode => (confirmQuit ? "hold" : "direct"),
        encode: (mode) => mode === "hold",
      }),
    ),
  ))();

const QuitConfirmationModeSetting = /* @__PURE__ */ Schema.Union([
  QuitConfirmationMode,
  LegacyConfirmQuit,
]);

export const FontFamilyPreference = /* @__PURE__ */ (() =>
  Schema.String.check(Schema.isMaxLength(200)))();
export type FontFamilyPreference = typeof FontFamilyPreference.Type;

/** Clients apply each environment theme set once; later local choices persist until the next set. Empty clears it. */
export const DefaultThemePreference = /* @__PURE__ */ (() =>
  Schema.String.check(Schema.isMaxLength(64)))();
// Excluded from RPC patches so t3 theme set can validate syntax and resolvability.
export type DefaultThemePreference = typeof DefaultThemePreference.Type;

/** A mode clients apply once per set, like the default theme. Empty sets none. */
export const DefaultAppearancePreference = /* @__PURE__ */ Schema.Literals([
  "",
  "light",
  "dark",
  "system",
]);
export type DefaultAppearancePreference = typeof DefaultAppearancePreference.Type;

export const DEFAULT_BROWSER_VIEWPORT: PreviewViewportSetting = FILL_PREVIEW_VIEWPORT;
export const DEFAULT_BROWSER_AUTO_SHOW_FLOATING_PREVIEW = true;
export const BrowserLinkTarget = /* @__PURE__ */ Schema.Literals(["system", "app"]);
export type BrowserLinkTarget = typeof BrowserLinkTarget.Type;
export const DEFAULT_BROWSER_LINK_TARGET: BrowserLinkTarget = "system";
/**
 * Where a plain click opens a subagent, a side chat or a linked environment's thread: beside the
 * thread you are in, or in its place. A modified click opens it in the other one.
 */
export const SideThreadOpenTarget = /* @__PURE__ */ Schema.Literals(["panel", "main"]);
export type SideThreadOpenTarget = typeof SideThreadOpenTarget.Type;
const DEFAULT_SIDE_THREAD_OPEN_TARGET: SideThreadOpenTarget = "panel";
/** Where a click on a file link in the chat opens the file. */
const FileLinkOpenTarget = /* @__PURE__ */ Schema.Literals(["dialog", "panel"]);
/**
 * What the address bar searches with when the input is not an address.
 * "custom" uses `browserCustomSearchUrl`, a template with `%s` for the query.
 */
export const BrowserSearchEngine = /* @__PURE__ */ Schema.Literals([
  "duckduckgo",
  "google",
  "bing",
  "brave",
  "kagi",
  "ecosia",
  "custom",
]);
export type BrowserSearchEngine = typeof BrowserSearchEngine.Type;
export const DEFAULT_BROWSER_SEARCH_ENGINE: BrowserSearchEngine = "duckduckgo";
export const BROWSER_CUSTOM_SEARCH_URL_MAX_LENGTH = 2048;
export const BrowserCustomSearchUrl = /* @__PURE__ */ (() =>
  Schema.String.check(Schema.isMaxLength(BROWSER_CUSTOM_SEARCH_URL_MAX_LENGTH)))();

export const LoadBalancingWeights = /* @__PURE__ */ (() =>
  Schema.Record(
    TrimmedNonEmptyString,
    Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 100 })),
  ))();

export const DiffColorScheme = /* @__PURE__ */ Schema.Literals(["red-green", "blue-orange"]);

export const ChatWidth = /* @__PURE__ */ Schema.Literals(["comfortable", "wide", "full"]);
export type ChatWidth = typeof ChatWidth.Type;

/** How wide inline HTML previews grow: "chat" keeps them in the chat column. */
export const HtmlPreviewWidth = /* @__PURE__ */ Schema.Literals(["chat", "wide", "full"]);
export type HtmlPreviewWidth = typeof HtmlPreviewWidth.Type;

/** How the composer shows reasoning effort: the level's name, or rising bars. */
export const EffortDisplay = /* @__PURE__ */ Schema.Literals(["label", "bars"]);
export type EffortDisplay = typeof EffortDisplay.Type;

export const ToolCallVisibility = /* @__PURE__ */ Schema.Literals([
  "showAll",
  "hideSuccessful",
  "hideAll",
  "zen",
]);
export type ToolCallVisibility = typeof ToolCallVisibility.Type;

/** What the open thread reads to a screen reader: turn status, the agent's in-between messages too, or every step. */
export const ScreenReaderAnnouncements = /* @__PURE__ */ Schema.Literals([
  "status",
  "messages",
  "everything",
]);
export type ScreenReaderAnnouncements = typeof ScreenReaderAnnouncements.Type;

export const ModelFavorite = /* @__PURE__ */ Schema.Struct({
  provider: ProviderInstanceId,
  model: TrimmedNonEmptyString,
});
export const ModelFavorites = /* @__PURE__ */ Schema.Array(ModelFavorite);
export const ProviderModelPreferences = /* @__PURE__ */ (() =>
  Schema.Record(
    ProviderInstanceId,
    Schema.Struct({
      hiddenModels: Schema.Array(Schema.String).pipe(
        Schema.withDecodingDefault(Effect.succeed([])),
      ),
      modelOrder: Schema.Array(Schema.String).pipe(Schema.withDecodingDefault(Effect.succeed([]))),
    }),
  ))();
export type ModelPreferences = {
  readonly favorites: typeof ModelFavorites.Type;
  readonly providerModelPreferences: typeof ProviderModelPreferences.Type;
};

export const VoiceShortcutMode = /* @__PURE__ */ Schema.Literals(["auto", "hold", "toggle"]);
export type VoiceShortcutMode = typeof VoiceShortcutMode.Type;

export const VoiceMicrophoneEntry = /* @__PURE__ */ (() =>
  Schema.Union([
    Schema.Struct({ kind: Schema.Literal("default") }),
    Schema.Struct({
      kind: Schema.Literal("device"),
      deviceId: Schema.String,
      label: Schema.String,
    }),
  ]))();
export type VoiceMicrophoneEntry = typeof VoiceMicrophoneEntry.Type;

export const TelemetryTier = /* @__PURE__ */ Schema.Literals(["off", "minimal", "full"]);
export type TelemetryTier = typeof TelemetryTier.Type;
export const isTelemetryTier = /* @__PURE__ */ Schema.is(TelemetryTier);
export const DEFAULT_TELEMETRY_TIER: TelemetryTier = "minimal";

const TELEMETRY_TIER_RANK = { off: 0, minimal: 1, full: 2 } as const satisfies Record<
  TelemetryTier,
  number
>;
/** The tier that collects less. */
export const lowerTelemetryTier = (a: TelemetryTier, b: TelemetryTier): TelemetryTier =>
  TELEMETRY_TIER_RANK[a] <= TELEMETRY_TIER_RANK[b] ? a : b;
export const isTelemetryTierBelow = (a: TelemetryTier, b: TelemetryTier): boolean =>
  TELEMETRY_TIER_RANK[a] < TELEMETRY_TIER_RANK[b];

/**
 * A saved tier. Only a missing key reads the default. A value this build cannot read may be a
 * newer or hand-edited opt-out, so it decodes as `off`.
 */
const SavedTelemetryTier = /* @__PURE__ */ (() =>
  Schema.Unknown.pipe(
    Schema.decodeTo(
      TelemetryTier,
      SchemaTransformation.transform({
        decode: (value): TelemetryTier => (isTelemetryTier(value) ? value : "off"),
        encode: (tier) => tier,
      }),
    ),
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_TELEMETRY_TIER)),
  ))();

export const ClientSettingsSchema = /* @__PURE__ */ (() =>
  Schema.Struct({
    notificationMode: NotificationMode.pipe(
      Schema.withDecodingDefault(Effect.succeed("off" as const)),
    ),
    hostRequestNotificationsEnabled: Schema.Boolean.pipe(
      Schema.withDecodingDefault(Effect.succeed(true)),
    ),
    inAppNotificationsEnabled: Schema.Boolean.pipe(
      Schema.withDecodingDefault(Effect.succeed(false)),
    ),
    notificationsOnlyWhenNeeded: Schema.Boolean.pipe(
      Schema.withDecodingDefault(Effect.succeed(false)),
    ),
    diffColorScheme: DiffColorScheme.pipe(
      Schema.withDecodingDefault(Effect.succeed("red-green" as const)),
    ),
    chatWidth: ChatWidth.pipe(Schema.withDecodingDefault(Effect.succeed("comfortable" as const))),
    htmlPreviewWidth: HtmlPreviewWidth.pipe(
      Schema.withDecodingDefault(Effect.succeed("chat" as const)),
    ),
    usageLimitsShowUsed: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
    effortDisplay: EffortDisplay.pipe(Schema.withDecodingDefault(Effect.succeed("label" as const))),
    loadBalancingEnabled: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
    loadBalancingWeights: LoadBalancingWeights.pipe(Schema.withDecodingDefault(Effect.succeed({}))),
    appearanceContrast: AppearanceContrast.pipe(
      Schema.withDecodingDefault(Effect.succeed(DEFAULT_APPEARANCE_CONTRAST)),
    ),
    // Zero avoids per-frame layout work from width/height transitions.
    panelAnimationDurationMs: PanelAnimationDurationMs.pipe(
      Schema.withDecodingDefault(Effect.succeed(DEFAULT_PANEL_ANIMATION_DURATION_MS)),
    ),
    browserDefaultViewport: PreviewViewportSetting.pipe(
      Schema.withDecodingDefault(Effect.succeed(DEFAULT_BROWSER_VIEWPORT)),
    ),
    browserDefaultZoomFactor: PreviewZoomFactor.pipe(
      Schema.withDecodingDefault(Effect.succeed(DEFAULT_PREVIEW_ZOOM_FACTOR)),
    ),
    browserDefaultAppearance: PreviewAppearancePreference.pipe(
      Schema.withDecodingDefault(Effect.succeed(DEFAULT_PREVIEW_APPEARANCE)),
    ),
    browserRecordingFrameRate: BrowserRecordingFrameRate.pipe(
      Schema.withDecodingDefault(Effect.succeed(DEFAULT_BROWSER_RECORDING_FRAME_RATE)),
    ),
    browserRecordingShowKeyPresses: Schema.Boolean.pipe(
      Schema.withDecodingDefault(Effect.succeed(false)),
    ),
    browserRecordingShowMousePresses: Schema.Boolean.pipe(
      Schema.withDecodingDefault(Effect.succeed(false)),
    ),

    browserLinkTarget: BrowserLinkTarget.pipe(
      Schema.withDecodingDefault(Effect.succeed(DEFAULT_BROWSER_LINK_TARGET)),
    ),

    browserSearchEngine: BrowserSearchEngine.pipe(
      Schema.withDecodingDefault(Effect.succeed(DEFAULT_BROWSER_SEARCH_ENGINE)),
    ),

    // Kept when the engine is switched away from "custom" so switching back restores it.
    browserCustomSearchUrl: BrowserCustomSearchUrl.pipe(
      Schema.withDecodingDefault(Effect.succeed("")),
    ),

    browserAutoShowFloatingPreview: Schema.Boolean.pipe(
      Schema.withDecodingDefault(Effect.succeed(DEFAULT_BROWSER_AUTO_SHOW_FLOATING_PREVIEW)),
    ),

    browserProfiles: Schema.Array(BrowserProfile).pipe(
      Schema.withDecodingDefault(Effect.succeed([])),
    ),

    browserDefaultProfileId: BrowserProfileId.pipe(
      Schema.withDecodingDefault(Effect.succeed(DEFAULT_BROWSER_PROFILE_ID)),
    ),

    confirmQuit: QuitConfirmationModeSetting.pipe(
      Schema.withDecodingDefault(Effect.succeed(DEFAULT_QUIT_CONFIRMATION_MODE)),
    ),
    confirmThreadArchive: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
    confirmTerminalClose: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
    confirmThreadDelete: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(true))),
    confirmThreadUnpin: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
    diffFilesCollapsed: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(true))),
    diffIgnoreWhitespace: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(true))),
    diffLayout: DiffLayout.pipe(Schema.withDecodingDefault(Effect.succeed(DEFAULT_DIFF_LAYOUT))),
    environmentIdentificationMode: EnvironmentIdentificationMode.pipe(
      Schema.withDecodingDefault(Effect.succeed(DEFAULT_ENVIRONMENT_IDENTIFICATION_MODE)),
    ),
    glassOpacity: GlassOpacity.pipe(
      Schema.withDecodingDefault(Effect.succeed(DEFAULT_GLASS_OPACITY)),
    ),
    fontSizeInterface: InterfaceFontSize.pipe(
      Schema.withDecodingDefault(Effect.succeed(DEFAULT_INTERFACE_FONT_SIZE)),
    ),
    fontSizePrompt: PromptFontSize.pipe(
      Schema.withDecodingDefault(Effect.succeed(DEFAULT_PROMPT_FONT_SIZE)),
    ),
    fontSizeCode: CodeFontSize.pipe(
      Schema.withDecodingDefault(Effect.succeed(DEFAULT_CODE_FONT_SIZE)),
    ),
    fontSizeTerminal: TerminalFontSize.pipe(
      Schema.withDecodingDefault(Effect.succeed(DEFAULT_TERMINAL_FONT_SIZE)),
    ),
    fontFamilyCode: FontFamilyPreference.pipe(Schema.withDecodingDefault(Effect.succeed(""))),
    fontFamilyComposer: FontFamilyPreference.pipe(Schema.withDecodingDefault(Effect.succeed(""))),
    fontFamilySans: FontFamilyPreference.pipe(Schema.withDecodingDefault(Effect.succeed(""))),
    fontFamilyTerminal: FontFamilyPreference.pipe(Schema.withDecodingDefault(Effect.succeed(""))),

    fontSmoothing: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(true))),
    // Older installs also decode to null; onboarding must additionally require an empty workspace.
    onboardingCompletedAt: Schema.NullOr(Schema.String).pipe(
      Schema.withDecodingDefault(Effect.succeed(null)),
    ),
    // Mirrors ServerSettings.githubStarPromptDismissed; synced directly rather than via UnifiedSettings.
    githubStarPromptDismissed: Schema.Boolean.pipe(
      Schema.withDecodingDefault(Effect.succeed(false)),
    ),
    labsWarningAccepted: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
    persistComposerContextStrip: Schema.Boolean.pipe(
      Schema.withDecodingDefault(Effect.succeed(false)),
    ),
    sharedPanelWidth: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),

    favorites: ModelFavorites.pipe(Schema.withDecodingDefault(Effect.succeed([]))),
    providerModelPreferences: ProviderModelPreferences.pipe(
      Schema.withDecodingDefault(Effect.succeed({})),
    ),
    pullRequestMergeMethodOverrides: Schema.Record(
      TrimmedNonEmptyString,
      PullRequestMergeMethod,
    ).pipe(Schema.withDecodingDefault(Effect.succeed({}))),

    pullRequestLinksOpenInApp: Schema.Boolean.pipe(
      Schema.withDecodingDefault(Effect.succeed(true)),
    ),

    composerRichTextEnabled: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(true))),
    sendShortcut: Schema.Literals(["enter", "mod-enter-multiline", "mod-enter"]).pipe(
      Schema.withDecodingDefault(Effect.succeed("enter")),
    ),
    followUpBehavior: Schema.Literals(["queue", "steer"]).pipe(
      Schema.withDecodingDefault(Effect.succeed("steer")),
    ),
    sideThreadOpenTarget: SideThreadOpenTarget.pipe(
      Schema.withDecodingDefault(Effect.succeed(DEFAULT_SIDE_THREAD_OPEN_TARGET)),
    ),
    fileLinkOpenTarget: FileLinkOpenTarget.pipe(
      Schema.withDecodingDefault(Effect.succeed("dialog" as const)),
    ),
    proactivePanelsEnabled: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
    showSkillsInSlashMenu: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(true))),
    boringSidebarEnabled: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
    boringSidebarMultilineRows: Schema.Boolean.pipe(
      Schema.withDecodingDefault(Effect.succeed(false)),
    ),
    threadPopoutWindowsEnabled: Schema.Boolean.pipe(
      Schema.withDecodingDefault(Effect.succeed(false)),
    ),
    toolCallVisibility: ToolCallVisibility.pipe(
      Schema.withDecodingDefault(Effect.succeed("showAll" as const)),
    ),
    openThreadsAtLastUserMessage: Schema.Boolean.pipe(
      Schema.withDecodingDefault(Effect.succeed(false)),
    ),
    screenReaderAnnouncements: ScreenReaderAnnouncements.pipe(
      Schema.withDecodingDefault(Effect.succeed("status" as const)),
    ),
    screenReaderWindowTitle: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
    // Retired Labs toggle. Still read as the default for the Usage item in threadDetailsItems.
    threadDetailsUsageEnabled: Schema.Boolean.pipe(
      Schema.withDecodingDefault(Effect.succeed(false)),
    ),
    // Sparse show/hide overrides for thread details card items. Missing ids use the client's
    // default, so new items appear for everyone and unknown ids survive a downgrade.
    threadDetailsItems: Schema.Record(Schema.String, Schema.Boolean).pipe(
      Schema.withDecodingDefault(Effect.succeed({})),
    ),
    // Thread details card section ids, top first. Sections missing here take their default place,
    // so new sections appear and unknown ids survive a downgrade. Empty means the default order.
    threadDetailsOrder: Schema.Array(Schema.String).pipe(
      Schema.withDecodingDefault(Effect.succeed([])),
    ),
    // Sidebar thread row item ids per line ("top", "title", "bottom", "hidden"). Ids missing from
    // every line use the client's default line, so new items appear and unknown ids survive a downgrade.
    sidebarRowLayout: Schema.Record(Schema.String, Schema.Array(Schema.String)).pipe(
      Schema.withDecodingDefault(Effect.succeed({})),
    ),
    // When `sidebarRowLayout` last changed here or by an agent; only newer agent sets apply.
    sidebarRowLayoutSetAt: Schema.String.pipe(Schema.withDecodingDefault(Effect.succeed(""))),
    sidebarWorkingShelfEnabled: Schema.Boolean.pipe(
      Schema.withDecodingDefault(Effect.succeed(true)),
    ),
    sidebarThreadGroupTint: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
    sidebarProjectGroupingMode: SidebarProjectGroupingMode.pipe(
      Schema.withDecodingDefault(Effect.succeed(DEFAULT_SIDEBAR_PROJECT_GROUPING_MODE)),
    ),
    sidebarProjectGroupingOverrides: Schema.Record(
      TrimmedNonEmptyString,
      SidebarProjectGroupingMode,
    ).pipe(Schema.withDecodingDefault(Effect.succeed({}))),
    sidebarProjectSortOrder: SidebarProjectSortOrder.pipe(
      Schema.withDecodingDefault(Effect.succeed(DEFAULT_SIDEBAR_PROJECT_SORT_ORDER)),
    ),
    sidebarThreadSortOrder: SidebarThreadSortOrder.pipe(
      Schema.withDecodingDefault(Effect.succeed(DEFAULT_SIDEBAR_THREAD_SORT_ORDER)),
    ),
    timestampFormat: TimestampFormat.pipe(
      Schema.withDecodingDefault(Effect.succeed(DEFAULT_TIMESTAMP_FORMAT)),
    ),
    // Superseded by voiceMicrophones; read only to seed an empty order.
    voiceMicrophone: Schema.String.pipe(Schema.withDecodingDefault(Effect.succeed(""))),
    // Device-local microphone order. Recording uses the first connected entry.
    voiceMicrophones: Schema.Array(VoiceMicrophoneEntry).pipe(
      Schema.withDecodingDefault(Effect.succeed([])),
    ),
    voiceShortcutMode: VoiceShortcutMode.pipe(Schema.withDecodingDefault(Effect.succeed("auto"))),
    readAloud: ReadAloudPreference,
    speechLanguage: SpeechLanguage.pipe(Schema.withDecodingDefault(Effect.succeed("auto"))),
    speechTranslateToEnglish: Schema.Boolean.pipe(
      Schema.withDecodingDefault(Effect.succeed(false)),
    ),
    speechCustomWords: SpeechCustomWords.pipe(Schema.withDecodingDefault(Effect.succeed([]))),
    speechSilenceFiltering: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(true))),
    speechStreaming: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(true))),
    speechRemoveFillerWords: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(true))),
    speechPostProcessingPrompt: SpeechPostProcessingPromptSettings.pipe(
      Schema.withDecodingDefault(
        Effect.succeed({ mode: "default" as const, customInstructions: "" }),
      ),
    ),
    speechCorrectionWord: SpeechCorrectionCue.pipe(Schema.withDecodingDefault(Effect.succeed(""))),
    // A locale code or "system". Open string so new locales and downgrades need no migration.
    language: Schema.String.pipe(Schema.withDecodingDefault(Effect.succeed("en"))),
    snapShotEnabled: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
    snapShotIncludeAccessibility: Schema.Boolean.pipe(
      Schema.withDecodingDefault(Effect.succeed(true)),
    ),
    snapShotShortcut: SnapShotShortcut.pipe(
      Schema.withDecodingDefault(Effect.succeed(DEFAULT_SNAP_SHOT_SHORTCUT)),
    ),
    snapShotPlaySound: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(true))),
    snapShotSound: SnapShotSound.pipe(
      Schema.withDecodingDefault(Effect.succeed(DEFAULT_SNAP_SHOT_SOUND)),
    ),
    snapShotFlash: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(true))),
    snapShotAnimations: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(true))),
    wordWrap: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(true))),
    broadcastMode: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
    // Opt-in TeX typesetting in rendered Markdown. Off keeps math parsing and
    // KaTeX out of the render path entirely.
    mathRenderingEnabled: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
    /** This device's telemetry choice. Unreadable values decode as `off`, never as the default. */
    telemetryTier: SavedTelemetryTier,
    /** When the user made the choice, so a newer choice on a host is not lowered by an older one. */
    telemetryTierUpdatedAt: Schema.optionalKey(IsoDateTime),
  }))();
export type ClientSettings = typeof ClientSettingsSchema.Type;

/** Labs toggles saved on the client. Full telemetry reports the names of those that are on. */
export const CLIENT_LABS_SETTING_KEYS = [
  "boringSidebarEnabled",
  "boringSidebarMultilineRows",
  "sidebarThreadGroupTint",
  "threadPopoutWindowsEnabled",
] as const satisfies ReadonlyArray<keyof ClientSettings>;
export type ClientSettingsPatch = Partial<ClientSettings>;

export const DEFAULT_CLIENT_SETTINGS: ClientSettings = /* @__PURE__ */ (() =>
  Schema.decodeSync(ClientSettingsSchema)({}))();

const UsageModelTokenPrice = /* @__PURE__ */ (() =>
  Schema.Number.check(Schema.isFinite(), Schema.isGreaterThanOrEqualTo(0)))();

/** Omitted cache rates use the input rate. */
export const UsageModelPriceOverride = /* @__PURE__ */ (() =>
  Schema.Struct({
    inputCostPerMillionTokens: UsageModelTokenPrice,
    outputCostPerMillionTokens: UsageModelTokenPrice,
    cacheReadCostPerMillionTokens: Schema.optionalKey(UsageModelTokenPrice),
    cacheWriteCostPerMillionTokens: Schema.optionalKey(UsageModelTokenPrice),
  }))();
export type UsageModelPriceOverride = typeof UsageModelPriceOverride.Type;

export const makeBinaryPathSetting = (fallback: string) =>
  TrimmedString.pipe(
    Schema.decodeTo(
      Schema.String,
      SchemaTransformation.transformEffect({
        decode: (value) => Effect.succeed(value || fallback),
        encode: (value) => Effect.succeed(value),
      }),
    ),
    Schema.withDecodingDefault(Effect.succeed(fallback)),
  );

export type ProviderSettingsFormControl = "text" | "password" | "textarea" | "switch" | "select";

export interface ProviderSettingsFormOption {
  readonly value: string;
  readonly label: string;
}

export interface ProviderSettingsFormAnnotation {
  readonly control?: ProviderSettingsFormControl | undefined;
  readonly placeholder?: string | undefined;
  readonly hidden?: boolean | undefined;
  readonly clearWhenEmpty?: "omit" | "persist" | undefined;
  readonly descriptionLink?: { readonly label: string; readonly href: string } | undefined;

  readonly options?: ReadonlyArray<ProviderSettingsFormOption> | undefined;
  /** Shows the field only while the named select field holds one of these values. */
  readonly visibleWhen?:
    | { readonly field: string; readonly values: ReadonlyArray<string> }
    | undefined;
}

export interface ProviderSettingsFormSchemaAnnotation {
  readonly order?: readonly string[] | undefined;
}

export function secretSetting<S extends Schema.Top>(schema: S): S["Rebuild"] {
  return schema.annotateKey({ settingsSecret: true });
}

export type ProviderSettingsOrder<Fields extends Schema.Struct.Fields> = readonly Extract<
  keyof Fields,
  string
>[];

export function makeProviderSettingsSchema<const Fields extends Schema.Struct.Fields>(
  fields: Fields,
  options?: {
    readonly order?: ProviderSettingsOrder<Fields> | undefined;
  },
): Schema.Struct<Fields> {
  return Schema.Struct(fields).pipe(
    Schema.annotate({
      providerSettingsFormSchema:
        options?.order === undefined ? undefined : { order: options.order },
    }),
  );
}

const CLAUDE_AUTO_COMPACT_WINDOW_PATTERN = /^(?:|[1-9]\d{5}|1000000)$/;

export const IDLE_COMPACTION_MODES = [
  { value: "onReturn", label: "When you return" },
  { value: "beforeCacheExpires", label: "Before the cache expires (beta)" },
  { value: "off", label: "Never" },
] as const;
export const IdleCompactionMode = /* @__PURE__ */ (() =>
  Schema.Literals(IDLE_COMPACTION_MODES.map((mode) => mode.value)))();
export type IdleCompactionMode = typeof IdleCompactionMode.Type;

// Shipped clients reject the whole server config unless `compactIdleThreads` is boolean.
// Keep the mode in `idleCompaction`, but accept strings from older servers.
export const LegacyCompactIdleThreads = /* @__PURE__ */ Schema.Union([
  Schema.Boolean,
  IdleCompactionMode,
]);

const INSTANCE_IDLE_COMPACTION_MODES = /* @__PURE__ */ (() =>
  [{ value: "default", label: "Use default" }, ...IDLE_COMPACTION_MODES] as const)();
const InstanceIdleCompaction = /* @__PURE__ */ (() =>
  Schema.Literals(INSTANCE_IDLE_COMPACTION_MODES.map((mode) => mode.value)))();

export const ClaudeSettings = /* @__PURE__ */ (() =>
  makeProviderSettingsSchema(
    {
      enabled: Schema.Boolean.pipe(
        Schema.withDecodingDefault(Effect.succeed(true)),
        Schema.annotateKey({ providerSettingsForm: { hidden: true } }),
      ),
      binaryPath: makeBinaryPathSetting("claude").pipe(
        Schema.annotateKey({
          title: "Binary path",
          description: "Path to the Claude binary used by this instance.",
          providerSettingsForm: { placeholder: "claude", clearWhenEmpty: "omit" },
        }),
      ),
      homePath: TrimmedString.pipe(
        Schema.withDecodingDefault(Effect.succeed("")),
        Schema.annotateKey({
          title: "CLAUDE_CONFIG_DIR path",
          description:
            "Custom Claude home and config directory. Keeps .claude.json and .claude separate.",
          providerSettingsForm: { placeholder: "~/.claude", clearWhenEmpty: "omit" },
        }),
      ),
      customModels: Schema.Array(CustomModelSetting).pipe(
        Schema.withDecodingDefault(Effect.succeed([])),
        Schema.annotateKey({ providerSettingsForm: { hidden: true } }),
      ),
      launchArgs: Schema.String.pipe(
        Schema.withDecodingDefault(Effect.succeed("")),
        Schema.annotateKey({
          title: "Launch arguments",
          description: "Additional CLI arguments passed on session start.",
          providerSettingsForm: {
            placeholder: "e.g. --chrome",
            clearWhenEmpty: "omit",
          },
        }),
      ),
      autoCompactWindow: TrimmedString.check(
        Schema.isPattern(CLAUDE_AUTO_COMPACT_WINDOW_PATTERN),
      ).pipe(
        Schema.withDecodingDefault(Effect.succeed("")),
        Schema.annotateKey({
          title: "Auto-compact after",
          description:
            "Compact after 100,000 to 1,000,000 tokens. Leave empty to use Claude's default.",
          providerSettingsForm: {
            placeholder: "e.g. 300000",
            clearWhenEmpty: "omit",
          },
        }),
      ),
      idleCompaction: InstanceIdleCompaction.pipe(
        Schema.withDecodingDefault(Effect.succeed("default" as const)),
        Schema.annotateKey({
          title: "Compact idle threads",
          description:
            "When to compact an idle thread over 200,000 tokens: after you return, just before its prompt cache expires, or never. Overrides the default in Providers > Advanced.",
          providerSettingsForm: {
            control: "select",
            options: INSTANCE_IDLE_COMPACTION_MODES,
            clearWhenEmpty: "omit",
          },
        }),
      ),
    },
    {
      order: ["binaryPath", "homePath", "autoCompactWindow", "idleCompaction", "launchArgs"],
    },
  ))();
export type ClaudeSettings = typeof ClaudeSettings.Type;

export const UsageLimitSourceConfig = /* @__PURE__ */ (() =>
  Schema.Struct({
    kind: Schema.Literals(["cliproxy", "http"]),
    label: Schema.optional(TrimmedNonEmptyString),
    url: TrimmedNonEmptyString,
    managementKey: SettingsSecretValue.pipe(
      Schema.withDecodingDefault(Effect.succeed("")),
      secretSetting,
    ),
    enabled: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(true))),
  }))();
export type UsageLimitSourceConfig = typeof UsageLimitSourceConfig.Type;

export const TextGeneratorKind = /* @__PURE__ */ Schema.Literals(["openaiCompatible", "anthropic"]);
export type TextGeneratorKind = typeof TextGeneratorKind.Type;

const TextGeneratorBaseUrl = /* @__PURE__ */ (() =>
  TrimmedNonEmptyString.check(
    Schema.isMaxLength(2048),
    Schema.makeFilter((value) => {
      try {
        const url = new URL(value);
        return (
          (url.protocol === "http:" || url.protocol === "https:") &&
          !url.username &&
          !url.password &&
          !url.search &&
          !url.hash
        );
      } catch {
        return false;
      }
    }),
  ))();

/** A model API that only generates text. Its key shares the id namespace with provider instances. */
export const TextGeneratorConfig = /* @__PURE__ */ (() =>
  Schema.Struct({
    kind: TextGeneratorKind,
    label: Schema.optional(TrimmedNonEmptyString),
    baseUrl: TextGeneratorBaseUrl,
    apiKey: SettingsSecretValue.pipe(Schema.withDecodingDefault(Effect.succeed("")), secretSetting),
    enabled: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(true))),
  }))();
export type TextGeneratorConfig = typeof TextGeneratorConfig.Type;

export const SecretProviderKind = /* @__PURE__ */ (() =>
  SecretProviderSlug.pipe(Schema.brand("SecretProviderKind")))();
export type SecretProviderKind = typeof SecretProviderKind.Type;

/** Kinds decode their own config; unknown-kind envelopes round-trip verbatim across versions. */
export const SecretProviderConfig = /* @__PURE__ */ (() =>
  Schema.Struct({
    kind: SecretProviderKind,
    label: TrimmedNonEmptyString,
    config: Schema.optionalKey(Schema.Unknown),
  }))();
export type SecretProviderConfig = typeof SecretProviderConfig.Type;

export const SourceControlHostSettings = /* @__PURE__ */ Schema.Record(
  Schema.String,
  Schema.Unknown,
);
export type SourceControlHostSettings = typeof SourceControlHostSettings.Type;

export const ObservabilitySettings = /* @__PURE__ */ (() =>
  Schema.Struct({
    otlpTracesUrl: TrimmedString.pipe(Schema.withDecodingDefault(Effect.succeed(""))),
    otlpMetricsUrl: TrimmedString.pipe(Schema.withDecodingDefault(Effect.succeed(""))),
    otlpLogsUrl: TrimmedString.pipe(Schema.withDecodingDefault(Effect.succeed(""))),
  }))();
export type ObservabilitySettings = typeof ObservabilitySettings.Type;

export const SourceControlWritingStyleMode = /* @__PURE__ */ Schema.Literals([
  "repo_conventions",
  "conventional_commits",
  "custom",
]);
export type SourceControlWritingStyleMode = typeof SourceControlWritingStyleMode.Type;

export const SourceControlWritingStyleSettings = /* @__PURE__ */ (() =>
  Schema.Struct({
    mode: SourceControlWritingStyleMode.pipe(
      Schema.withDecodingDefault(Effect.succeed("repo_conventions" as const)),
    ),
    customInstructions: TrimmedString.pipe(Schema.withDecodingDefault(Effect.succeed(""))),
    followChangeRequestTemplates: Schema.Boolean.pipe(
      Schema.withDecodingDefault(Effect.succeed(true)),
    ),
  }))();
export type SourceControlWritingStyleSettings = typeof SourceControlWritingStyleSettings.Type;

const LegacySourceControlWritingStyle = /* @__PURE__ */ (() =>
  TrimmedString.pipe(
    Schema.decodeTo(
      Schema.toType(SourceControlWritingStyleSettings),
      SchemaTransformation.transform({
        decode: (value): SourceControlWritingStyleSettings => ({
          mode: value.length > 0 ? "custom" : "repo_conventions",
          customInstructions: value,
          followChangeRequestTemplates: true,
        }),
        encode: (value) => value.customInstructions,
      }),
    ),
  ))();

// The struct member comes first so encoding uses its defaulted fields: the server strips
// default sub-fields before writing settings.json, and a toType target would reject them.
const SourceControlWritingStyleSetting = /* @__PURE__ */ Schema.Union([
  SourceControlWritingStyleSettings,
  LegacySourceControlWritingStyle,
]);

export const BranchNamingMode = /* @__PURE__ */ Schema.Literals(["static", "semantic", "custom"]);
export type BranchNamingMode = typeof BranchNamingMode.Type;

export interface BranchNamingOptions {
  mode: BranchNamingMode;
  prefix: string;
  instructions: string;
}

export const DEFAULT_AUTOMATIC_GIT_FETCH_INTERVAL = /* @__PURE__ */ Duration.seconds(30);
export const DEFAULT_PROVIDER_HEALTH_REFRESH_INTERVAL = /* @__PURE__ */ Duration.minutes(5);

export const BackgroundActivityProfile = /* @__PURE__ */ Schema.Literals([
  "balanced",
  "performance",
  "battery-saver",
]);
export type BackgroundActivityProfile = typeof BackgroundActivityProfile.Type;
export const DEFAULT_BACKGROUND_ACTIVITY_PROFILE: BackgroundActivityProfile = "balanced";

export const BackgroundActivityProfileSelection = /* @__PURE__ */ Schema.Literals([
  "balanced",
  "performance",
  "battery-saver",
  "custom",
]);
export type BackgroundActivityProfileSelection = typeof BackgroundActivityProfileSelection.Type;

export const BackgroundActivityOverrides = /* @__PURE__ */ (() =>
  Schema.Struct({
    automaticGitFetchInterval: Schema.optionalKey(Schema.DurationFromMillis),
    providerHealthRefreshInterval: Schema.optionalKey(Schema.DurationFromMillis),
    hostPowerMonitorActiveInterval: Schema.optionalKey(Schema.DurationFromMillis),
    hostPowerMonitorIdleInterval: Schema.optionalKey(Schema.DurationFromMillis),
    pauseWhenHostLocked: Schema.optionalKey(Schema.Boolean),
    pauseWhenHostLowPower: Schema.optionalKey(Schema.Boolean),
    pauseWhenClientLowPower: Schema.optionalKey(Schema.Boolean),
    pauseWhenOnBattery: Schema.optionalKey(Schema.Boolean),
  }))();
export type BackgroundActivityOverrides = typeof BackgroundActivityOverrides.Type;

export const BackgroundActivitySettings = /* @__PURE__ */ (() =>
  Schema.Struct({
    schemaVersion: Schema.Literal(1).pipe(Schema.withDecodingDefault(Effect.succeed(1 as const))),
    profile: BackgroundActivityProfileSelection.pipe(
      Schema.withDecodingDefault(Effect.succeed(DEFAULT_BACKGROUND_ACTIVITY_PROFILE)),
    ),
    baseProfile: Schema.optionalKey(BackgroundActivityProfile),
    overrides: BackgroundActivityOverrides.pipe(Schema.withDecodingDefault(Effect.succeed({}))),
  }).pipe(Schema.withDecodingDefault(Effect.succeed({}))))();
export type BackgroundActivitySettings = typeof BackgroundActivitySettings.Type;

export const ResponseStreamingMode = /* @__PURE__ */ Schema.Literals(["turn", "paragraph"]);
export type ResponseStreamingMode = typeof ResponseStreamingMode.Type;

/** `on-request`: agents report only when the user asks. `auto`: they also report on their own. */
export const AgentFeedbackMode = /* @__PURE__ */ Schema.Literals(["off", "on-request", "auto"]);
export type AgentFeedbackMode = typeof AgentFeedbackMode.Type;

export const StorageRetentionDays = /* @__PURE__ */ (() =>
  Schema.NullOr(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 3650 }))))();
export const SettledWorktreeRetentionDays = /* @__PURE__ */ (() =>
  Schema.NullOr(Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 3650 }))))();

export const WorktreeKeepWhen = /* @__PURE__ */ Schema.Literals([
  "any-local-files",
  "uncommitted-changes",
  "tracked-changes",
]);
export type WorktreeKeepWhen = typeof WorktreeKeepWhen.Type;

export const WorktreeCleanupRules = /* @__PURE__ */ (() =>
  Schema.Struct({
    worktreeKeepWhen: WorktreeKeepWhen.pipe(
      Schema.withDecodingDefault(Effect.succeed("uncommitted-changes")),
    ),
    worktreeAfterDays: StorageRetentionDays,
    worktreeSettledAfterDays: SettledWorktreeRetentionDays.pipe(
      Schema.withDecodingDefault(Effect.succeed(null)),
    ),
    worktreeOnMerge: Schema.Boolean,
    worktreeOnDelete: Schema.Boolean,
    worktreeUnchanged: Schema.Boolean,
  }))();
export type WorktreeCleanupRules = typeof WorktreeCleanupRules.Type;

export const WorktreeCleanup = /* @__PURE__ */ (() =>
  Schema.NullOr(
    Schema.Union([
      Schema.Struct({ mode: Schema.Literal("off") }),
      Schema.Struct({ mode: Schema.Literal("custom"), rules: WorktreeCleanupRules }),
    ]),
  ))();
export type WorktreeCleanup = typeof WorktreeCleanup.Type;

export const PROJECT_SCOPED_SERVER_SETTING_KEYS = [
  "worktreeCleanup",
  "defaultModelSelection",
  "defaultRuntimeMode",
  "defaultThreadEnvMode",
  "newWorktreesStartFromOrigin",
  "worktreeSubmodules",
  "defaultAutoPull",
  "defaultProjectScripts",
  "enableAgentBrowserAccess",
  "enableAgentDeviceAccess",
  "textGenerationModelSelection",
  "threadTitleInstructions",
  "sourceControlWriterModelSelection",
  "reviewGuideModelSelection",
  "reviewGuideInstructions",
  "sourceControlWritingStyle",
  "removeAgentCreditsOnMerge",
  "branchNamingMode",
  "branchNamePrefix",
  "branchNameInstructions",
  "pullRequestMergeMethod",
  "sidebarAutoSettleOnMerge",
  "sidebarAutoSettleAfterDays",
  "sidebarAutoSettleKeepPullRequests",
  "continueThreadsAfterServerUpdate",
  "responseStreamingMode",
  "speechProjectCustomWords",
  "mcpServers",
  "disabledSkills",
] as const;
export type ProjectScopedServerSettingKey = (typeof PROJECT_SCOPED_SERVER_SETTING_KEYS)[number];

export const ProjectProviderInstanceOverride = /* @__PURE__ */ (() =>
  Schema.Struct({
    enabled: Schema.optionalKey(Schema.Boolean),
  }))();
export type ProjectProviderInstanceOverride = typeof ProjectProviderInstanceOverride.Type;

/** Absent keys inherit; null is a value for nullable settings.
 * providerInstances overrides fields per instance; other keys replace the whole setting. */
export const ProjectSettingsOverrides = /* @__PURE__ */ (() =>
  Schema.Struct({
    worktreeCleanup: Schema.optionalKey(WorktreeCleanup),
    defaultModelSelection: Schema.optionalKey(Schema.NullOr(ModelSelection)),
    defaultRuntimeMode: Schema.optionalKey(RuntimeMode),
    defaultThreadEnvMode: Schema.optionalKey(ThreadEnvMode),
    newWorktreesStartFromOrigin: Schema.optionalKey(Schema.Boolean),
    worktreeSubmodules: ForwardCompatibleOptional(WorktreeSubmodules),
    defaultAutoPull: Schema.optionalKey(Schema.Boolean),
    defaultProjectScripts: Schema.optionalKey(Schema.Array(ProjectScript)),
    enableAgentBrowserAccess: Schema.optionalKey(Schema.Boolean),
    enableAgentDeviceAccess: Schema.optionalKey(Schema.Boolean),
    textGenerationModelSelection: Schema.optionalKey(ModelSelection),
    threadTitleInstructions: Schema.optionalKey(TrimmedString),
    sourceControlWriterModelSelection: Schema.optionalKey(Schema.NullOr(ModelSelection)),
    reviewGuideModelSelection: Schema.optionalKey(Schema.NullOr(ModelSelection)),
    reviewGuideInstructions: Schema.optionalKey(TrimmedString),
    sourceControlWritingStyle: Schema.optionalKey(SourceControlWritingStyleSetting),
    removeAgentCreditsOnMerge: Schema.optionalKey(Schema.Boolean),
    branchNamingMode: Schema.optionalKey(BranchNamingMode),
    branchNamePrefix: Schema.optionalKey(TrimmedString),
    branchNameInstructions: Schema.optionalKey(TrimmedString),
    pullRequestMergeMethod: Schema.optionalKey(Schema.NullOr(PullRequestMergeMethod)),
    sidebarAutoSettleOnMerge: Schema.optionalKey(Schema.Boolean),
    sidebarAutoSettleAfterDays: Schema.optionalKey(Schema.NullOr(SidebarAutoSettleAfterDays)),
    sidebarAutoSettleKeepPullRequests: Schema.optionalKey(Schema.Boolean),
    continueThreadsAfterServerUpdate: Schema.optionalKey(Schema.Boolean),
    responseStreamingMode: Schema.optionalKey(ResponseStreamingMode),
    speechProjectCustomWords: Schema.optionalKey(SpeechCustomWords),
    providerInstances: Schema.optionalKey(
      Schema.Record(ProviderInstanceId, ProjectProviderInstanceOverride),
    ),
    // Sparse: merged per name over the environment's value, not a replacement.
    mcpServers: ForwardCompatibleOptional(McpServerProjectOverrides),
    disabledSkills: ForwardCompatibleOptional(DisabledSkillsProjectOverride),
  } satisfies Record<ProjectScopedServerSettingKey | "providerInstances", unknown>))();
export type ProjectSettingsOverrides = typeof ProjectSettingsOverrides.Type;

// Whole-entry writers must round-trip unknown keys; keep the type closed to catch misspellings.
export const keepUnknownOverrideKeys = <Entry extends Schema.Struct<Schema.Struct.Fields>>(
  entry: Entry,
): Schema.Codec<
  Entry["Type"],
  Entry["Encoded"],
  Entry["DecodingServices"],
  Entry["EncodingServices"]
> => Schema.StructWithRest(entry, [Schema.Record(Schema.String, Schema.Unknown)]);

/** Free bytes from which a database is worth reclaiming, offline or by faster automatic shrinking. */
export const DATABASE_COMPACTION_RECOMMENDED_BYTES = 1024 ** 3;

export class DatabaseReclaimError
  extends /* @__PURE__ */ (() =>
    Schema.TaggedError<DatabaseReclaimError>()("DatabaseReclaimError", {
      reason: Schema.String,
    }))()
{
  override get message() {
    return this.reason;
  }
}

export function shouldRecommendDatabaseCompaction(status: DatabaseStorageStatus): boolean {
  return status.reclaimableBytes >= DATABASE_COMPACTION_RECOMMENDED_BYTES;
}

/** Whether the server can run the repair itself. Otherwise `compactCommand` runs it on the host. */
export function canReclaimDatabase(status: DatabaseStorageStatus): boolean {
  return (
    (status.incrementalVacuumEnabled ? status.canReclaimIncremental : status.canReclaim) === true
  );
}

export const StorageCleanupSettings = /* @__PURE__ */ (() =>
  Schema.Struct({
    worktreeKeepWhen: WorktreeKeepWhen.pipe(
      Schema.withDecodingDefault(Effect.succeed("uncommitted-changes")),
    ),
    worktreeAfterDays: StorageRetentionDays.pipe(Schema.withDecodingDefault(Effect.succeed(null))),
    worktreeSettledAfterDays: SettledWorktreeRetentionDays.pipe(
      Schema.withDecodingDefault(Effect.succeed(null)),
    ),
    worktreeOnMerge: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
    worktreeOnDelete: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
    worktreeUnchanged: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
    browserArtifactsAfterDays: StorageRetentionDays.pipe(
      Schema.withDecodingDefault(Effect.succeed(null)),
    ),
    logsAfterDays: StorageRetentionDays.pipe(Schema.withDecodingDefault(Effect.succeed(null))),
  }))();
export type StorageCleanupSettings = typeof StorageCleanupSettings.Type;

export const DEFAULT_WORKFLOW_SKIPPED_RUNS_KEPT = 500;
export const MAX_WORKFLOW_SKIPPED_RUNS_KEPT = 10_000;
export const WorkflowSkippedRunsKept = /* @__PURE__ */ (() =>
  Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: MAX_WORKFLOW_SKIPPED_RUNS_KEPT })))();

export const UsageHistoryRetentionDays = /* @__PURE__ */ (() =>
  Schema.Union([Schema.Int.check(Schema.isGreaterThan(0)), Schema.Literal("unlimited")]))();

const CloudSpeechCredential = /* @__PURE__ */ (() =>
  SettingsSecretValue.pipe(Schema.withDecodingDefault(Effect.succeed(""))))();
export const CloudSpeechCredentials = /* @__PURE__ */ Schema.Struct({
  openai: CloudSpeechCredential,
  xai: CloudSpeechCredential,
  openrouter: CloudSpeechCredential,
  elevenlabs: CloudSpeechCredential,
});

export const CodexMcpToolApproval = /* @__PURE__ */ (() =>
  Schema.Struct({
    projectId: ProjectId,
    instanceId: ProviderInstanceId,
    server: Schema.Literals(["t3-code", "t3-code-direct"]),
    tool: TrimmedNonEmptyString,
  }))();
export type CodexMcpToolApproval = typeof CodexMcpToolApproval.Type;

export function codexMcpToolApprovalKey(approval: CodexMcpToolApproval): string {
  return JSON.stringify([approval.projectId, approval.instanceId, approval.server, approval.tool]);
}

export const ServerSettings = /* @__PURE__ */ (() =>
  Schema.Struct({
    // Null means unmigrated; empty is authoritative and must not resurrect cleared preferences.
    favorites: Schema.NullOr(ModelFavorites).pipe(Schema.withDecodingDefault(Effect.succeed(null))),
    providerModelPreferences: Schema.NullOr(ProviderModelPreferences).pipe(
      Schema.withDecodingDefault(Effect.succeed(null)),
    ),
    worktreeCleanup: WorktreeCleanup.pipe(Schema.withDecodingDefault(Effect.succeed(null))),
    storageCleanup: StorageCleanupSettings.pipe(
      Schema.withDecodingDefault(Effect.succeed(Schema.decodeSync(StorageCleanupSettings)({}))),
    ),

    worktreesDirectory: TrimmedString.pipe(Schema.withDecodingDefault(Effect.succeed(""))),
    /** macOS only, Labs beta: clone new worktrees from a cached checkout instead of writing every file. */
    fastWorktreeCheckout: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
    /** Labs: deletes tool calls and reasoning of idle threads, and tool output from before a compaction. */
    deleteOldToolCalls: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
    /** Server-maintained history keeps old worktrees eligible for cleanup and review diffs. */
    previousWorktreesDirectories: Schema.Array(TrimmedString).pipe(
      Schema.withDecodingDefault(Effect.succeed([])),
    ),
    responseStreamingMode: ResponseStreamingMode.pipe(
      Schema.withDecodingDefault(Effect.succeed("paragraph" as const)),
    ),
    agentFeedback: Schema.Struct({
      mode: AgentFeedbackMode.pipe(
        Schema.withDecodingDefaultKey(Effect.succeed("on-request" as const)),
      ),
    }).pipe(Schema.withDecodingDefault(Effect.succeed({}))),
    /** This host's telemetry choice. Set it through `server.setTelemetryTier`, which checks locks. */
    telemetryTier: SavedTelemetryTier,
    telemetryTierUpdatedAt: Schema.optionalKey(IsoDateTime),
    enableProviderUpdateChecks: Schema.Boolean.pipe(
      Schema.withDecodingDefault(Effect.succeed(true)),
    ),
    autoUpdateProviders: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
    continueThreadsAfterServerUpdate: Schema.Boolean.pipe(
      Schema.withDecodingDefault(Effect.succeed(true)),
    ),
    /** Holds an OS sleep inhibitor while any run is active; closing a laptop lid still sleeps it. */
    keepAwakeWhileAgentsWork: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(true))),
    /** New T3 Connect device keys wait for approval from someone already trusted here. */
    requireConnectDeviceApproval: Schema.Boolean.pipe(
      Schema.withDecodingDefault(Effect.succeed(false)),
    ),

    enableAgentBrowserAccess: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(true))),
    /** Lets clients reach this machine's loopback ports over `/api/preview/tunnel`. */
    enablePreviewTunnel: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(true))),
    cloudSpeechCredentials: CloudSpeechCredentials.pipe(
      Schema.withDecodingDefault(
        Effect.succeed({ openai: "", xai: "", openrouter: "", elevenlabs: "" }),
      ),
    ),
    speechModelId: Schema.String.pipe(
      Schema.withDecodingDefault(Effect.succeed("handy-computer/parakeet-unified-en-0.6b-gguf")),
    ),
    speechAcceleration: SpeechAcceleration.pipe(Schema.withDecodingDefault(Effect.succeed("auto"))),
    speechModelUnloadTimeout: SpeechModelUnloadTimeout.pipe(
      Schema.withDecodingDefault(Effect.succeed("min_15")),
    ),
    // Vocabulary shared by everyone who dictates in a project; it lives with the project's environment.
    speechProjectCustomWords: SpeechCustomWords.pipe(
      Schema.withDecodingDefault(Effect.succeed([])),
    ),
    // Null follows textGenerationModelSelection; a selection pins transcript cleanup to its own model.
    speechPostProcessingModelSelection: Schema.NullOr(ModelSelection).pipe(
      Schema.withDecodingDefault(Effect.succeed(null)),
    ),
    projectAgentBrowserAccessOverrides: Schema.Record(ProjectId, Schema.Boolean).pipe(
      Schema.withDecodingDefault(Effect.succeed({})),
    ),
    defaultAutoPull: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
    defaultProjectScripts: Schema.Array(ProjectScript).pipe(
      Schema.withDecodingDefault(Effect.succeed([])),
    ),
    projectScriptOverrides: Schema.Record(
      ProjectId,
      Schema.NullOr(Schema.Array(ProjectScript)),
    ).pipe(Schema.withDecodingDefault(Effect.succeed({}))),
    projectAutoPullOverrides: Schema.Record(ProjectId, Schema.Boolean).pipe(
      Schema.withDecodingDefault(Effect.succeed({})),
    ),
    defaultModelSelection: Schema.NullOr(ModelSelection).pipe(
      Schema.withDecodingDefault(Effect.succeed(null)),
    ),
    fallbackModelSelection: Schema.NullOr(ModelSelection).pipe(
      Schema.withDecodingDefault(Effect.succeed(null)),
    ),
    defaultRuntimeMode: RuntimeMode.pipe(
      Schema.withDecodingDefault(Effect.succeed(DEFAULT_RUNTIME_MODE)),
    ),

    projectSettingsOverrides: Schema.Record(
      ProjectId,
      keepUnknownOverrideKeys(ProjectSettingsOverrides),
    ).pipe(Schema.withDecodingDefault(Effect.succeed({}))),
    /** Fold once so restarts cannot undo later UI resets. */
    projectSettingsFolded: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
    /** Rename old default provider names once so users can choose them again. */
    providerDisplayNamesMigrated: Schema.Boolean.pipe(
      Schema.withDecodingDefault(Effect.succeed(false)),
    ),

    enableAgentDeviceAccess: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
    /** Enabling the Device panel must not grant providers device control. */
    enableDeviceSupport: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
    deviceOnboardingCompleted: Schema.Boolean.pipe(
      Schema.withDecodingDefault(Effect.succeed(false)),
    ),
    githubStarPromptDismissed: Schema.Boolean.pipe(
      Schema.withDecodingDefault(Effect.succeed(false)),
    ),
    deviceHosts: SshDeviceHostConfigs.pipe(Schema.withDecodingDefault(Effect.succeed([]))),
    easDeviceHosts: EasDeviceHostConfigs.pipe(Schema.withDecodingDefault(Effect.succeed([]))),
    simlockDeviceHosts: SimlockDeviceHostConfigs.pipe(
      Schema.withDecodingDefault(Effect.succeed([])),
    ),
    sidebarAutoSettleAfterDays: Schema.NullOr(SidebarAutoSettleAfterDays).pipe(
      Schema.withDecodingDefault(Effect.succeed(DEFAULT_SIDEBAR_AUTO_SETTLE_AFTER_DAYS)),
    ),
    compactIdleThreads: LegacyCompactIdleThreads.pipe(
      Schema.withDecodingDefault(Effect.succeed(false)),
    ),
    idleCompaction: Schema.optionalKey(IdleCompactionMode),
    snoozeLimitedThreads: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
    autoResumeLimitedThreads: Schema.Boolean.pipe(
      Schema.withDecodingDefault(Effect.succeed(false)),
    ),
    snoozePresets: SnoozePresetSettings.pipe(
      Schema.withDecodingDefault(Effect.succeed(DEFAULT_SNOOZE_PRESETS)),
    ),
    /** Clients hide threads with these tags while `hideTaggedThreads` is on. Bad entries drop alone, so a hand edit cannot reset settings. */
    hiddenThreadTags: Schema.Array(Schema.Unknown).pipe(
      Schema.decodeTo(
        Schema.Array(Schema.String),
        SchemaTransformation.transform<ReadonlyArray<string>, ReadonlyArray<unknown>>({
          decode: (values) => values.filter((value) => typeof value === "string"),
          encode: (values) => values,
        }),
      ),
      Schema.withDecodingDefault(Effect.succeed([])),
    ),
    hideTaggedThreads: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
    /** Beta: guest links for this machine's threads. Off refuses new links and pauses existing ones. */
    guestSharingEnabled: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
    /**
     * Beta: thread groups, for this machine's threads on every client and for its agents. Off hides
     * groups and refuses agent edits; threads keep their group.
     */
    threadGroupsEnabled: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
    /** Beta: durable workflows from the workflows folder of the T3 home. Off runs none of them. */
    workflowsEnabled: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
    /** Skipped top-level runs kept per workflow; older ones are deleted. */
    workflowSkippedRunsKept: WorkflowSkippedRunsKept.pipe(
      Schema.withDecodingDefault(Effect.succeed(DEFAULT_WORKFLOW_SKIPPED_RUNS_KEPT)),
    ),
    /** Claude and Codex predict the next prompt after completed turns. On unless stored false; see `ServerSettingsFullWire`. Codex follows a change at once; open Claude threads after they restart. */
    promptSuggestionsEnabled: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(true))),
    /** Beta: harnesses compact a thread's context beside the turn. Codex threads follow a change at their next turn. */
    backgroundCompactionEnabled: Schema.Boolean.pipe(
      Schema.withDecodingDefault(Effect.succeed(false)),
    ),
    /** T3 Code's command servers that start with every session; the others start on first use. */
    eagerMcpServers: Schema.Array(Schema.String).pipe(
      Schema.withDecodingDefault(Effect.succeed([])),
    ),
    /** MCP servers whose sign-in notice the user turned off; new threads no longer show it. */
    dismissedMcpSignIns: Schema.Array(Schema.String).pipe(
      Schema.withDecodingDefault(Effect.succeed([])),
    ),
    /** MCP servers from the agents' own configs that T3's agent sessions skip, by name. */
    disabledAgentMcpServers: Schema.Array(Schema.String).pipe(
      Schema.withDecodingDefault(Effect.succeed([])),
    ),
    sidebarAutoSettleKeepPullRequests: Schema.Boolean.pipe(
      Schema.withDecodingDefault(Effect.succeed(false)),
    ),
    sidebarAutoSettleOnMerge: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(true))),
    backgroundActivity: BackgroundActivitySettings,

    automaticGitFetchInterval: Schema.DurationFromMillis.pipe(
      Schema.withDecodingDefault(
        Effect.succeed(Duration.toMillis(DEFAULT_AUTOMATIC_GIT_FETCH_INTERVAL)),
      ),
    ),
    providerHealthRefreshInterval: Schema.DurationFromMillis.pipe(
      Schema.withDecodingDefault(
        Effect.succeed(Duration.toMillis(DEFAULT_PROVIDER_HEALTH_REFRESH_INTERVAL)),
      ),
    ),
    backgroundActivityProfile: BackgroundActivityProfile.pipe(
      Schema.withDecodingDefault(Effect.succeed(DEFAULT_BACKGROUND_ACTIVITY_PROFILE)),
    ),
    defaultTheme: DefaultThemePreference.pipe(Schema.withDecodingDefault(Effect.succeed(""))),
    /** Distinguishes repeated sets of the same theme so clients apply each one. */
    defaultThemeSetAt: Schema.String.check(Schema.isMaxLength(64)).pipe(
      Schema.withDecodingDefault(Effect.succeed("")),
    ),
    defaultAppearance: DefaultAppearancePreference.pipe(
      Schema.withDecodingDefault(Effect.succeed("" as const)),
    ),
    defaultAppearanceSetAt: Schema.String.check(Schema.isMaxLength(64)).pipe(
      Schema.withDecodingDefault(Effect.succeed("")),
    ),
    /** A sidebar row layout clients adopt once per set, like the default theme. Empty is the stock layout. */
    defaultSidebarRowLayout: Schema.Record(Schema.String, Schema.Array(Schema.String)).pipe(
      Schema.withDecodingDefault(Effect.succeed({})),
    ),
    defaultSidebarRowLayoutSetAt: Schema.String.check(Schema.isMaxLength(64)).pipe(
      Schema.withDecodingDefault(Effect.succeed("")),
    ),
    environmentIcon: ForwardCompatibleNullable(EnvironmentMachineKind).pipe(
      Schema.withDecodingDefault(Effect.succeed(null)),
    ),
    /** Empty uses the machine's name. */
    environmentName: EnvironmentName.pipe(Schema.withDecodingDefault(Effect.succeed(""))),
    /** Null inherits t3.json, then local; omit it on the wire for older clients requiring a literal. */
    defaultThreadEnvMode: OmittedWhenNull(ThreadEnvMode),
    newWorktreesStartFromOrigin: Schema.Boolean.pipe(
      Schema.withDecodingDefault(Effect.succeed(true)),
    ),
    /** Null inherits t3.json, then recursive; unknown values decode to null for older clients. */
    worktreeSubmodules: ForwardCompatibleNullable(WorktreeSubmodules).pipe(
      Schema.withDecodingDefault(Effect.succeed(null)),
    ),
    addProjectBaseDirectory: TrimmedString.pipe(Schema.withDecodingDefault(Effect.succeed(""))),
    /** Clones default to `<addProjectBaseDirectory>/<host>/<owner>/<repo>`, like ghq. */
    ghqCloneLayout: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
    textGenerationModelSelection: ModelSelection.pipe(
      Schema.withDecodingDefault(
        Effect.succeed({
          instanceId: ProviderInstanceId.make("codex"),
          model: DEFAULT_TEXT_GENERATION_MODEL,
          options: [
            {
              id: "reasoningEffort",
              value: DEFAULT_TEXT_GENERATION_REASONING_EFFORT,
            },
          ],
        }),
      ),
    ),
    threadTitleInstructions: TrimmedString.pipe(Schema.withDecodingDefault(Effect.succeed(""))),
    branchNamingMode: BranchNamingMode.pipe(
      Schema.withDecodingDefault(Effect.succeed("static" as const)),
    ),
    branchNamePrefix: TrimmedString.pipe(Schema.withDecodingDefault(Effect.succeed("t3"))),
    branchNameInstructions: TrimmedString.pipe(Schema.withDecodingDefault(Effect.succeed(""))),
    removeAgentCreditsOnMerge: Schema.Boolean.pipe(
      Schema.withDecodingDefault(Effect.succeed(false)),
    ),
    sourceControlWritingStyle: SourceControlWritingStyleSetting.pipe(
      Schema.withDecodingDefault(Effect.succeed({})),
    ),
    sourceControlWriterModelSelection: Schema.NullOr(ModelSelection).pipe(
      Schema.withDecodingDefault(Effect.succeed(null)),
    ),
    reviewGuidesEnabled: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
    reviewGuideModelSelection: Schema.NullOr(ModelSelection).pipe(
      Schema.withDecodingDefault(Effect.succeed(null)),
    ),
    reviewGuideInstructions: TrimmedString.pipe(Schema.withDecodingDefault(Effect.succeed(""))),

    pullRequestMergeMethod: Schema.NullOr(PullRequestMergeMethod).pipe(
      Schema.withDecodingDefault(Effect.succeed(null)),
    ),

    // Schema.Unknown preserves unknown-driver configs across versions; see providerInstance.ts.
    providerInstances: Schema.Record(ProviderInstanceId, ProviderInstanceConfig).pipe(
      Schema.withDecodingDefault(Effect.succeed({})),
    ),
    observability: ObservabilitySettings.pipe(Schema.withDecodingDefault(Effect.succeed({}))),
    sourceControlHosts: Schema.Record(Schema.String, SourceControlHostSettings).pipe(
      Schema.withDecodingDefault(Effect.succeed({})),
    ),
    /** Hosts the add and publish project pickers offer, by kind. An unset host is off, except the default one. */
    offeredSourceControlProviders: Schema.Record(Schema.String, Schema.Boolean).pipe(
      Schema.withDecodingDefault(Effect.succeed({})),
    ),
    // User-chosen ids preserve rows across edits; undecodable entries round-trip untouched.
    usageLimitSources: Schema.Record(UsageLimitSourceId, UsageLimitSourceConfig).pipe(
      Schema.withDecodingDefault(Effect.succeed({})),
    ),
    textGenerators: Schema.Record(ProviderInstanceId, TextGeneratorConfig).pipe(
      Schema.withDecodingDefault(Effect.succeed({})),
    ),
    secretProviders: Schema.Record(SecretProviderId, SecretProviderConfig).pipe(
      Schema.withDecodingDefault(Effect.succeed({})),
    ),

    usageHistoryRetentionDays: UsageHistoryRetentionDays.pipe(
      Schema.withDecodingDefault(Effect.succeed(92)),
    ),

    usagePriceOverrides: Schema.Record(TrimmedNonEmptyString, UsageModelPriceOverride).pipe(
      Schema.withDecodingDefault(Effect.succeed({})),
    ),

    usageModelAliases: Schema.Record(TrimmedNonEmptyString, TrimmedNonEmptyString).pipe(
      Schema.withDecodingDefault(Effect.succeed({})),
    ),

    /** Sent by the Usage tab with each summary request to this environment; edit in settings.json. Invalid values are ignored. */
    usageModelFilter: ForwardCompatibleOptional(UsageModelFilter),
    /** MCP servers T3 adds to every provider session, keyed by server name. */
    mcpServers: McpServers.pipe(Schema.withDecodingDefault(Effect.succeed({}))),
    codexMcpToolApprovals: Schema.Array(CodexMcpToolApproval).pipe(
      Schema.withDecodingDefault(Effect.succeed([])),
    ),
    /** Skill names hidden from every agent on this environment. */
    disabledSkills: DisabledSkills.pipe(Schema.withDecodingDefault(Effect.succeed([]))),
  }))();
export type ServerSettings = typeof ServerSettings.Type;

export const DEFAULT_SERVER_SETTINGS: ServerSettings = /* @__PURE__ */ (() =>
  Schema.decodeSync(ServerSettings)({}))();

/**
 * Full settings as a server sends them. Servers older than prompt suggestions omit that key and
 * lack its RPC, so a missing key stays off. Sparse settings keep the `ServerSettings` default.
 */
export const ServerSettingsFullWire = /* @__PURE__ */ (() =>
  ServerSettings.mapFields((fields) => ({
    ...fields,
    promptSuggestionsEnabled: Schema.Boolean.pipe(
      Schema.withDecodingDefault(Effect.succeed(false)),
    ),
  })))();

const ServerSettingsJsonCodec = /* @__PURE__ */ Schema.toCodecJson(ServerSettings);
const encodeServerSettingsJson = /* @__PURE__ */ Schema.encodeSync(ServerSettingsJsonCodec);
const decodeServerSettingsJson = /* @__PURE__ */ Schema.decodeUnknownSync(ServerSettingsJsonCodec);
const ENCODED_DEFAULT_SERVER_SETTINGS = /* @__PURE__ */ (() =>
  encodeServerSettingsJson(DEFAULT_SERVER_SETTINGS) as Readonly<Record<string, unknown>>)();

const SPARSE_NESTED_SETTINGS_KEYS: ReadonlySet<string> = /* @__PURE__ */ new Set([
  "storageCleanup",
  "agentFeedback",
  "cloudSpeechCredentials",
  "observability",
  "sourceControlWritingStyle",
]);

const LEGACY_PROJECT_OVERRIDE_KEYS = [
  "projectAgentBrowserAccessOverrides",
  "projectAutoPullOverrides",
  "projectScriptOverrides",
] as const;

/** Compiled defaults digest gating sparse wire settings; mismatches fall back to full settings. */
export const SERVER_SETTINGS_DEFAULTS_DIGEST = /* @__PURE__ */ (() =>
  canonicalJsonDigest({
    defaults: ENCODED_DEFAULT_SERVER_SETTINGS,
    nested: [...SPARSE_NESTED_SETTINGS_KEYS].sort(),
    legacy: [...LEGACY_PROJECT_OVERRIDE_KEYS],
  }))();

export function isPlainJsonRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function sameJsonValue(left: unknown, right: unknown): boolean {
  if (Object.is(left, right)) return true;
  if (
    typeof left !== "object" ||
    typeof right !== "object" ||
    left === null ||
    right === null ||
    Array.isArray(left) !== Array.isArray(right)
  ) {
    return false;
  }
  if (Array.isArray(left)) {
    const rightArray = right as ReadonlyArray<unknown>;
    if (left.length !== rightArray.length) return false;
    for (let index = 0; index < left.length; index += 1) {
      if (!sameJsonValue(left[index], rightArray[index])) return false;
    }
    return true;
  }
  const leftRecord = left as Record<string, unknown>;
  const rightRecord = right as Record<string, unknown>;
  const leftKeys = Object.keys(leftRecord).filter((key) => leftRecord[key] !== undefined);
  const rightKeys = Object.keys(rightRecord).filter((key) => rightRecord[key] !== undefined);
  if (leftKeys.length !== rightKeys.length) return false;
  for (const key of leftKeys) {
    if (!Object.hasOwn(rightRecord, key)) return false;
    if (!sameJsonValue(leftRecord[key], rightRecord[key])) return false;
  }
  return true;
}

function deriveLegacyProjectOverridesEncoded(projectSettingsOverrides: unknown): {
  readonly projectAgentBrowserAccessOverrides: Record<string, unknown>;
  readonly projectAutoPullOverrides: Record<string, unknown>;
  readonly projectScriptOverrides: Record<string, unknown>;
} {
  const projectAgentBrowserAccessOverrides: Record<string, unknown> = {};
  const projectAutoPullOverrides: Record<string, unknown> = {};
  const projectScriptOverrides: Record<string, unknown> = {};
  if (isPlainJsonRecord(projectSettingsOverrides)) {
    for (const [projectId, rawEntry] of Object.entries(projectSettingsOverrides)) {
      if (!isPlainJsonRecord(rawEntry)) continue;
      if (rawEntry.enableAgentBrowserAccess !== undefined) {
        projectAgentBrowserAccessOverrides[projectId] = rawEntry.enableAgentBrowserAccess;
      }
      if (rawEntry.defaultAutoPull !== undefined) {
        projectAutoPullOverrides[projectId] = rawEntry.defaultAutoPull;
      }
      if (rawEntry.defaultProjectScripts !== undefined) {
        projectScriptOverrides[projectId] = rawEntry.defaultProjectScripts;
      }
    }
  }
  return {
    projectAgentBrowserAccessOverrides,
    projectAutoPullOverrides,
    projectScriptOverrides,
  };
}

export function stripDefaultEncodedServerSettings(
  encoded: Readonly<Record<string, unknown>>,
): SparseServerSettings {
  const derivedLegacy = deriveLegacyProjectOverridesEncoded(encoded.projectSettingsOverrides);
  const sparse: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(encoded)) {
    if (value === undefined) continue;
    if (
      key === "projectAgentBrowserAccessOverrides" ||
      key === "projectAutoPullOverrides" ||
      key === "projectScriptOverrides"
    ) {
      if (!sameJsonValue(value, derivedLegacy[key])) {
        sparse[key] = value;
      }
      continue;
    }
    const defaultValue = ENCODED_DEFAULT_SERVER_SETTINGS[key];
    if (
      SPARSE_NESTED_SETTINGS_KEYS.has(key) &&
      isPlainJsonRecord(value) &&
      isPlainJsonRecord(defaultValue)
    ) {
      const nested: Record<string, unknown> = {};
      for (const [subKey, subValue] of Object.entries(value)) {
        if (subValue !== undefined && !sameJsonValue(subValue, defaultValue[subKey])) {
          nested[subKey] = subValue;
        }
      }
      if (Object.keys(nested).length > 0) {
        sparse[key] = nested;
      }
      continue;
    }
    if (!sameJsonValue(value, defaultValue)) {
      sparse[key] = value;
    }
  }
  return sparse;
}

export function hydrateSparseEncodedServerSettings(
  sparse: SparseServerSettings,
): Record<string, unknown> {
  const derivedLegacy = deriveLegacyProjectOverridesEncoded(sparse.projectSettingsOverrides);
  // Sparse replies decode through `ServerSettingsFullWire`, whose missing key means an old server.
  const hydrated: Record<string, unknown> = {
    promptSuggestionsEnabled: DEFAULT_SERVER_SETTINGS.promptSuggestionsEnabled,
    ...sparse,
  };
  for (const key of LEGACY_PROJECT_OVERRIDE_KEYS) {
    if (!Object.hasOwn(hydrated, key) && Object.keys(derivedLegacy[key]).length > 0) {
      hydrated[key] = derivedLegacy[key];
    }
  }
  return hydrated;
}

export function encodeSparseServerSettings(settings: ServerSettings): SparseServerSettings {
  return stripDefaultEncodedServerSettings(
    encodeServerSettingsJson(settings) as Readonly<Record<string, unknown>>,
  );
}

export function decodeSparseServerSettings(sparse: SparseServerSettings): ServerSettings {
  return decodeServerSettingsJson(hydrateSparseEncodedServerSettings(sparse));
}

export function applyServerSettingsWirePatch(
  current: ServerSettings,
  patch: ServerSettingsWirePatch,
): ServerSettings {
  const nextSparse: Record<string, unknown> = { ...encodeSparseServerSettings(current) };
  if (patch.reset !== undefined) {
    for (const key of patch.reset) {
      delete nextSparse[key];
    }
  }
  for (const [key, value] of Object.entries(patch.set)) {
    nextSparse[key] = value;
  }
  return decodeSparseServerSettings(nextSparse);
}

export const providerInstanceConfigEnabledFlag = (config: unknown): boolean | undefined => {
  if (config === null || typeof config !== "object" || Array.isArray(config)) {
    return undefined;
  }
  const enabled = (config as { readonly enabled?: unknown }).enabled;
  return typeof enabled === "boolean" ? enabled : undefined;
};

// Must match each driver's enabled decoding default.
const DEFAULT_DISABLED_PROVIDER_DRIVERS: ReadonlySet<ProviderDriverKind> = /* @__PURE__ */ (() =>
  new Set(
    ["cursor", "fx", "kiro", "muse", "pi", "opencode", "antigravity"].map((driver) =>
      ProviderDriverKind.make(driver),
    ),
  ))();

const DEFAULT_ENABLED_DEFAULT_INSTANCES: ReadonlySet<ProviderInstanceId> = /* @__PURE__ */ (() =>
  new Set(["codex", "claudeAgent"].map((instanceId) => ProviderInstanceId.make(instanceId))))();

const isUnconfiguredDefaultInstanceEnabled = (instanceId: ProviderInstanceId): boolean =>
  DEFAULT_ENABLED_DEFAULT_INSTANCES.has(instanceId);

const defaultEnabledForDriver = (driver: ProviderDriverKind): boolean =>
  !DEFAULT_DISABLED_PROVIDER_DRIVERS.has(driver);

export const resolveProviderInstanceEnabled = (
  instance: Pick<ProviderInstanceConfig, "driver" | "enabled" | "config">,
): boolean => {
  if (instance.driver === "grok") return false;
  const configEnabled = providerInstanceConfigEnabledFlag(instance.config);
  if (instance.enabled === false || configEnabled === false) {
    return false;
  }
  return instance.enabled ?? configEnabled ?? defaultEnabledForDriver(instance.driver);
};

export const resolveProjectProviderInstanceEnabled = (
  settings: Pick<ServerSettings, "providerInstances" | "projectSettingsOverrides">,
  projectId: ProjectId | null,
  instanceId: ProviderInstanceId,
): boolean => {
  const instanceConfig = Object.hasOwn(settings.providerInstances, instanceId)
    ? settings.providerInstances[instanceId]
    : undefined;
  if (instanceConfig?.driver === "grok") return false;
  const override =
    projectId === null
      ? undefined
      : settings.projectSettingsOverrides[projectId]?.providerInstances?.[instanceId]?.enabled;
  if (override !== undefined) return override;
  return instanceConfig !== undefined
    ? resolveProviderInstanceEnabled(instanceConfig)
    : isUnconfiguredDefaultInstanceEnabled(instanceId);
};

/**
 * A provider snapshot the connected server is actually running.
 * `availability` is absent on snapshots from before that field existed.
 */
export interface ReportedProvider {
  readonly instanceId: ProviderInstanceId;
  readonly driver: string;
  readonly enabled: boolean;
  readonly installed: boolean;
  readonly availability?: "available" | "unavailable" | undefined;
  readonly auth: { readonly status: string };
}

/**
 * This client retires the legacy Grok driver. An older server can still have it
 * signed in and ready. That snapshot outranks the retirement.
 */
const reportedLegacyGrokStillRuns = (provider: ReportedProvider): boolean =>
  provider.driver === "grok" &&
  provider.enabled &&
  provider.installed &&
  provider.availability !== "unavailable" &&
  // Older Grok drivers report "unknown" when the CLI authenticates through its own config.
  provider.auth.status !== "unauthenticated";

/** Settings enablement, except a live legacy Grok snapshot stays selectable. */
export const resolveReportedProviderEnabled = (
  settings: Pick<ServerSettings, "providerInstances" | "projectSettingsOverrides">,
  projectId: ProjectId | null,
  provider: ReportedProvider,
): boolean => {
  if (!reportedLegacyGrokStillRuns(provider)) {
    return resolveProjectProviderInstanceEnabled(settings, projectId, provider.instanceId);
  }
  const override =
    projectId === null
      ? undefined
      : settings.projectSettingsOverrides[projectId]?.providerInstances?.[provider.instanceId]
          ?.enabled;
  if (override !== undefined) return override;
  const instance = Object.hasOwn(settings.providerInstances, provider.instanceId)
    ? settings.providerInstances[provider.instanceId]
    : undefined;
  return (
    instance?.enabled !== false && providerInstanceConfigEnabledFlag(instance?.config) !== false
  );
};

/** The text generator a selection names, if any; it takes precedence over a provider instance. */
export const textGeneratorForSelection = (
  settings: Pick<ServerSettings, "textGenerators">,
  instanceId: ProviderInstanceId,
): TextGeneratorConfig | undefined =>
  Object.hasOwn(settings.textGenerators, instanceId)
    ? settings.textGenerators[instanceId]
    : undefined;

/** Whether a text generation selection can run: an enabled text generator or provider instance. */
export const resolveTextGenerationSelectionEnabled = (
  settings: Pick<
    ServerSettings,
    "providerInstances" | "projectSettingsOverrides" | "textGenerators"
  >,
  projectId: ProjectId | null,
  instanceId: ProviderInstanceId,
): boolean =>
  textGeneratorForSelection(settings, instanceId)?.enabled ??
  resolveProjectProviderInstanceEnabled(settings, projectId, instanceId);

const decodeClaudeSettings = /* @__PURE__ */ Schema.decodeUnknownOption(ClaudeSettings);

export type IdleCompactionSettings = Pick<ServerSettings, "compactIdleThreads" | "idleCompaction">;

/** The environment-wide idle compaction mode, from whichever field the settings carry. */
export const globalIdleCompaction = (settings: IdleCompactionSettings): IdleCompactionMode =>
  settings.idleCompaction ??
  (typeof settings.compactIdleThreads === "string"
    ? settings.compactIdleThreads
    : settings.compactIdleThreads
      ? "beforeCacheExpires"
      : "onReturn");

/** Sets the mode, and the legacy switch shipped clients still read alongside it. */
export const withIdleCompaction = <S extends IdleCompactionSettings>(
  settings: S,
  mode: IdleCompactionMode,
): S => ({ ...settings, idleCompaction: mode, compactIdleThreads: mode === "beforeCacheExpires" });

export const resolveIdleCompaction = (
  settings: Pick<ServerSettings, "providerInstances" | "compactIdleThreads" | "idleCompaction">,
  instanceId: ProviderInstanceId,
): IdleCompactionMode => {
  const instance = Object.hasOwn(settings.providerInstances, instanceId)
    ? settings.providerInstances[instanceId]
    : undefined;
  const override = decodeClaudeSettings(instance?.config ?? {}).pipe(
    Option.map((config) => config.idleCompaction),
    Option.getOrElse(() => "default" as const),
  );
  return override === "default" ? globalIdleCompaction(settings) : override;
};

export type UnifiedSettings = Omit<ServerSettings, keyof ModelPreferences> & ClientSettings;
