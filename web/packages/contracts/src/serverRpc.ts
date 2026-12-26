import * as Schema from "effect/Schema";
import { RuntimeMode } from "./providerPolicy.ts";
import { ProviderInstanceId, ProviderDriverKind } from "./providerInstance.ts";
import {
  TrimmedNonEmptyString,
  ForwardCompatibleArray,
  IsoDateTime,
  NonNegativeInt,
  PositiveInt,
  ProjectId,
  ThreadId,
} from "./baseSchemas.ts";
import {
  ServerProvider,
  ServerProviderSlashCommand,
  ServerProviderSkill,
  type ProviderWithModelCatalog,
  ServerProviderModel,
  TelemetryLockSource,
  environmentThemeFields,
  ServerConfig,
  ServerConfigIssues,
  ServerProviders,
  ServerTelemetryStatus,
  ServerEventLoopStall,
  applyServerProviderCheckStamps,
  EnvironmentTheme,
  ServerDirectEndpoint,
} from "./serverCore.ts";
import { ModelCapabilityProfiles, ProviderOptionDescriptor } from "./model.ts";
import { UsageLimitSourceId } from "./usageLimitSourceId.ts";
import { type UsageLimitSourceSnapshot, UsageLimitSourceSnapshots } from "./providerUsageLimits.ts";
import {
  TelemetryTier,
  SparseServerSettings,
  ServerSettingsFullWire,
  ServerSettings,
  ServerSettingsWirePatch,
} from "./settings.ts";
import { AuthClientPresentationMetadata } from "./auth.ts";
import {
  KeybindingValue,
  KeybindingCommand,
  KeybindingWhen,
  ResolvedKeybindingsConfig,
} from "./keybindings.ts";
import { canonicalJsonDigest } from "./canonicalDigest.ts";
import { HostPressure } from "./resourceTelemetry.ts";
import { EditorId, FileManagerRevealKind, RemoteOpenTarget } from "./editor.ts";
import { ExecutionEnvironmentDescriptor, ServerSelfUpdateMethod } from "./environment.ts";
import { DesktopUpdateChannelSchema } from "./ipc.ts";

/** Whose settings keep a provider from running a mode; "settings" when the source is not known. */
export const ProviderRuntimeModeLimitReason = /* @__PURE__ */ Schema.Literals([
  "managed-settings",
  "user-settings",
  "project-settings",
  "settings",
]);
export type ProviderRuntimeModeLimitReason = typeof ProviderRuntimeModeLimitReason.Type;

/**
 * A mode a provider offers that cannot run in one folder. The mode stays selectable by every
 * caller; clients show it as unavailable with the reason.
 */
export const ProviderRuntimeModeLimit = /* @__PURE__ */ Schema.Struct({
  mode: RuntimeMode,
  reason: ProviderRuntimeModeLimitReason,
});
export type ProviderRuntimeModeLimit = typeof ProviderRuntimeModeLimit.Type;

export const ProviderRuntimeModeLimitsInput = /* @__PURE__ */ Schema.Struct({
  instanceId: ProviderInstanceId,
  cwd: TrimmedNonEmptyString,
});
export const ProviderRuntimeModeLimitsResult = /* @__PURE__ */ (() =>
  Schema.Struct({
    limits: ForwardCompatibleArray(ProviderRuntimeModeLimit),
  }))();
export type ProviderRuntimeModeLimitsResult = typeof ProviderRuntimeModeLimitsResult.Type;

/** A provider without the lists that equal the ones its reader already holds. */
export const ServerProviderDelta = /* @__PURE__ */ (() =>
  ServerProvider.mapFields((fields) => ({
    ...fields,
    models: Schema.optionalKey(fields.models),
    // Declared again without the decoding default, which would read as a change to an empty list.
    slashCommands: Schema.optionalKey(Schema.Array(ServerProviderSlashCommand)),
    skills: Schema.optionalKey(Schema.Array(ServerProviderSkill)),
  })))();
export type ServerProviderDelta = typeof ServerProviderDelta.Type;

const sameJson = (left: unknown, right: unknown) =>
  left === right || JSON.stringify(left) === JSON.stringify(right);

/** Leaves each provider's models, slash commands, and skills out when `previous` has the same. */
export function serverProviderDeltas(
  previous: ReadonlyArray<ServerProvider>,
  next: ReadonlyArray<ServerProvider>,
): ServerProviderDelta[] {
  const held = new Map(previous.map((provider) => [provider.instanceId, provider]));
  return next.map((provider) => {
    const base = held.get(provider.instanceId);
    if (base === undefined) return provider;
    const { models, slashCommands, skills, ...rest } = provider;
    return {
      ...rest,
      ...(sameJson(base.models, models) ? {} : { models }),
      ...(sameJson(base.slashCommands, slashCommands) ? {} : { slashCommands }),
      ...(sameJson(base.skills, skills) ? {} : { skills }),
    };
  });
}

/**
 * Hoists repeated `capabilities.optionDescriptors` arrays into a shared profile table,
 * replacing inline arrays with `optionProfileId` only when a profile repeats across models.
 */
export function compactProviderModelCapabilities<T extends ProviderWithModelCatalog>(
  providers: ReadonlyArray<T>,
): {
  readonly providers: ReadonlyArray<T>;
  readonly modelCapabilityProfiles?: ModelCapabilityProfiles;
} {
  const counts = new Map<string, number>();
  const descriptorsByKey = new Map<string, ReadonlyArray<ProviderOptionDescriptor>>();
  const keyByDescriptors = new Map<ReadonlyArray<ProviderOptionDescriptor>, string>();
  const visitModels = (models: ReadonlyArray<ServerProviderModel> | undefined) => {
    if (models === undefined) return;
    for (const model of models) {
      const descriptors = model.capabilities?.optionDescriptors;
      if (descriptors === undefined || descriptors.length === 0) continue;
      let key = keyByDescriptors.get(descriptors);
      if (key === undefined) {
        key = JSON.stringify(descriptors);
        keyByDescriptors.set(descriptors, key);
      }
      counts.set(key, (counts.get(key) ?? 0) + 1);
      if (!descriptorsByKey.has(key)) descriptorsByKey.set(key, descriptors);
    }
  };
  for (const provider of providers) {
    visitModels(provider.models);
    if (provider.workspaceSnapshots !== undefined) {
      for (const snapshot of provider.workspaceSnapshots) {
        visitModels(snapshot.models);
      }
    }
  }
  const profileIdByKey = new Map<string, string>();
  const profiles: Record<string, ReadonlyArray<ProviderOptionDescriptor>> = {};
  let nextProfileIndex = 0;
  for (const [key, count] of counts) {
    if (count < 2) continue;
    const profileId = `p${nextProfileIndex}`;
    nextProfileIndex += 1;
    profileIdByKey.set(key, profileId);
    profiles[profileId] = descriptorsByKey.get(key)!;
  }
  if (nextProfileIndex === 0) {
    return { providers };
  }
  const compactModels = (
    models: ReadonlyArray<ServerProviderModel>,
  ): ReadonlyArray<ServerProviderModel> => {
    let changed = false;
    const next = models.map((model) => {
      const descriptors = model.capabilities?.optionDescriptors;
      if (descriptors === undefined || descriptors.length === 0) return model;
      const key = keyByDescriptors.get(descriptors);
      const profileId = key === undefined ? undefined : profileIdByKey.get(key);
      if (profileId === undefined) return model;
      changed = true;
      const { optionDescriptors: _omitted, ...restCapabilities } = model.capabilities!;
      return {
        ...model,
        capabilities: {
          ...restCapabilities,
          optionProfileId: profileId,
        },
      };
    });
    return changed ? next : models;
  };
  const compactedProviders = providers.map((provider) => {
    const nextModels = provider.models === undefined ? undefined : compactModels(provider.models);
    let snapshotsChanged = false;
    const nextSnapshots = provider.workspaceSnapshots?.map((snapshot) => {
      if (snapshot.models === undefined) return snapshot;
      const compactedSnapshotModels = compactModels(snapshot.models);
      if (compactedSnapshotModels === snapshot.models) return snapshot;
      snapshotsChanged = true;
      return { ...snapshot, models: compactedSnapshotModels };
    });
    if (nextModels === provider.models && !snapshotsChanged) return provider;
    return {
      ...provider,
      ...(nextModels !== undefined ? { models: nextModels } : {}),
      ...(snapshotsChanged && nextSnapshots !== undefined
        ? { workspaceSnapshots: nextSnapshots }
        : {}),
    };
  });
  return {
    providers: compactedProviders,
    modelCapabilityProfiles: profiles,
  };
}

export const ServerProviderCheckStamp = /* @__PURE__ */ (() =>
  Schema.Struct({
    instanceId: ProviderInstanceId,
    checkedAt: Schema.optionalKey(IsoDateTime),
    usageLimitsCheckedAt: Schema.optionalKey(IsoDateTime),
    versionAdvisoryCheckedAt: Schema.optionalKey(Schema.NullOr(IsoDateTime)),
  }))();
export type ServerProviderCheckStamp = typeof ServerProviderCheckStamp.Type;

export const UsageLimitSourceAccountCheckStamp = /* @__PURE__ */ Schema.Struct({
  index: NonNegativeInt,
  id: TrimmedNonEmptyString,
  checkedAt: IsoDateTime,
});
export type UsageLimitSourceAccountCheckStamp = typeof UsageLimitSourceAccountCheckStamp.Type;

export const UsageLimitSourceCheckStamp = /* @__PURE__ */ (() =>
  Schema.Struct({
    id: UsageLimitSourceId,
    checkedAt: Schema.optionalKey(IsoDateTime),
    accounts: Schema.optionalKey(ForwardCompatibleArray(UsageLimitSourceAccountCheckStamp)),
  }))();
export type UsageLimitSourceCheckStamp = typeof UsageLimitSourceCheckStamp.Type;

/** Extracts only the `checkedAt` timestamps that changed between otherwise identical provider snapshots. */
export function serverProviderCheckStamps(
  previous: ReadonlyArray<ServerProvider>,
  next: ReadonlyArray<ServerProvider>,
): ServerProviderCheckStamp[] {
  const stamps: ServerProviderCheckStamp[] = [];
  for (let index = 0; index < next.length; index += 1) {
    const before = previous[index];
    const after = next[index]!;
    if (before === undefined || before.instanceId !== after.instanceId) continue;
    const checkedAtChanged = before.checkedAt !== after.checkedAt;
    const usageLimitsChanged =
      before.usageLimits !== undefined &&
      after.usageLimits !== undefined &&
      before.usageLimits.checkedAt !== after.usageLimits.checkedAt;
    const versionAdvisoryChanged =
      before.versionAdvisory !== undefined &&
      after.versionAdvisory !== undefined &&
      before.versionAdvisory.checkedAt !== after.versionAdvisory.checkedAt;
    if (!checkedAtChanged && !usageLimitsChanged && !versionAdvisoryChanged) continue;
    stamps.push({
      instanceId: after.instanceId,
      ...(checkedAtChanged ? { checkedAt: after.checkedAt } : {}),
      ...(usageLimitsChanged ? { usageLimitsCheckedAt: after.usageLimits!.checkedAt } : {}),
      ...(versionAdvisoryChanged
        ? { versionAdvisoryCheckedAt: after.versionAdvisory!.checkedAt }
        : {}),
    });
  }
  return stamps;
}

/** Extracts only the `checkedAt` timestamps that changed between otherwise identical usage-limit snapshots. */
export function usageLimitSourceCheckStamps(
  previous: ReadonlyArray<UsageLimitSourceSnapshot>,
  next: ReadonlyArray<UsageLimitSourceSnapshot>,
): UsageLimitSourceCheckStamp[] {
  const stamps: UsageLimitSourceCheckStamp[] = [];
  for (let index = 0; index < next.length; index += 1) {
    const before = previous[index];
    const after = next[index]!;
    if (before === undefined || before.id !== after.id) continue;
    const sourceCheckedAtChanged = before.checkedAt !== after.checkedAt;
    const accounts: UsageLimitSourceAccountCheckStamp[] = [];
    for (let accountIndex = 0; accountIndex < after.accounts.length; accountIndex += 1) {
      const prevAccount = before.accounts[accountIndex];
      const nextAccount = after.accounts[accountIndex]!;
      if (
        prevAccount !== undefined &&
        prevAccount.id === nextAccount.id &&
        nextAccount.id.trim().length > 0 &&
        prevAccount.usageLimits.checkedAt !== nextAccount.usageLimits.checkedAt
      ) {
        accounts.push({
          index: accountIndex,
          id: nextAccount.id,
          checkedAt: nextAccount.usageLimits.checkedAt,
        });
      }
    }
    if (!sourceCheckedAtChanged && accounts.length === 0) continue;
    stamps.push({
      id: after.id,
      ...(sourceCheckedAtChanged ? { checkedAt: after.checkedAt } : {}),
      ...(accounts.length > 0 ? { accounts } : {}),
    });
  }
  return stamps;
}

export class TelemetryLockedError
  extends /* @__PURE__ */ (() =>
    Schema.TaggedError<TelemetryLockedError>()("TelemetryLockedError", {
      lockedBy: TelemetryLockSource,
      lockDetail: Schema.optionalKey(TrimmedNonEmptyString),
      effectiveTier: TelemetryTier,
    }))()
{
  override get message(): string {
    return `Telemetry is locked to ${this.effectiveTier} by ${
      this.lockDetail ??
      (this.lockedBy === "managed_policy" ? "a managed policy" : "the environment")
    }.`;
  }
}

export const ServerSetTelemetryTierInput = /* @__PURE__ */ (() =>
  Schema.Struct({
    tier: TelemetryTier,
    /** When the user made the choice. Defaults to now. */
    updatedAt: Schema.optionalKey(IsoDateTime),
    /**
     * `fleet_sync` carries a choice from another device or host. It can only lower the tier, and
     * it loses to a newer choice saved on this host.
     */
    source: Schema.optionalKey(Schema.Literal("fleet_sync")),
    /**
     * True when the user reviewed this host and chose to send more from it. Without it the host
     * keeps its tier when the write would raise it, also when the host was lowered in the meantime.
     */
    raise: Schema.optionalKey(Schema.Boolean),
  }))();
export type ServerSetTelemetryTierInput = typeof ServerSetTelemetryTierInput.Type;

export const ClientErrorSource = /* @__PURE__ */ Schema.Literals([
  "window.error",
  "window.unhandledrejection",
  "router.error",
  "react.error_boundary",
]);
export type ClientErrorSource = typeof ClientErrorSource.Type;

/** An automatic client error report: closed categories and app frames, never free text. */
export const ServerReportClientErrorInput = /* @__PURE__ */ (() =>
  Schema.Struct({
    runtime: Schema.Literals(["web", "desktop"]),
    source: ClientErrorSource,
    /** An error class name such as `TypeError`, never its message. */
    errorTag: Schema.String.check(Schema.isPattern(/^[A-Za-z_$][\w$.]{0,63}$/)),
    /** App source files or bundle chunks with a line, such as `assets/index-abc.js:1`. */
    appFrames: Schema.optionalKey(
      Schema.Array(
        Schema.String.check(
          Schema.isPattern(/^(?:apps|packages|dist|assets)\/[A-Za-z0-9_./-]{1,200}(?::\d{1,7})?$/),
        ),
      ).check(Schema.isMaxLength(8)),
    ),
  }))();
export type ServerReportClientErrorInput = typeof ServerReportClientErrorInput.Type;

export const OtlpSignal = /* @__PURE__ */ Schema.Literals(["traces", "metrics", "logs"]);
export type OtlpSignal = typeof OtlpSignal.Type;

export const OtlpEndpointCheckInput = /* @__PURE__ */ (() =>
  Schema.Struct({
    signal: OtlpSignal,
    url: TrimmedNonEmptyString.check(Schema.isPattern(/^https?:\/\/./i)),
  }))();
export type OtlpEndpointCheckInput = typeof OtlpEndpointCheckInput.Type;

export const OtlpEndpointCheckResult = /* @__PURE__ */ (() =>
  Schema.Union([
    Schema.TaggedStruct("Accepted", { latencyMs: Schema.Number }),
    Schema.TaggedStruct("Rejected", { status: Schema.Number }),
    Schema.TaggedStruct("Unreachable", { timedOut: Schema.Boolean }),
  ]))();
export type OtlpEndpointCheckResult = typeof OtlpEndpointCheckResult.Type;

/** The client tells the server what it is, so the triage context can name it. */
export const ServerPrepareTriageInput = /* @__PURE__ */ Schema.Struct({
  client: AuthClientPresentationMetadata,
});
export type ServerPrepareTriageInput = typeof ServerPrepareTriageInput.Type;

export const ServerPrepareTriageResult = /* @__PURE__ */ Schema.Struct({
  /** Composer text that links the session's prompt file. */
  prompt: Schema.String,
});
export type ServerPrepareTriageResult = typeof ServerPrepareTriageResult.Type;

/**
 * The prompt file links as a chip in the user's message; clients spot a triage
 * draft by it.
 */
export const TRIAGE_PROMPT_FILE_NAME = "triage-playbook.md";

export class ServerPrepareTriageError
  extends /* @__PURE__ */ (() =>
    Schema.TaggedError<ServerPrepareTriageError>()("ServerPrepareTriageError", {
      cause: Schema.optional(Schema.Defect()),
    }))()
{
  override get message(): string {
    return "Could not write the triage session files.";
  }
}

export const ServerTraceDiagnosticsErrorKind = /* @__PURE__ */ Schema.Literals([
  "trace-file-not-found",
  "trace-file-read-failed",
]);
export type ServerTraceDiagnosticsErrorKind = typeof ServerTraceDiagnosticsErrorKind.Type;

export const ServerTraceDiagnosticsSpanSummary = /* @__PURE__ */ Schema.Struct({
  name: TrimmedNonEmptyString,
  count: NonNegativeInt,
  failureCount: NonNegativeInt,
  totalDurationMs: Schema.Number,
  averageDurationMs: Schema.Number,
  maxDurationMs: Schema.Number,
});
export type ServerTraceDiagnosticsSpanSummary = typeof ServerTraceDiagnosticsSpanSummary.Type;

export const ServerTraceDiagnosticsFailureSummary = /* @__PURE__ */ Schema.Struct({
  name: TrimmedNonEmptyString,
  cause: TrimmedNonEmptyString,
  count: NonNegativeInt,
  lastSeenAt: Schema.DateTimeUtc,
  traceId: TrimmedNonEmptyString,
  spanId: TrimmedNonEmptyString,
});
export type ServerTraceDiagnosticsFailureSummary = typeof ServerTraceDiagnosticsFailureSummary.Type;

export const ServerTraceDiagnosticsRecentFailure = /* @__PURE__ */ Schema.Struct({
  name: TrimmedNonEmptyString,
  cause: TrimmedNonEmptyString,
  durationMs: Schema.Number,
  endedAt: Schema.DateTimeUtc,
  traceId: TrimmedNonEmptyString,
  spanId: TrimmedNonEmptyString,
});
export type ServerTraceDiagnosticsRecentFailure = typeof ServerTraceDiagnosticsRecentFailure.Type;

export const ServerTraceDiagnosticsSpanOccurrence = /* @__PURE__ */ Schema.Struct({
  name: TrimmedNonEmptyString,
  durationMs: Schema.Number,
  endedAt: Schema.DateTimeUtc,
  traceId: TrimmedNonEmptyString,
  spanId: TrimmedNonEmptyString,
});
export type ServerTraceDiagnosticsSpanOccurrence = typeof ServerTraceDiagnosticsSpanOccurrence.Type;

export const ServerTraceDiagnosticsLogEvent = /* @__PURE__ */ Schema.Struct({
  spanName: TrimmedNonEmptyString,
  level: TrimmedNonEmptyString,
  message: TrimmedNonEmptyString,
  seenAt: Schema.DateTimeUtc,
  traceId: TrimmedNonEmptyString,
  spanId: TrimmedNonEmptyString,
});
export type ServerTraceDiagnosticsLogEvent = typeof ServerTraceDiagnosticsLogEvent.Type;

export const ServerTraceDiagnosticsResult = /* @__PURE__ */ (() =>
  Schema.Struct({
    traceFilePath: TrimmedNonEmptyString,
    scannedFilePaths: Schema.Array(TrimmedNonEmptyString),
    readAt: Schema.DateTimeUtc,
    recordCount: NonNegativeInt,
    parseErrorCount: NonNegativeInt,
    firstSpanAt: Schema.Option(Schema.DateTimeUtc),
    lastSpanAt: Schema.Option(Schema.DateTimeUtc),
    failureCount: NonNegativeInt,
    interruptionCount: NonNegativeInt,
    slowSpanThresholdMs: NonNegativeInt,
    slowSpanCount: NonNegativeInt,
    logLevelCounts: Schema.Record(TrimmedNonEmptyString, NonNegativeInt),
    topSpansByCount: Schema.Array(ServerTraceDiagnosticsSpanSummary),
    slowestSpans: Schema.Array(ServerTraceDiagnosticsSpanOccurrence),
    commonFailures: Schema.Array(ServerTraceDiagnosticsFailureSummary),
    latestFailures: Schema.Array(ServerTraceDiagnosticsRecentFailure),
    latestWarningAndErrorLogs: Schema.Array(ServerTraceDiagnosticsLogEvent),
    partialFailure: Schema.Option(Schema.Boolean),
    error: Schema.Option(
      Schema.Struct({
        kind: ServerTraceDiagnosticsErrorKind,
        message: TrimmedNonEmptyString,
      }),
    ),
  }))();
export type ServerTraceDiagnosticsResult = typeof ServerTraceDiagnosticsResult.Type;

export const ServerProcessSignal = /* @__PURE__ */ Schema.Literals(["SIGINT", "SIGKILL"]);
export type ServerProcessSignal = typeof ServerProcessSignal.Type;

export const ServerProcessDiagnosticsEntry = /* @__PURE__ */ (() =>
  Schema.Struct({
    pid: PositiveInt,
    startTimeMs: NonNegativeInt,
    ppid: NonNegativeInt,
    pgid: Schema.Option(Schema.Int),
    status: TrimmedNonEmptyString,
    cpuPercent: Schema.Number,
    rssBytes: NonNegativeInt,
    elapsed: TrimmedNonEmptyString,
    command: TrimmedNonEmptyString,
    /** Display name. Servers that omit it may send arguments in `command`. */
    name: Schema.optionalKey(TrimmedNonEmptyString),
    depth: NonNegativeInt,
    childPids: Schema.Array(PositiveInt),
  }))();
export type ServerProcessDiagnosticsEntry = typeof ServerProcessDiagnosticsEntry.Type;

export const ServerProcessDiagnosticsResult = /* @__PURE__ */ (() =>
  Schema.Struct({
    serverPid: PositiveInt,
    readAt: Schema.DateTimeUtc,
    processCount: NonNegativeInt,
    totalRssBytes: NonNegativeInt,
    totalCpuPercent: Schema.Number,
    processes: Schema.Array(ServerProcessDiagnosticsEntry),
    error: Schema.Option(
      Schema.Struct({
        message: TrimmedNonEmptyString,
      }),
    ),
  }))();
export type ServerProcessDiagnosticsResult = typeof ServerProcessDiagnosticsResult.Type;

export const ServerProcessResourceHistoryInput = /* @__PURE__ */ (() =>
  Schema.Struct({
    windowMs: NonNegativeInt,
    bucketMs: NonNegativeInt,
    /** Epoch milliseconds cursor; when set inside the window, returns only buckets covering and after it. */
    sinceTimestamp: Schema.optional(NonNegativeInt),
  }))();
export type ServerProcessResourceHistoryInput = typeof ServerProcessResourceHistoryInput.Type;

export const ServerProcessResourceHistoryBucket = /* @__PURE__ */ Schema.Struct({
  startedAt: Schema.DateTimeUtc,
  endedAt: Schema.DateTimeUtc,
  avgCpuPercent: Schema.Number,
  maxCpuPercent: Schema.Number,
  maxRssBytes: NonNegativeInt,
  maxProcessCount: NonNegativeInt,
});
export type ServerProcessResourceHistoryBucket = typeof ServerProcessResourceHistoryBucket.Type;

export const ServerProcessResourceHistorySummary = /* @__PURE__ */ (() =>
  Schema.Struct({
    processKey: TrimmedNonEmptyString,
    pid: PositiveInt,
    ppid: NonNegativeInt,
    command: TrimmedNonEmptyString,
    /** Display name. Servers that omit it may send arguments in `command`. */
    name: Schema.optionalKey(TrimmedNonEmptyString),
    depth: NonNegativeInt,
    isServerRoot: Schema.Boolean,
    firstSeenAt: Schema.DateTimeUtc,
    lastSeenAt: Schema.DateTimeUtc,
    currentCpuPercent: Schema.Number,
    avgCpuPercent: Schema.Number,
    maxCpuPercent: Schema.Number,
    cpuSecondsApprox: Schema.Number,
    currentRssBytes: NonNegativeInt,
    maxRssBytes: NonNegativeInt,
    sampleCount: NonNegativeInt,
  }))();
export type ServerProcessResourceHistorySummary = typeof ServerProcessResourceHistorySummary.Type;

export const ServerProcessResourceHistoryFailureTag = /* @__PURE__ */ Schema.Literals([
  "ProcessDiagnosticsQueryTimeoutError",
  "ProcessDiagnosticsQueryFailedError",
  "ProcessDiagnosticsServerProcessSignalError",
  "ProcessDiagnosticsNotDescendantError",
  "ProcessDiagnosticsSignalFailedError",
]);
export type ServerProcessResourceHistoryFailureTag =
  typeof ServerProcessResourceHistoryFailureTag.Type;

export const ServerProcessResourceHistoryResult = /* @__PURE__ */ (() =>
  Schema.Struct({
    readAt: Schema.DateTimeUtc,
    windowMs: NonNegativeInt,
    bucketMs: NonNegativeInt,
    sampleIntervalMs: NonNegativeInt,
    retainedSampleCount: NonNegativeInt,
    totalCpuSecondsApprox: Schema.Number,
    buckets: Schema.Array(ServerProcessResourceHistoryBucket),
    topProcesses: Schema.Array(ServerProcessResourceHistorySummary),
    error: Schema.Option(
      Schema.Struct({
        failureTag: ServerProcessResourceHistoryFailureTag,
        message: TrimmedNonEmptyString,
      }),
    ),
    /** True when `buckets` contains only the recomputed leading boundary and incremental tail for `sinceTimestamp`. */
    incremental: Schema.optional(Schema.Boolean),
  }))();
export type ServerProcessResourceHistoryResult = typeof ServerProcessResourceHistoryResult.Type;

export const ServerSignalProcessInput = /* @__PURE__ */ Schema.Struct({
  pid: PositiveInt,
  startTimeMs: NonNegativeInt,
  signal: ServerProcessSignal,
});
export type ServerSignalProcessInput = typeof ServerSignalProcessInput.Type;

export const ServerSignalProcessResult = /* @__PURE__ */ (() =>
  Schema.Struct({
    pid: PositiveInt,
    signal: ServerProcessSignal,
    signaled: Schema.Boolean,
    message: Schema.Option(TrimmedNonEmptyString),
  }))();
export type ServerSignalProcessResult = typeof ServerSignalProcessResult.Type;

export const EnvironmentThemeFile = /* @__PURE__ */ Schema.Struct(environmentThemeFields);
export type EnvironmentThemeFile = typeof EnvironmentThemeFile.Type;

export function environmentThemeFileHasColors(file: EnvironmentThemeFile): boolean {
  return (
    (file.canvas !== undefined && file.accent !== undefined) ||
    (file.colors !== undefined && Object.keys(file.colors).length > 0)
  );
}

/** The snapshot a client that asked for a compact encoding gets, as a `compactSnapshot` event. */
export const CompactServerConfig = /* @__PURE__ */ (() =>
  ServerConfig.mapFields((fields) => ({
    ...fields,
    settings: Schema.optionalKey(fields.settings),
    sparseSettings: Schema.optionalKey(SparseServerSettings),
    modelCapabilityProfiles: Schema.optionalKey(ModelCapabilityProfiles),
    keybindingsOverridesOnly: Schema.optionalKey(Schema.Literal(true)),
  })).check(
    Schema.makeFilter((config) =>
      config.settings !== undefined || config.sparseSettings !== undefined
        ? true
        : "CompactServerConfig must include settings or sparseSettings.",
    ),
  ))();
export type CompactServerConfig = typeof CompactServerConfig.Type;

const ServerUpsertKeybindingReplaceTarget = /* @__PURE__ */ (() =>
  Schema.Struct({
    key: KeybindingValue,
    command: KeybindingCommand,
    when: Schema.optional(KeybindingWhen),
  }))();

export const ServerUpsertKeybindingInput = /* @__PURE__ */ (() =>
  Schema.Struct({
    key: KeybindingValue,
    command: KeybindingCommand,
    when: Schema.optional(KeybindingWhen),
    replace: Schema.optional(ServerUpsertKeybindingReplaceTarget),
    overridesOnly: Schema.optionalKey(Schema.Boolean),
    keybindingsDefaultsDigest: Schema.optionalKey(TrimmedNonEmptyString),
  }))();
export type ServerUpsertKeybindingInput = typeof ServerUpsertKeybindingInput.Type;

export const ServerRemoveKeybindingInput = /* @__PURE__ */ (() =>
  Schema.Struct({
    ...ServerUpsertKeybindingReplaceTarget.fields,
    overridesOnly: Schema.optionalKey(Schema.Boolean),
    keybindingsDefaultsDigest: Schema.optionalKey(TrimmedNonEmptyString),
  }))();
export type ServerRemoveKeybindingInput = typeof ServerRemoveKeybindingInput.Type;

export const ServerUpsertKeybindingResult = /* @__PURE__ */ (() =>
  Schema.Struct({
    keybindings: ResolvedKeybindingsConfig,
    issues: ServerConfigIssues,
    overridesOnly: Schema.optionalKey(Schema.Literal(true)),
  }))();
export type ServerUpsertKeybindingResult = typeof ServerUpsertKeybindingResult.Type;

export const ServerRemoveKeybindingResult = ServerUpsertKeybindingResult;
export type ServerRemoveKeybindingResult = typeof ServerRemoveKeybindingResult.Type;

export const ServerConfigUpdatedPayload = /* @__PURE__ */ (() =>
  Schema.Struct({
    issues: ServerConfigIssues,
    providers: ServerProviders,
    settings: Schema.optional(ServerSettingsFullWire),
  }))();
export type ServerConfigUpdatedPayload = typeof ServerConfigUpdatedPayload.Type;

export const ServerConfigKeybindingsUpdatedPayload = /* @__PURE__ */ (() =>
  Schema.Struct({
    keybindings: ResolvedKeybindingsConfig,
    issues: ServerConfigIssues,
    overridesOnly: Schema.optionalKey(Schema.Literal(true)),
  }))();
export type ServerConfigKeybindingsUpdatedPayload =
  typeof ServerConfigKeybindingsUpdatedPayload.Type;

export const ServerConfigProviderStatusesPayload = /* @__PURE__ */ (() =>
  Schema.Struct({
    providers: ServerProviders,
    modelCapabilityProfiles: Schema.optionalKey(ModelCapabilityProfiles),
  }))();
export type ServerConfigProviderStatusesPayload = typeof ServerConfigProviderStatusesPayload.Type;

export const ServerConfigProviderStatusDeltasPayload = /* @__PURE__ */ (() =>
  Schema.Struct({
    /** Every provider in order, as `serverProviderDeltas` from the list this client last received. */
    providers: ForwardCompatibleArray(ServerProviderDelta),
    modelCapabilityProfiles: Schema.optionalKey(ModelCapabilityProfiles),
  }))();
export type ServerConfigProviderStatusDeltasPayload =
  typeof ServerConfigProviderStatusDeltasPayload.Type;

/** Sent with a settings push when the host's telemetry status changes. Older servers send none. */
const TelemetryStatusPush = /* @__PURE__ */ (() => ({
  telemetry: Schema.optionalKey(ServerTelemetryStatus),
  relayTracingAllowed: Schema.optionalKey(Schema.Boolean),
}))();

export const ServerConfigSettingsUpdatedPayload = /* @__PURE__ */ (() =>
  Schema.Struct({
    settings: ServerSettingsFullWire,
    ...TelemetryStatusPush,
  }))();
export type ServerConfigSettingsUpdatedPayload = typeof ServerConfigSettingsUpdatedPayload.Type;

export const ServerConfigStreamSnapshotEvent = /* @__PURE__ */ (() =>
  Schema.Struct({
    version: Schema.Literal(1),
    type: Schema.Literal("snapshot"),
    config: ServerConfig,
  }))();
export type ServerConfigStreamSnapshotEvent = typeof ServerConfigStreamSnapshotEvent.Type;

export const ServerConfigStreamCompactSnapshotEvent = /* @__PURE__ */ (() =>
  Schema.Struct({
    version: Schema.Literal(1),
    type: Schema.Literal("compactSnapshot"),
    config: CompactServerConfig,
  }))();
export type ServerConfigStreamCompactSnapshotEvent =
  typeof ServerConfigStreamCompactSnapshotEvent.Type;

export const ServerConfigStreamSnapshotUnchangedEvent = /* @__PURE__ */ (() =>
  Schema.Struct({
    version: Schema.Literal(1),
    type: Schema.Literal("snapshotUnchanged"),
    serverTime: Schema.optionalKey(IsoDateTime),
    lastEventLoopStall: Schema.optionalKey(ServerEventLoopStall),
    providerCheckStamps: Schema.optionalKey(ForwardCompatibleArray(ServerProviderCheckStamp)),
  }))();
export type ServerConfigStreamSnapshotUnchangedEvent =
  typeof ServerConfigStreamSnapshotUnchangedEvent.Type;

function normalizeProviderForSnapshotDigest(provider: ServerProvider) {
  const {
    checkedAt: _checkedAt,
    loadedCatalogDigest: _loadedCatalogDigest,
    slashCommands,
    skills,
    usageLimits,
    versionAdvisory,
    ...rest
  } = provider;
  return {
    ...rest,
    ...(provider.catalogDigest !== undefined ? {} : { slashCommands, skills }),
    ...(usageLimits === undefined ? {} : { usageLimits: { ...usageLimits, checkedAt: undefined } }),
    ...(versionAdvisory === undefined
      ? {}
      : { versionAdvisory: { ...versionAdvisory, checkedAt: undefined } }),
  };
}

const encodeServerSettingsJson = /* @__PURE__ */ (() =>
  Schema.encodeSync(Schema.toCodecJson(ServerSettings)))();

/**
 * Deterministic digest of a `ServerConfig` snapshot, excluding per-connect transient fields,
 * stream-only fields, provider `checkedAt` stamps, and client-loaded machine catalogs when
 * `catalogDigest` stands for them.
 */
export function serverConfigSnapshotDigest(config: ServerConfig): string {
  const {
    serverTime: _serverTime,
    lastEventLoopStall: _lastEventLoopStall,
    environmentThemes: _environmentThemes,
    usageLimitSources: _usageLimitSources,
    hostPressure: _hostPressure,
    providers,
    settings,
    ...rest
  } = config;
  return canonicalJsonDigest({
    ...rest,
    settings: encodeServerSettingsJson(settings),
    providers: providers.map(normalizeProviderForSnapshotDigest),
  });
}

function serverConfigProviderCheckStamps(
  providers: ReadonlyArray<ServerProvider>,
): ServerProviderCheckStamp[] {
  return providers.map((provider) => ({
    instanceId: provider.instanceId,
    checkedAt: provider.checkedAt,
    ...(provider.usageLimits === undefined
      ? {}
      : { usageLimitsCheckedAt: provider.usageLimits.checkedAt }),
    ...(provider.versionAdvisory === undefined
      ? {}
      : { versionAdvisoryCheckedAt: provider.versionAdvisory.checkedAt }),
  }));
}

/** The reply to a subscriber whose `knownConfigDigest` matches `config`. */
export function serverConfigSnapshotUnchangedEvent(
  config: ServerConfig,
): ServerConfigStreamSnapshotUnchangedEvent {
  const providerCheckStamps = serverConfigProviderCheckStamps(config.providers);
  return {
    version: 1,
    type: "snapshotUnchanged",
    ...(config.serverTime === undefined ? {} : { serverTime: config.serverTime }),
    ...(config.lastEventLoopStall === undefined
      ? {}
      : { lastEventLoopStall: config.lastEventLoopStall }),
    ...(providerCheckStamps.length > 0 ? { providerCheckStamps } : {}),
  };
}

/** Rebuilds an initial `ServerConfig` from a cached copy plus a `snapshotUnchanged` reply. */
export function expandSnapshotUnchangedConfig(
  cachedConfig: ServerConfig,
  event: ServerConfigStreamSnapshotUnchangedEvent,
): ServerConfig {
  const {
    environmentThemes: _themes,
    usageLimitSources: _sources,
    hostPressure: _pressure,
    lastEventLoopStall: _stall,
    serverTime: _serverTime,
    ...base
  } = cachedConfig;
  const providers =
    event.providerCheckStamps !== undefined && event.providerCheckStamps.length > 0
      ? applyServerProviderCheckStamps(base.providers, event.providerCheckStamps)
      : base.providers;
  return {
    ...base,
    providers,
    ...(event.lastEventLoopStall === undefined
      ? {}
      : { lastEventLoopStall: event.lastEventLoopStall }),
    ...(event.serverTime === undefined ? {} : { serverTime: event.serverTime }),
  };
}

export const ServerConfigStreamKeybindingsUpdatedEvent = /* @__PURE__ */ (() =>
  Schema.Struct({
    version: Schema.Literal(1),
    type: Schema.Literal("keybindingsUpdated"),
    payload: ServerConfigKeybindingsUpdatedPayload,
  }))();
export type ServerConfigStreamKeybindingsUpdatedEvent =
  typeof ServerConfigStreamKeybindingsUpdatedEvent.Type;

export const ServerConfigStreamProviderStatusesEvent = /* @__PURE__ */ (() =>
  Schema.Struct({
    version: Schema.Literal(1),
    type: Schema.Literal("providerStatuses"),
    payload: ServerConfigProviderStatusesPayload,
  }))();
export type ServerConfigStreamProviderStatusesEvent =
  typeof ServerConfigStreamProviderStatusesEvent.Type;

export const ServerConfigStreamProviderStatusDeltasEvent = /* @__PURE__ */ (() =>
  Schema.Struct({
    version: Schema.Literal(1),
    type: Schema.Literal("providerStatusDeltas"),
    payload: ServerConfigProviderStatusDeltasPayload,
  }))();
export type ServerConfigStreamProviderStatusDeltasEvent =
  typeof ServerConfigStreamProviderStatusDeltasEvent.Type;

export const ServerConfigStreamSettingsUpdatedEvent = /* @__PURE__ */ (() =>
  Schema.Struct({
    version: Schema.Literal(1),
    type: Schema.Literal("settingsUpdated"),
    payload: ServerConfigSettingsUpdatedPayload,
  }))();
export type ServerConfigStreamSettingsUpdatedEvent =
  typeof ServerConfigStreamSettingsUpdatedEvent.Type;

export const ServerConfigStreamSettingsPatchedEvent = /* @__PURE__ */ (() =>
  Schema.Struct({
    version: Schema.Literal(1),
    type: Schema.Literal("settingsPatched"),
    payload: Schema.Struct({ ...ServerSettingsWirePatch.fields, ...TelemetryStatusPush }),
  }))();
export type ServerConfigStreamSettingsPatchedEvent =
  typeof ServerConfigStreamSettingsPatchedEvent.Type;

export const ServerConfigEnvironmentThemesUpdatedPayload = /* @__PURE__ */ (() =>
  Schema.Struct({
    themes: Schema.Array(EnvironmentTheme),
  }))();
export type ServerConfigEnvironmentThemesUpdatedPayload =
  typeof ServerConfigEnvironmentThemesUpdatedPayload.Type;

export const ServerConfigStreamEnvironmentThemesUpdatedEvent = /* @__PURE__ */ (() =>
  Schema.Struct({
    version: Schema.Literal(1),
    type: Schema.Literal("environmentThemesUpdated"),
    payload: ServerConfigEnvironmentThemesUpdatedPayload,
  }))();
export type ServerConfigStreamEnvironmentThemesUpdatedEvent =
  typeof ServerConfigStreamEnvironmentThemesUpdatedEvent.Type;

export const ServerConfigUsageLimitSourcesUpdatedPayload = /* @__PURE__ */ Schema.Struct({
  sources: UsageLimitSourceSnapshots,
});
export type ServerConfigUsageLimitSourcesUpdatedPayload =
  typeof ServerConfigUsageLimitSourcesUpdatedPayload.Type;

export const ServerConfigStreamUsageLimitSourcesUpdatedEvent = /* @__PURE__ */ (() =>
  Schema.Struct({
    version: Schema.Literal(1),
    type: Schema.Literal("usageLimitSourcesUpdated"),
    payload: ServerConfigUsageLimitSourcesUpdatedPayload,
  }))();
export type ServerConfigStreamUsageLimitSourcesUpdatedEvent =
  typeof ServerConfigStreamUsageLimitSourcesUpdatedEvent.Type;

export const ServerConfigStreamHostPressureUpdatedEvent = /* @__PURE__ */ (() =>
  Schema.Struct({
    version: Schema.Literal(1),
    type: Schema.Literal("hostPressureUpdated"),
    payload: HostPressure,
  }))();
export type ServerConfigStreamHostPressureUpdatedEvent =
  typeof ServerConfigStreamHostPressureUpdatedEvent.Type;

export const ServerConfigDiscoveryUpdatedPayload = /* @__PURE__ */ (() =>
  Schema.Struct({
    availableEditors: Schema.optionalKey(ForwardCompatibleArray(EditorId)),
    shellRevealInFileManager: Schema.optionalKey(Schema.Boolean),
    shellRevealInFileManagerKind: Schema.optionalKey(FileManagerRevealKind),
    remoteOpenTargets: Schema.optionalKey(ForwardCompatibleArray(RemoteOpenTarget)),
    directEndpoints: Schema.optionalKey(ForwardCompatibleArray(ServerDirectEndpoint)),
  }))();
export type ServerConfigDiscoveryUpdatedPayload = typeof ServerConfigDiscoveryUpdatedPayload.Type;

export const ServerConfigStreamDiscoveryUpdatedEvent = /* @__PURE__ */ (() =>
  Schema.Struct({
    version: Schema.Literal(1),
    type: Schema.Literal("discoveryUpdated"),
    payload: ServerConfigDiscoveryUpdatedPayload,
  }))();
export type ServerConfigStreamDiscoveryUpdatedEvent =
  typeof ServerConfigStreamDiscoveryUpdatedEvent.Type;

export const ServerConfigCheckStampsUpdatedPayload = /* @__PURE__ */ (() =>
  Schema.Struct({
    providers: Schema.optionalKey(ForwardCompatibleArray(ServerProviderCheckStamp)),
    usageLimitSources: Schema.optionalKey(ForwardCompatibleArray(UsageLimitSourceCheckStamp)),
  }))();
export type ServerConfigCheckStampsUpdatedPayload =
  typeof ServerConfigCheckStampsUpdatedPayload.Type;

export const ServerConfigStreamCheckStampsUpdatedEvent = /* @__PURE__ */ (() =>
  Schema.Struct({
    version: Schema.Literal(1),
    type: Schema.Literal("checkStampsUpdated"),
    payload: ServerConfigCheckStampsUpdatedPayload,
  }))();
export type ServerConfigStreamCheckStampsUpdatedEvent =
  typeof ServerConfigStreamCheckStampsUpdatedEvent.Type;

export const ServerConfigStreamEvent = /* @__PURE__ */ Schema.Union([
  ServerConfigStreamSnapshotEvent,
  ServerConfigStreamCompactSnapshotEvent,
  ServerConfigStreamSnapshotUnchangedEvent,
  ServerConfigStreamKeybindingsUpdatedEvent,
  ServerConfigStreamProviderStatusesEvent,
  ServerConfigStreamProviderStatusDeltasEvent,
  ServerConfigStreamSettingsUpdatedEvent,
  ServerConfigStreamSettingsPatchedEvent,
  ServerConfigStreamEnvironmentThemesUpdatedEvent,
  ServerConfigStreamUsageLimitSourcesUpdatedEvent,
  ServerConfigStreamHostPressureUpdatedEvent,
  ServerConfigStreamDiscoveryUpdatedEvent,
  ServerConfigStreamCheckStampsUpdatedEvent,
]);
export type ServerConfigStreamEvent = typeof ServerConfigStreamEvent.Type;

export const ServerSelfUpdateOutcome = /* @__PURE__ */ (() =>
  Schema.Struct({
    id: TrimmedNonEmptyString,
    fromVersion: TrimmedNonEmptyString,
    targetVersion: TrimmedNonEmptyString,
    status: Schema.Literals(["committed", "rolled-back", "failed"]),
    reason: Schema.optionalKey(TrimmedNonEmptyString),
  }))();
export type ServerSelfUpdateOutcome = typeof ServerSelfUpdateOutcome.Type;

export const ServerLifecycleReadyPayload = /* @__PURE__ */ (() =>
  Schema.Struct({
    at: IsoDateTime,
    environment: ExecutionEnvironmentDescriptor,
    updateOutcome: Schema.optionalKey(ServerSelfUpdateOutcome),
  }))();
export type ServerLifecycleReadyPayload = typeof ServerLifecycleReadyPayload.Type;

export const ServerLifecycleWelcomePayload = /* @__PURE__ */ (() =>
  Schema.Struct({
    environment: ExecutionEnvironmentDescriptor,
    cwd: TrimmedNonEmptyString,
    projectName: TrimmedNonEmptyString,
    bootstrapStatus: Schema.optional(Schema.Literals(["pending", "complete"])),
    bootstrapProjectId: Schema.optional(ProjectId),
    bootstrapThreadId: Schema.optional(ThreadId),
    bootstrapProjectCreated: Schema.optional(Schema.Boolean),
    bootstrapThreadCreated: Schema.optional(Schema.Boolean),
  }))();
export type ServerLifecycleWelcomePayload = typeof ServerLifecycleWelcomePayload.Type;

export const ServerLifecycleLegacyThreadMigrationPayload = /* @__PURE__ */ (() =>
  Schema.Struct({
    status: Schema.Union([Schema.Literal("running"), Schema.Literal("complete")]),
    totalThreadCount: NonNegativeInt,
  }))();
export type ServerLifecycleLegacyThreadMigrationPayload =
  typeof ServerLifecycleLegacyThreadMigrationPayload.Type;

export const ServerLifecycleStreamWelcomeEvent = /* @__PURE__ */ (() =>
  Schema.Struct({
    version: Schema.Literal(1),
    sequence: NonNegativeInt,
    type: Schema.Literal("welcome"),
    payload: ServerLifecycleWelcomePayload,
  }))();
export type ServerLifecycleStreamWelcomeEvent = typeof ServerLifecycleStreamWelcomeEvent.Type;

export const ServerLifecycleStreamReadyEvent = /* @__PURE__ */ (() =>
  Schema.Struct({
    version: Schema.Literal(1),
    sequence: NonNegativeInt,
    type: Schema.Literal("ready"),
    payload: ServerLifecycleReadyPayload,
  }))();
export type ServerLifecycleStreamReadyEvent = typeof ServerLifecycleStreamReadyEvent.Type;

export const ServerLifecycleStreamLegacyThreadMigrationEvent = /* @__PURE__ */ (() =>
  Schema.Struct({
    version: Schema.Literal(1),
    sequence: NonNegativeInt,
    type: Schema.Literal("legacyThreadMigration"),
    payload: ServerLifecycleLegacyThreadMigrationPayload,
  }))();
export type ServerLifecycleStreamLegacyThreadMigrationEvent =
  typeof ServerLifecycleStreamLegacyThreadMigrationEvent.Type;

export const ServerLifecycleStreamEvent = /* @__PURE__ */ Schema.Union([
  ServerLifecycleStreamWelcomeEvent,
  ServerLifecycleStreamReadyEvent,
  ServerLifecycleStreamLegacyThreadMigrationEvent,
]);
export type ServerLifecycleStreamEvent = typeof ServerLifecycleStreamEvent.Type;

export const ServerProviderUpdatedPayload = /* @__PURE__ */ Schema.Struct({
  providers: ServerProviders,
});
export type ServerProviderUpdatedPayload = typeof ServerProviderUpdatedPayload.Type;

export const ServerProviderUpdateInput = /* @__PURE__ */ (() =>
  Schema.Struct({
    provider: ProviderDriverKind,
    targetVersion: Schema.optionalKey(TrimmedNonEmptyString),
    instanceId: Schema.optionalKey(ProviderInstanceId),
  }))();
export type ServerProviderUpdateInput = typeof ServerProviderUpdateInput.Type;

export class ServerProviderUpdateError
  extends /* @__PURE__ */ (() =>
    Schema.TaggedError<ServerProviderUpdateError>()("ServerProviderUpdateError", {
      provider: ProviderDriverKind,
      reason: TrimmedNonEmptyString,
      cause: Schema.optional(Schema.Defect()),
    }))()
{
  override get message(): string {
    return `Provider update failed for ${this.provider}: ${this.reason}`;
  }
}

export const DatabaseMigrationProgress = /* @__PURE__ */ (() =>
  Schema.Struct({
    current: Schema.Int.check(Schema.isGreaterThan(0)),
    total: Schema.Int.check(Schema.isGreaterThan(0)),
    long: Schema.optionalKey(Schema.Boolean),
  }))();
export type DatabaseMigrationProgress = typeof DatabaseMigrationProgress.Type;

export const ServerStartupStatus = /* @__PURE__ */ (() =>
  Schema.Struct({
    status: Schema.Literal("starting"),
    migration: Schema.NullOr(DatabaseMigrationProgress),
  }))();
export type ServerStartupStatus = typeof ServerStartupStatus.Type;

export const ServerNpmReleaseInput = /* @__PURE__ */ (() =>
  Schema.Struct({
    spec: Schema.String.check(
      Schema.isMaxLength(64),
      Schema.isPattern(/^(?:latest|nightly|\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)$/),
    ),
  }))();
export type ServerNpmReleaseInput = typeof ServerNpmReleaseInput.Type;

export const ServerNpmRelease = /* @__PURE__ */ (() =>
  Schema.Struct({
    version: Schema.String,
    databaseMigration: Schema.optionalKey(Schema.Int),
  }))();
export type ServerNpmRelease = typeof ServerNpmRelease.Type;

export const ServerSelfUpdateInput = /* @__PURE__ */ (() =>
  Schema.Struct({
    /** Exact npm version, never a dist-tag, so server and client agree on the request. */
    targetVersion: TrimmedNonEmptyString,
    /** Desktop-managed hosts move their app to this update track first. Sent only for a track switch. */
    channel: Schema.optionalKey(DesktopUpdateChannelSchema),
    /** The target release's highest migration; the host refuses to leave Nightly without it. */
    targetDatabaseMigration: Schema.optionalKey(Schema.Int),
    stageOnly: Schema.optionalKey(Schema.Boolean),
  }))();
export type ServerSelfUpdateInput = typeof ServerSelfUpdateInput.Type;

export const ServerSelfUpdateResult = /* @__PURE__ */ (() =>
  Schema.Struct({
    targetVersion: TrimmedNonEmptyString,
    method: ServerSelfUpdateMethod,
    updateId: Schema.optionalKey(TrimmedNonEmptyString),
    desktopUpdateToken: Schema.optionalKey(TrimmedNonEmptyString),
  }))();
export type ServerSelfUpdateResult = typeof ServerSelfUpdateResult.Type;

export const DesktopUpdateCommitInput = /* @__PURE__ */ Schema.Struct({
  requestId: TrimmedNonEmptyString,
});
export type DesktopUpdateCommitInput = typeof DesktopUpdateCommitInput.Type;

export const ServerSelfUpdateProgressStage = /* @__PURE__ */ Schema.Literals([
  "downloading",
  "installing",
]);
export type ServerSelfUpdateProgressStage = typeof ServerSelfUpdateProgressStage.Type;

export const ServerSelfUpdateProgressEvent = /* @__PURE__ */ (() =>
  Schema.Union([
    Schema.Struct({
      type: Schema.Literal("progress"),
      stage: ServerSelfUpdateProgressStage,
    }),
    Schema.Struct({
      type: Schema.Literal("complete"),
      result: ServerSelfUpdateResult,
    }),
  ]))();
export type ServerSelfUpdateProgressEvent = typeof ServerSelfUpdateProgressEvent.Type;
