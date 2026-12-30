/** Falq's rows as the environment, project, thread, model and provider shapes the app renders. */
import { EnvironmentId, MessageId, ProjectId, ProviderSessionId, ProviderThreadId, RunId, RuntimeRequestId, ThreadId } from "@falq/contracts/baseSchemas";
import { AuthStandardClientScopes, type AuthSessionState, type ServerAuthDescriptor } from "@falq/contracts/auth";
import { ORCHESTRATION_PROTOCOL_VERSION, type ExecutionEnvironmentDescriptor, type ExecutionEnvironmentPlatformOs, type RepositoryIdentity } from "@falq/contracts/environment";
import type { ThreadGuestShare } from "@falq/contracts/guestShare";
import type { ProviderInteractionMode, ProviderRequestKind, RuntimeMode } from "@falq/contracts/providerPolicy";
import type { EditorId } from "@falq/contracts/editor";
import type { ModelSelection } from "@falq/contracts/modelSelection";
import type { OrchestrationProjectShell } from "@falq/contracts/orchestrationProject";
import type { ProjectIconOverride } from "@falq/contracts/project";
import type { OrchestrationV2AppThread, OrchestrationV2PendingBackgroundTask, OrchestrationV2ProviderFailureClass, OrchestrationV2ProviderGoal, OrchestrationV2RunStatus, OrchestrationV2ThreadShell } from "@falq/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@falq/contracts/providerInstance";
import type { ServerProviderUsageLimits, UsageLimitSourceSnapshot } from "@falq/contracts/providerUsageLimits";
import { ServerConfig, type ServerProvider, type ServerProviderModel, type ServerProviderSkill, type ServerProviderSlashCommand, type ServerProviderWorkspaceSnapshot } from "@falq/contracts/server";
import { SourceControlProviderKind } from "@falq/contracts/sourceControl";
import type { ThreadLinkedPullRequest, ThreadPullRequestLink, ThreadPullRequestLinkSource, ThreadPullRequestSnapshot, ThreadPullRequestStack, ThreadPullRequestWatch } from "@falq/contracts/threadPullRequest";
import { DEFAULT_RESOLVED_KEYBINDINGS } from "@falq/shared/keybindings";
import * as DateTime from "effect/DateTime";
import * as Schema from "effect/Schema";
import { SCRATCH_PROJECT_TITLE } from "../state/scratchProjectTitle.ts";
import { FALQ_BLOB_MAX_BYTES, type FalqThreadPatch } from "./client.ts";
import type { FalqProjectFields, FalqSettings } from "./settings.ts";
import { falqOrganization, falqTags } from "./organize.ts";
import { parseFalqGoal, tryDecode, type FalqBootstrap, type FalqCommand, type FalqGoal, type FalqHarness, type FalqHarnessCommand, type FalqHealth, type FalqLineage, type FalqModel, type FalqProject, type FalqProjectIdentity, type FalqThread, type FalqThreadPrLink } from "./wire.ts";

export const at = (epochMs: number) => DateTime.makeUnsafe(Math.max(0, epochMs));
const iso = (epochMs: number) => DateTime.formatIso(at(epochMs));

// ---- environment ----

export function falqEnvironmentId(httpBaseUrl: string, serverEnvironmentId?: string): EnvironmentId {
  const stable = serverEnvironmentId?.trim() ?? "";
  return stable === "" ? falqLegacyEnvironmentId(httpBaseUrl) : EnvironmentId.make(stable);
}

export function falqLegacyEnvironmentId(httpBaseUrl: string): EnvironmentId {
  const host = new URL(httpBaseUrl).host.toLowerCase().replace(/[^a-z0-9]+/g, "-");
  return EnvironmentId.make(`falq-${host.replace(/^-+|-+$/g, "")}`);
}

const PLATFORMS: Readonly<Record<string, ExecutionEnvironmentPlatformOs>> = {
  linux: "linux", macos: "darwin", darwin: "darwin", windows: "windows", win32: "windows",
};

export const falqPlatformOs = (os?: string): ExecutionEnvironmentDescriptor["platform"]["os"] =>
  PLATFORMS[os?.toLowerCase() ?? ""] ?? "unknown";

const FALQ_CAPABILITIES = {
  repositoryIdentity: true, connectionProbe: true, accessTokenRenewal: true, sessionKeyPairing: true,
  attachmentUploads: true, questionAttachments: true, freshContext: true, pullRequests: true,
  pullRequestChecks: true, issues: true, issueLinkedThreads: true, threadPullRequests: true,
  threadPullRequestLinking: true, threadPullRequestWatch: true, linkedThreadRefreshes: true,
  reviewFileGroups: true, shellThreadFamilies: true, localServerStop: true, threadProjectFromScratch: true,
  threadSettlement: true, threadSnooze: true, threadPinning: true, threadStop: true,
  threadVisitedTracking: true, threadTitleRegeneration: true, threadWorkspaceMoves: true,
  threadForceStop: true, sideChats: true, worktreeLaunchWithoutBaseRef: true, threadPinReorder: true,
  threadActiveReorder: true, threadAutoSettleOptOut: true, threadGroups: true, vcsBranchStatus: true,
  projectCloneTracking: true, projectOrganization: true, projectSettingsOverrides: true,
  ignoredFileListing: true, ignoredFileSearch: true, databaseStorage: true, storageCleanup: true,
  storageCleanupRun: true, otlpEndpointCheck: true, secretSourceCheck: true, hostPressure: true,
  environmentThemes: true, environmentName: true, modelCatalogRefresh: true, telemetryTiers: true,
  serverBrowser: true, htmlPreviewTheme: true, usageLimitSources: true, agentFeedback: true,
  wrappedHistory: true, triage: true, oneTimeSchedules: true, scheduledTaskThreadModes: true,
  scheduledTaskSendMode: true, scheduledTaskGateScripts: true, peerLinks: true, peerLinkPairingCodes: true,
  guestShareList: true, requiredWorktreeBootstrap: true, deleteOldToolCalls: true, fastWorktreeCheckout: true,
  createWorktreeAhead: true, providerWorkspaceSnapshotsOnDemand: true, agentActivityPublishing: true,
  commandOutputStreaming: true, threadHandoffBlocked: false, voiceTranscription: true, voicePcm16: true,
} as const;

export function falqDescriptor(
  httpBaseUrl: string,
  health: Pick<FalqHealth, "status" | "engine" | "version"> & Partial<Pick<FalqHealth, "environment_id" | "hostname" | "os" | "tailscale_peer">>,
): ExecutionEnvironmentDescriptor {
  return {
    environmentId: falqEnvironmentId(httpBaseUrl, health.environment_id),
    label: health.hostname?.trim() || new URL(httpBaseUrl).hostname || "Falq",
    platform: { os: falqPlatformOs(health.os), arch: "other" },
    serverVersion: health.version === "" ? "unknown" : health.version,
    orchestrationProtocolVersion: ORCHESTRATION_PROTOCOL_VERSION,
    capabilities: {
      ...FALQ_CAPABILITIES,
      fileAttachments: { maxUploadBytes: FALQ_BLOB_MAX_BYTES, ...(health.tailscale_peer === true ? { tailscalePeer: true as const } : {}) },
    },
  };
}

export const FALQ_AUTH: ServerAuthDescriptor = {
  policy: "loopback-browser", bootstrapMethods: ["one-time-token"], sessionMethods: ["bearer-access-token"], sessionCookieName: "falq_session",
};

export const falqSessionState = (authenticated: boolean): AuthSessionState => ({
  authenticated, auth: FALQ_AUTH,
  ...(authenticated ? { scopes: AuthStandardClientScopes, permissions: AuthStandardClientScopes } : {}),
});

// ---- providers and models ----

export const FALQ_DEFAULT_MODEL = "default";
export const FALQ_BUILTIN_HARNESS = "adk";
const KNOWN_DRIVERS: Readonly<Record<string, string>> = { claude: "claudeAgent" };
const DISPLAY_NAMES: Readonly<Record<string, string>> = {
  [FALQ_BUILTIN_HARNESS]: "Falq", claude: "Claude Code", codex: "Codex", "codex-acp": "Codex (ACP)",
  opencode: "OpenCode", antigravity: "Antigravity", pi: "Pi", gemini: "Gemini CLI",
  copilot: "GitHub Copilot", cursor: "Cursor", kiro: "Kiro", amp: "Amp", cline: "Cline",
};

const isInstanceId = Schema.is(ProviderInstanceId);
const isDriverKind = Schema.is(ProviderDriverKind);
const BUILTIN_INSTANCE = ProviderInstanceId.make(FALQ_BUILTIN_HARNESS);
const instanceIdOf = (harness: string): ProviderInstanceId => isInstanceId(harness) ? harness : BUILTIN_INSTANCE;
export function driverOf(harness: string): ProviderDriverKind {
  const kind = KNOWN_DRIVERS[harness] ?? harness;
  return isDriverKind(kind) ? kind : ProviderDriverKind.make(FALQ_BUILTIN_HARNESS);
}

const SKILL_PREFIX = "skill:";
const COMPACT_COMMAND = { name: "compact", description: "Replace the conversation so far with a summary of it" };
const GOAL_COMMAND = { name: "goal", description: "Pursue a long-running goal autonomously", hint: "objective, pause, resume, or clear" };
const GOAL_STATUSES: Readonly<Record<string, OrchestrationV2ProviderGoal["status"]>> = {
  active: "active", paused: "paused", blocked: "blocked", usage_limited: "usage_limited",
  budget_limited: "budget_limited", complete: "complete", completed: "complete",
};

const nonNegInt = (v: unknown) => typeof v === "number" && Number.isFinite(v) ? Math.max(0, Math.floor(v)) : undefined;

export function falqGoalToContract(goal: FalqGoal | null | undefined): OrchestrationV2ProviderGoal | null {
  if (goal == null) return null;
  const objective = goal.objective.trim();
  if (objective === "") return null;
  const tokensUsed = nonNegInt(goal.tokens_used);
  const tokenBudget = goal.token_budget === null ? null : nonNegInt(goal.token_budget);
  const timeUsedSeconds = nonNegInt(goal.time_used_seconds);
  const checks = nonNegInt(goal.checks);
  const lastCheck = typeof goal.last_check === "string" && goal.last_check !== "" ? goal.last_check : undefined;
  return {
    objective,
    status: GOAL_STATUSES[goal.status.trim().toLowerCase()] ?? "active",
    ...(goal.resume_on_wake === true ? { resumeOnWake: true as const } : {}),
    ...(tokensUsed !== undefined ? { tokensUsed } : {}),
    ...(tokenBudget !== undefined ? { tokenBudget } : {}),
    ...(timeUsedSeconds !== undefined ? { timeUsedSeconds } : {}),
    ...(checks !== undefined ? { checks } : {}),
    ...(lastCheck !== undefined ? { lastCheck } : {}),
  };
}

export function falqGoalFromJson(raw: string | undefined): OrchestrationV2ProviderGoal | null {
  const trimmed = typeof raw === "string" ? raw.trim() : "";
  if (trimmed === "" || trimmed === "null" || trimmed === "{}") return null;
  try { return falqGoalToContract(tryDecode(parseFalqGoal, JSON.parse(trimmed))); } catch { return null; }
}

export function isUsageLimitErrorCode(errorCode: string | null | undefined): boolean {
  const n = typeof errorCode === "string" ? errorCode.trim().toLowerCase() : "";
  return n !== "" && (n === "usagelimitexceeded" || n === "rate_limited" || n.includes("usage_limit") || n.includes("rate_limit"));
}

export function normalizeIsoDateTime(raw: string | null | undefined): string | null {
  const trimmed = typeof raw === "string" ? raw.trim() : "";
  if (trimmed === "") return null;
  const ms = Date.parse(trimmed);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}

export const FALQ_REASONING_OPTION = "thought_level";
const EFFORT_LABELS: Readonly<Record<string, string>> = { xhigh: "Extra high" };

export function stripFalqModelHarnessPrefix(slug: string): string {
  const trimmed = slug.trim();
  const slashIndex = trimmed.indexOf("/");
  return slashIndex > 0 && slashIndex < trimmed.length - 1 ? trimmed.slice(slashIndex + 1) : trimmed;
}

export function matchFalqModelSlug(model: string, candidates: ReadonlyArray<string>): string | undefined {
  const trimmed = model.trim();
  if (trimmed === "") return undefined;
  const exact = candidates.find((c) => c === trimmed);
  if (exact !== undefined) return exact;
  const targetRaw = stripFalqModelHarnessPrefix(trimmed);
  return candidates.find((c) => stripFalqModelHarnessPrefix(c) === targetRaw);
}

function modelCapabilities(model: FalqModel): ServerProviderModel["capabilities"] {
  const efforts = model.reasoning_efforts.map((e) => e.trim()).filter(Boolean);
  if (efforts.length === 0) return null;
  const wirePreferred = [model.current_effort?.trim(), model.default_effort?.trim()].find(
    (c): c is string => c !== undefined && efforts.includes(c),
  );
  const defaultEffort = wirePreferred ?? (efforts.includes("medium") ? "medium" : efforts[Math.floor((efforts.length - 1) / 2)] ?? efforts[0]);
  return {
    optionDescriptors: [{
      type: "select", id: FALQ_REASONING_OPTION, label: "Reasoning", role: "reasoning",
      options: efforts.map((id) => ({
        id, label: EFFORT_LABELS[id] ?? `${id.charAt(0).toUpperCase()}${id.slice(1)}`,
        ...(id === defaultEffort ? { isDefault: true } : {}),
      })),
    }],
  };
}

export function falqConfigOverrides(selection: ModelSelection | undefined): Readonly<Record<string, string>> | undefined {
  const options = selection?.options ?? [];
  return options.length === 0 ? undefined : Object.fromEntries(options.map(({ id, value }) => [id, String(value)]));
}

const normalizeHarnessCommandName = (raw: string) => raw.trim().replace(/^\/+/, "");

export function falqSkillsFromCommands(commands: ReadonlyArray<FalqCommand>): ReadonlyArray<ServerProviderSkill> {
  return commands.flatMap(({ id, description, path, scope }) => {
    const name = id.startsWith(SKILL_PREFIX) ? id.slice(SKILL_PREFIX.length).trim() : id.trim();
    if (name === "" || (!id.startsWith(SKILL_PREFIX) && (path === undefined || path === ""))) return [];
    const resolvedPath = path !== undefined && path.trim() !== "" ? path.trim() : id;
    const resolvedScope = scope !== undefined && scope.trim() !== "" ? scope.trim() : undefined;
    return [{
      name, path: resolvedPath, enabled: true,
      ...(description.trim() === "" ? {} : { description: description.trim() }),
      ...(resolvedScope === undefined ? {} : { scope: resolvedScope }),
    }];
  });
}

const KNOWN_EXTERNAL_HARNESSES: ReadonlySet<string> = new Set([
  "claude", "codex", "codex-acp", "antigravity", "agy", "opencode", "pi", "gemini", "copilot", "cursor", "kiro", "amp", "cline",
]);

export function falqSlashCommands(
  harnessId: string,
  commands: ReadonlyArray<FalqCommand>,
  harnessCommands?: Readonly<Record<string, ReadonlyArray<FalqHarnessCommand>>>,
  externalHarnesses: ReadonlySet<string> = KNOWN_EXTERNAL_HARNESSES,
): ReadonlyArray<ServerProviderSlashCommand> {
  const builtin = harnessId === FALQ_BUILTIN_HARNESS;
  const seen = new Set<string>();
  const out: Array<ServerProviderSlashCommand> = [];
  const push = (rawName: string, rawDescription: string, inputHint?: string): void => {
    const name = normalizeHarnessCommandName(rawName);
    if (name === "" || seen.has(name)) return;
    seen.add(name);
    const description = rawDescription.trim();
    const hint = inputHint?.trim() ?? "";
    out.push({ name, ...(description === "" ? {} : { description }), ...(hint === "" ? {} : { input: { hint } }) });
  };
  if (builtin) push(COMPACT_COMMAND.name, COMPACT_COMMAND.description);
  const direct = harnessCommands?.[harnessId] ?? (harnessId === "antigravity" ? harnessCommands?.["agy"] : undefined) ?? [];
  for (const cmd of direct) push(cmd.name, cmd.description, cmd.input_hint);
  for (const cmd of commands) {
    if (cmd.id.trim() === "" || cmd.id.startsWith(SKILL_PREFIX)) continue;
    const owner = cmd.owner.trim();
    if (builtin ? !externalHarnesses.has(owner) : owner === harnessId || (harnessId === "antigravity" && owner === "agy")) {
      push(cmd.id, cmd.description);
    }
  }
  push(GOAL_COMMAND.name, GOAL_COMMAND.description, GOAL_COMMAND.hint);
  return out;
}

export function falqProviders(input: {
  readonly harnesses: ReadonlyArray<FalqHarness>;
  readonly models: ReadonlyArray<FalqModel>;
  readonly commands: ReadonlyArray<FalqCommand>;
  readonly harness_commands?: Readonly<Record<string, ReadonlyArray<FalqHarnessCommand>>>;
  readonly workspaceSnapshots?: Readonly<Record<string, ReadonlyArray<ServerProviderWorkspaceSnapshot>>>;
  readonly usageLimitsByProvider?: Readonly<Record<string, ServerProviderUsageLimits>>;
  readonly checkedAtMs: number;
  readonly cwd?: string;
}): ReadonlyArray<ServerProvider> {
  const agents = new Set(input.harnesses.flatMap(({ id }) => (id === FALQ_BUILTIN_HARNESS ? [] : [id])));
  const allExternalHarnesses = new Set([
    ...KNOWN_EXTERNAL_HARNESSES, ...agents,
    ...Object.keys(input.harness_commands ?? {}).filter((id) => id !== FALQ_BUILTIN_HARNESS),
  ]);
  const ownerOf = (m: FalqModel) => agents.has(m.owned_by) ? m.owned_by : agents.has(m.provider) ? m.provider : FALQ_BUILTIN_HARNESS;
  const skills = falqSkillsFromCommands(input.commands);
  const fallbackCwd = input.cwd?.trim() ?? "";
  return input.harnesses.flatMap((harness): ReadonlyArray<ServerProvider> => {
    if (!isInstanceId(harness.id)) return [];
    const builtin = harness.id === FALQ_BUILTIN_HARNESS;
    const listed = input.models.flatMap((model) => {
      const slug = model.id.trim();
      if (slug === "" || ownerOf(model) !== harness.id) return [];
      const name = model.display_name.trim();
      return [{
        slug, name: name === "" ? slug : name,
        ...(builtin && model.provider.trim() !== "" ? { subProvider: model.provider.trim() } : {}),
        isCustom: false, capabilities: modelCapabilities(model),
      }];
    });
    const realModels = listed.filter((m) => m.slug !== FALQ_DEFAULT_MODEL);
    const defaultModelCapabilities = realModels.find((m) => m.capabilities !== null)?.capabilities ?? null;
    const slashCommands = falqSlashCommands(harness.id, input.commands, input.harness_commands, allExternalHarnesses);
    const slashCommandsPending = (harness as FalqHarness & { readonly slash_commands_pending?: boolean }).slash_commands_pending === true;
    const rawSnapshots = input.workspaceSnapshots?.[harness.id];
    const snapshots = rawSnapshots !== undefined && rawSnapshots.length > 0
      ? slashCommandsPending ? rawSnapshots.map((s) => ({ ...s, slashCommandsPending: true })) : rawSnapshots
      : slashCommandsPending && fallbackCwd !== ""
        ? [{ cwd: fallbackCwd, checkedAt: iso(input.checkedAtMs), slashCommands, slashCommandsPending: true, skills }]
        : undefined;
    const driver = driverOf(harness.id);
    const usageLimits = input.usageLimitsByProvider?.[harness.id] ?? input.usageLimitsByProvider?.[String(driver)];
    return [{
      instanceId: harness.id, driver, displayName: DISPLAY_NAMES[harness.id] ?? harness.id,
      enabled: harness.installed, installed: harness.installed, version: null,
      status: harness.installed ? "ready" : "disabled", auth: { status: "unknown" }, checkedAt: iso(input.checkedAtMs),
      ...(harness.installed ? {} : { message: `${harness.binary || harness.id} was not found in Falq's PATH.` }),
      supportsConversationRollback: true, supportsTextGeneration: false,
      ...({ supportsNativeGoals: true } as Record<string, unknown>),
      showInteractionModeToggle: true, supportedRuntimeModes: ["approval-required", "auto", "full-access"],
      models: [{ slug: FALQ_DEFAULT_MODEL, name: "Default", isCustom: false, isDefault: true, capabilities: defaultModelCapabilities }, ...realModels],
      slashCommands, skills,
      ...(snapshots !== undefined && snapshots.length > 0 ? { workspaceSnapshots: snapshots } : {}),
      ...(usageLimits !== undefined ? { usageLimits } : {}),
    }];
  });
}

type ModelSelectionOption = NonNullable<ModelSelection["options"]>[number];

export function serializeFalqModelOptionsJson(options: ModelSelection["options"] | undefined): string {
  if (!options || options.length === 0) return "{}";
  const entries = options.filter((o) => o.id.trim() !== "").map((o) => [o.id.trim(), o.value] as const).toSorted(([a], [b]) => a.localeCompare(b));
  return entries.length === 0 ? "{}" : JSON.stringify(Object.fromEntries(entries));
}

export function parseFalqModelOptionsJson(raw: string | undefined): ReadonlyArray<ModelSelectionOption> | undefined {
  const trimmed = typeof raw === "string" ? raw.trim() : "";
  if (trimmed === "" || trimmed === "{}") return undefined;
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return undefined;
    const out: Array<ModelSelectionOption> = [];
    for (const [id, value] of Object.entries(parsed)) {
      if (id.trim() === "") continue;
      if (typeof value === "string" || typeof value === "boolean") out.push({ id: id.trim(), value });
      else if (typeof value === "number" && Number.isFinite(value)) out.push({ id: id.trim(), value: String(value) });
    }
    return out.length > 0 ? out : undefined;
  } catch { return undefined; }
}

export const falqModelSelection = (harness: string, model: string, modelOptionsJson?: string): ModelSelection => {
  const options = parseFalqModelOptionsJson(modelOptionsJson);
  return {
    instanceId: instanceIdOf(harness === "" ? FALQ_BUILTIN_HARNESS : harness),
    model: model.trim() === "" ? FALQ_DEFAULT_MODEL : model.trim(),
    ...(options === undefined ? {} : { options }),
  };
};

export const falqModelFields = (selection: ModelSelection) => ({
  harness: String(selection.instanceId),
  model: selection.model === FALQ_DEFAULT_MODEL ? "" : selection.model,
  model_options_json: serializeFalqModelOptionsJson(selection.options),
});

const decodeServerConfig = Schema.decodeUnknownSync(ServerConfig);

export function falqServerConfig(input: {
  readonly descriptor: ExecutionEnvironmentDescriptor;
  readonly bootstrap: Pick<FalqBootstrap, "harnesses" | "models" | "commands" | "harness_commands" | "server_time_ms" | "scratch_workspace_root" | "projects_dir">;
  readonly workspaceSnapshots?: Readonly<Record<string, ReadonlyArray<ServerProviderWorkspaceSnapshot>>>;
  readonly usageLimitsByProvider?: Readonly<Record<string, ServerProviderUsageLimits>>;
  readonly usageLimitSources?: ReadonlyArray<UsageLimitSourceSnapshot>;
  readonly cwd: string;
  readonly settings?: FalqSettings;
  readonly editors?: ReadonlyArray<EditorId>;
}): ServerConfig {
  const providers = falqProviders({
    ...input.bootstrap,
    ...(input.workspaceSnapshots !== undefined ? { workspaceSnapshots: input.workspaceSnapshots } : {}),
    ...(input.usageLimitsByProvider !== undefined ? { usageLimitsByProvider: input.usageLimitsByProvider } : {}),
    checkedAtMs: input.bootstrap.server_time_ms, cwd: input.cwd,
  });
  const base = decodeServerConfig({
    environment: input.descriptor, auth: FALQ_AUTH, cwd: input.cwd.trim() === "" ? "." : input.cwd,
    keybindingsConfigPath: "keybindings.json", keybindings: [], issues: [], providers: [],
    availableEditors: input.editors ?? [],
    observability: { logsDirectoryPath: ".", localTracingEnabled: false, otlpTracesEnabled: false, otlpMetricsEnabled: false },
    settings: {
      threadGroupsEnabled: true, ...input.settings,
      providerInstances: Object.fromEntries(providers.map(({ instanceId, driver, enabled }) => [instanceId, { driver, enabled }])),
    },
    ...(input.bootstrap.scratch_workspace_root === "" ? {} : { scratchWorkspaceRoot: input.bootstrap.scratch_workspace_root }),
    ...(input.bootstrap.projects_dir === "" ? {} : { newProjectsRoot: input.bootstrap.projects_dir }),
    shellResumeCompletionMarker: true, shellThreadFamilies: true, threadResumeCompletionMarker: true,
    threadSnapshotPagination: true, threadLinkMetadata: true,
    ...(input.bootstrap.server_time_ms > 0 ? { serverTime: iso(input.bootstrap.server_time_ms) } : {}),
  });
  return {
    ...base, keybindings: DEFAULT_RESOLVED_KEYBINDINGS, providers,
    ...(input.usageLimitSources !== undefined && input.usageLimitSources.length > 0 ? { usageLimitSources: input.usageLimitSources } : {}),
  };
}

// ---- projects ----

const folderName = (path: string) => path.split(/[\\/]/).filter(Boolean).at(-1) ?? path;
const isSourceControlProviderKind = Schema.is(SourceControlProviderKind);

export function falqRepositoryIdentity(identity: FalqProjectIdentity | null | undefined): RepositoryIdentity | null {
  if (identity == null || identity.canonical_key.trim() === "") return null;
  const canonicalKey = identity.canonical_key.trim();
  const webUrl = identity.web_url.trim();
  const owner = identity.owner.trim();
  const name = identity.name.trim();
  const provider = identity.provider.trim();
  return {
    canonicalKey,
    locator: { source: "git-remote", remoteName: "origin", remoteUrl: webUrl || `https://${canonicalKey}` },
    ...(webUrl === "" ? {} : { webUrl }),
    ...(owner !== "" && name !== "" ? { displayName: `${owner}/${name}` } : {}),
    ...(isSourceControlProviderKind(provider) ? { provider } : {}),
    ...(owner === "" ? {} : { owner }),
    ...(name === "" ? {} : { name }),
  };
}

const SCRATCH_PROJECT_DEFAULT_ICON: ProjectIconOverride = { kind: "lucide", name: "message-square-dashed", color: "gray" };

export function falqProjectShell(
  project: FalqProject,
  fields: FalqProjectFields = {},
  identity?: FalqProjectIdentity | null,
  scratchWorkspaceRoot?: string,
): OrchestrationProjectShell {
  const workspaceRoot = project.cwd.trim() === "" ? "." : project.cwd;
  const normalizedRoot = workspaceRoot.replace(/[\\/]+$/, "");
  const normalizedScratch = scratchWorkspaceRoot?.trim().replace(/[\\/]+$/, "") ?? "";
  const isScratch = project.id === "scratch" || (normalizedScratch !== "" && normalizedRoot === normalizedScratch);
  const name = project.name.trim();
  const isDefaultScratchName = name === "" || name.toLowerCase() === "scratch" || name === SCRATCH_PROJECT_TITLE;
  const title = isScratch ? (isDefaultScratchName ? SCRATCH_PROJECT_TITLE : name) : name === "" ? folderName(workspaceRoot) : name;
  const hasCustomTitle = isScratch ? !isDefaultScratchName : name !== "" && name !== folderName(workspaceRoot);
  return {
    id: ProjectId.make(project.id), title, hasCustomTitle, workspaceRoot,
    repositoryIdentity: falqRepositoryIdentity(identity ?? project.repository_identity),
    defaultModelSelection: project.default_model.trim() === "" && project.default_harness.trim() === ""
      ? null : falqModelSelection(project.default_harness.trim(), project.default_model),
    scripts: [], createdAt: iso(project.created_at), updatedAt: iso(project.updated_at), ...fields,
    ...(isScratch && fields.projectIcon == null ? { projectIcon: SCRATCH_PROJECT_DEFAULT_ICON } : {}),
  };
}

export const falqWorktreePath = (projectCwd: string, name: string) =>
  `${projectCwd.replace(/[\\/]+$/, "")}.worktrees/${name.replace(/[^\w.-]+/g, "-")}`;

const FOLDER_PROJECT_PREFIX = "folder:";
export const isFolderProjectId = (id: string) => id.startsWith(FOLDER_PROJECT_PREFIX);

export const falqFolderProject = (cwd: string, createdAtMs: number): FalqProject => ({
  id: `${FOLDER_PROJECT_PREFIX}${cwd}`, name: cwd === "" ? "No folder" : "", cwd, machine_id: "local",
  setup_script: "", created_at: createdAtMs, updated_at: createdAtMs, default_model: "", default_harness: "",
});

export function findFalqProject(
  projects: Iterable<FalqProject>,
  cwd: string,
): { readonly project: FalqProject; readonly path: string | null } | null {
  let found: { project: FalqProject; path: string | null } | null = null;
  const target = cwd.replace(/[\\/]+$/, "");
  for (const project of projects) {
    const root = project.cwd.replace(/[\\/]+$/, "");
    if (root === "" || (found !== null && found.project.cwd.length >= project.cwd.length)) continue;
    if (target === root) found = { project, path: "" };
    else if (target.startsWith(`${root}.worktrees/`) || target.startsWith(`${root}/.falq/worktrees/`)) found = { project, path: null };
    else if (target.startsWith(`${root}/`)) found = { project, path: target.slice(root.length + 1) };
  }
  return found;
}

// ---- threads ----

export const falqRuntimeMode = (mode: string): RuntimeMode => mode === "approval-required" || mode === "auto" ? mode : "full-access";
export const toFalqRuntimeMode = (mode: RuntimeMode) => mode === "auto-accept-edits" ? "approval-required" : mode;
const falqInteractionMode = (mode: string): ProviderInteractionMode => mode === "plan" ? "plan" : "default";
export const toFalqInteractionMode = (interactionMode: ProviderInteractionMode, runtimeMode: RuntimeMode) =>
  interactionMode === "plan" ? "plan" : toFalqRuntimeMode(runtimeMode) === "approval-required" ? "approval-required" : "default";

export const falqThreadModes = (row: Pick<FalqThread, "interaction_mode" | "runtime_mode">) => ({
  interactionMode: falqInteractionMode(row.interaction_mode),
  runtimeMode: row.interaction_mode === "approval-required" ? ("approval-required" as const) : falqRuntimeMode(row.runtime_mode),
});

export const toFalqModes = (interactionMode: ProviderInteractionMode, runtimeMode: RuntimeMode): Pick<FalqThreadPatch, "interaction_mode" | "runtime_mode"> => ({
  interaction_mode: toFalqInteractionMode(interactionMode, runtimeMode), runtime_mode: toFalqRuntimeMode(runtimeMode),
});

export interface FalqThreadActivity {
  readonly turnId: string;
  readonly status: OrchestrationV2RunStatus;
  readonly requestedAtMs: number;
  readonly completedAtMs: number | null;
  readonly error: string | null;
  readonly errorClass?: OrchestrationV2ProviderFailureClass | null;
  readonly errorCode?: string | null;
  readonly resetAt?: string | null;
  readonly request: { readonly callId: string; readonly kind: ProviderRequestKind | "user_input"; readonly atMs: number } | null;
}

export const isOpenRun = (status: OrchestrationV2RunStatus) =>
  status === "queued" || status === "starting" || status === "running" || status === "waiting";
export const falqRunId = (turnId: string) => RunId.make(turnId);

function lineageOf(id: string, lineage: FalqLineage | undefined) {
  if (lineage === undefined || lineage.parent_thread_id === "") {
    return { lineage: { rootThreadId: ThreadId.make(id), parentThreadId: null, relationshipToParent: null }, forkedFrom: null };
  }
  const parentThreadId = ThreadId.make(lineage.parent_thread_id);
  return {
    lineage: {
      rootThreadId: ThreadId.make(lineage.root_thread_id || lineage.parent_thread_id),
      parentThreadId,
      relationshipToParent: lineage.relationship === "subagent" ? ("subagent" as const) : ("fork" as const),
      ...(lineage.is_side_chat ? { sideChat: true } : {}),
    },
    forkedFrom: lineage.forked_from_turn_id === "" ? null : { type: "run" as const, threadId: parentThreadId, runId: falqRunId(lineage.forked_from_turn_id) },
  };
}

export function falqUserMessageId(threadId: string, turnId: string): MessageId {
  const prefix = `turn:${threadId}:`;
  return MessageId.make(turnId.startsWith(prefix) && turnId !== prefix ? turnId.slice(prefix.length) : turnId);
}
export const falqRequestId = (callId: string) => RuntimeRequestId.make(callId);
export const falqSessionId = (threadId: string) => ProviderSessionId.make(`falq:${threadId}`);
export const falqProviderThreadId = (threadId: string) => ProviderThreadId.make(`falq:${threadId}`);

const trimEnd = (path: string) => path.replace(/[\\/]+$/, "");
const isWithin = (root: string, path: string) => path === root || path.startsWith(`${root}/`) || path.startsWith(`${root}\\`);

function recordedWorktree(row: Pick<FalqThread, "cwd">, lineage: FalqLineage | undefined) {
  const path = trimEnd(lineage?.worktree_path ?? "");
  return path !== "" && (row.cwd === "" || isWithin(path, trimEnd(row.cwd))) ? path : null;
}

export function falqThreadWorktreePath(row: Pick<FalqThread, "cwd">, project: FalqProject, lineage?: FalqLineage): string | null {
  const recorded = recordedWorktree(row, lineage);
  if (recorded !== null) return recorded;
  if (row.cwd === "" || row.cwd === project.cwd) return null;
  if (project.id === "scratch" && isWithin(trimEnd(project.cwd), trimEnd(row.cwd))) return row.cwd;
  return findFalqProject([project], row.cwd)?.path === null ? row.cwd : null;
}

const VALID_PR_SOURCES = new Set<ThreadPullRequestLinkSource>(["manual", "created", "agent", "stack", "stack-dismissed"]);
function parseOptionalJson(obj: unknown, rawJson: string | undefined): unknown {
  if (obj != null) return obj;
  const trimmed = typeof rawJson === "string" ? rawJson.trim() : "";
  if (trimmed === "") return null;
  try { return JSON.parse(trimmed); } catch { return null; }
}

export function falqThreadPrLink(link: FalqThreadPrLink): ThreadPullRequestLink | null {
  const repository = link.repository.trim();
  const url = link.url.trim();
  if (repository === "" || link.number <= 0 || url === "") return null;
  const source: ThreadPullRequestLinkSource = VALID_PR_SOURCES.has(link.source as ThreadPullRequestLinkSource)
    ? (link.source as ThreadPullRequestLinkSource) : "manual";
  const linkedAt = link.linked_at.trim() !== "" ? link.linked_at.trim() : iso(link.linked_at_ms > 0 ? link.linked_at_ms : Date.now());
  const snapshot = parseOptionalJson(link.snapshot, link.snapshot_json);
  const stack = parseOptionalJson(link.stack, link.stack_json);
  const watch = parseOptionalJson(link.watch, link.watch_json);
  const endedWatch = parseOptionalJson(link.ended_watch, link.ended_watch_json);
  return {
    host: link.host.trim() || "github.com", repository, number: link.number, url,
    ...(link.repository_web_url.trim() === "" ? {} : { repositoryWebUrl: link.repository_web_url.trim() }),
    source, ...(link.review_target ? { reviewTarget: true } : {}), linkedAt,
    snapshot: (snapshot ?? null) as ThreadPullRequestSnapshot | null,
    stack: (stack ?? null) as ThreadPullRequestStack | null,
    ...(watch != null ? { watch: watch as ThreadPullRequestWatch } : {}),
    ...(endedWatch != null ? { endedWatch: endedWatch as ThreadPullRequestWatch } : {}),
  };
}

export interface FalqThreadExtras {
  readonly branch?: string | null;
  readonly runningSubagentCount?: number;
  readonly requestedAtMs?: number | undefined;
  readonly blockedOnThreadWait?: boolean;
  readonly pendingBackgroundTasks?: ReadonlyArray<OrchestrationV2PendingBackgroundTask>;
  readonly pullRequests?: ReadonlyArray<ThreadPullRequestLink>;
  readonly branchPullRequest?: ThreadLinkedPullRequest | null;
  readonly hasActionableProposedPlan?: boolean;
  readonly goal?: OrchestrationV2ProviderGoal | null;
}

const hasRun = (row: FalqThread) =>
  row.unread || row.brief !== "" || (row.last_run_id ?? "") !== "" || (row.last_run_completed_at_ms ?? 0) > 0 ||
  (row.last_run_requested_at_ms ?? 0) > 0 || (row.provider_session_ids_json !== "" && row.provider_session_ids_json !== "{}");

export function falqAppThread(
  row: FalqThread, project: FalqProject, visitedAtMs: number | undefined, completedAtMs: number | null,
  lineage?: FalqLineage, chosen?: ModelSelection, guestShare?: ThreadGuestShare | null, extras: FalqThreadExtras = {},
): OrchestrationV2AppThread {
  const id = ThreadId.make(row.id);
  const modelSelection = chosen ?? falqModelSelection(row.harness, row.model, row.model_options_json);
  const changedAt = at(row.updated_at);
  const completed = completedAtMs ?? row.updated_at;
  const organization = falqOrganization(row);
  return {
    id, projectId: ProjectId.make(project.id), title: row.title.trim() === "" ? "New thread" : row.title.trim(),
    providerInstanceId: modelSelection.instanceId, modelSelection, ...falqThreadModes(row),
    branch: (recordedWorktree(row, lineage) === null ? "" : (lineage?.worktree_branch ?? "")) || extras.branch || null,
    worktreePath: falqThreadWorktreePath(row, project, lineage),
    activeProviderThreadId: completedAtMs !== null || extras.requestedAtMs !== undefined || hasRun(row) ? falqProviderThreadId(row.id) : null,
    ...lineageOf(id, lineage), createdBy: "user", creationSource: "web", createdAt: at(row.created_at),
    updatedAt: at(Math.max(row.updated_at, completedAtMs ?? 0, extras.requestedAtMs ?? 0)),
    archivedAt: row.archived ? changedAt : null,
    settledOverride: row.settled ? "settled" : organization.unsettledAt === undefined ? null : "active",
    settledAt: row.settled ? at(organization.settledAt ?? row.updated_at) : null,
    unsettledAt: row.settled || organization.unsettledAt === undefined ? null : at(organization.unsettledAt),
    snoozedUntil: row.snoozed_until_ms > 0 ? at(row.snoozed_until_ms) : null,
    snoozedAt: row.snoozed_until_ms > 0 ? at(organization.snoozedAt ?? row.updated_at) : null,
    pinnedAt: row.pinned ? changedAt : null,
    tags: falqTags(row) as NonNullable<OrchestrationV2AppThread["tags"]>,
    pinOrderKey: organization.pin ?? null, activeOrderKey: organization.active ?? null,
    activeOrderAt: organization.activeAt === undefined ? null : at(organization.activeAt),
    autoSettleDisabledAt: organization.autoSettleOffAt === undefined ? null : at(organization.autoSettleOffAt),
    group: organization.group ?? null,
    ...(extras.pullRequests !== undefined && extras.pullRequests.length > 0 ? { pullRequests: extras.pullRequests } : {}),
    ...(extras.branchPullRequest !== undefined ? { branchPullRequest: extras.branchPullRequest } : {}),
    ...(guestShare === undefined ? {} : { guestShare }),
    lastVisitedAt: at(
      row.unread && (visitedAtMs ?? 0) < completed
        ? completed - 1
        : visitedAtMs !== undefined || (row.last_visited_at_ms ?? 0) > 0
          ? Math.max(visitedAtMs ?? 0, row.last_visited_at_ms ?? 0) : completed,
    ),
    deletedAt: null,
  };
}

export function falqThreadShell(
  row: FalqThread, project: FalqProject, activity: FalqThreadActivity | undefined, visitedAtMs: number | undefined,
  lineage?: FalqLineage, chosen?: ModelSelection, guestShare?: ThreadGuestShare | null, extras: FalqThreadExtras = {},
): OrchestrationV2ThreadShell {
  const persistedCompletedAtMs = row.last_run_completed_at_ms ?? 0;
  const persistedRequestedAtMs = row.last_run_requested_at_ms ?? 0;
  const thread = falqAppThread(
    row, project, visitedAtMs, activity?.completedAtMs ?? (persistedCompletedAtMs > 0 ? persistedCompletedAtMs : null),
    lineage, chosen, guestShare,
    { requestedAtMs: activity?.requestedAtMs ?? (persistedRequestedAtMs > 0 ? persistedRequestedAtMs : undefined), ...extras },
  );
  const settled = row.unread ? { id: `turn:${row.id}:stored`, atMs: row.updated_at } : null;
  const open = activity !== undefined && isOpenRun(activity.status);
  const itemCount = activity !== undefined || hasRun(row) ? 1 : 0;
  return {
    ...thread,
    latestRunId: activity !== undefined ? falqRunId(activity.turnId) : settled === null ? null : falqRunId(settled.id),
    latestRunRequestedAt: activity === undefined ? null : at(activity.requestedAtMs),
    latestRunStartedAt: activity === undefined ? null : at(activity.requestedAtMs),
    latestRunCompletedAt: activity === undefined
      ? settled === null ? null : at(settled.atMs)
      : activity.completedAtMs === null ? null : at(activity.completedAtMs),
    activeRunId: open ? falqRunId(activity.turnId) : null,
    status: activity?.status ?? (settled === null ? "idle" : "completed"),
    lastError: activity?.error ?? null,
    ...(activity?.errorClass !== undefined ? { lastErrorClass: activity.errorClass } : {}),
    ...(activity?.errorCode !== undefined ? { lastErrorCode: activity.errorCode } : {}),
    ...(activity?.resetAt !== undefined ? { usageLimitResetAt: activity.resetAt } : {}),
    goal: extras.goal !== undefined ? extras.goal : falqGoalFromJson(row.goal_json),
    pendingRuntimeRequest: activity?.request == null ? null : {
      id: falqRequestId(activity.request.callId), kind: activity.request.kind, createdAt: at(activity.request.atMs),
      ...(activity.request.kind === "user_input" ? { userOnly: true } : {}),
    },
    ...(extras.blockedOnThreadWait ? { blockedOnThreadWait: true } : {}),
    pendingBackgroundTasks: extras.pendingBackgroundTasks ?? [],
    latestVisibleMessage: null,
    latestUserMessageAt: activity === undefined ? null : at(activity.requestedAtMs),
    hasActionableProposedPlan: extras.hasActionableProposedPlan ?? (row.has_proposed_plan ?? false),
    itemCount, visibleItemCount: itemCount, runningSubagentCount: extras.runningSubagentCount ?? 0,
  };
}
