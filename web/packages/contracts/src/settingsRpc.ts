import {
  SnapShotShortcut,
  type SnapShotModifierPairShortcut,
  SnapShotModifier,
  type ProviderSettingsFormAnnotation,
  type ProviderSettingsFormSchemaAnnotation,
  makeProviderSettingsSchema,
  makeBinaryPathSetting,
  type ProviderSettingsFormOption,
  secretSetting,
  TextGeneratorConfig,
  SecretProviderConfig,
  type ProjectScopedServerSettingKey,
  ProjectSettingsOverrides,
  ServerSettings,
  encodeSparseServerSettings,
  sameJsonValue,
  ServerSettingsFullWire,
  isPlainJsonRecord,
  hydrateSparseEncodedServerSettings,
  stripDefaultEncodedServerSettings,
  type IdleCompactionSettings,
  IdleCompactionMode,
  type UnifiedSettings,
  DEFAULT_SERVER_SETTINGS,
  DEFAULT_CLIENT_SETTINGS,
  CodexMcpToolApproval,
  ModelFavorite,
  ModelFavorites,
  ProviderModelPreferences,
  WorktreeKeepWhen,
  StorageRetentionDays,
  SettledWorktreeRetentionDays,
  ResponseStreamingMode,
  AgentFeedbackMode,
  TelemetryTier,
  keepUnknownOverrideKeys,
  SourceControlWritingStyleSettings,
  SidebarAutoSettleAfterDays,
  LegacyCompactIdleThreads,
  SnoozePresetSettings,
  WorkflowSkippedRunsKept,
  BackgroundActivityProfileSelection,
  BackgroundActivityProfile,
  BackgroundActivityOverrides,
  DefaultThemePreference,
  DefaultAppearancePreference,
  BranchNamingMode,
  SourceControlWritingStyleMode,
  SourceControlHostSettings,
  UsageLimitSourceConfig,
  UsageHistoryRetentionDays,
  UsageModelPriceOverride,
} from "./settingsCore.ts";
import * as Schema from "effect/Schema";
import {
  EnvironmentId,
  TrimmedString,
  CliArgsString,
  TrimmedNonEmptyString,
  ThreadId,
  IsoDateTime,
  ProjectId,
} from "./baseSchemas.ts";
import {
  CloudSpeechModelId,
  SpeechAcceleration,
  SpeechModelUnloadTimeout,
  SpeechCustomWords,
} from "./speech.ts";
import * as Effect from "effect/Effect";
import { CustomModelSetting, ProviderOptionSelections } from "./model.ts";
import { SettingsSecretValue, containsSecretReference } from "./settingsSecretValue.ts";
import { ProviderInstanceId, ProviderInstanceConfig } from "./providerInstance.ts";
import * as SchemaGetter from "effect/SchemaGetter";
import { ModelSelection } from "./modelSelection.ts";
import { ProjectScript, type ProjectMutation } from "./project.ts";
import { RuntimeMode } from "./providerPolicy.ts";
import { SshDeviceHostConfigs, EasDeviceHostConfigs, SimlockDeviceHostConfigs } from "./device.ts";
import {
  EnvironmentMachineKind,
  EnvironmentName,
  ThreadEnvMode,
  WorktreeSubmodules,
} from "./environment.ts";
import { PullRequestMergeMethod } from "./pullRequest.ts";
import { UsageLimitSourceId } from "./usageLimitSourceId.ts";
import { SecretProviderId } from "./secretReference.ts";
import {
  McpServerName,
  McpServerConfig,
  McpServerProjectOverride,
  DisabledSkills,
} from "./agentTools.ts";
import * as Struct from "effect/Struct";
import {
  type AuthEnvironmentScope,
  AuthSettingsWriteScope,
  AuthProvidersManageScope,
  AuthAccessWriteScope,
  AuthOrchestrationOperateScope,
} from "./auth.ts";

export function isModifierPairShortcut(
  shortcut: SnapShotShortcut,
): shortcut is SnapShotModifierPairShortcut {
  return "kind" in shortcut;
}

export function snapShotShortcutModifierPair(
  shortcut: SnapShotModifierPairShortcut,
): SnapShotModifier {
  return shortcut.kind === "both-shift-keys" ? "shift" : shortcut.modifier;
}

const APPLE_MODIFIER_LABELS: Record<SnapShotModifier, string> = {
  shift: "Shift",
  meta: "Command",
  control: "Control",
  alt: "Option",
};
const OTHER_MODIFIER_LABELS: Record<SnapShotModifier, string> = {
  shift: "Shift",
  meta: "Super",
  control: "Ctrl",
  alt: "Alt",
};

export function snapShotModifierPairLabel(modifier: SnapShotModifier, apple: boolean): string {
  const label = (apple ? APPLE_MODIFIER_LABELS : OTHER_MODIFIER_LABELS)[modifier];
  return `${label} + ${label}`;
}

/**
 * Where this device sends microphone audio. A cloud grant names the forwarding environment and
 * the provider; an OpenRouter grant also names the exact model, since OpenRouter has no default.
 */
export const VoiceTranscriptionDestination = /* @__PURE__ */ (() =>
  Schema.Union([
    Schema.Struct({ kind: Schema.Literal("environment"), environmentId: EnvironmentId }),
    Schema.Struct({
      kind: Schema.Literal("cloud"),
      environmentId: EnvironmentId,
      provider: Schema.Literals(["openai", "xai", "elevenlabs"]),
    }),
    Schema.Struct({
      kind: Schema.Literal("cloud"),
      environmentId: EnvironmentId,
      provider: Schema.Literal("openrouter"),
      model: CloudSpeechModelId,
    }),
  ]))();
export type VoiceTranscriptionDestination = typeof VoiceTranscriptionDestination.Type;

export function secretSettingsFields(schema: {
  readonly fields: Readonly<Record<string, Schema.Top>>;
}): ReadonlyArray<string> {
  return Object.entries(schema.fields).flatMap(([field, fieldSchema]) => {
    return isSecretSetting(fieldSchema) ? [field] : [];
  });
}

declare module "effect/Schema" {
  namespace Annotations {
    interface Annotations {
      /** Store this credential separately and expose only whether it is configured to clients. */
      readonly settingsSecret?: boolean | undefined;
      /** Set by `SettingsSecretValue`: the credential may name a secret provider reference. */
      readonly settingsSecretReference?: boolean | undefined;
      readonly providerSettingsForm?: ProviderSettingsFormAnnotation | undefined;
      readonly providerSettingsFormSchema?: ProviderSettingsFormSchemaAnnotation | undefined;
    }
  }
}

/** A masked form field is a credential too, so none is saved or sent to clients as plain text. */
export function isSecretSetting(schema: Schema.Top): boolean {
  const annotations = Schema.resolveAnnotationsKey(schema) ?? Schema.resolveAnnotations(schema);
  return (
    annotations?.settingsSecret === true ||
    annotations?.providerSettingsForm?.control === "password"
  );
}

export const CodexSettings = /* @__PURE__ */ (() =>
  makeProviderSettingsSchema(
    {
      setupMode: Schema.optionalKey(Schema.Literals(["managed", "existing"])).pipe(
        Schema.annotateKey({ providerSettingsForm: { hidden: true } }),
      ),
      enabled: Schema.Boolean.pipe(
        Schema.withDecodingDefault(Effect.succeed(true)),
        Schema.annotateKey({ providerSettingsForm: { hidden: true } }),
      ),
      binaryPath: makeBinaryPathSetting("codex").pipe(
        Schema.annotateKey({
          title: "Binary path",
          description: "Path to the Codex binary used by this instance.",
          providerSettingsForm: { placeholder: "codex", clearWhenEmpty: "omit" },
        }),
      ),
      homePath: TrimmedString.pipe(
        Schema.withDecodingDefault(Effect.succeed("")),
        Schema.annotateKey({
          title: "CODEX_HOME path",
          description: "Custom Codex home and config directory.",
          providerSettingsForm: {
            placeholder: "~/.codex",
            clearWhenEmpty: "omit",
          },
        }),
      ),
      shadowHomePath: TrimmedString.pipe(
        Schema.withDecodingDefault(Effect.succeed("")),
        Schema.annotateKey({
          title: "Shadow home path",
          description:
            "Account-specific Codex home. Keeps auth.json separate while sharing state from CODEX_HOME.",
          providerSettingsForm: {
            placeholder: "~/.codex-t3/personal",
            clearWhenEmpty: "omit",
          },
        }),
      ),
      launchArgs: CliArgsString.pipe(
        Schema.withDecodingDefault(Effect.succeed("")),
        Schema.annotateKey({
          title: "Launch arguments",
          description: "Additional CLI arguments passed to codex app-server on session start.",
        }),
      ),
      customModels: Schema.Array(CustomModelSetting).pipe(
        Schema.withDecodingDefault(Effect.succeed([])),
        Schema.annotateKey({ providerSettingsForm: { hidden: true } }),
      ),
    },
    {
      order: ["binaryPath", "homePath", "shadowHomePath", "launchArgs"],
    },
  ))();
export type CodexSettings = typeof CodexSettings.Type;

export const ANTIGRAVITY_AUTH_METHODS = [
  { value: "oauth-personal", label: "Google account" },
  { value: "oauth-business", label: "Gemini Enterprise" },
  { value: "gemini-api-key", label: "Gemini API key" },
  { value: "agent-platform", label: "Agent Platform (Vertex AI)" },
] as const satisfies ReadonlyArray<ProviderSettingsFormOption>;
export const AntigravityAuthMethod = /* @__PURE__ */ (() =>
  Schema.Literals(ANTIGRAVITY_AUTH_METHODS.map((method) => method.value)))();
export type AntigravityAuthMethod = typeof AntigravityAuthMethod.Type;
const antigravityGcpFieldVisibility = {
  field: "authMethod",
  values: ["oauth-business", "agent-platform"],
} satisfies ProviderSettingsFormAnnotation["visibleWhen"];

export const AntigravitySettings = /* @__PURE__ */ (() =>
  makeProviderSettingsSchema(
    {
      enabled: Schema.Boolean.pipe(
        Schema.withDecodingDefault(Effect.succeed(false)),
        Schema.annotateKey({ providerSettingsForm: { hidden: true } }),
      ),
      authMethod: AntigravityAuthMethod.pipe(
        Schema.withDecodingDefault(Effect.succeed("oauth-personal" as const)),
        Schema.annotateKey({
          title: "Sign-in method",
          description:
            "Google account and Gemini Enterprise use your existing plan. Gemini API key and Agent Platform charge per use to your key or Google Cloud project.",
          providerSettingsForm: {
            control: "select",
            options: ANTIGRAVITY_AUTH_METHODS,
            clearWhenEmpty: "omit",
          },
        }),
      ),
      apiKey: SettingsSecretValue.pipe(
        secretSetting,
        Schema.withDecodingDefault(Effect.succeed("")),
        Schema.annotateKey({
          title: "API key",
          description: "Gemini or Vertex AI express key. Stored separately on the host.",
          providerSettingsForm: {
            control: "password",
            placeholder: "Optional",
            clearWhenEmpty: "omit",
            visibleWhen: { field: "authMethod", values: ["gemini-api-key", "agent-platform"] },
          },
        }),
      ),
      gcpProject: TrimmedString.pipe(
        Schema.withDecodingDefault(Effect.succeed("")),
        Schema.annotateKey({
          title: "GCP project",
          description:
            "Required for Gemini Enterprise. Agent Platform uses it when no API key is set.",
          providerSettingsForm: {
            placeholder: "my-project-id",
            clearWhenEmpty: "omit",
            visibleWhen: antigravityGcpFieldVisibility,
          },
        }),
      ),
      gcpLocation: TrimmedString.pipe(
        Schema.withDecodingDefault(Effect.succeed("")),
        Schema.annotateKey({
          title: "GCP location",
          description: "Region for Gemini Enterprise or Agent Platform.",
          providerSettingsForm: {
            placeholder: "us-central1",
            clearWhenEmpty: "omit",
            visibleWhen: antigravityGcpFieldVisibility,
          },
        }),
      ),
      binaryPath: TrimmedString.pipe(
        Schema.withDecodingDefault(Effect.succeed("")),
        Schema.annotateKey({
          title: "Binary path",
          description: "Custom ACP executable. Leave empty to select automatically.",
          providerSettingsForm: { placeholder: "Automatic", clearWhenEmpty: "persist" },
        }),
      ),
      customModels: Schema.Array(CustomModelSetting).pipe(
        Schema.withDecodingDefault(Effect.succeed([])),
        Schema.annotateKey({ providerSettingsForm: { hidden: true } }),
      ),
    },
    { order: ["authMethod", "apiKey", "gcpProject", "gcpLocation", "binaryPath"] },
  ))();
export type AntigravitySettings = typeof AntigravitySettings.Type;

/** Replaces a generator only while it exists, so an edit cannot bring back one removed meanwhile. */
export const TextGeneratorUpdate = /* @__PURE__ */ Schema.Struct({ update: TextGeneratorConfig });
export type TextGeneratorUpdate = typeof TextGeneratorUpdate.Type;

export const TextGeneratorModel = /* @__PURE__ */ Schema.Struct({
  id: TrimmedNonEmptyString,
  name: TrimmedNonEmptyString,
});
export type TextGeneratorModel = typeof TextGeneratorModel.Type;

export const ListTextGeneratorModelsInput = /* @__PURE__ */ (() =>
  Schema.Struct({
    id: ProviderInstanceId,
    /**
     * Unsaved settings to check before saving, such as from the add dialog. A redacted key keeps
     * the one saved under `id`.
     */
    config: Schema.optional(TextGeneratorConfig),
    /** Skip the server's cached list and ask the API again. */
    refresh: Schema.optional(Schema.Boolean),
    /** Also have a model answer a tiny prompt, which proves the key, endpoint, and model. */
    test: Schema.optional(Schema.Boolean),
    /** With `test`, the model to try; a cheap listed one when omitted. */
    model: Schema.optional(TrimmedNonEmptyString),
  }))();
export type ListTextGeneratorModelsInput = typeof ListTextGeneratorModelsInput.Type;

export const ListTextGeneratorModelsResult = /* @__PURE__ */ (() =>
  Schema.Struct({
    models: Schema.Array(TextGeneratorModel),
    /** The model that answered, when `test` was set. */
    testedModel: Schema.optional(TrimmedNonEmptyString),
  }))();
export type ListTextGeneratorModelsResult = typeof ListTextGeneratorModelsResult.Type;

export class TextGeneratorError
  extends /* @__PURE__ */ (() =>
    Schema.TaggedError<TextGeneratorError>()("TextGeneratorError", { detail: Schema.String }))()
{
  override get message(): string {
    return this.detail;
  }
}

export const SecretProviderLabel = /* @__PURE__ */ (() =>
  TrimmedNonEmptyString.check(Schema.isMaxLength(64)))();

// Limits that may change later are enforced on writes only, never on the stored envelope. The
// server also checks the kind and its config against the secret providers it has loaded.
const SecretProviderConfigWrite = /* @__PURE__ */ (() =>
  Schema.Struct({
    ...SecretProviderConfig.fields,
    label: SecretProviderLabel,
  }))();

/** True if null stores an override; otherwise null removes it. */
export function isNullableProjectSettingsOverride(key: ProjectScopedServerSettingKey): boolean {
  return NULLABLE_PROJECT_SETTINGS_OVERRIDES.has(key);
}
const NULLABLE_PROJECT_SETTINGS_OVERRIDES: ReadonlySet<ProjectScopedServerSettingKey> =
  /* @__PURE__ */ new Set<
    {
      [K in ProjectScopedServerSettingKey]: null extends ProjectSettingsOverrides[K] ? K : never;
    }[ProjectScopedServerSettingKey]
  >([
    "defaultModelSelection",
    "sourceControlWriterModelSelection",
    "reviewGuideModelSelection",
    "pullRequestMergeMethod",
    "sidebarAutoSettleAfterDays",
  ]);

export const DatabaseStorageStatus = /* @__PURE__ */ (() =>
  Schema.Struct({
    databaseBytes: Schema.Number,
    /** Free pages inside the file that an offline VACUUM (or incremental auto_vacuum) returns to disk. */
    reclaimableBytes: Schema.Number,
    /** False on databases created before incremental auto_vacuum; `t3 doctor` converts them. */
    incrementalVacuumEnabled: Schema.Boolean,
    /** Run on the host while offline. */
    compactCommand: Schema.String,
    /** The server can run the repair itself: the desktop app or background service restarts it. */
    canReclaim: Schema.optionalKey(Schema.Boolean),
    /** Like `canReclaim`, for databases that shrink on their own. Older servers refuse those. */
    canReclaimIncremental: Schema.optionalKey(Schema.Boolean),
    /** Why the last repair started from Settings failed. */
    reclaimFailure: Schema.optionalKey(Schema.String),
  }))();
export type DatabaseStorageStatus = typeof DatabaseStorageStatus.Type;

/** Offline minutes the repair takes, at 30 s per GiB of live data (a BB-1 NVMe disk took 21 s). */
export function databaseReclaimMinutes(status: DatabaseStorageStatus): number {
  const liveGiB = (status.databaseBytes - status.reclaimableBytes) / 1024 ** 3;
  return Math.max(1, Math.ceil(liveGiB / 2));
}

export const StorageCleanupReportEntry = /* @__PURE__ */ (() =>
  Schema.Struct({
    kind: Schema.Literals(["worktree", "browser-artifacts", "logs"]),
    outcome: Schema.Literals(["removed", "kept", "failed"]),
    reason: Schema.String,
    path: Schema.NullOr(Schema.String),
    projectPath: Schema.NullOr(Schema.String).pipe(
      Schema.withDecodingDefault(Effect.succeed(null)),
    ),
    threadId: Schema.NullOr(ThreadId),
    threadTitle: Schema.NullOr(Schema.String),
    bytes: Schema.NullOr(Schema.Number).pipe(Schema.withDecodingDefault(Effect.succeed(null))),
    files: Schema.NullOr(Schema.Number).pipe(Schema.withDecodingDefault(Effect.succeed(null))),
  }))();
export type StorageCleanupReportEntry = typeof StorageCleanupReportEntry.Type;
export const StorageCleanupReport = /* @__PURE__ */ (() =>
  Schema.Struct({
    trigger: Schema.Literals(["automatic", "manual"]),
    startedAt: Schema.String,
    finishedAt: Schema.String,
    entries: Schema.Array(StorageCleanupReportEntry),
    counts: Schema.Struct({ removed: Schema.Number, kept: Schema.Number, failed: Schema.Number }),
    omittedCount: Schema.Number,
    bytesFreed: Schema.Number.pipe(Schema.withDecodingDefault(Effect.succeed(0))),
  }))();
export type StorageCleanupReport = typeof StorageCleanupReport.Type;

export const SparseServerSettings = /* @__PURE__ */ Schema.Record(Schema.String, Schema.Unknown);
export type SparseServerSettings = typeof SparseServerSettings.Type;

export const ServerSettingsWirePatch = /* @__PURE__ */ (() =>
  Schema.Struct({
    set: SparseServerSettings,
    reset: Schema.optionalKey(Schema.Array(TrimmedNonEmptyString)),
  }))();
export type ServerSettingsWirePatch = typeof ServerSettingsWirePatch.Type;

export function diffServerSettingsWire(
  previous: ServerSettings,
  next: ServerSettings,
): ServerSettingsWirePatch {
  const previousSparse = encodeSparseServerSettings(previous);
  const nextSparse = encodeSparseServerSettings(next);
  const set: Record<string, unknown> = {};
  const reset: Array<string> = [];
  for (const [key, value] of Object.entries(nextSparse)) {
    if (!Object.hasOwn(previousSparse, key) || !sameJsonValue(previousSparse[key], value)) {
      set[key] = value;
    }
  }
  for (const key of Object.keys(previousSparse)) {
    if (!Object.hasOwn(nextSparse, key)) {
      reset.push(key);
    }
  }
  return reset.length > 0 ? { set, reset } : { set };
}

// `toCodecJson` turns `Schema.Unknown` into a recursive JSON check of the whole tree.
const ParsedJsonSettings = /* @__PURE__ */ Schema.declare((_: unknown): _ is unknown => true, {
  toCodecJson: () => undefined,
});

const ServerSettingsWireSchema = /* @__PURE__ */ (() =>
  ServerSettingsFullWire.mapFields((fields) => ({
    ...fields,
    sparseWire: Schema.optionalKey(Schema.Literal(true)),
  })))();
const ServerSettingsWireJsonCodec = /* @__PURE__ */ Schema.toCodecJson(ServerSettingsWireSchema);
type EncodedServerSettingsWire = typeof ServerSettingsWireJsonCodec.Encoded;

/** Opt-in sparse wire envelope for `server.updateSettings`; decodes transparently to `ServerSettings`. */
export const ServerSettingsUpdateResult = /* @__PURE__ */ (() =>
  ParsedJsonSettings.pipe(
    Schema.decodeTo(ServerSettingsWireJsonCodec, {
      decode: SchemaGetter.transform((raw: unknown): EncodedServerSettingsWire => {
        if (
          isPlainJsonRecord(raw) &&
          raw._tag === "SparseServerSettings" &&
          isPlainJsonRecord(raw.settings)
        ) {
          return hydrateSparseEncodedServerSettings(raw.settings) as EncodedServerSettingsWire;
        }
        return raw as EncodedServerSettingsWire;
      }),
      encode: SchemaGetter.transform((encoded: EncodedServerSettingsWire): unknown => {
        if (isPlainJsonRecord(encoded) && encoded.sparseWire === true) {
          const { sparseWire: _sparseWire, ...rest } = encoded;
          return {
            _tag: "SparseServerSettings" as const,
            settings: stripDefaultEncodedServerSettings(rest),
          };
        }
        return encoded;
      }),
    }),
  ))();

/** Whether a server reads modes, rather than only the boolean switch from before them. */
export const readsIdleCompactionModes = (settings: IdleCompactionSettings) =>
  settings.idleCompaction !== undefined || typeof settings.compactIdleThreads === "string";

/**
 * The patch that sets `mode` in the form the server's settings show it reads:
 * the mode for a server that has `idleCompaction` or kept the mode in the legacy
 * field, the boolean switch for a server from before modes.
 */
export const idleCompactionPatch = (settings: IdleCompactionSettings, mode: IdleCompactionMode) =>
  settings.idleCompaction !== undefined
    ? { idleCompaction: mode }
    : readsIdleCompactionModes(settings)
      ? { compactIdleThreads: mode }
      : { compactIdleThreads: mode === "beforeCacheExpires" };

export const ServerSettingsOperation = /* @__PURE__ */ Schema.Literals([
  "normalize",
  "check-exists",
  "create-provider-instance",
  "read-file",
  "read-provider-history",
  "read-project-settings",
  "read-secret",
  "remove-secret",
  "remove-stale-secret",
  "write-secret",
  "write-secret-provider",
  "write-file",
  "prepare-directory",
  "write-managed-setting",
  "use-disallowed-provider",
]);
export type ServerSettingsOperation = typeof ServerSettingsOperation.Type;

/** Why a provider the administrator's policy leaves out cannot be used. */
export const disallowedProviderMessage = (organization: string | undefined, label: string) =>
  `${organization === undefined ? "Your organization" : `${organization}'s`} policy does not allow the ${label} provider.`;

export class ServerSettingsError
  extends /* @__PURE__ */ (() =>
    Schema.TaggedError<ServerSettingsError>()("ServerSettingsError", {
      settingsPath: Schema.String,
      operation: ServerSettingsOperation,
      providerInstanceId: Schema.optional(Schema.String),
      environmentVariable: Schema.optional(Schema.String),
      /** For `write-managed-setting`: the locked dot path and who manages it. */
      managedSetting: Schema.optional(Schema.String),
      managedBy: Schema.optional(Schema.String),
      /** For `use-disallowed-provider`: the provider's name as users know it. */
      providerLabel: Schema.optional(Schema.String),
      cause: Schema.optional(Schema.Defect()),
    }))()
{
  override get message(): string {
    if (this.operation === "write-managed-setting") {
      return `${this.managedSetting ?? "This setting"} is managed by ${this.managedBy ?? "your organization"} and cannot be changed.`;
    }
    if (this.operation === "use-disallowed-provider") {
      return disallowedProviderMessage(
        this.managedBy,
        this.providerLabel ?? this.providerInstanceId ?? "this",
      );
    }
    const provider =
      this.providerInstanceId === undefined ? "" : ` for provider ${this.providerInstanceId}`;
    const variable =
      this.environmentVariable === undefined
        ? ""
        : ` and environment variable ${this.environmentVariable}`;
    return `Server settings ${this.operation} failed${provider}${variable} at ${this.settingsPath}.`;
  }
}
export const DEFAULT_UNIFIED_SETTINGS: UnifiedSettings = /* @__PURE__ */ (() => ({
  ...DEFAULT_SERVER_SETTINGS,
  ...DEFAULT_CLIENT_SETTINGS,
}))();

const ModelSelectionPatch = /* @__PURE__ */ (() =>
  Schema.Struct({
    instanceId: Schema.optionalKey(ProviderInstanceId),
    model: Schema.optionalKey(TrimmedNonEmptyString),
    options: Schema.optionalKey(ProviderOptionSelections),
  }))();

export const ServerSettingsPatch = /* @__PURE__ */ (() =>
  Schema.Struct({
    rememberCodexMcpToolApproval: Schema.optionalKey(CodexMcpToolApproval),
    revokeCodexMcpToolApprovals: Schema.optionalKey(Schema.Array(CodexMcpToolApproval)),
    setModelFavorites: Schema.optionalKey(
      Schema.Array(Schema.Struct({ ...ModelFavorite.fields, favorite: Schema.Boolean })),
    ),
    setModelsHidden: Schema.optionalKey(
      Schema.Array(Schema.Struct({ ...ModelFavorite.fields, hidden: Schema.Boolean })),
    ),
    setProviderModelOrder: Schema.optionalKey(
      Schema.Struct({ provider: ProviderInstanceId, modelOrder: Schema.Array(TrimmedString) }),
    ),
    favorites: Schema.optionalKey(ModelFavorites),
    providerModelPreferences: Schema.optionalKey(ProviderModelPreferences),
    // Applied under the settings service's write lock, only while still unset.
    migrateModelPreferences: Schema.optionalKey(
      Schema.Struct({
        favorites: Schema.optionalKey(ModelFavorites),
        providerModelPreferences: Schema.optionalKey(ProviderModelPreferences),
      }),
    ),
    worktreeCleanup: Schema.optionalKey(
      Schema.NullOr(
        Schema.Union([
          Schema.Struct({ mode: Schema.Literal("off") }),
          Schema.Struct({
            mode: Schema.Literal("custom"),
            rules: Schema.Struct({
              worktreeKeepWhen: Schema.optionalKey(WorktreeKeepWhen),
              worktreeAfterDays: Schema.optionalKey(StorageRetentionDays),
              worktreeSettledAfterDays: Schema.optionalKey(SettledWorktreeRetentionDays),
              worktreeOnMerge: Schema.optionalKey(Schema.Boolean),
              worktreeOnDelete: Schema.optionalKey(Schema.Boolean),
              worktreeUnchanged: Schema.optionalKey(Schema.Boolean),
            }),
          }),
        ]),
      ),
    ),
    storageCleanup: Schema.optionalKey(
      Schema.Struct({
        worktreeKeepWhen: Schema.optionalKey(WorktreeKeepWhen),
        worktreeAfterDays: Schema.optionalKey(StorageRetentionDays),
        worktreeSettledAfterDays: Schema.optionalKey(SettledWorktreeRetentionDays),
        worktreeOnMerge: Schema.optionalKey(Schema.Boolean),
        worktreeOnDelete: Schema.optionalKey(Schema.Boolean),
        worktreeUnchanged: Schema.optionalKey(Schema.Boolean),
        browserArtifactsAfterDays: Schema.optionalKey(StorageRetentionDays),
        logsAfterDays: Schema.optionalKey(StorageRetentionDays),
      }),
    ),
    worktreesDirectory: Schema.optionalKey(TrimmedString),
    fastWorktreeCheckout: Schema.optionalKey(Schema.Boolean),
    deleteOldToolCalls: Schema.optionalKey(Schema.Boolean),
    responseStreamingMode: Schema.optionalKey(ResponseStreamingMode),
    agentFeedback: Schema.optionalKey(Schema.Struct({ mode: AgentFeedbackMode })),
    telemetryTier: Schema.optionalKey(TelemetryTier),
    telemetryTierUpdatedAt: Schema.optionalKey(IsoDateTime),
    enableProviderUpdateChecks: Schema.optionalKey(Schema.Boolean),
    autoUpdateProviders: Schema.optionalKey(Schema.Boolean),
    continueThreadsAfterServerUpdate: Schema.optionalKey(Schema.Boolean),
    keepAwakeWhileAgentsWork: Schema.optionalKey(Schema.Boolean),
    requireConnectDeviceApproval: Schema.optionalKey(Schema.Boolean),
    enableAgentBrowserAccess: Schema.optionalKey(Schema.Boolean),
    enablePreviewTunnel: Schema.optionalKey(Schema.Boolean),
    cloudSpeechCredentials: Schema.optionalKey(
      Schema.Struct({
        openai: Schema.optionalKey(SettingsSecretValue),
        xai: Schema.optionalKey(SettingsSecretValue),
        openrouter: Schema.optionalKey(SettingsSecretValue),
        elevenlabs: Schema.optionalKey(SettingsSecretValue),
      }),
    ),
    speechModelId: Schema.optionalKey(Schema.String),
    speechAcceleration: Schema.optionalKey(SpeechAcceleration),
    speechModelUnloadTimeout: Schema.optionalKey(SpeechModelUnloadTimeout),
    speechProjectCustomWords: Schema.optionalKey(SpeechCustomWords),
    speechPostProcessingModelSelection: Schema.optionalKey(Schema.NullOr(ModelSelection)),
    projectAgentBrowserAccessOverrides: Schema.optionalKey(
      Schema.Record(ProjectId, Schema.NullOr(Schema.Boolean)),
    ),
    defaultAutoPull: Schema.optionalKey(Schema.Boolean),
    defaultProjectScripts: Schema.optionalKey(Schema.Array(ProjectScript)),
    projectScriptOverrides: Schema.optionalKey(
      Schema.Record(ProjectId, Schema.NullOr(Schema.Array(ProjectScript))),
    ),
    projectAutoPullOverrides: Schema.optionalKey(
      Schema.Record(ProjectId, Schema.NullOr(Schema.Boolean)),
    ),
    defaultModelSelection: Schema.optionalKey(Schema.NullOr(ModelSelection)),
    defaultRuntimeMode: Schema.optionalKey(RuntimeMode),
    fallbackModelSelection: Schema.optionalKey(Schema.NullOr(ModelSelection)),
    /** Replaces each project's override set; null removes it. Omitted providerInstances retains its stored value. */
    projectSettingsOverrides: Schema.optionalKey(
      Schema.Record(
        ProjectId,
        Schema.NullOr(
          keepUnknownOverrideKeys(
            Schema.Struct({
              ...ProjectSettingsOverrides.fields,
              sourceControlWritingStyle: Schema.optionalKey(SourceControlWritingStyleSettings),
            }),
          ),
        ),
      ),
    ),
    enableAgentDeviceAccess: Schema.optionalKey(Schema.Boolean),
    enableDeviceSupport: Schema.optionalKey(Schema.Boolean),
    deviceOnboardingCompleted: Schema.optionalKey(Schema.Boolean),
    githubStarPromptDismissed: Schema.optionalKey(Schema.Boolean),
    deviceHosts: Schema.optionalKey(SshDeviceHostConfigs),
    easDeviceHosts: Schema.optionalKey(EasDeviceHostConfigs),
    simlockDeviceHosts: Schema.optionalKey(SimlockDeviceHostConfigs),
    sidebarAutoSettleAfterDays: Schema.optionalKey(Schema.NullOr(SidebarAutoSettleAfterDays)),
    compactIdleThreads: Schema.optionalKey(LegacyCompactIdleThreads),
    idleCompaction: Schema.optionalKey(IdleCompactionMode),
    sidebarAutoSettleKeepPullRequests: Schema.optionalKey(Schema.Boolean),
    sidebarAutoSettleOnMerge: Schema.optionalKey(Schema.Boolean),
    autoResumeLimitedThreads: Schema.optionalKey(Schema.Boolean),
    snoozeLimitedThreads: Schema.optionalKey(Schema.Boolean),
    snoozePresets: Schema.optionalKey(SnoozePresetSettings),
    hiddenThreadTags: Schema.optionalKey(Schema.Array(Schema.String)),
    hideTaggedThreads: Schema.optionalKey(Schema.Boolean),
    guestSharingEnabled: Schema.optionalKey(Schema.Boolean),
    threadGroupsEnabled: Schema.optionalKey(Schema.Boolean),
    workflowsEnabled: Schema.optionalKey(Schema.Boolean),
    workflowSkippedRunsKept: Schema.optionalKey(WorkflowSkippedRunsKept),
    promptSuggestionsEnabled: Schema.optionalKey(Schema.Boolean),
    backgroundCompactionEnabled: Schema.optionalKey(Schema.Boolean),
    eagerMcpServers: Schema.optionalKey(Schema.Array(Schema.String)),
    setMcpServerEager: Schema.optionalKey(
      Schema.Struct({ name: Schema.String, eager: Schema.Boolean }),
    ),
    dismissedMcpSignIns: Schema.optionalKey(Schema.Array(Schema.String)),
    disabledAgentMcpServers: Schema.optionalKey(Schema.Array(Schema.String)),
    setAgentMcpServerOff: Schema.optionalKey(
      Schema.Struct({ name: Schema.String, off: Schema.Boolean }),
    ),
    backgroundActivity: Schema.optionalKey(
      Schema.Struct({
        schemaVersion: Schema.optionalKey(Schema.Literal(1)),
        profile: Schema.optionalKey(BackgroundActivityProfileSelection),
        baseProfile: Schema.optionalKey(BackgroundActivityProfile),
        overrides: Schema.optionalKey(BackgroundActivityOverrides),
      }),
    ),
    automaticGitFetchInterval: Schema.optionalKey(Schema.DurationFromMillis),
    providerHealthRefreshInterval: Schema.optionalKey(Schema.DurationFromMillis),
    backgroundActivityProfile: Schema.optionalKey(BackgroundActivityProfile),
    defaultTheme: Schema.optionalKey(DefaultThemePreference),
    defaultThemeSetAt: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(64))),
    defaultAppearance: Schema.optionalKey(DefaultAppearancePreference),
    defaultAppearanceSetAt: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(64))),
    defaultSidebarRowLayout: Schema.optionalKey(
      Schema.Record(Schema.String, Schema.Array(Schema.String)),
    ),
    defaultSidebarRowLayoutSetAt: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(64))),
    environmentIcon: Schema.optionalKey(Schema.NullOr(EnvironmentMachineKind)),
    environmentName: Schema.optionalKey(EnvironmentName),
    defaultThreadEnvMode: Schema.optionalKey(Schema.NullOr(ThreadEnvMode)),
    newWorktreesStartFromOrigin: Schema.optionalKey(Schema.Boolean),
    worktreeSubmodules: Schema.optionalKey(Schema.NullOr(WorktreeSubmodules)),
    addProjectBaseDirectory: Schema.optionalKey(TrimmedString),
    ghqCloneLayout: Schema.optionalKey(Schema.Boolean),
    textGenerationModelSelection: Schema.optionalKey(ModelSelectionPatch),
    threadTitleInstructions: Schema.optionalKey(TrimmedString),
    branchNamingMode: Schema.optionalKey(BranchNamingMode),
    branchNamePrefix: Schema.optionalKey(TrimmedString),
    branchNameInstructions: Schema.optionalKey(TrimmedString),
    removeAgentCreditsOnMerge: Schema.optionalKey(Schema.Boolean),
    sourceControlWritingStyle: Schema.optionalKey(
      Schema.Struct({
        mode: Schema.optionalKey(SourceControlWritingStyleMode),
        customInstructions: Schema.optionalKey(TrimmedString),
        followChangeRequestTemplates: Schema.optionalKey(Schema.Boolean),
      }),
    ),
    sourceControlWriterModelSelection: Schema.optionalKey(Schema.NullOr(ModelSelection)),
    reviewGuidesEnabled: Schema.optionalKey(Schema.Boolean),
    reviewGuideModelSelection: Schema.optionalKey(Schema.NullOr(ModelSelection)),
    reviewGuideInstructions: Schema.optionalKey(TrimmedString),
    pullRequestMergeMethod: Schema.optionalKey(Schema.NullOr(PullRequestMergeMethod)),
    observability: Schema.optionalKey(
      Schema.Struct({
        otlpTracesUrl: Schema.optionalKey(TrimmedString),
        otlpMetricsUrl: Schema.optionalKey(TrimmedString),
        otlpLogsUrl: Schema.optionalKey(TrimmedString),
      }),
    ),
    /** Merges per host, replacing patched fields whole; redaction markers retain secrets, empty secrets remove them. A non-empty token map keeps the saved tokens of hosts it omits; an empty map clears them all. */
    sourceControlHosts: Schema.optionalKey(Schema.Record(Schema.String, SourceControlHostSettings)),
    offeredSourceControlProviders: Schema.optionalKey(Schema.Record(Schema.String, Schema.Boolean)),
    // Replace whole maps to avoid half-merged driver configs.
    providerInstances: Schema.optionalKey(
      Schema.Record(ProviderInstanceId, ProviderInstanceConfig),
    ),
    // Merge per source to avoid racing other edits; null removes an entry.
    usageLimitSources: Schema.optionalKey(
      Schema.Record(UsageLimitSourceId, Schema.NullOr(UsageLimitSourceConfig)),
    ),
    // Merge per entry like usageLimitSources; null removes an entry.
    textGenerators: Schema.optionalKey(
      Schema.Record(
        ProviderInstanceId,
        Schema.NullOr(Schema.Union([TextGeneratorConfig, TextGeneratorUpdate])),
      ),
    ),
    secretProviders: Schema.optionalKey(
      Schema.Record(SecretProviderId, Schema.NullOr(SecretProviderConfigWrite)),
    ),

    usageHistoryRetentionDays: Schema.optionalKey(UsageHistoryRetentionDays),

    usagePriceOverrides: Schema.optionalKey(
      Schema.Record(TrimmedNonEmptyString, Schema.NullOr(UsageModelPriceOverride)),
    ),

    usageModelAliases: Schema.optionalKey(
      Schema.Record(TrimmedNonEmptyString, Schema.NullOr(TrimmedNonEmptyString)),
    ),
    /**
     * Each entry replaces one server; `null` removes it. A sensitive variable
     * sent back with `valueRedacted` and no value keeps its stored secret.
     */
    mcpServers: Schema.optionalKey(Schema.Record(McpServerName, Schema.NullOr(McpServerConfig))),
    /** Remove just this server under the settings write lock, preserving concurrent project edits. */
    removeProjectMcpServer: Schema.optionalKey(
      Schema.Struct({ projectId: ProjectId, name: McpServerName }),
    ),
    /** Save just this server, as above. */
    setProjectMcpServer: Schema.optionalKey(
      Schema.Struct({
        projectId: ProjectId,
        name: McpServerName,
        server: McpServerProjectOverride,
      }),
    ),
    disabledSkills: Schema.optionalKey(DisabledSkills),
  }))();
export type ServerSettingsPatch = typeof ServerSettingsPatch.Type;

/**
 * Clients choose approvals through the request that offered them. Theme tools validate their
 * defaults. Only server.setTelemetryTier checks locks and clears the queue.
 */
export const ClientServerSettingsPatch = /* @__PURE__ */ (() =>
  ServerSettingsPatch.mapFields(
    Struct.omit([
      "rememberCodexMcpToolApproval",
      "telemetryTier",
      "telemetryTierUpdatedAt",
      "defaultTheme",
      "defaultThemeSetAt",
      "defaultAppearance",
      "defaultAppearanceSetAt",
      "defaultSidebarRowLayout",
      "defaultSidebarRowLayoutSetAt",
    ]),
  ))();

/** The host runs saved project scripts, some without anyone asking: on worktree creation and on settle. */
function carriesProjectScripts(patch: ServerSettingsPatch): boolean {
  return (
    patch.defaultProjectScripts !== undefined ||
    Object.values(patch.projectScriptOverrides ?? {}).some((scripts) => scripts !== null) ||
    Object.values(patch.projectSettingsOverrides ?? {}).some(
      (overrides) => overrides?.defaultProjectScripts !== undefined,
    )
  );
}

export function requiredScopesForServerSettingsPatch(
  patch: ServerSettingsPatch,
): ReadonlyArray<AuthEnvironmentScope> {
  let changesProviders =
    patch.removeProjectMcpServer !== undefined || patch.setProjectMcpServer !== undefined;
  let changesSettings = false;
  let changesAccess = false;
  for (const [key, value] of Object.entries(patch)) {
    if (value === undefined) continue;
    if (key === "requireConnectDeviceApproval" || key === "enablePreviewTunnel") {
      changesAccess = true;
    } else if (
      key === "providers" ||
      key === "providerInstances" ||
      key === "usageLimitSources" ||
      key === "textGenerators" ||
      key === "secretProviders" ||
      key === "autoUpdateProviders" ||
      // A server is a command T3 runs for every agent, like a provider binary.
      key === "mcpServers"
    ) {
      changesProviders = true;
    } else {
      changesSettings = true;
    }
  }
  // A reference can name any secret the store holds; choosing where one goes is provider authority.
  if (containsSecretReference(patch)) changesProviders = true;
  // Removing a secret provider also clears the settings fields that read from it.
  if (Object.values(patch.secretProviders ?? {}).some((entry) => entry === null)) {
    changesSettings = true;
  }
  // A project's own server is a command too. Switching an inherited one on or off is a setting.
  if (
    Object.values(patch.projectSettingsOverrides ?? {}).some((entry) =>
      Object.values(entry?.mcpServers ?? {}).some((server) => server.transport !== undefined),
    )
  ) {
    changesProviders = true;
  }
  return [
    ...(changesSettings || (!changesProviders && !changesAccess) ? [AuthSettingsWriteScope] : []),
    ...(changesProviders ? [AuthProvidersManageScope] : []),
    ...(changesAccess ? [AuthAccessWriteScope] : []),
    // Saving a script is choosing a command for the host to run, wherever the patch carries it.
    ...(carriesProjectScripts(patch) ? [AuthOrchestrationOperateScope] : []),
  ];
}

/** Host-executed project scripts require settings-write authority in addition to orchestration:operate. */
export function requiredScopesForProjectMutation(
  mutation: ProjectMutation,
): ReadonlyArray<AuthEnvironmentScope> {
  if (mutation.type === "project.delete" || mutation.scripts === undefined) {
    return [AuthOrchestrationOperateScope];
  }
  return [
    ...new Set([
      AuthOrchestrationOperateScope,
      ...requiredScopesForServerSettingsPatch({ defaultProjectScripts: mutation.scripts }),
    ]),
  ];
}
