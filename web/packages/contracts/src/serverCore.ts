import * as Schema from "effect/Schema";
import {
  TrimmedNonEmptyString,
  ForwardCompatibleArray,
  IsoDateTime,
  ProjectId,
  ThreadId,
  ProviderThreadId,
  NonNegativeInt,
  PositiveInt,
} from "./baseSchemas.ts";
import { AcpRegistryUrlAuthAction } from "./acpRegistry.ts";
import { ModelCapabilities, ProviderOptionDescriptor, ModelCapabilityProfiles } from "./model.ts";
import * as Effect from "effect/Effect";
import { ProviderInstanceId, ProviderDriverKind } from "./providerInstance.ts";
import { RuntimeMode } from "./providerPolicy.ts";
import {
  ServerProviderUsageLimits,
  type UsageLimitSourceSnapshot,
  UsageLimitSourceSnapshots,
} from "./providerUsageLimits.ts";
import type {
  ServerProviderDelta,
  ServerProviderCheckStamp,
  UsageLimitSourceCheckStamp,
  CompactServerConfig,
} from "./serverRpc.ts";
import {
  TelemetryTier,
  ServerSettingsFullWire,
  decodeSparseServerSettings,
  ServerSettings,
} from "./settings.ts";
import { ExecutionEnvironmentDescriptor, type EnvironmentMachineKind } from "./environment.ts";
import { ServerAuthDescriptor } from "./auth.ts";
import { ResolvedKeybindingsConfig } from "./keybindings.ts";
import { EditorId, RemoteOpenTarget, FileManagerRevealKind } from "./editor.ts";
import { ManagedPolicySummary } from "./managedPolicy.ts";
import { HostPressure } from "./resourceTelemetry.ts";
import { DesktopUpdateChannelSchema } from "./ipc.ts";

const KeybindingsMalformedConfigIssue = /* @__PURE__ */ (() =>
  Schema.Struct({
    kind: Schema.Literal("keybindings.malformed-config"),
    message: TrimmedNonEmptyString,
  }))();

const KeybindingsInvalidEntryIssue = /* @__PURE__ */ (() =>
  Schema.Struct({
    kind: Schema.Literal("keybindings.invalid-entry"),
    message: TrimmedNonEmptyString,
    index: Schema.Number,
  }))();

export const ServerConfigIssue = /* @__PURE__ */ Schema.Union([
  KeybindingsMalformedConfigIssue,
  KeybindingsInvalidEntryIssue,
]);
export type ServerConfigIssue = typeof ServerConfigIssue.Type;

export const ServerConfigIssues = /* @__PURE__ */ ForwardCompatibleArray(ServerConfigIssue);

export const ServerProviderState = /* @__PURE__ */ Schema.Literals([
  "ready",
  "warning",
  "error",
  "disabled",
]);
export type ServerProviderState = typeof ServerProviderState.Type;

export const ServerProviderAuthStatus = /* @__PURE__ */ Schema.Literals([
  "authenticated",
  "unauthenticated",
  "unknown",
]);
export type ServerProviderAuthStatus = typeof ServerProviderAuthStatus.Type;

export const ServerProviderAuth = /* @__PURE__ */ (() =>
  Schema.Struct({
    status: ServerProviderAuthStatus,
    type: Schema.optional(TrimmedNonEmptyString),
    label: Schema.optional(TrimmedNonEmptyString),
    email: Schema.optional(TrimmedNonEmptyString),
    action: Schema.optional(AcpRegistryUrlAuthAction),
    canLogout: Schema.optional(Schema.Boolean),
    subscriptionSharing: Schema.optional(Schema.Boolean),
    profileId: Schema.optional(TrimmedNonEmptyString),
    workspaceId: Schema.optional(TrimmedNonEmptyString),
    /** Origin of the custom endpoint the instance sends its requests to. */
    endpoint: Schema.optional(TrimmedNonEmptyString),
    /** The instance's routing could not be read, so it may send its requests to a custom endpoint. */
    endpointUnknown: Schema.optional(Schema.Boolean),
  }))();
export type ServerProviderAuth = typeof ServerProviderAuth.Type;

export const ServerProviderModel = /* @__PURE__ */ (() =>
  Schema.Struct({
    slug: TrimmedNonEmptyString,
    name: TrimmedNonEmptyString,
    shortName: Schema.optional(TrimmedNonEmptyString),
    subProvider: Schema.optional(TrimmedNonEmptyString),
    aliases: Schema.optional(Schema.Array(TrimmedNonEmptyString)),
    badge: Schema.optional(Schema.Literal("new")),
    isCustom: Schema.Boolean,
    isDefault: Schema.optional(Schema.Boolean),
    isLegacy: Schema.optional(Schema.Boolean),
    // False when the provider can run this model in sessions but not for
    // application text generation. Absent means supported.
    supportsTextGeneration: Schema.optional(Schema.Boolean),
    supportsAudioInput: Schema.optional(Schema.Boolean),
    capabilities: Schema.NullOr(ModelCapabilities),
  }))();
export type ServerProviderModel = typeof ServerProviderModel.Type;

/** A backend a provider's models run on, such as one of fx's. */
export const ServerProviderSubProvider = /* @__PURE__ */ (() =>
  Schema.Struct({
    name: TrimmedNonEmptyString,
    /** Why none of its models can run now, such as a signed-out backend. */
    unavailableReason: Schema.optional(TrimmedNonEmptyString),
  }))();
export type ServerProviderSubProvider = typeof ServerProviderSubProvider.Type;

export const ServerProviderUpdateRequiredModel = /* @__PURE__ */ (() =>
  Schema.Struct({
    slug: TrimmedNonEmptyString,
    name: TrimmedNonEmptyString,
    badge: Schema.optional(Schema.Literal("new")),
    minVersion: TrimmedNonEmptyString,
  }))();
export type ServerProviderUpdateRequiredModel = typeof ServerProviderUpdateRequiredModel.Type;

export const ServerProviderSlashCommandInput = /* @__PURE__ */ Schema.Struct({
  hint: TrimmedNonEmptyString,
});
export type ServerProviderSlashCommandInput = typeof ServerProviderSlashCommandInput.Type;

export const ServerProviderSlashCommand = /* @__PURE__ */ (() =>
  Schema.Struct({
    name: TrimmedNonEmptyString,
    description: Schema.optional(TrimmedNonEmptyString),
    input: Schema.optional(ServerProviderSlashCommandInput),
  }))();
export type ServerProviderSlashCommand = typeof ServerProviderSlashCommand.Type;

export const ServerProviderSkill = /* @__PURE__ */ (() =>
  Schema.Struct({
    name: TrimmedNonEmptyString,
    description: Schema.optional(TrimmedNonEmptyString),
    path: TrimmedNonEmptyString,
    scope: Schema.optional(TrimmedNonEmptyString),
    enabled: Schema.Boolean,
    displayName: Schema.optional(TrimmedNonEmptyString),
    shortDescription: Schema.optional(TrimmedNonEmptyString),
    /** Claude disable-model-invocation: only users can invoke; composers must offer a slash command. */
    userInvocationOnly: Schema.optional(Schema.Boolean),
    /** Claude user-invocable:false: only agents can invoke; composers must hide the slash command. */
    userInvocable: Schema.optional(Schema.Boolean),
  }))();
export type ServerProviderSkill = typeof ServerProviderSkill.Type;

export const ServerProviderWorkspaceSnapshot = /* @__PURE__ */ (() =>
  Schema.Struct({
    cwd: TrimmedNonEmptyString,
    /** The directory scanned in place of `cwd` while its folder was missing. */
    fallbackCwd: Schema.optionalKey(TrimmedNonEmptyString),
    checkedAt: IsoDateTime,
    slashCommands: Schema.Array(ServerProviderSlashCommand),
    slashCommandsPending: Schema.optional(Schema.Boolean),
    skills: Schema.Array(ServerProviderSkill),
    optionDescriptors: Schema.optional(Schema.Array(ProviderOptionDescriptor)),
    // Absent means the provider's machine `models`, which keeps most snapshots small.
    models: Schema.optional(Schema.Array(ServerProviderModel)),
    modelsPending: Schema.optional(Schema.Boolean),
  }))();
export type ServerProviderWorkspaceSnapshot = typeof ServerProviderWorkspaceSnapshot.Type;

export const PROVIDER_WORKSPACE_SNAPSHOT_TTL_MS = 5 * 60_000;

export function isProviderWorkspaceSnapshotCurrent(
  snapshot: Pick<ServerProviderWorkspaceSnapshot, "checkedAt">,
  nowMs: number,
): boolean {
  return nowMs - Date.parse(snapshot.checkedAt) < PROVIDER_WORKSPACE_SNAPSHOT_TTL_MS;
}

/** A pending snapshot keeps what it found before and is rescanned before its TTL. */
export function isProviderWorkspaceSnapshotPending(
  snapshot: Pick<ServerProviderWorkspaceSnapshot, "slashCommandsPending" | "modelsPending">,
): boolean {
  return snapshot.slashCommandsPending === true || snapshot.modelsPending === true;
}

/** Unavailable snapshots must set installed and enabled false. */
export const ServerProviderAvailability = /* @__PURE__ */ Schema.Literals([
  "available",
  "unavailable",
]);
export type ServerProviderAvailability = typeof ServerProviderAvailability.Type;

export const ServerProviderContinuation = /* @__PURE__ */ Schema.Struct({
  groupKey: TrimmedNonEmptyString,
});
export type ServerProviderContinuation = typeof ServerProviderContinuation.Type;

export const ServerProviderCompatibilityStatus = /* @__PURE__ */ Schema.Literals([
  "unknown",
  "supported",
  "graceful",
  "unsupported",
  "broken",
]);
export const ServerProviderCompatibilityAdvisory = /* @__PURE__ */ (() =>
  Schema.Struct({
    status: ServerProviderCompatibilityStatus,
    latestVersionStatus: Schema.optionalKey(ServerProviderCompatibilityStatus),
    message: Schema.NullOr(TrimmedNonEmptyString),
    recommendedVersion: Schema.NullOr(TrimmedNonEmptyString),
    recommendedRange: Schema.NullOr(TrimmedNonEmptyString),
  }))();
export type ServerProviderCompatibilityAdvisory = typeof ServerProviderCompatibilityAdvisory.Type;

export const ServerProviderVersionAdvisoryStatus = /* @__PURE__ */ Schema.Literals([
  "unknown",
  "current",
  "behind_latest",
]);
export type ServerProviderVersionAdvisoryStatus = typeof ServerProviderVersionAdvisoryStatus.Type;

export const ServerProviderVersionAdvisory = /* @__PURE__ */ (() =>
  Schema.Struct({
    status: ServerProviderVersionAdvisoryStatus,
    currentVersion: Schema.NullOr(TrimmedNonEmptyString),
    latestVersion: Schema.NullOr(TrimmedNonEmptyString),
    updateCommand: Schema.NullOr(TrimmedNonEmptyString),
    canUpdate: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
    canInstallVersion: Schema.optionalKey(Schema.Boolean),
    checkedAt: Schema.NullOr(IsoDateTime),
    message: Schema.NullOr(TrimmedNonEmptyString),
  }))();
export type ServerProviderVersionAdvisory = typeof ServerProviderVersionAdvisory.Type;

export const ServerProviderUpdateStatus = /* @__PURE__ */ Schema.Literals([
  "idle",
  "queued",
  "running",
  "succeeded",
  "failed",
  "unchanged",
]);
export type ServerProviderUpdateStatus = typeof ServerProviderUpdateStatus.Type;

export const ServerProviderUpdateState = /* @__PURE__ */ (() =>
  Schema.Struct({
    status: ServerProviderUpdateStatus,
    startedAt: Schema.NullOr(IsoDateTime),
    finishedAt: Schema.NullOr(IsoDateTime),
    message: Schema.NullOr(TrimmedNonEmptyString),
    output: Schema.NullOr(Schema.String.check(Schema.isMaxLength(10_000))),
  }))();
export type ServerProviderUpdateState = typeof ServerProviderUpdateState.Type;

export const McpStartupFailure = /* @__PURE__ */ (() =>
  Schema.Struct({
    name: Schema.String,
    canDisable: Schema.Boolean,
    definedBy: Schema.Literals(["agent", "settings", "project"]),
    projectId: Schema.NullOr(ProjectId),
    // An agent's OAuth flow needs the session that reported the failure.
    signIn: Schema.optionalKey(
      Schema.Struct({ threadId: ThreadId, providerThreadId: ProviderThreadId }),
    ),
  }))();
export type McpStartupFailure = typeof McpStartupFailure.Type;

export const ServerProvider = /* @__PURE__ */ (() =>
  Schema.Struct({
    mcpStartupFailures: Schema.optionalKey(Schema.Array(McpStartupFailure)),
    // Only instanceId is stable enough for provider routing.
    instanceId: ProviderInstanceId,
    driver: ProviderDriverKind,
    displayName: Schema.optional(TrimmedNonEmptyString),
    accentColor: Schema.optional(TrimmedNonEmptyString),
    // Validate driver-supplied remote icons against the driver's trusted origin.
    iconUrl: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(2_048))),
    badgeLabel: Schema.optional(TrimmedNonEmptyString),
    continuation: Schema.optional(ServerProviderContinuation),
    showInteractionModeToggle: Schema.optional(Schema.Boolean),
    reportsContextWindow: Schema.optional(Schema.Boolean),
    supportedRuntimeModes: Schema.optional(ForwardCompatibleArray(RuntimeMode)),
    supportsConversationRollback: Schema.optional(Schema.Boolean),
    supportsTextGeneration: Schema.optional(Schema.Boolean),
    supportsNativeGoals: Schema.optional(Schema.Boolean),
    /** Its text generation can read a checkout, which review guides need. */
    investigatesCheckout: Schema.optional(Schema.Boolean),
    setup: Schema.optional(
      Schema.Struct({
        canAuthenticate: Schema.Boolean,
        canInstall: Schema.Boolean,
        documentationUrl: Schema.optionalKey(
          TrimmedNonEmptyString.check(Schema.isMaxLength(2_048)),
        ),
      }),
    ),
    nativeSessions: Schema.optional(
      Schema.Struct({
        canList: Schema.Boolean,
        canLoad: Schema.Boolean,
        canResume: Schema.Boolean,
        canDelete: Schema.optional(Schema.Boolean),
      }),
    ),
    configurableProviders: Schema.optional(Schema.Boolean),
    runtimePaths: Schema.optionalKey(
      Schema.Struct({
        homePath: TrimmedNonEmptyString,
        shadowHomePath: Schema.NullOr(TrimmedNonEmptyString),
      }),
    ),
    enabled: Schema.Boolean,
    installed: Schema.Boolean,
    version: Schema.NullOr(TrimmedNonEmptyString),
    // Version reported by the installed CLI for a local provider with a separate
    // server. Null means unknown; absence keeps legacy snapshots on `version`.
    installedVersion: Schema.optionalKey(Schema.NullOr(TrimmedNonEmptyString)),
    status: ServerProviderState,
    auth: ServerProviderAuth,
    checkedAt: IsoDateTime,
    message: Schema.optional(TrimmedNonEmptyString),
    availability: Schema.optional(ServerProviderAvailability),
    unavailableReason: Schema.optional(TrimmedNonEmptyString),
    models: Schema.Array(ServerProviderModel),
    // Pickers group `models` under these, in order, by `subProvider`.
    subProviders: Schema.optional(Schema.Array(ServerProviderSubProvider)),
    // Set for the one failed check that follows a ready one: pickers keep offering `models`.
    modelsRetained: Schema.optionalKey(Schema.Boolean),
    // Set by a ready check whose `models` may lack some the provider still offers, so they are kept.
    modelsIncomplete: Schema.optionalKey(Schema.Boolean),
    // Kept apart from `models` so clients that predate it never offer them.
    updateRequiredModels: Schema.optionalKey(Schema.Array(ServerProviderUpdateRequiredModel)),
    slashCommands: Schema.Array(ServerProviderSlashCommand).pipe(
      Schema.withDecodingDefault(Effect.succeed([])),
    ),
    skills: Schema.Array(ServerProviderSkill).pipe(Schema.withDecodingDefault(Effect.succeed([]))),
    workspaceSnapshots: Schema.optionalKey(Schema.Array(ServerProviderWorkspaceSnapshot)),
    /**
     * Set when the server rescanned a workspace after a session start and its skills or commands
     * changed. Clients holding fetched workspace snapshots for this provider fetch them again.
     */
    workspaceRescannedAt: Schema.optionalKey(IsoDateTime),
    usageLimits: Schema.optional(ServerProviderUsageLimits),
    versionAdvisory: Schema.optionalKey(ServerProviderVersionAdvisory),
    compatibilityAdvisory: Schema.optionalKey(ServerProviderCompatibilityAdvisory),
    updateState: Schema.optionalKey(ServerProviderUpdateState),
    /**
     * Stands for the machine slash commands and skills, which are then left out. Sent to clients
     * that ask for catalog digests; they load both lists with their next cwd snapshot.
     */
    catalogDigest: Schema.optionalKey(TrimmedNonEmptyString),
    /** Set by the client, never sent: the `catalogDigest` its slash commands and skills belong to. */
    loadedCatalogDigest: Schema.optionalKey(TrimmedNonEmptyString),
  }))();
export type ServerProvider = typeof ServerProvider.Type;

/** Rebuilds the provider list `serverProviderDeltas` was made from. */
export function applyServerProviderDeltas(
  previous: ReadonlyArray<ServerProvider>,
  deltas: ReadonlyArray<ServerProviderDelta>,
): ServerProvider[] {
  const held = new Map(previous.map((provider) => [provider.instanceId, provider]));
  return deltas.flatMap((delta) => {
    const base = held.get(delta.instanceId);
    const models = delta.models ?? base?.models;
    const slashCommands = delta.slashCommands ?? base?.slashCommands;
    const skills = delta.skills ?? base?.skills;
    // A list this reader never held cannot be rebuilt; drop the provider like an unreadable one.
    return models && slashCommands && skills ? [{ ...delta, models, slashCommands, skills }] : [];
  });
}

export type ProviderWithModelCatalog = {
  readonly models?: ReadonlyArray<ServerProviderModel> | undefined;
  readonly workspaceSnapshots?: ReadonlyArray<ServerProviderWorkspaceSnapshot> | undefined;
};

/** Restores inline `capabilities.optionDescriptors` from a `modelCapabilityProfiles` table. */
export function expandProviderModelCapabilities<T extends ProviderWithModelCatalog>(
  providers: ReadonlyArray<T>,
  profiles: ModelCapabilityProfiles | undefined,
): ReadonlyArray<T> {
  if (profiles === undefined) return providers;
  const expandModels = (
    models: ReadonlyArray<ServerProviderModel>,
  ): ReadonlyArray<ServerProviderModel> => {
    let changed = false;
    const next = models.map((model) => {
      const profileId = model.capabilities?.optionProfileId;
      if (profileId === undefined) return model;
      changed = true;
      const { optionProfileId: _profileId, ...restCapabilities } = model.capabilities!;
      const descriptors = Object.hasOwn(profiles, profileId) ? profiles[profileId] : undefined;
      return {
        ...model,
        capabilities:
          descriptors !== undefined
            ? { ...restCapabilities, optionDescriptors: descriptors }
            : restCapabilities,
      };
    });
    return changed ? next : models;
  };
  let anyProviderChanged = false;
  const expanded = providers.map((provider) => {
    const nextModels = provider.models === undefined ? undefined : expandModels(provider.models);
    let snapshotsChanged = false;
    const nextSnapshots = provider.workspaceSnapshots?.map((snapshot) => {
      if (snapshot.models === undefined) return snapshot;
      const expandedSnapshotModels = expandModels(snapshot.models);
      if (expandedSnapshotModels === snapshot.models) return snapshot;
      snapshotsChanged = true;
      return { ...snapshot, models: expandedSnapshotModels };
    });
    if (nextModels === provider.models && !snapshotsChanged) return provider;
    anyProviderChanged = true;
    return {
      ...provider,
      ...(nextModels !== undefined ? { models: nextModels } : {}),
      ...(snapshotsChanged && nextSnapshots !== undefined
        ? { workspaceSnapshots: nextSnapshots }
        : {}),
    };
  });
  return anyProviderChanged ? expanded : providers;
}

/** Applies `serverProviderCheckStamps` in place while keeping unchanged providers and catalogs by reference. */
export function applyServerProviderCheckStamps(
  previous: ReadonlyArray<ServerProvider>,
  stamps: ReadonlyArray<ServerProviderCheckStamp>,
): ReadonlyArray<ServerProvider> {
  if (stamps.length === 0) return previous;
  const byInstanceId = new Map(stamps.map((stamp) => [stamp.instanceId, stamp]));
  let changed = false;
  const next = previous.map((provider) => {
    const stamp = byInstanceId.get(provider.instanceId);
    if (stamp === undefined) return provider;
    const checkedAt = stamp.checkedAt ?? provider.checkedAt;
    const usageLimits =
      stamp.usageLimitsCheckedAt !== undefined &&
      provider.usageLimits !== undefined &&
      provider.usageLimits.checkedAt !== stamp.usageLimitsCheckedAt
        ? { ...provider.usageLimits, checkedAt: stamp.usageLimitsCheckedAt }
        : provider.usageLimits;
    const versionAdvisory =
      stamp.versionAdvisoryCheckedAt !== undefined &&
      provider.versionAdvisory !== undefined &&
      provider.versionAdvisory.checkedAt !== stamp.versionAdvisoryCheckedAt
        ? { ...provider.versionAdvisory, checkedAt: stamp.versionAdvisoryCheckedAt }
        : provider.versionAdvisory;
    if (
      checkedAt === provider.checkedAt &&
      usageLimits === provider.usageLimits &&
      versionAdvisory === provider.versionAdvisory
    ) {
      return provider;
    }
    changed = true;
    return {
      ...provider,
      checkedAt,
      ...(usageLimits === undefined ? {} : { usageLimits }),
      ...(versionAdvisory === undefined ? {} : { versionAdvisory }),
    };
  });
  return changed ? next : previous;
}

/** Applies `usageLimitSourceCheckStamps` while keeping unchanged sources and accounts by reference. */
export function applyUsageLimitSourceCheckStamps(
  previous: ReadonlyArray<UsageLimitSourceSnapshot>,
  stamps: ReadonlyArray<UsageLimitSourceCheckStamp>,
): ReadonlyArray<UsageLimitSourceSnapshot> {
  if (stamps.length === 0) return previous;
  const bySourceId = new Map(stamps.map((stamp) => [stamp.id, stamp]));
  let changed = false;
  const next = previous.map((source) => {
    const stamp = bySourceId.get(source.id);
    if (stamp === undefined) return source;
    const checkedAt = stamp.checkedAt ?? source.checkedAt;
    let accountsChanged = false;
    let accounts = source.accounts;
    if (stamp.accounts !== undefined && stamp.accounts.length > 0) {
      // Forward-compatible decode can drop earlier accounts and shift indices; match by unique id.
      const accountIndexById = new Map<string, number>();
      for (let index = 0; index < source.accounts.length; index += 1) {
        const { id } = source.accounts[index]!;
        accountIndexById.set(id, accountIndexById.has(id) ? -1 : index);
      }
      const updated = [...source.accounts];
      for (const accountStamp of stamp.accounts) {
        const targetIndex = accountIndexById.get(accountStamp.id);
        if (targetIndex === undefined || targetIndex < 0) continue;
        const existing = updated[targetIndex]!;
        if (existing.usageLimits.checkedAt !== accountStamp.checkedAt) {
          updated[targetIndex] = {
            ...existing,
            usageLimits: { ...existing.usageLimits, checkedAt: accountStamp.checkedAt },
          };
          accountsChanged = true;
        }
      }
      if (accountsChanged) accounts = updated;
    }
    if (checkedAt === source.checkedAt && !accountsChanged) return source;
    changed = true;
    return { ...source, checkedAt, accounts };
  });
  return changed ? next : previous;
}

export const ServerProviders = /* @__PURE__ */ ForwardCompatibleArray(ServerProvider);
export type ServerProviders = typeof ServerProviders.Type;

export const isProviderAvailable = (snapshot: ServerProvider): boolean =>
  snapshot.availability !== "unavailable";

/** Legacy producers omit this field and support text generation. */
export const isProviderTextGenerationCapable = (snapshot: ServerProvider): boolean =>
  snapshot.supportsTextGeneration !== false;

/** Legacy servers omit this field; keep existing behavior until the server reports it. */
export const isProviderCheckoutInvestigationCapable = (snapshot: ServerProvider): boolean =>
  snapshot.investigatesCheckout !== false;

export const OtlpEndpointSource = /* @__PURE__ */ Schema.Literals([
  "environment",
  "bootstrap",
  "settings",
]);
export type OtlpEndpointSource = typeof OtlpEndpointSource.Type;

export const TelemetryLockSource = /* @__PURE__ */ Schema.Literals([
  "managed_policy",
  "environment",
]);
export type TelemetryLockSource = typeof TelemetryLockSource.Type;

export const ServerTelemetryStatus = /* @__PURE__ */ (() =>
  Schema.Struct({
    /** The tier this host runs at, after managed policy and environment variables. */
    effectiveTier: TelemetryTier,
    /** The saved choice. It differs from `effectiveTier` while a lock overrides it. */
    configuredTier: TelemetryTier,
    /** Present while a managed policy or the environment decides the tier. */
    lockedBy: Schema.optionalKey(TelemetryLockSource),
    /** The environment variable (such as `DO_NOT_TRACK`) or the policy's organization. */
    lockDetail: Schema.optionalKey(TrimmedNonEmptyString),
    /**
     * True while a desktop host waits for the user's login shell, which can hold an opt-out.
     * Nothing leaves the host until then. Not a saved choice and not a lock.
     */
    paused: Schema.optionalKey(Schema.Boolean),
  }))();
export type ServerTelemetryStatus = typeof ServerTelemetryStatus.Type;

/** What telemetry may leave a host right now. */
export const sendingTelemetryTier = (status: ServerTelemetryStatus): TelemetryTier =>
  status.paused === true ? "off" : status.effectiveTier;

export const ServerObservability = /* @__PURE__ */ (() =>
  Schema.Struct({
    logsDirectoryPath: TrimmedNonEmptyString,
    localTracingEnabled: Schema.Boolean,
    otlpTracesUrl: Schema.optional(TrimmedNonEmptyString),
    otlpTracesSource: Schema.optional(OtlpEndpointSource),
    otlpTracesVariable: Schema.optional(TrimmedNonEmptyString),
    otlpTracesEnabled: Schema.Boolean,
    otlpMetricsUrl: Schema.optional(TrimmedNonEmptyString),
    otlpMetricsSource: Schema.optional(OtlpEndpointSource),
    otlpMetricsVariable: Schema.optional(TrimmedNonEmptyString),
    otlpMetricsEnabled: Schema.Boolean,
    otlpLogsUrl: Schema.optional(TrimmedNonEmptyString),
    otlpLogsSource: Schema.optional(OtlpEndpointSource),
    otlpLogsVariable: Schema.optional(TrimmedNonEmptyString),
    otlpLogsEnabled: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
    /** Older servers accept plain JSON only. External collectors and verbose logs need all spans. */
    browserTraceUpload: Schema.optionalKey(
      Schema.Struct({
        gzip: Schema.Boolean,
        sampleRoutineSpans: Schema.Boolean,
      }),
    ),
    /** Relay tracing policy for browsers opened from this server. */
    relayTracingAllowed: Schema.optionalKey(Schema.Boolean),
    /** This host's telemetry tier and any lock. Absent on servers from before the three tiers. */
    telemetry: Schema.optionalKey(ServerTelemetryStatus),
  }))();
export type ServerObservability = typeof ServerObservability.Type;

export const EnvironmentThemeColor = /* @__PURE__ */ (() =>
  Schema.String.check(Schema.isPattern(/^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/)))();
export type EnvironmentThemeColor = typeof EnvironmentThemeColor.Type;

/** Reserve appearance keywords so published themes cannot replace stock preferences. */
export const EnvironmentThemeId = /* @__PURE__ */ (() =>
  Schema.String.check(
    Schema.isPattern(/^(?!(?:system|light|dark)$)[a-z0-9](?:[a-z0-9-]{0,47})$/),
  ))();
export type EnvironmentThemeId = typeof EnvironmentThemeId.Type;

const EnvironmentThemeColors = /* @__PURE__ */ (() =>
  Schema.Record(
    Schema.String.check(Schema.isPattern(/^[a-zA-Z][a-zA-Z0-9]{0,63}$/)),
    TrimmedNonEmptyString.check(Schema.isMaxLength(64)),
  ))();

export const THEME_CSS_MAX_LENGTH = 100_000;

export const environmentThemeFields = /* @__PURE__ */ (() => ({
  version: Schema.optional(Schema.Literal(1)),
  name: TrimmedNonEmptyString.check(Schema.isMaxLength(48)),
  appearance: Schema.Literals(["light", "dark"]),
  /** Derive the palette from canvas/accent, then overlay colors; without them, colors is the palette. */
  canvas: Schema.optional(EnvironmentThemeColor),
  accent: Schema.optional(EnvironmentThemeColor),
  colors: Schema.optional(EnvironmentThemeColors),
  variants: Schema.optional(
    Schema.Struct({
      light: Schema.optional(EnvironmentThemeColors),
      dark: Schema.optional(EnvironmentThemeColors),
    }),
  ),
  /** Custom styles for web and desktop clients. */
  css: Schema.optional(Schema.String.check(Schema.isMaxLength(THEME_CSS_MAX_LENGTH))),
}))();

export const EnvironmentTheme = /* @__PURE__ */ (() =>
  Schema.Struct({
    id: EnvironmentThemeId,
    ...environmentThemeFields,
    /** Revision of the image file published beside the theme; absent without one. */
    background: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(64))),
  }))();
export type EnvironmentTheme = typeof EnvironmentTheme.Type;

/** tailnet means this machine's Tailscale interface; other private addresses are lan. */
export const ServerDirectEndpointKind = /* @__PURE__ */ Schema.Literals(["lan", "tailnet"]);
export type ServerDirectEndpointKind = typeof ServerDirectEndpointKind.Type;

export const ServerDirectEndpoint = /* @__PURE__ */ Schema.Struct({
  kind: ServerDirectEndpointKind,
  httpBaseUrl: TrimmedNonEmptyString,
});
export type ServerDirectEndpoint = typeof ServerDirectEndpoint.Type;

/**
 * A stretch where the server's event loop could not run, so it answered
 * nothing and clients may have dropped the connection.
 */
export const ServerEventLoopStall = /* @__PURE__ */ (() =>
  Schema.Struct({
    detectedAt: IsoDateTime,
    durationMs: NonNegativeInt,
    /** One-minute load average when the stall was seen. Absent on Windows, which has none. */
    loadAverage: Schema.optionalKey(Schema.Number),
    cpuCount: PositiveInt,
  }))();
export type ServerEventLoopStall = typeof ServerEventLoopStall.Type;

/** The boolean `T3CODE_FEATURE_FLAGS` a server started with. Unset flags are off. */
export const ServerFeatureFlags = /* @__PURE__ */ (() =>
  Schema.Struct({
    secretProviders: Schema.optionalKey(Schema.Boolean),
  }))();
export type ServerFeatureFlags = typeof ServerFeatureFlags.Type;

export const ServerConfig = /* @__PURE__ */ (() =>
  Schema.Struct({
    environment: ExecutionEnvironmentDescriptor,
    auth: ServerAuthDescriptor,
    cwd: TrimmedNonEmptyString,
    /** The machine's own name, which file URIs from its shells may carry. Older servers omit it. */
    hostname: Schema.optionalKey(Schema.String),
    /** The server user's home folder, which `~/` file links name. Older servers omit it. */
    homeDirectory: Schema.optionalKey(Schema.String),
    keybindingsConfigPath: TrimmedNonEmptyString,
    keybindings: ResolvedKeybindingsConfig,
    issues: ServerConfigIssues,
    providers: ServerProviders,
    availableEditors: ForwardCompatibleArray(EditorId),
    remoteOpenTargets: Schema.optionalKey(ForwardCompatibleArray(RemoteOpenTarget)),
    /** Hints only; verify each address answers as this environment. */
    directEndpoints: Schema.optionalKey(ForwardCompatibleArray(ServerDirectEndpoint)),
    observability: ServerObservability,
    settings: ServerSettingsFullWire,
    /** Present when an administrator's policy file manages this environment. */
    managedPolicy: Schema.optionalKey(ManagedPolicySummary),
    shellResumeCompletionMarker: Schema.optionalKey(Schema.Boolean),
    /**
     * The shell can leave idle subagent children out of snapshots (`omitIdleSubagents`), and
     * `getThreadFamily` and `getWorktreeThreadIds` serve the rows it leaves out.
     */
    shellThreadFamilies: Schema.optionalKey(Schema.Boolean),
    threadLinkMetadata: Schema.optionalKey(Schema.Boolean),
    /**
     * The shell can leave older settled threads out of snapshots (`omitOlderSettled`), and
     * `getOlderSettledThreads` serves them. Only servers that also advertise `shellThreadFamilies`.
     */
    shellOlderSettled: Schema.optionalKey(Schema.Boolean),
    shellRevealInFileManager: Schema.optionalKey(Schema.Boolean),
    shellRevealInFileManagerKind: Schema.optionalKey(FileManagerRevealKind),
    threadResumeCompletionMarker: Schema.optionalKey(Schema.Boolean),
    /** Send window fields only when advertised. */
    threadSnapshotPagination: Schema.optionalKey(Schema.Boolean),
    threadFind: Schema.optionalKey(Schema.Boolean),
    threadFindProgressive: Schema.optionalKey(Schema.Boolean),
    /** Server resolves skill labels from its provider catalog when `searchThread` omits `skills`. */
    threadFindServerSkills: Schema.optionalKey(Schema.Boolean),
    featureFlags: Schema.optionalKey(ServerFeatureFlags),
    /** Settings patches may carry `secretProviders`; older servers drop the key without an error. */
    secretProviderSettings: Schema.optionalKey(Schema.Boolean),
    /** Secret settings may point at a secret provider; older servers drop the reference. */
    secretReferences: Schema.optionalKey(Schema.Boolean),
    /** A secret request card may be answered with a secret provider reference. */
    secretRequestReferences: Schema.optionalKey(Schema.Boolean),
    /** `secrets.storePasted` keeps a key pasted into the composer out of chat. */
    pastedSecretFiles: Schema.optionalKey(Schema.Boolean),
    /** `secrets.storePasted` may read the key through a secret provider reference. */
    pastedSecretReferences: Schema.optionalKey(Schema.Boolean),
    scratchWorkspaceRoot: Schema.optionalKey(TrimmedNonEmptyString),
    newProjectsRoot: Schema.optionalKey(TrimmedNonEmptyString),
    /**
     * The latest stall long enough to notice, sent only for a few minutes after
     * it. A client that reconnects reads it to say why the host stopped
     * answering. Clients do not cache it, since it describes the host at connect.
     */
    lastEventLoopStall: Schema.optionalKey(ServerEventLoopStall),
    /**
     * The host's clock when it built the config, so clients can count live
     * elapsed times against host timestamps despite clock skew. Only a
     * subscription's first snapshot is fresh; later snapshots may repeat it.
     */
    serverTime: Schema.optionalKey(IsoDateTime),
    /**
     * Never sent in a config snapshot: the theme stream emits the current set
     * before any change, so a snapshot carrying it too would hand every
     * subscriber the same array twice per connect.
     */
    environmentThemes: Schema.optional(Schema.Array(EnvironmentTheme)),
    /** Stream-only and opt-in; the source stream emits the current set on subscribe. */
    usageLimitSources: Schema.optional(UsageLimitSourceSnapshots),
    /** Stream-only and opt-in, like `usageLimitSources`; absent while there is none. */
    hostPressure: Schema.optional(HostPressure),
  }))();
export type ServerConfig = typeof ServerConfig.Type;

export function expandCompactServerConfig(config: CompactServerConfig): ServerConfig {
  const {
    settings,
    sparseSettings,
    modelCapabilityProfiles,
    keybindingsOverridesOnly: _keybindingsOverridesOnly,
    providers,
    ...rest
  } = config;
  const resolvedSettings =
    sparseSettings !== undefined ? decodeSparseServerSettings(sparseSettings) : settings;
  if (resolvedSettings === undefined) {
    throw new Error("CompactServerConfig must include settings or sparseSettings.");
  }
  return {
    ...rest,
    providers: expandProviderModelCapabilities(providers, modelCapabilityProfiles),
    settings: resolvedSettings,
  };
}

export function resolveEnvironmentMachineKind(
  config: {
    readonly environment: Pick<ExecutionEnvironmentDescriptor, "platform">;
    readonly settings?: Pick<ServerSettings, "environmentIcon">;
  } | null,
): EnvironmentMachineKind {
  return config?.settings?.environmentIcon ?? config?.environment.platform.machine ?? "server";
}

export class ServerNpmReleaseError
  extends /* @__PURE__ */ (() =>
    Schema.TaggedError<ServerNpmReleaseError>()("ServerNpmReleaseError", {
      reason: Schema.String,
    }))()
{
  override get message(): string {
    return `Could not check the configured npm registry: ${this.reason}`;
  }
}

export class ServerSelfUpdateError
  extends /* @__PURE__ */ (() =>
    Schema.TaggedError<ServerSelfUpdateError>()("ServerSelfUpdateError", {
      reason: TrimmedNonEmptyString,
      /** Set when the host's desktop app refused only because its build and saved tracks differ. */
      trackMismatch: Schema.optionalKey(
        Schema.Struct({
          buildChannel: DesktopUpdateChannelSchema,
          savedChannel: DesktopUpdateChannelSchema,
        }),
      ),
      cause: Schema.optional(Schema.Defect()),
    }))()
{
  override get message(): string {
    return `Server update failed: ${this.reason}`;
  }
}
