import {
  TrimmedNonEmptyString,
  TrimmedString,
  NonBlankString,
  ThreadId,
  ProjectId,
} from "./baseSchemas.ts";
import * as Schema from "effect/Schema";
import {
  AcpRegistryUrl,
  AcpRegistryProbeText,
  AcpRegistryUrlAuthAction,
} from "./acpRegistryCore.ts";
import { ProviderInstanceId } from "./providerInstance.ts";
import { ProviderOptionDescriptor } from "./model.ts";
import * as Effect from "effect/Effect";

const AcpRegistryAgentId = /* @__PURE__ */ (() =>
  TrimmedNonEmptyString.check(
    Schema.isMaxLength(128),
    Schema.isPattern(/^[a-z0-9][a-z0-9._-]*$/),
  ))();

export const AcpRegistryDistribution = /* @__PURE__ */ Schema.Literals(["binary", "npx", "uvx"]);
export type AcpRegistryDistribution = typeof AcpRegistryDistribution.Type;

export const AcpRegistryIntegrity = /* @__PURE__ */ Schema.Literals(["sha256", "registry"]);
export type AcpRegistryIntegrity = typeof AcpRegistryIntegrity.Type;

export const ACP_REGISTRY_MAX_AGENTS = 512;
export const ACP_REGISTRY_SEARCH_QUERY_MAX_LENGTH = 120;

export const AcpRegistrySearchInput = /* @__PURE__ */ (() =>
  Schema.Struct({
    query: TrimmedString.check(Schema.isMaxLength(ACP_REGISTRY_SEARCH_QUERY_MAX_LENGTH)),
    limit: Schema.optional(
      Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: ACP_REGISTRY_MAX_AGENTS })),
    ),
  }))();
export type AcpRegistrySearchInput = typeof AcpRegistrySearchInput.Type;

export const AcpRegistrySearchAgent = /* @__PURE__ */ (() =>
  Schema.Struct({
    id: AcpRegistryAgentId,
    name: TrimmedNonEmptyString.check(Schema.isMaxLength(160)),
    version: TrimmedNonEmptyString.check(Schema.isMaxLength(128)),
    description: Schema.String.check(Schema.isMaxLength(1_024)),
    authors: Schema.Array(Schema.String.check(Schema.isMaxLength(256))).check(
      Schema.isMaxLength(16),
    ),
    license: Schema.NullOr(Schema.String.check(Schema.isMaxLength(128))),
    website: Schema.NullOr(AcpRegistryUrl),
    repository: Schema.NullOr(AcpRegistryUrl),
    icon: Schema.NullOr(AcpRegistryUrl),
    distribution: AcpRegistryDistribution,
    integrity: AcpRegistryIntegrity,
  }))();
export type AcpRegistrySearchAgent = typeof AcpRegistrySearchAgent.Type;

export const AcpRegistrySearchResult = /* @__PURE__ */ (() =>
  Schema.Struct({
    agents: Schema.Array(AcpRegistrySearchAgent).check(Schema.isMaxLength(ACP_REGISTRY_MAX_AGENTS)),
  }))();
export type AcpRegistrySearchResult = typeof AcpRegistrySearchResult.Type;

export const AcpRegistryPrepareInput = /* @__PURE__ */ Schema.Struct({
  agentId: AcpRegistryAgentId,
});
export type AcpRegistryPrepareInput = typeof AcpRegistryPrepareInput.Type;

export const AcpRegistryPrepareResult = /* @__PURE__ */ (() =>
  Schema.Struct({
    agentId: AcpRegistryAgentId,
    version: TrimmedNonEmptyString.check(Schema.isMaxLength(128)),
    distribution: AcpRegistryDistribution,
    prepared: Schema.Literal(true),
  }))();
export type AcpRegistryPrepareResult = typeof AcpRegistryPrepareResult.Type;

export const AcpRegistryManagedBinaryUninstallInput = /* @__PURE__ */ Schema.Struct({
  agentId: AcpRegistryAgentId,
});
export type AcpRegistryManagedBinaryUninstallInput =
  typeof AcpRegistryManagedBinaryUninstallInput.Type;

export const AcpRegistryManagedBinaryUninstallResult = /* @__PURE__ */ Schema.Struct({
  agentId: AcpRegistryAgentId,
  removed: Schema.Boolean,
});
export type AcpRegistryManagedBinaryUninstallResult =
  typeof AcpRegistryManagedBinaryUninstallResult.Type;
const AcpRegistryProbeDescription = /* @__PURE__ */ (() =>
  Schema.NullOr(Schema.String.check(Schema.isMaxLength(1_024))))();

export const AcpRegistryProbeAuthMethod = /* @__PURE__ */ (() =>
  Schema.Struct({
    id: AcpRegistryProbeText,
    name: AcpRegistryProbeText,
    description: AcpRegistryProbeDescription,
    type: Schema.Literals(["agent", "env_var", "terminal"]),
    command: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(2_048))),
    envVarNames: Schema.optionalKey(
      Schema.Array(AcpRegistryProbeText).check(Schema.isMaxLength(16)),
    ),
    link: Schema.optionalKey(AcpRegistryUrl),
  }))();
export type AcpRegistryProbeAuthMethod = typeof AcpRegistryProbeAuthMethod.Type;

export const AcpRegistryAcceptUrlAuthInput = /* @__PURE__ */ Schema.Struct({
  instanceId: ProviderInstanceId,
  elicitationId: AcpRegistryProbeText,
});
export type AcpRegistryAcceptUrlAuthInput = typeof AcpRegistryAcceptUrlAuthInput.Type;

export const AcpRegistryAcceptUrlAuthResult = /* @__PURE__ */ Schema.Struct({
  accepted: Schema.Boolean,
});
export type AcpRegistryAcceptUrlAuthResult = typeof AcpRegistryAcceptUrlAuthResult.Type;

const AcpRegistrySessionId = /* @__PURE__ */ (() =>
  TrimmedNonEmptyString.check(Schema.isMaxLength(1_024)))();
const AcpRegistrySessionPath = /* @__PURE__ */ (() =>
  NonBlankString.check(Schema.isMaxLength(4_096)))();

export const AcpRegistrySession = /* @__PURE__ */ (() =>
  Schema.Struct({
    sessionId: AcpRegistrySessionId,
    cwd: AcpRegistrySessionPath,
    additionalDirectories: Schema.Array(AcpRegistrySessionPath).check(Schema.isMaxLength(32)),
    title: Schema.NullOr(Schema.String.check(Schema.isMaxLength(1_024))),
    updatedAt: Schema.NullOr(Schema.String.check(Schema.isMaxLength(128))),
    importedThreadId: Schema.NullOr(ThreadId),
    /** The imported thread still lacks the session's history, so importing again copies it. */
    nativeHistoryPending: Schema.optionalKey(Schema.Boolean),
  }))();
export type AcpRegistrySession = typeof AcpRegistrySession.Type;

// ACP cursors are opaque; agents may encode the pages they already returned in them.
export const ACP_REGISTRY_SESSION_CURSOR_MAX_LENGTH = 65_536;
export const ACP_REGISTRY_LEGACY_SESSION_CURSOR_MAX_LENGTH = 2_048;
const AcpRegistrySessionCursor = /* @__PURE__ */ (() =>
  Schema.String.check(Schema.isMaxLength(ACP_REGISTRY_SESSION_CURSOR_MAX_LENGTH)))();

export const AcpRegistryListSessionsInput = /* @__PURE__ */ (() =>
  Schema.Struct({
    instanceId: ProviderInstanceId,
    projectId: ProjectId,
    cursor: Schema.optionalKey(AcpRegistrySessionCursor),
  }))();
export type AcpRegistryListSessionsInput = typeof AcpRegistryListSessionsInput.Type;

export const AcpRegistryListSessionsResult = /* @__PURE__ */ (() =>
  Schema.Struct({
    sessions: Schema.Array(AcpRegistrySession).check(Schema.isMaxLength(256)),
    // Clients built before `longNextCursor` reject a longer `nextCursor`, so it carries those instead.
    nextCursor: Schema.NullOr(
      Schema.String.check(Schema.isMaxLength(ACP_REGISTRY_LEGACY_SESSION_CURSOR_MAX_LENGTH)),
    ),
    longNextCursor: Schema.optionalKey(AcpRegistrySessionCursor),
    canLoad: Schema.Boolean,
    canResume: Schema.Boolean,
    canDelete: Schema.Boolean,
  }))();
export type AcpRegistryListSessionsResult = typeof AcpRegistryListSessionsResult.Type;

export const AcpRegistryImportSessionInput = /* @__PURE__ */ (() =>
  Schema.Struct({
    instanceId: ProviderInstanceId,
    projectId: ProjectId,
    sessionId: AcpRegistrySessionId,
    title: Schema.optionalKey(
      Schema.NullOr(TrimmedNonEmptyString.check(Schema.isMaxLength(1_024))),
    ),
    updatedAt: Schema.optionalKey(
      Schema.NullOr(TrimmedNonEmptyString.check(Schema.isMaxLength(128))),
    ),
  }))();
export type AcpRegistryImportSessionInput = typeof AcpRegistryImportSessionInput.Type;

export const AcpRegistryImportSessionResult = /* @__PURE__ */ Schema.Struct({
  threadId: ThreadId,
  imported: Schema.Boolean,
});
export type AcpRegistryImportSessionResult = typeof AcpRegistryImportSessionResult.Type;

export const AcpRegistryDeleteSessionInput = /* @__PURE__ */ Schema.Struct({
  instanceId: ProviderInstanceId,
  projectId: ProjectId,
  sessionId: AcpRegistrySessionId,
});
export type AcpRegistryDeleteSessionInput = typeof AcpRegistryDeleteSessionInput.Type;

export const AcpRegistryDeleteSessionResult = /* @__PURE__ */ (() =>
  Schema.Struct({ deleted: Schema.Literal(true) }))();
export type AcpRegistryDeleteSessionResult = typeof AcpRegistryDeleteSessionResult.Type;

const AcpRegistryProviderId = /* @__PURE__ */ (() =>
  TrimmedNonEmptyString.check(Schema.isMaxLength(256)))();
const AcpRegistryProviderProtocol = /* @__PURE__ */ (() =>
  TrimmedNonEmptyString.check(Schema.isMaxLength(64)))();

export const AcpRegistryConfigurableProvider = /* @__PURE__ */ (() =>
  Schema.Struct({
    providerId: AcpRegistryProviderId,
    supported: Schema.Array(AcpRegistryProviderProtocol).check(Schema.isMaxLength(16)),
    required: Schema.Boolean,
    current: Schema.NullOr(
      Schema.Struct({
        apiType: AcpRegistryProviderProtocol,
        baseUrl: AcpRegistryUrl,
      }),
    ),
  }))();
export type AcpRegistryConfigurableProvider = typeof AcpRegistryConfigurableProvider.Type;

export const AcpRegistryListProvidersInput = /* @__PURE__ */ Schema.Struct({
  instanceId: ProviderInstanceId,
  projectId: ProjectId,
});
export type AcpRegistryListProvidersInput = typeof AcpRegistryListProvidersInput.Type;

export const AcpRegistryListProvidersResult = /* @__PURE__ */ (() =>
  Schema.Struct({
    providers: Schema.Array(AcpRegistryConfigurableProvider).check(Schema.isMaxLength(64)),
  }))();
export type AcpRegistryListProvidersResult = typeof AcpRegistryListProvidersResult.Type;

export const AcpRegistrySetProviderInput = /* @__PURE__ */ (() =>
  Schema.Struct({
    instanceId: ProviderInstanceId,
    projectId: ProjectId,
    providerId: AcpRegistryProviderId,
    apiType: AcpRegistryProviderProtocol,
    baseUrl: AcpRegistryUrl,
    // Write-only secrets. Provider list responses intentionally cannot carry headers.
    headers: Schema.optionalKey(
      Schema.Record(
        TrimmedNonEmptyString.check(Schema.isMaxLength(128)),
        Schema.String.check(Schema.isMaxLength(8_192)),
      ),
    ),
  }))();
export type AcpRegistrySetProviderInput = typeof AcpRegistrySetProviderInput.Type;

export const AcpRegistrySetProviderResult = /* @__PURE__ */ (() =>
  Schema.Struct({ configured: Schema.Literal(true) }))();
export type AcpRegistrySetProviderResult = typeof AcpRegistrySetProviderResult.Type;

export const AcpRegistryDisableProviderInput = /* @__PURE__ */ Schema.Struct({
  instanceId: ProviderInstanceId,
  projectId: ProjectId,
  providerId: AcpRegistryProviderId,
});
export type AcpRegistryDisableProviderInput = typeof AcpRegistryDisableProviderInput.Type;

export const AcpRegistryDisableProviderResult = /* @__PURE__ */ (() =>
  Schema.Struct({ disabled: Schema.Literal(true) }))();
export type AcpRegistryDisableProviderResult = typeof AcpRegistryDisableProviderResult.Type;

export const AcpRegistryLogoutInput = /* @__PURE__ */ Schema.Struct({
  instanceId: ProviderInstanceId,
});
export type AcpRegistryLogoutInput = typeof AcpRegistryLogoutInput.Type;

export const AcpRegistryLogoutResult = /* @__PURE__ */ (() =>
  Schema.Struct({
    loggedOut: Schema.Literal(true),
  }))();
export type AcpRegistryLogoutResult = typeof AcpRegistryLogoutResult.Type;

export const AcpRegistryProbeModel = /* @__PURE__ */ (() =>
  Schema.Struct({
    id: AcpRegistryProbeText,
    name: AcpRegistryProbeText,
    description: AcpRegistryProbeDescription,
    // The reasoning control the agent advertises for this model; null when it has none.
    reasoningEffort: Schema.optionalKey(Schema.NullOr(ProviderOptionDescriptor)),
  }))();
export type AcpRegistryProbeModel = typeof AcpRegistryProbeModel.Type;

export const AcpRegistryProbeResult = /* @__PURE__ */ (() =>
  Schema.Struct({
    instanceId: ProviderInstanceId,
    // `ready` requires a disposable ACP session/new probe, not passive auth detection.
    ready: Schema.Literal(true),
    icon: Schema.NullOr(AcpRegistryUrl),
    agentVersion: Schema.optionalKey(AcpRegistryProbeText),
    authMethods: Schema.Array(AcpRegistryProbeAuthMethod).check(Schema.isMaxLength(32)),
    models: Schema.Array(AcpRegistryProbeModel),
    currentModelId: Schema.NullOr(AcpRegistryProbeText),
    configOptions: Schema.Array(ProviderOptionDescriptor).check(Schema.isMaxLength(16)),
    // configOptions ids that describe only the current model (ACP thought_level / model_config).
    modelOptionIds: Schema.optionalKey(
      Schema.Array(AcpRegistryProbeText).check(Schema.isMaxLength(16)),
    ),
    sessionManagement: Schema.Struct({
      canList: Schema.Boolean,
      canLoad: Schema.Boolean,
      canResume: Schema.Boolean,
      canLogout: Schema.Boolean,
      canDelete: Schema.Boolean,
      canConfigureProviders: Schema.Boolean,
    }).pipe(
      Schema.withDecodingDefault(
        Effect.succeed({
          canList: false,
          canLoad: false,
          canResume: false,
          canLogout: false,
          canDelete: false,
          canConfigureProviders: false,
        }),
      ),
    ),
  }))();
export type AcpRegistryProbeResult = typeof AcpRegistryProbeResult.Type;

export const AcpRegistryOperationErrorReason = /* @__PURE__ */ Schema.Literals([
  "agent_not_configured",
  "agent_not_found",
  "archive_invalid",
  "authentication_failed",
  "checksum_mismatch",
  "download_failed",
  "install_failed",
  "instance_not_found",
  "logout_unsupported",
  "logout_failed",
  "probe_failed",
  "project_not_found",
  "registry_unavailable",
  "runner_unavailable",
  "session_import_failed",
  "session_delete_unsupported",
  "session_delete_failed",
  "session_list_unsupported",
  "session_resume_unsupported",
  "providers_unsupported",
  "providers_list_failed",
  "provider_configuration_failed",
  "unsupported_distribution",
  "unsupported_platform",
]);
export type AcpRegistryOperationErrorReason = typeof AcpRegistryOperationErrorReason.Type;

export class AcpRegistryOperationError
  extends /* @__PURE__ */ (() =>
    Schema.TaggedError<AcpRegistryOperationError>()("AcpRegistryOperationError", {
      reason: AcpRegistryOperationErrorReason,
      message: Schema.String,
      authMethods: Schema.optionalKey(
        Schema.Array(AcpRegistryProbeAuthMethod).check(Schema.isMaxLength(32)),
      ),
      authAction: Schema.optionalKey(AcpRegistryUrlAuthAction),
      /** The T3 thread that owns the native session when only its history copy failed. */
      threadId: Schema.optionalKey(ThreadId),
      cause: Schema.optionalKey(Schema.Defect()),
    }))() {}
