import { HostPressure } from "./resourceTelemetryCore.ts";
import * as Schema from "effect/Schema";
import {
  NonBlankString,
  TrimmedNonEmptyString,
  NonNegativeInt,
  PositiveInt,
} from "./baseSchemas.ts";
import { HostPowerSnapshot } from "./background.ts";
import { DesktopUpdateStateSchema, DesktopUpdateChannelSchema } from "./ipc.ts";

export const RESOURCE_MONITOR_PROTOCOL_VERSION = 3 as const;

export const CALM_HOST_PRESSURE: HostPressure = {
  memory: "none",
  cpu: "none",
  io: "none",
  disk: "none",
  diskFreeBytes: null,
  heaviestAgents: [],
};

export const HostDiskSnapshot = /* @__PURE__ */ (() =>
  Schema.Struct({
    /** Mount point or drive root, such as `/`, `/work`, `/Volumes/External`, or `C:\`. */
    mount: NonBlankString,
    /** Volume label when distinct from the mount path, such as `Samsung T7` or `Windows`. */
    label: Schema.optionalKey(TrimmedNonEmptyString),
    freeBytes: NonNegativeInt,
    totalBytes: NonNegativeInt,
    /** True when T3 Code keeps its data or worktrees on this volume. */
    isT3Storage: Schema.optionalKey(Schema.Boolean),
    /** A Windows drive mounted in WSL can also hold the distro's virtual disk. */
    isWslDrive: Schema.optionalKey(Schema.Boolean),
  }))();
export type HostDiskSnapshot = typeof HostDiskSnapshot.Type;

export const HostResourcesSnapshot = /* @__PURE__ */ (() =>
  Schema.Struct({
    sampledAt: NonNegativeInt,
    cpuUtilization: Schema.NullOr(
      Schema.Number.check(Schema.isBetween({ minimum: 0, maximum: 1 })),
    ),
    cpuCount: NonNegativeInt,
    availableMemoryBytes: NonNegativeInt,
    totalMemoryBytes: NonNegativeInt,
    /** Absent from older servers. */
    diskFreeBytes: Schema.optionalKey(Schema.NullOr(NonNegativeInt)),
    diskTotalBytes: Schema.optionalKey(Schema.NullOr(NonNegativeInt)),
    /** Mounted local storage volumes on the host; absent from older servers or when unreadable. */
    disks: Schema.optionalKey(Schema.Array(HostDiskSnapshot)),
  }))();
export type HostResourcesSnapshot = typeof HostResourcesSnapshot.Type;

export const ResourceTelemetryIoSemantics = /* @__PURE__ */ Schema.Literals([
  "storage",
  "logical",
  "all-io",
  "unavailable",
]);
export type ResourceTelemetryIoSemantics = typeof ResourceTelemetryIoSemantics.Type;

export const ResourceTelemetryProcessCategory = /* @__PURE__ */ Schema.Literals([
  "server",
  "server-child",
  "provider-root",
  "terminal-root",
  "electron-main",
  "electron-renderer",
  "electron-gpu",
  "electron-utility",
  "resource-monitor",
  "unknown-t3",
]);
export type ResourceTelemetryProcessCategory = typeof ResourceTelemetryProcessCategory.Type;

export const ResourceTelemetrySourceStatus = /* @__PURE__ */ Schema.Literals([
  "starting",
  "healthy",
  "degraded",
  "unavailable",
  "stopped",
]);
export type ResourceTelemetrySourceStatus = typeof ResourceTelemetrySourceStatus.Type;

export const ResourceTelemetryProcessIdentity = /* @__PURE__ */ Schema.Struct({
  pid: PositiveInt,
  startTimeMs: NonNegativeInt,
});
export type ResourceTelemetryProcessIdentity = typeof ResourceTelemetryProcessIdentity.Type;

export const ResourceMonitorExternalProcess = /* @__PURE__ */ (() =>
  Schema.Struct({
    pid: PositiveInt,
    startTimeMs: Schema.optionalKey(NonNegativeInt),
  }))();
export type ResourceMonitorExternalProcess = typeof ResourceMonitorExternalProcess.Type;

export const ResourceMonitorCapabilities = /* @__PURE__ */ (() =>
  Schema.Struct({
    cumulativeCpuTime: Schema.Boolean,
    currentCpuPercent: Schema.Boolean,
    residentMemory: Schema.Boolean,
    virtualMemory: Schema.Boolean,
    ioBytes: Schema.Boolean,
    processStartTime: Schema.Boolean,
    processTree: Schema.Boolean,
    processIdentities: Schema.optionalKey(Schema.Boolean),
    processFootprints: Schema.optionalKey(Schema.Boolean),
  }))();
export type ResourceMonitorCapabilities = typeof ResourceMonitorCapabilities.Type;

export const ResourceMonitorProcessSample = /* @__PURE__ */ (() =>
  Schema.Struct({
    pid: PositiveInt,
    ppid: NonNegativeInt,
    startTimeMs: NonNegativeInt,
    runTimeMs: NonNegativeInt,
    name: Schema.String,
    command: Schema.String,
    electronRole: Schema.optionalKey(Schema.Literals(["renderer", "gpu"])),
    status: Schema.String,
    cpuPercent: Schema.Number,
    cpuTimeMs: NonNegativeInt,
    residentBytes: NonNegativeInt,
    virtualBytes: NonNegativeInt,
    ioReadBytes: NonNegativeInt,
    ioWriteBytes: NonNegativeInt,
    ioSemantics: Schema.Literals(["storage", "all-io"]),
  }))();
export type ResourceMonitorProcessSample = typeof ResourceMonitorProcessSample.Type;

export const ResourceMonitorConfigureCommand = /* @__PURE__ */ (() =>
  Schema.Struct({
    version: Schema.Literal(RESOURCE_MONITOR_PROTOCOL_VERSION),
    type: Schema.Literal("configure"),
    rootPid: PositiveInt,
    sampleIntervalMs: NonNegativeInt,
    externalProcesses: Schema.Array(ResourceMonitorExternalProcess),
  }))();
export type ResourceMonitorConfigureCommand = typeof ResourceMonitorConfigureCommand.Type;

export const ResourceMonitorSetExternalProcessesCommand = /* @__PURE__ */ (() =>
  Schema.Struct({
    version: Schema.Literal(RESOURCE_MONITOR_PROTOCOL_VERSION),
    type: Schema.Literal("setExternalProcesses"),
    processes: Schema.Array(ResourceMonitorExternalProcess),
  }))();
export type ResourceMonitorSetExternalProcessesCommand =
  typeof ResourceMonitorSetExternalProcessesCommand.Type;

export const ResourceMonitorSampleNowCommand = /* @__PURE__ */ (() =>
  Schema.Struct({
    version: Schema.Literal(RESOURCE_MONITOR_PROTOCOL_VERSION),
    type: Schema.Literal("sampleNow"),
    requestId: TrimmedNonEmptyString,
  }))();
export type ResourceMonitorSampleNowCommand = typeof ResourceMonitorSampleNowCommand.Type;

export const ResourceMonitorProcessTableCommand = /* @__PURE__ */ (() =>
  Schema.Struct({
    version: Schema.Literal(RESOURCE_MONITOR_PROTOCOL_VERSION),
    type: Schema.Literal("processTable"),
    identities: Schema.optionalKey(Schema.Boolean),
    footprints: Schema.optionalKey(Schema.Boolean),
    requestId: TrimmedNonEmptyString,
  }))();
export type ResourceMonitorProcessTableCommand = typeof ResourceMonitorProcessTableCommand.Type;

export const ResourceMonitorSetSampleIntervalCommand = /* @__PURE__ */ (() =>
  Schema.Struct({
    version: Schema.Literal(RESOURCE_MONITOR_PROTOCOL_VERSION),
    type: Schema.Literal("setSampleInterval"),
    sampleIntervalMs: NonNegativeInt,
  }))();
export type ResourceMonitorSetSampleIntervalCommand =
  typeof ResourceMonitorSetSampleIntervalCommand.Type;

export const ResourceMonitorSetStreamingCommand = /* @__PURE__ */ (() =>
  Schema.Struct({
    version: Schema.Literal(RESOURCE_MONITOR_PROTOCOL_VERSION),
    type: Schema.Literal("setStreaming"),
    enabled: Schema.Boolean,
  }))();
export type ResourceMonitorSetStreamingCommand = typeof ResourceMonitorSetStreamingCommand.Type;

export const ResourceMonitorReadHistoryCommand = /* @__PURE__ */ (() =>
  Schema.Struct({
    version: Schema.Literal(RESOURCE_MONITOR_PROTOCOL_VERSION),
    type: Schema.Literal("readHistory"),
    requestId: TrimmedNonEmptyString,
    windowMs: NonNegativeInt,
  }))();
export type ResourceMonitorReadHistoryCommand = typeof ResourceMonitorReadHistoryCommand.Type;

export const ResourceMonitorMemoryPressureCommand = /* @__PURE__ */ (() =>
  Schema.Struct({
    version: Schema.Literal(RESOURCE_MONITOR_PROTOCOL_VERSION),
    type: Schema.Literal("memoryPressure"),
    requestId: TrimmedNonEmptyString,
  }))();
export type ResourceMonitorMemoryPressureCommand = typeof ResourceMonitorMemoryPressureCommand.Type;

export const ResourceMonitorShutdownCommand = /* @__PURE__ */ (() =>
  Schema.Struct({
    version: Schema.Literal(RESOURCE_MONITOR_PROTOCOL_VERSION),
    type: Schema.Literal("shutdown"),
  }))();
export type ResourceMonitorShutdownCommand = typeof ResourceMonitorShutdownCommand.Type;

export const ResourceMonitorCommand = /* @__PURE__ */ Schema.Union([
  ResourceMonitorConfigureCommand,
  ResourceMonitorSetExternalProcessesCommand,
  ResourceMonitorSetSampleIntervalCommand,
  ResourceMonitorSetStreamingCommand,
  ResourceMonitorSampleNowCommand,
  ResourceMonitorProcessTableCommand,
  ResourceMonitorReadHistoryCommand,
  ResourceMonitorMemoryPressureCommand,
  ResourceMonitorShutdownCommand,
]);
export type ResourceMonitorCommand = typeof ResourceMonitorCommand.Type;

export const ResourceMonitorHelloEvent = /* @__PURE__ */ (() =>
  Schema.Struct({
    version: Schema.Literal(RESOURCE_MONITOR_PROTOCOL_VERSION),
    type: Schema.Literal("hello"),
    sidecarVersion: TrimmedNonEmptyString,
    sidecarPid: PositiveInt,
    platform: TrimmedNonEmptyString,
    arch: TrimmedNonEmptyString,
    capabilities: ResourceMonitorCapabilities,
  }))();
export type ResourceMonitorHelloEvent = typeof ResourceMonitorHelloEvent.Type;

export const ResourceMonitorSnapshotEvent = /* @__PURE__ */ (() =>
  Schema.Struct({
    version: Schema.Literal(RESOURCE_MONITOR_PROTOCOL_VERSION),
    type: Schema.Literal("snapshot"),
    sequence: NonNegativeInt,
    sampledAtUnixMs: NonNegativeInt,
    collectionDurationMicros: NonNegativeInt,
    scannedProcessCount: NonNegativeInt,
    retainedProcessCount: NonNegativeInt,
    inaccessibleProcessCount: NonNegativeInt,
    requestId: Schema.optionalKey(TrimmedNonEmptyString),
    externalProcesses: Schema.optionalKey(Schema.Array(ResourceMonitorExternalProcess)),
    processes: Schema.Array(ResourceMonitorProcessSample),
  }))();
export type ResourceMonitorSnapshotEvent = typeof ResourceMonitorSnapshotEvent.Type;

export const ResourceMonitorProcessTableEntry = /* @__PURE__ */ (() =>
  Schema.Struct({
    pgid: Schema.optionalKey(NonNegativeInt),
    startTimeMicros: Schema.optionalKey(NonNegativeInt),
    footprintBytes: Schema.optionalKey(NonNegativeInt),
    pid: PositiveInt,
    ppid: NonNegativeInt,
    name: Schema.String,
  }))();
export type ResourceMonitorProcessTableEntry = typeof ResourceMonitorProcessTableEntry.Type;

export const ResourceMonitorProcessTableEvent = /* @__PURE__ */ (() =>
  Schema.Struct({
    version: Schema.Literal(RESOURCE_MONITOR_PROTOCOL_VERSION),
    type: Schema.Literal("processTable"),
    requestId: TrimmedNonEmptyString,
    processes: Schema.Array(ResourceMonitorProcessTableEntry),
  }))();
export type ResourceMonitorProcessTableEvent = typeof ResourceMonitorProcessTableEvent.Type;

export const ResourceMonitorHistoryChunkEvent = /* @__PURE__ */ (() =>
  Schema.Struct({
    version: Schema.Literal(RESOURCE_MONITOR_PROTOCOL_VERSION),
    type: Schema.Literal("historyChunk"),
    requestId: TrimmedNonEmptyString,
    done: Schema.Boolean,
    snapshots: Schema.Array(ResourceMonitorSnapshotEvent),
  }))();
export type ResourceMonitorHistoryChunkEvent = typeof ResourceMonitorHistoryChunkEvent.Type;

export const ResourceMonitorMemoryPressureEvent = /* @__PURE__ */ (() =>
  Schema.Struct({
    version: Schema.Literal(RESOURCE_MONITOR_PROTOCOL_VERSION),
    type: Schema.Literal("memoryPressure"),
    requestId: TrimmedNonEmptyString,
    /** macOS `kern.memorystatus_vm_pressure_level`: 1 normal, 2 warning, 4 critical. */
    level: Schema.NullOr(PositiveInt),
  }))();
export type ResourceMonitorMemoryPressureEvent = typeof ResourceMonitorMemoryPressureEvent.Type;

export const ResourceMonitorErrorEvent = /* @__PURE__ */ (() =>
  Schema.Struct({
    version: Schema.Literal(RESOURCE_MONITOR_PROTOCOL_VERSION),
    type: Schema.Literal("error"),
    code: TrimmedNonEmptyString,
    message: TrimmedNonEmptyString,
    recoverable: Schema.Boolean,
  }))();
export type ResourceMonitorErrorEvent = typeof ResourceMonitorErrorEvent.Type;

export const ResourceMonitorEvent = /* @__PURE__ */ Schema.Union([
  ResourceMonitorHelloEvent,
  ResourceMonitorSnapshotEvent,
  ResourceMonitorProcessTableEvent,
  ResourceMonitorHistoryChunkEvent,
  ResourceMonitorMemoryPressureEvent,
  ResourceMonitorErrorEvent,
]);
export type ResourceMonitorEvent = typeof ResourceMonitorEvent.Type;

export const DesktopElectronProcessType = /* @__PURE__ */ Schema.Literals([
  "Browser",
  "Tab",
  "Utility",
  "Zygote",
  "Sandbox helper",
  "GPU",
  "Pepper Plugin",
  "Pepper Plugin Broker",
  "Unknown",
]);
export type DesktopElectronProcessType = typeof DesktopElectronProcessType.Type;

export const DesktopElectronProcessMetric = /* @__PURE__ */ (() =>
  Schema.Struct({
    pid: PositiveInt,
    creationTimeMs: NonNegativeInt,
    type: DesktopElectronProcessType,
    name: Schema.optionalKey(Schema.String),
    serviceName: Schema.optionalKey(Schema.String),
    cpuPercent: Schema.Number,
    cumulativeCpuSeconds: Schema.optionalKey(Schema.Number),
    idleWakeupsPerSecond: Schema.Number,
    workingSetBytes: NonNegativeInt,
    peakWorkingSetBytes: NonNegativeInt,
  }))();
export type DesktopElectronProcessMetric = typeof DesktopElectronProcessMetric.Type;

const DesktopHostPowerSnapshot = /* @__PURE__ */ (() =>
  Schema.Struct({
    ...HostPowerSnapshot.fields,
    updatedAt: Schema.DateTimeUtcFromString,
  }))();

export const DesktopHostTelemetrySnapshot = /* @__PURE__ */ (() =>
  Schema.Struct({
    version: Schema.Literal(1),
    type: Schema.Literal("desktopTelemetry"),
    sequence: NonNegativeInt,
    sampledAtUnixMs: NonNegativeInt,
    electronPid: PositiveInt,
    power: DesktopHostPowerSnapshot,
    speedLimitPercent: Schema.OptionFromNullOr(Schema.Number),
    electronProcesses: Schema.Array(DesktopElectronProcessMetric),
  }))();
export type DesktopHostTelemetrySnapshot = typeof DesktopHostTelemetrySnapshot.Type;

export const DesktopHostTelemetryHello = /* @__PURE__ */ (() =>
  Schema.Struct({
    version: Schema.Literal(1),
    type: Schema.Literal("desktopTelemetryHello"),
    electronPid: PositiveInt,
  }))();
export type DesktopHostTelemetryHello = typeof DesktopHostTelemetryHello.Type;

export const DesktopUpdateRemoteOutcome = /* @__PURE__ */ Schema.Literals([
  "ready-to-install",
  "up-to-date",
  "failed",
]);
export type DesktopUpdateRemoteOutcome = typeof DesktopUpdateRemoteOutcome.Type;

export const DesktopUpdateStatusReport = /* @__PURE__ */ (() =>
  Schema.Struct({
    version: Schema.Literal(1),
    type: Schema.Literal("desktopUpdateStatus"),
    requestId: Schema.optionalKey(TrimmedNonEmptyString),
    preparedRequestId: Schema.optionalKey(TrimmedNonEmptyString),
    outcome: Schema.optionalKey(DesktopUpdateRemoteOutcome),
    reason: Schema.optionalKey(TrimmedNonEmptyString),
    state: DesktopUpdateStateSchema,
  }))();
export type DesktopUpdateStatusReport = typeof DesktopUpdateStatusReport.Type;

export const ShellEnvironmentPatch = /* @__PURE__ */ (() =>
  Schema.Struct({
    PATH: Schema.optionalKey(Schema.NullOr(Schema.String)),
    ANDROID_HOME: Schema.optionalKey(Schema.NullOr(Schema.String)),
    ANDROID_SDK_ROOT: Schema.optionalKey(Schema.NullOr(Schema.String)),
    DBUS_SESSION_BUS_ADDRESS: Schema.optionalKey(Schema.NullOr(Schema.String)),
    DISPLAY: Schema.optionalKey(Schema.NullOr(Schema.String)),
    LANG: Schema.optionalKey(Schema.NullOr(Schema.String)),
    LC_ALL: Schema.optionalKey(Schema.NullOr(Schema.String)),
    LC_CTYPE: Schema.optionalKey(Schema.NullOr(Schema.String)),
    SSH_AUTH_SOCK: Schema.optionalKey(Schema.NullOr(Schema.String)),
    HOMEBREW_PREFIX: Schema.optionalKey(Schema.NullOr(Schema.String)),
    HOMEBREW_CELLAR: Schema.optionalKey(Schema.NullOr(Schema.String)),
    HOMEBREW_REPOSITORY: Schema.optionalKey(Schema.NullOr(Schema.String)),
    XDG_CONFIG_HOME: Schema.optionalKey(Schema.NullOr(Schema.String)),
    XDG_CURRENT_DESKTOP: Schema.optionalKey(Schema.NullOr(Schema.String)),
    XDG_DATA_HOME: Schema.optionalKey(Schema.NullOr(Schema.String)),
    XDG_RUNTIME_DIR: Schema.optionalKey(Schema.NullOr(Schema.String)),
    XDG_SESSION_DESKTOP: Schema.optionalKey(Schema.NullOr(Schema.String)),
    XDG_SESSION_TYPE: Schema.optionalKey(Schema.NullOr(Schema.String)),
    WAYLAND_DISPLAY: Schema.optionalKey(Schema.NullOr(Schema.String)),
    SSL_CERT_FILE: Schema.optionalKey(Schema.NullOr(Schema.String)),
    SSL_CERT_DIR: Schema.optionalKey(Schema.NullOr(Schema.String)),
    NODE_EXTRA_CA_CERTS: Schema.optionalKey(Schema.NullOr(Schema.String)),
    T3CODE_TELEMETRY_ENABLED: Schema.optionalKey(Schema.NullOr(Schema.String)),
    T3CODE_TELEMETRY_TIER: Schema.optionalKey(Schema.NullOr(Schema.String)),
    DO_NOT_TRACK: Schema.optionalKey(Schema.NullOr(Schema.String)),
    T3CODE_FEATURE_FLAGS: Schema.optionalKey(Schema.NullOr(Schema.String)),
    T3CODE_RELEASE_BASE_URL: Schema.optionalKey(Schema.NullOr(Schema.String)),
    __MISE_DIFF: Schema.optionalKey(Schema.NullOr(Schema.String)),
    JAVA_HOME: Schema.optionalKey(Schema.NullOr(Schema.String)),
    PNPM_HOME: Schema.optionalKey(Schema.NullOr(Schema.String)),
    AZURE_CONFIG_DIR: Schema.optionalKey(Schema.NullOr(Schema.String)),
    GH_CONFIG_DIR: Schema.optionalKey(Schema.NullOr(Schema.String)),
    GLAB_CONFIG_DIR: Schema.optionalKey(Schema.NullOr(Schema.String)),
    FNM_DIR: Schema.optionalKey(Schema.NullOr(Schema.String)),
    FNM_MULTISHELL_PATH: Schema.optionalKey(Schema.NullOr(Schema.String)),
  }))();
export type ShellEnvironmentPatch = typeof ShellEnvironmentPatch.Type;

export const DesktopShellEnvironmentSnapshot = /* @__PURE__ */ (() =>
  Schema.Struct({
    version: Schema.Literal(1),
    type: Schema.Literal("shellEnvironment"),
    /** A login shell answered with a PATH. It can be a fallback shell, not the user's own. */
    discovered: Schema.Boolean,
    /** The user's own login shell answered, so this environment holds its telemetry opt-outs. */
    profileKnown: Schema.optionalKey(Schema.Boolean),
    platform: Schema.String,
    environment: ShellEnvironmentPatch,
  }))();
export type DesktopShellEnvironmentSnapshot = typeof DesktopShellEnvironmentSnapshot.Type;

/** Why Electron reports that the main window's renderer process is gone. */
export const DESKTOP_RENDERER_GONE_REASONS = [
  "abnormal-exit",
  "killed",
  "crashed",
  "oom",
  "launch-failed",
  "integrity-failure",
  "memory-eviction",
] as const;

/** The main window's renderer process died. It carries the reason only. */
export const DesktopRendererGoneReport = /* @__PURE__ */ (() =>
  Schema.Struct({
    version: Schema.Literal(1),
    type: Schema.Literal("desktopRendererGone"),
    reason: Schema.Literals(DESKTOP_RENDERER_GONE_REASONS),
  }))();
export type DesktopRendererGoneReport = typeof DesktopRendererGoneReport.Type;

export const DesktopHostTelemetryMessage = /* @__PURE__ */ Schema.Union([
  DesktopHostTelemetryHello,
  DesktopShellEnvironmentSnapshot,
  DesktopHostTelemetrySnapshot,
  DesktopUpdateStatusReport,
  DesktopRendererGoneReport,
]);
export type DesktopHostTelemetryMessage = typeof DesktopHostTelemetryMessage.Type;

export const DesktopTelemetrySetDiagnosticsDemand = /* @__PURE__ */ (() =>
  Schema.Struct({
    version: Schema.Literal(1),
    type: Schema.Literal("setDiagnosticsDemand"),
    enabled: Schema.Boolean,
  }))();
export type DesktopTelemetrySetDiagnosticsDemand = typeof DesktopTelemetrySetDiagnosticsDemand.Type;

export const DesktopTelemetrySetHostPowerIntervals = /* @__PURE__ */ (() =>
  Schema.Struct({
    version: Schema.Literal(1),
    type: Schema.Literal("setHostPowerIntervals"),
    activeIntervalMs: PositiveInt,
    idleIntervalMs: PositiveInt,
  }))();
export type DesktopTelemetrySetHostPowerIntervals =
  typeof DesktopTelemetrySetHostPowerIntervals.Type;

/** Runs check/download/quit-and-install without local confirmation; the remote RPC click supplies consent. */
export const DesktopTelemetryRequestDesktopUpdate = /* @__PURE__ */ (() =>
  Schema.Struct({
    version: Schema.Literal(1),
    type: Schema.Literal("requestDesktopUpdate"),
    requestId: TrimmedNonEmptyString,
    /** A track switch: move to this channel first, and install only `targetVersion`. */
    channel: Schema.optionalKey(DesktopUpdateChannelSchema),
    targetVersion: Schema.optionalKey(TrimmedNonEmptyString),
  }))();
export type DesktopTelemetryRequestDesktopUpdate = typeof DesktopTelemetryRequestDesktopUpdate.Type;

export const DesktopTelemetryCommitDesktopUpdate = /* @__PURE__ */ (() =>
  Schema.Struct({
    version: Schema.Literal(1),
    type: Schema.Literal("commitDesktopUpdate"),
    requestId: TrimmedNonEmptyString,
  }))();
export type DesktopTelemetryCommitDesktopUpdate = typeof DesktopTelemetryCommitDesktopUpdate.Type;

export const DesktopTelemetryCancelDesktopUpdate = /* @__PURE__ */ (() =>
  Schema.Struct({
    version: Schema.Literal(1),
    type: Schema.Literal("cancelDesktopUpdate"),
    requestId: TrimmedNonEmptyString,
  }))();
export type DesktopTelemetryCancelDesktopUpdate = typeof DesktopTelemetryCancelDesktopUpdate.Type;

/** The server accepts requests; the desktop treats this as backend readiness. */
export const DesktopTelemetryServerReady = /* @__PURE__ */ (() =>
  Schema.Struct({
    version: Schema.Literal(1),
    type: Schema.Literal("serverReady"),
  }))();
export type DesktopTelemetryServerReady = typeof DesktopTelemetryServerReady.Type;

/** Selects the file in the running Explorer; `explorer.exe /select` leaves a process behind per reveal. */
export const DesktopTelemetryRevealItemInFolder = /* @__PURE__ */ (() =>
  Schema.Struct({
    version: Schema.Literal(1),
    type: Schema.Literal("revealItemInFolder"),
    path: Schema.NonEmptyString,
  }))();

export const DesktopTelemetryControlMessage = /* @__PURE__ */ Schema.Union([
  DesktopTelemetryServerReady,
  DesktopTelemetryRevealItemInFolder,
  DesktopTelemetrySetDiagnosticsDemand,
  DesktopTelemetrySetHostPowerIntervals,
  DesktopTelemetryRequestDesktopUpdate,
  DesktopTelemetryCommitDesktopUpdate,
  DesktopTelemetryCancelDesktopUpdate,
]);
export type DesktopTelemetryControlMessage = typeof DesktopTelemetryControlMessage.Type;

export const ResourceTelemetryProcess = /* @__PURE__ */ (() =>
  Schema.Struct({
    identity: ResourceTelemetryProcessIdentity,
    ppid: NonNegativeInt,
    childPids: Schema.Array(PositiveInt),
    depth: NonNegativeInt,
    name: Schema.String,
    command: Schema.String,
    status: Schema.String,
    category: ResourceTelemetryProcessCategory,
    electronType: Schema.optionalKey(DesktopElectronProcessType),
    electronServiceName: Schema.optionalKey(Schema.String),
    cpuPercent: Schema.Number,
    cpuTimeMs: NonNegativeInt,
    residentBytes: NonNegativeInt,
    peakResidentBytes: NonNegativeInt,
    virtualBytes: NonNegativeInt,
    ioReadBytes: NonNegativeInt,
    ioWriteBytes: NonNegativeInt,
    ioReadBytesPerSecond: Schema.Number,
    ioWriteBytesPerSecond: Schema.Number,
    ioSemantics: ResourceTelemetryIoSemantics,
    idleWakeupsPerSecond: Schema.optionalKey(Schema.Number),
    runTimeMs: NonNegativeInt,
    firstSeenAt: Schema.DateTimeUtc,
    lastSeenAt: Schema.DateTimeUtc,
  }))();
export type ResourceTelemetryProcess = typeof ResourceTelemetryProcess.Type;

export const ResourceTelemetryAggregate = /* @__PURE__ */ Schema.Struct({
  processCount: NonNegativeInt,
  currentCpuPercent: Schema.Number,
  cpuTimeMs: NonNegativeInt,
  currentRssBytes: NonNegativeInt,
  peakRssBytes: NonNegativeInt,
  ioReadBytes: NonNegativeInt,
  ioWriteBytes: NonNegativeInt,
  ioReadBytesPerSecond: Schema.Number,
  ioWriteBytesPerSecond: Schema.Number,
  processStarts: NonNegativeInt,
  processExits: NonNegativeInt,
});
export type ResourceTelemetryAggregate = typeof ResourceTelemetryAggregate.Type;

export const ResourceTelemetryGroups = /* @__PURE__ */ Schema.Struct({
  backend: ResourceTelemetryAggregate,
  electron: ResourceTelemetryAggregate,
  monitor: ResourceTelemetryAggregate,
  allT3: ResourceTelemetryAggregate,
});
export type ResourceTelemetryGroups = typeof ResourceTelemetryGroups.Type;

export const ResourceTelemetrySourceHealth = /* @__PURE__ */ (() =>
  Schema.Struct({
    status: ResourceTelemetrySourceStatus,
    lastSampleAt: Schema.Option(Schema.DateTimeUtc),
    lastError: Schema.Option(TrimmedNonEmptyString),
  }))();
export type ResourceTelemetrySourceHealth = typeof ResourceTelemetrySourceHealth.Type;

export const ResourceTelemetryHealth = /* @__PURE__ */ (() =>
  Schema.Struct({
    native: ResourceTelemetrySourceHealth,
    desktop: ResourceTelemetrySourceHealth,
    sidecarVersion: Schema.Option(TrimmedNonEmptyString),
    sidecarPid: Schema.Option(PositiveInt),
    restartCount: NonNegativeInt,
    collectionDurationMicros: NonNegativeInt,
    scannedProcessCount: NonNegativeInt,
    retainedProcessCount: NonNegativeInt,
    inaccessibleProcessCount: NonNegativeInt,
  }))();
export type ResourceTelemetryHealth = typeof ResourceTelemetryHealth.Type;

export const ResourceAttributionEntry = /* @__PURE__ */ Schema.Struct({
  component: TrimmedNonEmptyString,
  operation: TrimmedNonEmptyString,
  logicalReadBytes: NonNegativeInt,
  logicalWriteBytes: NonNegativeInt,
  count: NonNegativeInt,
  durationMs: NonNegativeInt,
});
export type ResourceAttributionEntry = typeof ResourceAttributionEntry.Type;

export const ResourceAttributionSnapshot = /* @__PURE__ */ (() =>
  Schema.Struct({
    readAt: Schema.DateTimeUtc,
    entries: Schema.Array(ResourceAttributionEntry),
  }))();
export type ResourceAttributionSnapshot = typeof ResourceAttributionSnapshot.Type;

export const ResourceTelemetrySnapshot = /* @__PURE__ */ (() =>
  Schema.Struct({
    readAt: Schema.DateTimeUtc,
    sampleIntervalMs: NonNegativeInt,
    processes: Schema.Array(ResourceTelemetryProcess),
    groups: ResourceTelemetryGroups,
    power: HostPowerSnapshot,
    speedLimitPercent: Schema.Option(Schema.Number),
    attribution: ResourceAttributionSnapshot,
    health: ResourceTelemetryHealth,
  }))();
export type ResourceTelemetrySnapshot = typeof ResourceTelemetrySnapshot.Type;

export const ResourceTelemetryHistoryInput = /* @__PURE__ */ (() =>
  Schema.Struct({
    windowMs: NonNegativeInt,
    bucketMs: NonNegativeInt,
    /** Epoch milliseconds cursor; when set inside the window, returns only buckets covering and after it. */
    sinceTimestamp: Schema.optional(NonNegativeInt),
  }))();
export type ResourceTelemetryHistoryInput = typeof ResourceTelemetryHistoryInput.Type;

export const ResourceTelemetryHistoryBucket = /* @__PURE__ */ Schema.Struct({
  startedAt: Schema.DateTimeUtc,
  endedAt: Schema.DateTimeUtc,
  avgCpuPercent: Schema.Number,
  maxCpuPercent: Schema.Number,
  maxRssBytes: NonNegativeInt,
  ioReadBytes: NonNegativeInt,
  ioWriteBytes: NonNegativeInt,
  maxProcessCount: NonNegativeInt,
});
export type ResourceTelemetryHistoryBucket = typeof ResourceTelemetryHistoryBucket.Type;

export const ResourceTelemetryProcessSummary = /* @__PURE__ */ Schema.Struct({
  identity: ResourceTelemetryProcessIdentity,
  ppid: NonNegativeInt,
  depth: NonNegativeInt,
  name: Schema.String,
  command: Schema.String,
  category: ResourceTelemetryProcessCategory,
  firstSeenAt: Schema.DateTimeUtc,
  lastSeenAt: Schema.DateTimeUtc,
  currentCpuPercent: Schema.Number,
  avgCpuPercent: Schema.Number,
  maxCpuPercent: Schema.Number,
  cpuTimeMs: NonNegativeInt,
  currentRssBytes: NonNegativeInt,
  peakRssBytes: NonNegativeInt,
  ioReadBytes: NonNegativeInt,
  ioWriteBytes: NonNegativeInt,
  ioSemantics: ResourceTelemetryIoSemantics,
  sampleCount: NonNegativeInt,
});
export type ResourceTelemetryProcessSummary = typeof ResourceTelemetryProcessSummary.Type;

export const ResourceTelemetryHistory = /* @__PURE__ */ (() =>
  Schema.Struct({
    readAt: Schema.DateTimeUtc,
    windowMs: NonNegativeInt,
    bucketMs: NonNegativeInt,
    sampleIntervalMs: NonNegativeInt,
    retainedSampleCount: NonNegativeInt,
    buckets: Schema.Array(ResourceTelemetryHistoryBucket),
    topProcesses: Schema.Array(ResourceTelemetryProcessSummary),
    health: ResourceTelemetryHealth,
    /** True when `buckets` contains only the recomputed leading boundary and incremental tail for `sinceTimestamp`. */
    incremental: Schema.optional(Schema.Boolean),
  }))();
export type ResourceTelemetryHistory = typeof ResourceTelemetryHistory.Type;

export const ResourceTelemetryRetryResult = /* @__PURE__ */ Schema.Struct({
  accepted: Schema.Boolean,
  snapshot: ResourceTelemetrySnapshot,
});
export type ResourceTelemetryRetryResult = typeof ResourceTelemetryRetryResult.Type;
