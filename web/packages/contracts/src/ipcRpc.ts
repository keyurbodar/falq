import * as Schema from "effect/Schema";
import {
  type ContextMenuItemSchemaType,
  DesktopUpdateChannelSchema,
  DesktopSshEnvironmentTargetSchema,
  type DesktopPreviewColorScheme,
  type DesktopPreviewWebviewConfig,
  type DesktopPreviewAnnotationTheme,
  type DesktopPreviewRecordingArtifact,
  type DesktopPreviewScreenshotArtifact,
  type PreviewAnnotationSubmission,
  type PreviewAnnotationSubmissionResult,
  PreviewAnnotationPayloadSchema,
  type DesktopAppBranding,
  type DesktopEnvironmentBootstrap,
  type DesktopDiscoveredSshHost,
  type DesktopSshEnvironmentTarget,
  type DesktopSshEnvironmentBootstrap,
  type DesktopSshPasswordPromptRequest,
  type DesktopServerExposureState,
  type DesktopServerExposureMode,
  type DesktopWslState,
  type PickFolderOptions,
  type PickedThemeFile,
  type DesktopTheme,
  type ContextMenuItem,
  type QuitShortcutHintEvent,
  type DesktopUpdateState,
  type DesktopUpdateChannel,
  type DesktopUpdateCheckResult,
  type DesktopUpdateActionResult,
  type DesktopPreviewTabDefaults,
  type DesktopPreviewTunnelAccessRequest,
  type DesktopPreviewTabState,
  type DesktopPreviewPointerEvent,
  type DesktopPreviewOpenLinkEvent,
  type DesktopPreviewFindResultEvent,
  type ConfirmDialogOptions,
} from "./ipcCore.ts";
import { SnapShotShortcut, type ClientSettings } from "./settings.ts";
import { TrimmedNonEmptyString, EnvironmentId, PortSchema } from "./baseSchemas.ts";
import { SnapShotSource } from "./chatAttachment.ts";
import { BrowserProfileId } from "./browserProfile.ts";
import type { DatabaseMigrationProgress } from "./server.ts";
import { ExecutionEnvironmentDescriptor } from "./environment.ts";
import { AuthAccessTokenResult, AuthSessionState } from "./auth.ts";
import { AdvertisedEndpoint } from "./remoteAccess.ts";
import type { EditorId } from "./editor.ts";
import type {
  DesktopAppActivationResponse,
  DesktopAppActivationRequest,
} from "./desktopAppActivation.ts";
import { KeybindingShortcut, type PreviewForwardedShortcut } from "./keybindings.ts";
import type {
  BrowserImportSource,
  BrowserImportSourceId,
  BrowserImportResult,
} from "./browserImport.ts";
import type { PreviewCaptureFailureEncoded } from "./previewCapture.ts";

export const ContextMenuItemSchema: Schema.Codec<ContextMenuItemSchemaType> = /* @__PURE__ */ (() =>
  Schema.Struct({
    id: Schema.String,
    label: Schema.String,
    detail: Schema.optionalKey(Schema.String),
    destructive: Schema.optionalKey(Schema.Boolean),
    disabled: Schema.optionalKey(Schema.Boolean),
    header: Schema.optionalKey(Schema.Boolean),
    icon: Schema.optionalKey(Schema.String),
    iconImage: Schema.optionalKey(Schema.String),
    separatorBefore: Schema.optionalKey(Schema.Boolean),
    checked: Schema.optionalKey(Schema.Boolean),
    children: Schema.optionalKey(
      Schema.Array(
        Schema.suspend((): Schema.Codec<ContextMenuItemSchemaType> => ContextMenuItemSchema),
      ),
    ),
  }))();

// Native menus opened from the keyboard select their first item, which is what
// moves a screen reader into the menu. Electron assumes a mouse unless told.
export const ContextMenuSource = /* @__PURE__ */ Schema.Literals(["mouse", "keyboard"]);
export type ContextMenuSource = typeof ContextMenuSource.Type;

export const DesktopUpdateStatusSchema = /* @__PURE__ */ Schema.Literals([
  "disabled",
  "idle",
  "checking",
  "up-to-date",
  "available",
  "manual",
  "downloading",
  "downloaded",
  "error",
]);
export const DesktopRuntimeArchSchema = /* @__PURE__ */ Schema.Literals(["arm64", "x64", "other"]);
export const DesktopThemeSchema = /* @__PURE__ */ Schema.Literals(["light", "dark", "system"]);
export const DesktopAppStageLabelSchema = /* @__PURE__ */ Schema.Literals([
  "Alpha",
  "Beta",
  "Dev",
  "Nightly",
]);

export const DesktopAppBrandingSchema = /* @__PURE__ */ Schema.Struct({
  baseName: Schema.String,
  stageLabel: DesktopAppStageLabelSchema,
  displayName: Schema.String,
});

export const DesktopSnapShotMode = /* @__PURE__ */ Schema.Literals([
  "direct",
  "portal",
  "unavailable",
]);
export type DesktopSnapShotMode = typeof DesktopSnapShotMode.Type;

export const DesktopCaptureExtensionState = /* @__PURE__ */ (() =>
  Schema.Struct({
    status: Schema.Literals([
      "not-installed",
      "disabled",
      "enabled",
      "restart-required",
      "update-required",
      "extensions-disabled",
      "unsupported",
      "error",
    ]),
    message: Schema.String,
  }))();
export type DesktopCaptureExtensionState = typeof DesktopCaptureExtensionState.Type;

export const DesktopCaptureHelperState = /* @__PURE__ */ (() =>
  Schema.Struct({
    status: Schema.Literals(["not-installed", "update-required", "ready", "error"]),
    message: Schema.String,
    feedbackAvailable: Schema.optional(Schema.Boolean),
  }))();
export type DesktopCaptureHelperState = typeof DesktopCaptureHelperState.Type;

export const DesktopSnapShotSetupAction = /* @__PURE__ */ Schema.Literals([
  "install-extension",
  "enable-extension",
  "disable-extension",
  "install-kde-helper",
  "remove-kde-helper",
  "install-hyprland-helper",
  "remove-hyprland-helper",
  "test-mac-capture",
  "allow-screen-recording",
  "allow-accessibility",
  "retry-shortcut",
]);
export type DesktopSnapShotSetupAction = typeof DesktopSnapShotSetupAction.Type;

export const DesktopCaptureConfigRequest = /* @__PURE__ */ (() =>
  Schema.Struct({
    operation: Schema.Literals(["install", "remove"]),
    chooseFile: Schema.Boolean,
    shortcut: Schema.optional(Schema.String.check(Schema.isMaxLength(80))),
  }))();
export type DesktopCaptureConfigRequest = typeof DesktopCaptureConfigRequest.Type;

export const DesktopCaptureConfigPreview = /* @__PURE__ */ (() =>
  Schema.Struct({
    id: Schema.String,
    path: Schema.String,
    resolvedPath: Schema.String,
    before: Schema.String,
    after: Schema.String,
    shortcut: Schema.String,
    operation: Schema.Literals(["install", "remove"]),
  }))();
export type DesktopCaptureConfigPreview = typeof DesktopCaptureConfigPreview.Type;

export const DesktopCaptureConfigApplied = /* @__PURE__ */ (() =>
  Schema.Struct({
    backupPath: Schema.NullOr(Schema.String),
    warning: Schema.NullOr(Schema.String),
  }))();
export type DesktopCaptureConfigApplied = typeof DesktopCaptureConfigApplied.Type;

export const DesktopSnapShotState = /* @__PURE__ */ (() =>
  Schema.Struct({
    mode: DesktopSnapShotMode,
    windows: Schema.optional(Schema.Boolean),
    linuxDesktop: Schema.optional(Schema.Literals(["gnome", "kde", "niri", "hyprland"])),
    linuxBackend: Schema.optional(
      Schema.Literals([
        "screenshot-portal",
        "gnome-extension",
        "niri",
        "kde",
        "hyprland",
        "picker",
      ]),
    ),
    linuxFeedbackAvailable: Schema.optional(Schema.Boolean),
    shortcut: SnapShotShortcut,
    shortcutRegistered: Schema.Boolean,
    shortcutPending: Schema.optional(Schema.Boolean),
    shortcutCanRetry: Schema.optional(Schema.Boolean),
    shortcutLabel: Schema.optional(Schema.String),
    shortcutMessage: Schema.NullOr(Schema.String),
    shortcutBinding: Schema.optional(Schema.String),
    shortcutConfigPath: Schema.optional(Schema.String),
    shortcutActionRegistered: Schema.optional(Schema.Boolean),
    gnomeExtension: Schema.optional(DesktopCaptureExtensionState),
    kdeHelper: Schema.optional(DesktopCaptureHelperState),
    hyprlandHelper: Schema.optional(DesktopCaptureHelperState),
    macPermissions: Schema.optional(
      Schema.Struct({ screenRecording: Schema.Boolean, accessibility: Schema.Boolean }),
    ),
    shortcutVerified: Schema.optional(Schema.Boolean),
    message: Schema.NullOr(Schema.String),
  }))();
export type DesktopSnapShotState = typeof DesktopSnapShotState.Type;

export const DesktopSnapShotShortcutAvailability = /* @__PURE__ */ (() =>
  Schema.Struct({
    available: Schema.Boolean,
    message: Schema.NullOr(Schema.String),
  }))();
export type DesktopSnapShotShortcutAvailability = typeof DesktopSnapShotShortcutAvailability.Type;

export const DesktopSnapShotId = /* @__PURE__ */ (() =>
  TrimmedNonEmptyString.check(Schema.isMaxLength(64), Schema.isPattern(/^[a-f0-9-]+$/i)))();
export type DesktopSnapShotId = typeof DesktopSnapShotId.Type;

/** `id` is absent for failures before a capture exists. */
export const DesktopSnapShotEvent = /* @__PURE__ */ (() =>
  Schema.Union([
    Schema.Struct({ type: Schema.Literal("requested"), id: DesktopSnapShotId }),
    Schema.Struct({ type: Schema.Literal("started"), id: DesktopSnapShotId }),
    Schema.Struct({ type: Schema.Literal("ready"), id: DesktopSnapShotId }),
    Schema.Struct({ type: Schema.Literal("failed"), id: Schema.optional(DesktopSnapShotId) }),
    Schema.Struct({ type: Schema.Literal("shortcut-changed") }),
  ]))();
export type DesktopSnapShotEvent = typeof DesktopSnapShotEvent.Type;

export const DesktopPendingSnapShot = /* @__PURE__ */ (() =>
  Schema.Struct({
    id: DesktopSnapShotId,
    name: Schema.String,
    mimeType: Schema.Literal("image/png"),
    sizeBytes: Schema.Int,
    source: SnapShotSource,
  }))();
export type DesktopPendingSnapShot = typeof DesktopPendingSnapShot.Type;

export const DesktopSnapShot = /* @__PURE__ */ (() =>
  Schema.Struct({
    ...DesktopPendingSnapShot.fields,
    dataUrl: Schema.String,
  }))();
export type DesktopSnapShot = typeof DesktopSnapShot.Type;

export const DesktopSnapShotAnimationDestination = /* @__PURE__ */ (() =>
  Schema.Struct({
    id: DesktopSnapShotId,
    viewportFrame: Schema.Struct({
      x: Schema.Number,
      y: Schema.Number,
      width: Schema.Number,
      height: Schema.Number,
    }),
    backgroundColor: Schema.String,
    borderColor: Schema.String,
    borderWidth: Schema.Number,
    cornerRadius: Schema.Number,
    details: Schema.optional(
      Schema.Struct({
        appName: SnapShotSource.fields.appName,
        windowTitle: SnapShotSource.fields.windowTitle,
        appIconDataUrl: SnapShotSource.fields.appIconDataUrl,
      }),
    ),
  }))();
export type DesktopSnapShotAnimationDestination = typeof DesktopSnapShotAnimationDestination.Type;

export const DesktopUpdateReleaseNoteSchema = /* @__PURE__ */ (() =>
  Schema.Struct({
    version: Schema.String,
    items: Schema.Array(Schema.String),
    totalItems: Schema.Number,
    releasedAt: Schema.optionalKey(Schema.String),
    intro: Schema.optionalKey(Schema.String),
    stats: Schema.optionalKey(Schema.String),
    footer: Schema.optionalKey(Schema.String),
  }))();

export const DesktopUpdateStateSchema = /* @__PURE__ */ (() =>
  Schema.Struct({
    enabled: Schema.Boolean,
    status: DesktopUpdateStatusSchema,
    channel: DesktopUpdateChannelSchema,
    currentVersion: Schema.String,
    hostArch: DesktopRuntimeArchSchema,
    appArch: DesktopRuntimeArchSchema,
    runningUnderArm64Translation: Schema.Boolean,
    availableVersion: Schema.NullOr(Schema.String),
    downloadedVersion: Schema.NullOr(Schema.String),
    releaseNotes: Schema.Array(DesktopUpdateReleaseNoteSchema),
    omittedReleaseCount: Schema.Number,
    downloadPercent: Schema.NullOr(Schema.Number),
    checkedAt: Schema.NullOr(Schema.String),
    message: Schema.NullOr(Schema.String),
    errorContext: Schema.NullOr(Schema.Literals(["check", "download", "install"])),
    canRetry: Schema.Boolean,
    notAppliedVersion: Schema.optionalKey(Schema.String),
    channelBlockedByPolicy: Schema.optionalKey(Schema.Literal(true)),
    trackMismatch: Schema.optionalKey(Schema.Struct({ buildChannel: DesktopUpdateChannelSchema })),
  }))();

export const DesktopCliCommandStateSchema = /* @__PURE__ */ (() =>
  Schema.Struct({
    supported: Schema.Boolean,
    installedPath: Schema.NullOr(Schema.String),
    onPath: Schema.Boolean,
    shadowedBy: Schema.optionalKey(Schema.String),
    /** For an installed `t3` that is off PATH: the shell startup file that adds it, and whether it has. */
    pathSetup: Schema.optionalKey(Schema.Struct({ file: Schema.String, added: Schema.Boolean })),
    /** The app's bundled `t3` launcher, which runs without Node or a PATH entry. */
    launcherPath: Schema.NullOr(Schema.String),
    /** In WSL-only mode the command is installed in this distro, where the app's server runs. */
    wslDistro: Schema.optionalKey(Schema.String),
  }))();
export type DesktopCliCommandState = typeof DesktopCliCommandStateSchema.Type;

export const DesktopUpdateActionResultSchema = /* @__PURE__ */ Schema.Struct({
  accepted: Schema.Boolean,
  completed: Schema.Boolean,
  state: DesktopUpdateStateSchema,
});

export const DesktopUpdateCheckResultSchema = /* @__PURE__ */ Schema.Struct({
  checked: Schema.Boolean,
  state: DesktopUpdateStateSchema,
});

export const DesktopEnvironmentBootstrapSchema = /* @__PURE__ */ (() =>
  Schema.Struct({
    id: Schema.String,
    label: Schema.String,
    runningDistro: Schema.optionalKey(Schema.NullOr(Schema.String)),
    httpBaseUrl: Schema.NullOr(Schema.String),
    wsBaseUrl: Schema.NullOr(Schema.String),
    bootstrapToken: Schema.optionalKey(Schema.String),
  }))();
export const DesktopSshHostSourceSchema = /* @__PURE__ */ Schema.Literals([
  "ssh-config",
  "known-hosts",
]);

export const DesktopDiscoveredSshHostSchema = /* @__PURE__ */ (() =>
  Schema.Struct({
    alias: Schema.String,
    hostname: Schema.String,
    username: Schema.NullOr(Schema.String),
    port: Schema.NullOr(Schema.Number),
    source: DesktopSshHostSourceSchema,
  }))();

export const DesktopSshEnvironmentBootstrapSchema = /* @__PURE__ */ (() =>
  Schema.Struct({
    target: DesktopSshEnvironmentTargetSchema,
    httpBaseUrl: Schema.String,
    wsBaseUrl: Schema.String,
    pairingToken: Schema.NullOr(Schema.String),
    tunnelClaim: Schema.optionalKey(Schema.String),
    remotePort: Schema.optionalKey(Schema.Number),
    remoteServerKind: Schema.optionalKey(Schema.Literals(["external", "managed"])),
  }))();

export const DesktopSshPasswordPromptCancelledType = "ssh-password-prompt-cancelled" as const;

export const DesktopSshPasswordPromptCancelledResultSchema = /* @__PURE__ */ (() =>
  Schema.Struct({
    type: Schema.Literal(DesktopSshPasswordPromptCancelledType),
    message: Schema.String,
  }))();

export const DesktopSshEnvironmentEnsureOptionsSchema = /* @__PURE__ */ (() =>
  Schema.Struct({
    issuePairingToken: Schema.optionalKey(Schema.Boolean),
    claimTunnel: Schema.optionalKey(Schema.Boolean),
  }))();

export type DesktopSshEnvironmentEnsureOptions =
  typeof DesktopSshEnvironmentEnsureOptionsSchema.Type;

export const DesktopSshEnvironmentEnsureInputSchema = /* @__PURE__ */ (() =>
  Schema.Struct({
    target: DesktopSshEnvironmentTargetSchema,
    options: Schema.optionalKey(DesktopSshEnvironmentEnsureOptionsSchema),
  }))();

export const DesktopSshEnvironmentEnsureResultSchema = /* @__PURE__ */ Schema.Union([
  DesktopSshEnvironmentBootstrapSchema,
  DesktopSshPasswordPromptCancelledResultSchema,
]);

export const DesktopSshHttpBaseUrlInputSchema = /* @__PURE__ */ Schema.Struct({
  httpBaseUrl: Schema.String,
});

export const DesktopSshBearerRequestInputSchema = /* @__PURE__ */ Schema.Struct({
  httpBaseUrl: Schema.String,
  bearerToken: Schema.String,
});

export const DesktopSshBearerBootstrapInputSchema = /* @__PURE__ */ Schema.Struct({
  httpBaseUrl: Schema.String,
  credential: Schema.String,
});

export const DesktopSshPasswordPromptResolutionInputSchema = /* @__PURE__ */ (() =>
  Schema.Struct({
    requestId: Schema.String,
    password: Schema.NullOr(Schema.String),
  }))();

export const PersistedSavedEnvironmentRecordSchema = /* @__PURE__ */ (() =>
  Schema.Struct({
    environmentId: EnvironmentId,
    label: Schema.String,
    wsBaseUrl: Schema.String,
    httpBaseUrl: Schema.String,
    createdAt: Schema.String,
    lastConnectedAt: Schema.NullOr(Schema.String),
    desktopSsh: Schema.optionalKey(DesktopSshEnvironmentTargetSchema),
    relayManaged: Schema.optionalKey(
      Schema.Struct({
        relayUrl: Schema.String,
      }),
    ),
  }))();
export type PersistedSavedEnvironmentRecord = typeof PersistedSavedEnvironmentRecordSchema.Type;

export const DesktopServerExposureModeSchema = /* @__PURE__ */ Schema.Literals([
  "local-only",
  "network-accessible",
]);

export const DesktopServerExposureStateSchema = /* @__PURE__ */ (() =>
  Schema.Struct({
    mode: DesktopServerExposureModeSchema,
    endpointUrl: Schema.NullOr(Schema.String),
    advertisedHost: Schema.NullOr(Schema.String),
    tailscaleServeEnabled: Schema.Boolean,
    tailscaleServePort: Schema.Number,
  }))();

export const PickFolderOptionsSchema = /* @__PURE__ */ (() =>
  Schema.Struct({
    initialPath: Schema.optionalKey(Schema.NullOr(Schema.String)),
    targetEnvironmentId: Schema.optionalKey(Schema.String),
  }))();

export const PickedThemeFileSchema = /* @__PURE__ */ Schema.Struct({
  name: Schema.String,
  size: Schema.Number,
  text: Schema.String,
});

export const DesktopWslDistroSchema = /* @__PURE__ */ (() =>
  Schema.Struct({
    name: Schema.String,
    isDefault: Schema.Boolean,
    version: Schema.Literals([1, 2]),
  }))();

export const DesktopWslStateSchema = /* @__PURE__ */ (() =>
  Schema.Struct({
    enabled: Schema.Boolean,
    distro: Schema.NullOr(Schema.String),
    available: Schema.Boolean,
    wslOnly: Schema.Boolean,
    distros: Schema.Array(DesktopWslDistroSchema),
    preflightError: Schema.NullOr(Schema.String),
  }))();

export const DesktopPreviewColorSchemeSchema: Schema.Codec<DesktopPreviewColorScheme> =
  /* @__PURE__ */ Schema.Literals(["system", "light", "dark"]);

export const FAVICON_DATA_URL_MAX_LENGTH = 8192;
export const FAVICON_CAPTURED_AT_MAX = 8_640_000_000_000_000;

export const DesktopPreviewTabIdSchema = /* @__PURE__ */ (() =>
  Schema.String.check(Schema.isTrimmed()).check(Schema.isNonEmpty()))();

export const DesktopPreviewRecordingInputSchema = /* @__PURE__ */ (() =>
  Schema.Union([
    Schema.Struct({
      type: Schema.Literal("pointer"),
      phase: Schema.Literals(["move", "down", "up", "click"]),
      x: Schema.Finite,
      y: Schema.Finite,
      width: Schema.Finite.check(Schema.isGreaterThan(0)),
      height: Schema.Finite.check(Schema.isGreaterThan(0)),
    }),
    Schema.Struct({
      type: Schema.Literal("key"),
      label: Schema.NullOr(Schema.String.check(Schema.isMaxLength(100))),
      held: Schema.Boolean,
      width: Schema.Finite.check(Schema.isGreaterThan(0)),
    }),
    Schema.Struct({ type: Schema.Literal("clear") }),
  ]))();
export type DesktopPreviewRecordingInput = typeof DesktopPreviewRecordingInputSchema.Type;
export interface DesktopPreviewRecordingInputEvent {
  readonly tabId: string;
  readonly input: DesktopPreviewRecordingInput;
}

export const DesktopPreviewWebviewConfigSchema: Schema.Codec<DesktopPreviewWebviewConfig> =
  /* @__PURE__ */ (() =>
    Schema.Struct({
      partition: Schema.String,
      webPreferences: Schema.String,
      preloadUrl: Schema.NullOr(Schema.String),
    }))();

export const DesktopPreviewAnnotationThemeSchema: Schema.Codec<DesktopPreviewAnnotationTheme> =
  /* @__PURE__ */ (() =>
    Schema.Struct({
      colorScheme: Schema.Literals(["light", "dark"]),
      radius: Schema.String,
      background: Schema.String,
      foreground: Schema.String,
      popover: Schema.String,
      popoverForeground: Schema.String,
      primary: Schema.String,
      primaryForeground: Schema.String,
      muted: Schema.String,
      mutedForeground: Schema.String,
      accent: Schema.String,
      accentForeground: Schema.String,
      border: Schema.String,
      input: Schema.String,
      ring: Schema.String,
      fontSans: Schema.String,
      fontMono: Schema.String,
    }))();

export const DesktopPreviewRecordingArtifactSchema: Schema.Codec<DesktopPreviewRecordingArtifact> =
  /* @__PURE__ */ Schema.Struct({
    id: Schema.String,
    tabId: DesktopPreviewTabIdSchema,
    path: Schema.String,
    mimeType: Schema.String,
    sizeBytes: Schema.Int,
    createdAt: Schema.String,
  });

export const DesktopPreviewScreenshotArtifactSchema: Schema.Codec<DesktopPreviewScreenshotArtifact> =
  /* @__PURE__ */ (() =>
    Schema.Struct({
      id: Schema.String,
      tabId: DesktopPreviewTabIdSchema,
      path: Schema.String,
      mimeType: Schema.Literal("image/png"),
      sizeBytes: Schema.Int,
      createdAt: Schema.String,
    }))();
export const PreviewAnnotationSubmissionSchema: Schema.Codec<PreviewAnnotationSubmission> =
  /* @__PURE__ */ Schema.Literals(["attach", "send"]);
export const PreviewAnnotationSubmissionResultSchema: Schema.Codec<PreviewAnnotationSubmissionResult> =
  /* @__PURE__ */ (() =>
    Schema.Struct({
      annotation: PreviewAnnotationPayloadSchema,
      submission: PreviewAnnotationSubmissionSchema,
      screenshotFailed: Schema.optionalKey(Schema.Boolean),
    }))();

export const DesktopPreviewTabInputSchema = /* @__PURE__ */ Schema.Struct({
  tabId: DesktopPreviewTabIdSchema,
});

/** Apply zoom and color scheme at creation to avoid flashing browser defaults. */
export const DesktopPreviewCreateTabInputSchema = /* @__PURE__ */ (() =>
  Schema.Struct({
    tabId: DesktopPreviewTabIdSchema,
    zoomFactor: Schema.optional(Schema.Number.check(Schema.isGreaterThan(0))),
    colorScheme: Schema.optional(DesktopPreviewColorSchemeSchema),
    serverTab: Schema.optional(
      Schema.Struct({ threadId: TrimmedNonEmptyString, tabId: TrimmedNonEmptyString }),
    ),
  }))();

export const DesktopPreviewRegisterWebviewInputSchema = /* @__PURE__ */ (() =>
  Schema.Struct({
    tabId: DesktopPreviewTabIdSchema,
    webContentsId: Schema.Int.check(Schema.isGreaterThan(0)),
  }))();

export const DesktopPreviewNavigateInputSchema = /* @__PURE__ */ Schema.Struct({
  tabId: DesktopPreviewTabIdSchema,
  url: Schema.String,
});

export const DesktopPreviewConfigInputSchema = /* @__PURE__ */ (() =>
  Schema.Struct({
    environmentId: EnvironmentId,
    /** Main must derive the partition to ensure its session has UA rewrites and permission handlers. */
    profileId: Schema.optional(BrowserProfileId),
    /** Carry the partition's loopback traffic to the environment instead of this machine. */
    tunnelLoopback: Schema.optional(Schema.Boolean),
  }))();

export const DesktopPreviewTunnelAccessResolutionInputSchema = /* @__PURE__ */ (() =>
  Schema.Struct({
    requestId: Schema.String,
    /** The environment's tunnel WebSocket URL with its ticket, or null when it cannot be reached. */
    url: Schema.NullOr(Schema.String),
  }))();

/** A loopback port of another environment, reachable on this machine's 127.0.0.1. */
export const DesktopPortForwardSchema = /* @__PURE__ */ Schema.Struct({
  environmentId: EnvironmentId,
  remotePort: PortSchema,
  /** The same as `remotePort` unless that port was taken here. */
  localPort: PortSchema,
});
export type DesktopPortForward = typeof DesktopPortForwardSchema.Type;

export const DesktopSharesLoopbackInputSchema = /* @__PURE__ */ Schema.Struct({
  environmentId: EnvironmentId,
});

export const DesktopPortForwardInputSchema = /* @__PURE__ */ Schema.Struct({
  environmentId: EnvironmentId,
  remotePort: PortSchema,
});

export const DesktopPreviewClearDataInputSchema = /* @__PURE__ */ (() =>
  Schema.Struct({
    environmentId: EnvironmentId,
    /** Omit to clear every profile; otherwise only this profile's partition. */
    profileId: Schema.optional(BrowserProfileId),
  }))();

export const DesktopPreviewSetColorSchemeInputSchema = /* @__PURE__ */ Schema.Struct({
  tabId: DesktopPreviewTabIdSchema,
  colorScheme: DesktopPreviewColorSchemeSchema,
});

export const DesktopPreviewSetZoomFactorInputSchema = /* @__PURE__ */ (() =>
  Schema.Struct({
    tabId: DesktopPreviewTabIdSchema,
    zoomFactor: Schema.Number.check(Schema.isGreaterThan(0)),
  }))();

export const DesktopPreviewFindInPageInputSchema = /* @__PURE__ */ (() =>
  Schema.Struct({
    tabId: DesktopPreviewTabIdSchema,
    text: Schema.NonEmptyString.check(Schema.isMaxLength(1000)),
    forward: Schema.Boolean,
    newSession: Schema.Boolean,
  }))();

export const DesktopPreviewSetAudioMutedInputSchema = /* @__PURE__ */ Schema.Struct({
  tabId: DesktopPreviewTabIdSchema,
  audioMuted: Schema.Boolean,
});

export const DesktopPreviewSetShownInputSchema = /* @__PURE__ */ Schema.Struct({
  tabId: DesktopPreviewTabIdSchema,
  shown: Schema.Boolean,
});

export const DesktopPreviewSetCaptureDrawnInputSchema = /* @__PURE__ */ Schema.Struct({
  tabId: DesktopPreviewTabIdSchema,
  drawn: Schema.Boolean,
});

export const DesktopPreviewAnnotationThemeInputSchema = /* @__PURE__ */ Schema.Struct({
  theme: DesktopPreviewAnnotationThemeSchema,
});

export const DesktopPreviewAnnotationSendEnabledInputSchema = /* @__PURE__ */ Schema.Struct({
  tabId: DesktopPreviewTabIdSchema,
  enabled: Schema.Boolean,
});

export const DesktopPreviewArtifactInputSchema = /* @__PURE__ */ (() =>
  Schema.Struct({
    path: Schema.String.check(Schema.isTrimmed()).check(Schema.isNonEmpty()),
  }))();

export const DesktopPreviewReadArtifactInputSchema = /* @__PURE__ */ (() =>
  Schema.Struct({
    artifactId: Schema.String.check(Schema.isTrimmed()).check(Schema.isNonEmpty()),
    maxBytes: Schema.Int.check(Schema.isGreaterThan(0)),
  }))();

export const DesktopPreviewRecordingSaveInputSchema = /* @__PURE__ */ (() =>
  Schema.Struct({
    tabId: DesktopPreviewTabIdSchema,
    mimeType: Schema.String.check(Schema.isTrimmed()).check(Schema.isNonEmpty()),
    data: Schema.Uint8Array,
  }))();

export const DesktopMediaReadSchema = /* @__PURE__ */ Schema.Struct({
  status: Schema.Number,
  mimeType: Schema.String,
  data: Schema.Uint8Array,
});
export type DesktopMediaRead = typeof DesktopMediaReadSchema.Type;

export const DesktopCopyFileInputSchema = /* @__PURE__ */ (() =>
  Schema.Struct({
    /** Where `path` is; both are null for media that is not a file of an environment. */
    environmentId: Schema.NullOr(Schema.String),
    path: Schema.NullOr(Schema.String),
    /** Serves the same file, for one that is not on this computer. */
    url: Schema.String,
    name: Schema.String,
  }))();
export type DesktopCopyFileInput = typeof DesktopCopyFileInputSchema.Type;

/** `superseded`: a newer copy took over the clipboard before this one finished. */
export const DesktopCopyFileResultSchema = /* @__PURE__ */ Schema.Literals([
  "copied",
  "superseded",
  "fetch-failed",
  "web-page",
  "write-failed",
  "clipboard-failed",
]);
export type DesktopCopyFileResult = typeof DesktopCopyFileResultSchema.Type;

/** `value` is the resolved locale from `prepare` and the transcript from `transcribe`. */
export const DesktopAppleSpeechResultSchema = /* @__PURE__ */ (() =>
  Schema.Union([
    Schema.Struct({ ok: Schema.Literal(true), value: Schema.String }),
    Schema.Struct({
      ok: Schema.Literal(false),
      code: Schema.Literals(["unavailable", "unsupported-locale", "failed"]),
    }),
  ]))();
export type DesktopAppleSpeechResult = typeof DesktopAppleSpeechResultSchema.Type;

export const DesktopAppleSpeechTranscribeInputSchema = /* @__PURE__ */ (() =>
  Schema.Struct({
    locale: Schema.String.check(Schema.isMaxLength(64)),
    // 16 kHz mono Float32 PCM.
    pcm: Schema.Uint8Array,
  }))();

export const SystemSettingsPaneSchema = /* @__PURE__ */ Schema.Literals(["full-disk-access"]);
export type SystemSettingsPane = typeof SystemSettingsPaneSchema.Type;

export interface DesktopBridge {
  isCustomFrontend?: () => boolean;
  restoreBundledFrontend?: () => Promise<void>;
  chooseCustomFrontend?: () => Promise<void>;
  readonly connectConfig?: {
    readonly clerkPublishableKey: string;
    readonly clerkJwtTemplate: string;
    readonly relayUrl: string;
  } | null;
  getAppBranding: () => DesktopAppBranding | null;
  getDatabaseMigrationProgress?: () => Promise<DatabaseMigrationProgress | null>;
  /** `null` until the desktop host has read the login shell's environment; ask again later. */
  getRelayTelemetryEnabled: () => boolean | null;
  getPathForFile: (file: File) => string;
  getClientPlatform: () => string;
  restartAudioService?: () => Promise<boolean>;
  setNotificationBadge: (badge: { count: number; image: string | null }) => Promise<void>;
  onNotificationBadgeClear: (listener: () => void) => () => void;
  onSystemResume: (listener: () => void) => () => void;
  onTrackpadScrollBegin: (listener: () => void) => () => void;
  onTrackpadScrollEnd: (listener: () => void) => () => void;
  /**
   * Renderer `window.focus()` cannot raise an Electron window, and on Wayland
   * only the main process can spend a notification click's activation token.
   */
  revealWindow: () => Promise<void>;
  /**
   * A thread pop-out is an empty window this page draws into. The main process refuses
   * `window.open`, so this lets the next `window.open("about:blank", name)` through.
   */
  allowThreadPopout: (name: string) => Promise<void>;
  revealThreadPopout: (name: string) => Promise<void>;
  /**
   * The OS locale as a BCP-47 tag, which the renderer cannot read for itself:
   * the packaged app ships only the `en-US` Chromium locale pak, so
   * `navigator.language` and the default `Intl` locale are pinned to `en-US`
   * regardless of OS settings.
   */
  getSystemLocale: () => string | null;
  /** The OS's preferred languages, most preferred first; `navigator.languages` is pinned like the locale. */
  getPreferredSystemLanguages: () => readonly string[];
  /** False when the OS turned off middle-click PRIMARY paste (`gtk-enable-primary-paste`). */
  getPrimaryPasteEnabled?: () => boolean;
  getLocalEnvironmentBootstraps: () => readonly DesktopEnvironmentBootstrap[];
  getLocalEnvironmentEnabled: () => boolean;
  setLocalEnvironmentEnabled: (enabled: boolean) => Promise<void>;
  /** The environment ID recorded in this app's T3 home, such as its own machine's background service. */
  getHostEnvironmentId?: () => Promise<string | null>;
  getLocalEnvironmentBearerToken: () => Promise<string>;
  getClientSettings: () => Promise<ClientSettings | null>;
  setClientSettings: (settings: ClientSettings) => Promise<void>;
  getConnectionCatalog: () => Promise<string | null>;
  setConnectionCatalog: (catalog: string, sshTunnelClaim?: string) => Promise<boolean>;
  discoverSshHosts: () => Promise<readonly DesktopDiscoveredSshHost[]>;
  resolveSshHost: (alias: string) => Promise<DesktopSshEnvironmentTarget>;
  requestSnapShotPermissions: (includeAccessibility: boolean) => Promise<void>;
  getSnapShotState: () => Promise<DesktopSnapShotState>;
  setupSnapShot: (action: DesktopSnapShotSetupAction) => Promise<void>;
  previewSnapShotConfig: (
    request: DesktopCaptureConfigRequest,
  ) => Promise<DesktopCaptureConfigPreview | null>;
  applySnapShotConfig: (previewId: string) => Promise<DesktopCaptureConfigApplied>;
  checkSnapShotShortcut: (
    shortcut: SnapShotShortcut,
  ) => Promise<DesktopSnapShotShortcutAvailability>;
  setSnapShotShortcutSuppressed: (suppressed: boolean) => Promise<void>;
  listPendingSnapShots: () => Promise<readonly DesktopPendingSnapShot[]>;
  readSnapShot: (id: string) => Promise<DesktopSnapShot>;
  setSnapShotAnimationDestination: (
    destination: DesktopSnapShotAnimationDestination,
  ) => Promise<void>;
  dismissSnapShotAnimation: (id: DesktopSnapShotId) => Promise<void>;
  acknowledgeSnapShot: (id: string) => Promise<void>;
  ensureSshEnvironment: (
    target: DesktopSshEnvironmentTarget,
    options?: DesktopSshEnvironmentEnsureOptions,
  ) => Promise<DesktopSshEnvironmentBootstrap>;
  releaseSshTunnelClaim: (claim: string) => Promise<void>;
  disconnectSshEnvironment: (target: DesktopSshEnvironmentTarget) => Promise<void>;
  fetchSshEnvironmentDescriptor: (httpBaseUrl: string) => Promise<ExecutionEnvironmentDescriptor>;
  bootstrapSshBearerSession: (
    httpBaseUrl: string,
    credential: string,
  ) => Promise<AuthAccessTokenResult>;
  fetchSshSessionState: (httpBaseUrl: string, bearerToken: string) => Promise<AuthSessionState>;
  onSshPasswordPrompt: (listener: (request: DesktopSshPasswordPromptRequest) => void) => () => void;
  /** Fires with a prompt's request id once it is answered, cancelled, expired or abandoned. */
  onSshPasswordPromptSettled: (listener: (requestId: string) => void) => () => void;
  resolveSshPasswordPrompt: (requestId: string, password: string | null) => Promise<void>;
  getServerExposureState: () => Promise<DesktopServerExposureState>;
  setServerExposureMode: (mode: DesktopServerExposureMode) => Promise<DesktopServerExposureState>;
  setTailscaleServeEnabled: (input: {
    readonly enabled: boolean;
    readonly port?: number;
  }) => Promise<DesktopServerExposureState>;
  getAdvertisedEndpoints: () => Promise<readonly AdvertisedEndpoint[]>;
  getWslState: () => Promise<DesktopWslState>;
  setWslBackendEnabled: (enabled: boolean) => Promise<DesktopWslState>;
  setWslDistro: (distro: string | null) => Promise<DesktopWslState>;
  setWslOnly: (enabled: boolean) => Promise<DesktopWslState>;
  pickFolder: (options?: PickFolderOptions) => Promise<string | null>;
  /** Maps a Windows path to the one a local backend (`primary` or `wsl:…`) sees; null when it cannot. */
  toLocalBackendPath: (backendId: string, windowsPath: string) => Promise<string | null>;
  pickProjectFavicon: (initialPath?: string) => Promise<string | null>;
  pickThemeFiles: () => Promise<readonly PickedThemeFile[] | null>;
  setTheme: (theme: DesktopTheme) => Promise<void>;
  showContextMenu: <T extends string>(
    items: readonly ContextMenuItem<T>[],
    position?: { x: number; y: number },
    source?: ContextMenuSource,
  ) => Promise<T | null>;
  receiveProviderAuthCallback: (authorizationUrl: string) => Promise<string>;
  cancelProviderAuthCallback: (authorizationUrl: string) => Promise<void>;
  startFileDrag: (input: { environmentId: EnvironmentId; path: string }) => Promise<boolean>;
  openExternal: (url: string) => Promise<boolean>;
  /** Reads http(s) media in the main process, outside renderer CORS and CSP; null on network failure. */
  readMedia: (url: string) => Promise<DesktopMediaRead | null>;
  /** Writes a PNG from the main process; the renderer's clipboard rejects writes while the window is unfocused. */
  writeClipboardPng: (png: Uint8Array) => Promise<void>;
  /** Puts a file itself on the OS clipboard; absent in desktop versions without it. */
  copyFile?: (input: DesktopCopyFileInput) => Promise<DesktopCopyFileResult>;
  /** Consumes a native Ctrl+V in a WSL desktop window when Chromium supplied no paste data. */
  takeWslImagePaste?: () => Promise<Uint8Array | null>;
  openSystemSettings: (pane: SystemSettingsPane) => Promise<boolean>;
  checkSystemPermission: (pane: SystemSettingsPane) => Promise<boolean>;
  probeRemoteEditors: () => Promise<readonly EditorId[]>;
  /**
   * Pastes the clipboard in the focused page of the main window, or of the thread pop-out
   * `threadPopoutName`. Does nothing when another window has the keyboard by then.
   */
  pasteAsText: (threadPopoutName?: string) => Promise<void>;
  onMenuAction: (listener: (action: string) => void) => () => void;
  onSnapShotEvent: (listener: (event: DesktopSnapShotEvent) => void) => () => void;
  onQuitShortcut: (listener: (event: QuitShortcutHintEvent) => void) => () => void;
  getWindowFullscreenState: () => boolean;
  /** Hears the main window, or only the thread pop-out `threadPopoutName`. */
  onWindowFullscreenStateChange: (
    listener: (fullscreen: boolean) => void,
    threadPopoutName?: string,
  ) => () => void;
  getWindowZoomFactor: () => number;
  /** Whether the main window is minimized or hidden, which its page cannot see while a pop-out is open. */
  onWindowHiddenStateChange: (listener: (hidden: boolean) => void) => () => void;
  getUpdateState: () => Promise<DesktopUpdateState>;
  /** `minimumVersion` is a track switch's checked release; nothing older is offered after. */
  setUpdateChannel: (
    channel: DesktopUpdateChannel,
    minimumVersion?: string,
  ) => Promise<DesktopUpdateState>;
  checkForUpdate: () => Promise<DesktopUpdateCheckResult>;
  downloadUpdate: () => Promise<DesktopUpdateActionResult>;
  /** With a version, installs only that downloaded build. */
  installUpdate: (expectedVersion?: string) => Promise<DesktopUpdateActionResult>;
  onUpdateState: (listener: (state: DesktopUpdateState) => void) => () => void;
  cliCommand: {
    getState: () => Promise<DesktopCliCommandState>;
    install: () => Promise<DesktopCliCommandState>;
    uninstall: () => Promise<DesktopCliCommandState>;
    addToPath: () => Promise<DesktopCliCommandState>;
  };
  webLinks: {
    setReady: (ready: boolean) => Promise<void>;
    onOpen: (listener: (url: string) => void) => () => void;
  };
  appActivation: {
    setReady: (ready: boolean) => Promise<void>;
    complete: (response: DesktopAppActivationResponse) => Promise<void>;
    onRequest: (listener: (request: DesktopAppActivationRequest) => void) => () => void;
  };
  preview: DesktopPreviewBridge;
  /** On-device dictation through macOS 26 SpeechAnalyzer; absent in older desktop builds. */
  appleSpeech?: {
    supportedLocales: () => Promise<readonly string[]>;
    prepare: (locale: string) => Promise<DesktopAppleSpeechResult>;
    transcribe: (input: { locale: string; pcm: Uint8Array }) => Promise<DesktopAppleSpeechResult>;
  };
}

/** Renderer callback invoked by Electron with a fresh user gesture before display-media capture. */
export const DESKTOP_PREVIEW_RECORDING_CAPTURE_TRIGGER = "__t3DesktopPreviewRecordingCapture";

/**
 * Dictation for the annotation editor drawn inside a preview guest. The guest only shows
 * controls and forwards trusted user gestures; the renderer records, with its consent
 * checks, and publishes state back. `shortcuts` are the dictation chords in effect.
 */
export const DesktopPreviewAnnotationVoiceConfigSchema = /* @__PURE__ */ (() =>
  Schema.Struct({
    sessionId: Schema.String.check(Schema.isMaxLength(64)),
    shortcuts: Schema.Array(KeybindingShortcut).check(Schema.isMaxLength(16)),
  }))();
export type DesktopPreviewAnnotationVoiceConfig =
  typeof DesktopPreviewAnnotationVoiceConfigSchema.Type;

export const DesktopPreviewAnnotationVoiceEventSchema = /* @__PURE__ */ (() =>
  Schema.Struct({
    sessionId: Schema.String.check(Schema.isMaxLength(64)),
    text: Schema.String.check(Schema.isMaxLength(100_000)),
    cursor: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
    selectionEnd: Schema.optional(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
    action: Schema.Literals([
      "sync",
      "start",
      "stop",
      "cancel",
      "skip",
      "settings",
      "key",
      "focus",
      "blur",
    ]),
    keyboard: Schema.optional(
      Schema.Struct({
        type: Schema.Literals(["keydown", "keyup"]),
        key: Schema.String.check(Schema.isMaxLength(32)),
        code: Schema.String.check(Schema.isMaxLength(64)),
        metaKey: Schema.Boolean,
        ctrlKey: Schema.Boolean,
        shiftKey: Schema.Boolean,
        altKey: Schema.Boolean,
        repeat: Schema.Boolean,
      }),
    ),
  }))();
export type DesktopPreviewAnnotationVoiceEvent =
  typeof DesktopPreviewAnnotationVoiceEventSchema.Type;

export const DesktopPreviewAnnotationVoiceStateSchema = /* @__PURE__ */ (() =>
  Schema.Struct({
    tabId: DesktopPreviewTabIdSchema,
    sessionId: Schema.String.check(Schema.isMaxLength(64)),
    available: Schema.Boolean,
    phase: Schema.Literals([
      "idle",
      "preparing",
      "recording",
      "transcribing",
      "post-processing",
      "error",
    ]),
    status: Schema.NullOr(Schema.String),
    errorAction: Schema.NullOr(Schema.Literals(["retry", "settings"])),
    preview: Schema.NullOr(Schema.String),
    level: Schema.Number,
    shortcutLabel: Schema.NullOr(Schema.String),
    freezesEditor: Schema.Boolean,
    blocksSubmission: Schema.Boolean,
    draft: Schema.NullOr(Schema.Struct({ text: Schema.String, cursor: Schema.Int })),
  }))();
export type DesktopPreviewAnnotationVoiceState =
  typeof DesktopPreviewAnnotationVoiceStateSchema.Type;

export const DesktopPreviewPickElementInputSchema = /* @__PURE__ */ (() =>
  Schema.Struct({
    tabId: DesktopPreviewTabIdSchema,
    voice: Schema.optional(DesktopPreviewAnnotationVoiceConfigSchema),
  }))();

export interface DesktopPreviewBridge {
  setForwardedShortcuts: (shortcuts: ReadonlyArray<PreviewForwardedShortcut>) => Promise<void>;
  createTab: (tabId: string, defaults?: DesktopPreviewTabDefaults) => Promise<void>;
  closeTab: (tabId: string) => Promise<void>;
  registerWebview: (tabId: string, webContentsId: number) => Promise<void>;
  navigate: (tabId: string, url: string) => Promise<void>;
  goBack: (tabId: string) => Promise<void>;
  goForward: (tabId: string) => Promise<void>;
  refresh: (tabId: string) => Promise<void>;
  stopLoading: (tabId: string) => Promise<void>;
  zoomIn: (tabId: string) => Promise<void>;
  zoomOut: (tabId: string) => Promise<void>;
  resetZoom: (tabId: string) => Promise<void>;
  setZoomFactor: (tabId: string, zoomFactor: number) => Promise<void>;
  hardReload: (tabId: string) => Promise<void>;
  setColorScheme: (tabId: string, colorScheme: DesktopPreviewColorScheme) => Promise<void>;
  setAudioMuted: (tabId: string, audioMuted: boolean) => Promise<void>;
  findInPage: (
    tabId: string,
    text: string,
    options: { forward: boolean; newSession: boolean },
  ) => Promise<void>;
  stopFindInPage: (tabId: string) => Promise<void>;
  /** Tells the tab's server whether its webview is on screen. */
  setShown: (tabId: string, shown: boolean) => Promise<void>;
  /** Tells the tab's server whether its webview is drawn at full detail for a capture. */
  setCaptureDrawn: (tabId: string, drawn: boolean) => Promise<void>;
  /** Closes DevTools when they are already open. */
  openDevTools: (tabId: string) => Promise<void>;
  closeDevTools: (tabId: string) => Promise<void>;
  clearCookies: (environmentId: EnvironmentId, profileId?: string) => Promise<void>;
  clearCache: (environmentId: EnvironmentId, profileId?: string) => Promise<void>;
  getPreviewConfig: (
    environmentId: EnvironmentId,
    profileId?: string,
    tunnelLoopback?: boolean,
  ) => Promise<DesktopPreviewWebviewConfig>;
  /** Main asks for an environment's tunnel URL once per connection a tunnelled page opens. */
  onTunnelAccessRequest: (
    listener: (request: DesktopPreviewTunnelAccessRequest) => void,
  ) => () => void;
  resolveTunnelAccess: (requestId: string, url: string | null) => Promise<void>;
  /** Forwards an environment's loopback port to this machine until stopped or the app quits. */
  forwardPort: (environmentId: EnvironmentId, remotePort: number) => Promise<DesktopPortForward>;
  stopPortForward: (environmentId: EnvironmentId, remotePort: number) => Promise<void>;
  listPortForwards: () => Promise<ReadonlyArray<DesktopPortForward>>;
  /** Whether the environment runs on this machine, where its ports need no forward. */
  sharesLoopback: (environmentId: EnvironmentId) => Promise<boolean>;
  onPortForwards: (listener: (forwards: ReadonlyArray<DesktopPortForward>) => void) => () => void;
  listBrowserImportSources: () => Promise<ReadonlyArray<BrowserImportSource>>;
  importBrowserCookies: (input: {
    readonly environmentId: EnvironmentId;
    readonly sourceId: BrowserImportSourceId;
    readonly sourceProfileDirectory: string;
    readonly targetProfileId: string;
  }) => Promise<BrowserImportResult>;
  setAnnotationTheme: (theme: DesktopPreviewAnnotationTheme) => Promise<void>;
  setAnnotationSendEnabled: (tabId: string, enabled: boolean) => Promise<void>;
  annotationVoice: {
    onEvent: (
      listener: (tabId: string, event: DesktopPreviewAnnotationVoiceEvent) => void,
    ) => () => void;
    update: (state: DesktopPreviewAnnotationVoiceState) => Promise<void>;
  };
  /** Resolves with the annotation and attach/send intent, or null on cancellation. Rejects if activation fails. */
  pickElement: (
    tabId: string,
    voice?: DesktopPreviewAnnotationVoiceConfig,
  ) => Promise<PreviewAnnotationSubmissionResult | null>;
  cancelPickElement: (tabId: string) => Promise<void>;
  captureScreenshot: (
    tabId: string,
  ) => Promise<DesktopPreviewScreenshotArtifact | PreviewCaptureFailureEncoded>;
  revealArtifact: (path: string) => Promise<void>;
  copyArtifactToClipboard: (path: string) => Promise<void>;
  /** Reads a capture this app saved, by its artifact id; rejects files over `maxBytes`. */
  readArtifact: (artifactId: string, maxBytes: number) => Promise<Uint8Array>;
  pictureInPicture: {
    open: (tabId: string) => Promise<void>;
    close: (tabId: string) => Promise<void>;
  };
  recording: {
    onInput: (listener: (event: DesktopPreviewRecordingInputEvent) => void) => () => void;
    startScreencast: (tabId: string) => Promise<void | PreviewCaptureFailureEncoded>;
    stopScreencast: (tabId: string) => Promise<void>;
    save: (
      tabId: string,
      mimeType: string,
      data: Uint8Array,
    ) => Promise<DesktopPreviewRecordingArtifact>;
  };
  onStateChange: (listener: (tabId: string, state: DesktopPreviewTabState) => void) => () => void;
  onPointerEvent: (listener: (event: DesktopPreviewPointerEvent) => void) => () => void;
  onOpenLink: (listener: (event: DesktopPreviewOpenLinkEvent) => void) => () => void;
  onFindResult: (listener: (event: DesktopPreviewFindResultEvent) => void) => () => void;
}

export interface LocalApi {
  dialogs: {
    pickFolder: (options?: PickFolderOptions) => Promise<string | null>;
    confirm: (message: string, options?: ConfirmDialogOptions) => Promise<boolean>;
  };
  shell: {
    openExternal: (url: string) => Promise<void>;
    openSystemSettings: (pane: SystemSettingsPane) => Promise<void>;
  };
  contextMenu: {
    show: <T extends string>(
      items: readonly ContextMenuItem<T>[],
      position?: { x: number; y: number },
      source?: ContextMenuSource,
      options?: { minWidth: number },
    ) => Promise<T | null>;
    close: () => Promise<void>;
  };
  persistence: {
    getClientSettings: () => Promise<ClientSettings | null>;
    setClientSettings: (settings: ClientSettings) => Promise<void>;
  };
}
