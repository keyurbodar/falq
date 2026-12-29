/**
 * What this client knows of one Falq server: the bootstrap snapshot kept current by `app:events`.
 * It outlives connections, so a reconnect resumes from its cursors instead of loading again.
 */
import { ProjectId, ThreadId } from "@falq/contracts/baseSchemas";
import type { ChatAttachment } from "@falq/contracts/chatAttachment";
import type { EditorId } from "@falq/contracts/editor";
import type { ThreadGuestShare } from "@falq/contracts/guestShare";
import type { ExecutionEnvironmentDescriptor } from "@falq/contracts/environment";
import type { ModelSelection } from "@falq/contracts/modelSelection";
import type { OrchestrationProjectShell } from "@falq/contracts/orchestrationProject";
import type {
  OrchestrationV2LimitRecovery,
  OrchestrationV2ShellStreamItem,
  OrchestrationV2ThreadShell,
} from "@falq/contracts/orchestrationV2";
import type { ProviderRequestKind } from "@falq/contracts/providerPolicy";
import type {
  ServerProviderUsageLimits,
  UsageLimitSourceSnapshot,
} from "@falq/contracts/providerUsageLimits";
import type {
  ServerConfig,
  ServerConfigStreamEvent,
  ServerProviderWorkspaceSnapshot,
} from "@falq/contracts/server";
import type {
  ThreadLinkedPullRequest,
  ThreadPullRequestLink,
} from "@falq/contracts/threadPullRequest";

import type { FalqRequestCoalescer } from "./client.ts";
import type { FalqClone } from "./clones.ts";
import { FALQ_EDITOR_IDS } from "./editors.ts";
import {
  FALQ_LOCAL_MACHINE,
  type FalqMachineEnvironment,
  falqMachineEnvironments,
} from "./machines.ts";
import {
  falqAppThread,
  falqEnvironmentId,
  falqFolderProject,
  falqGoalFromJson,
  falqModelFields,
  falqModelSelection,
  falqPlatformOs,
  type FalqThreadActivity,
  falqProjectShell,
  falqServerConfig,
  falqSkillsFromCommands,
  falqSlashCommands,
  falqThreadPrLink,
  falqThreadShell,
  type FalqThreadExtras,
  findFalqProject,
  isOpenRun,
  isUsageLimitErrorCode,
  normalizeIsoDateTime,
} from "./mapping.ts";
import {
  decodeFalqProjectUiMetaJson,
  decodeFalqSettingsJson,
  type FalqProjectFields,
  type FalqProjectFieldsById,
  type FalqSettings,
} from "./settings.ts";
import type { FalqCursor, FalqCursors } from "./socket.ts";
import { falqTerminalKey } from "./terminals.ts";
import {
  type FalqBtwEvent,
  type FalqBtwTurnState,
  falqLimitRecoveryFromWire,
  type FalqRunningTerminal,
  type FalqSubagentState,
  FalqThreadModel,
  type FalqWorktreeSetupState,
  parseUsageLimitFromText,
  pendingBackgroundTasksOf,
  resolveApprovalKind,
} from "./thread.ts";
import {
  FALQ_APP_CHANNEL,
  type FalqBootstrap,
  type FalqEvent,
  type FalqExtensionBuildErrorEvent,
  type FalqExtensionEvent,
  type FalqLiveSpliceEvent,
  type FalqGitPr,
  type FalqGoal,
  type FalqHarnessCatalog,
  type FalqHarnessCommand,
  type FalqHotSnapshotV1,
  type FalqLineage,
  type FalqLocalServer,
  type FalqMachine,
  type FalqPendingCard,
  type FalqProject,
  type FalqProjectIdentity,
  type FalqRoutineAlertEvent,
  type FalqSubagent,
  type FalqTerminal,
  type FalqThread,
  type FalqThreadPrLink,
  type FalqThreadSnapshot,
  falqThreadChannel,
  type FalqTurn,
  type FalqWorkflowRunsChangedEvent,
  parseFalqBootstrap,
  parseFalqThreadSnapshot,
  readJsonRecord,
  threadIdOfTurn,
  tryDecode,
} from "./wire.ts";

function cardRequestKind(card: FalqPendingCard): ProviderRequestKind | "user_input" {
  if (card.kind !== "approval") return "user_input";
  const payload = readJsonRecord(card.payload_json);
  const tool = typeof payload.tool === "string" ? payload.tool : "";
  const requestKind = typeof payload.request_kind === "string" ? payload.request_kind : undefined;
  return resolveApprovalKind(tool, requestKind);
}

export interface FalqStoreHooks {
  /** A turn this client was not told about is running on an open thread. */
  readonly onUnknownTurn: (threadId: string) => void;
  /** An open thread's turn ended, so its changed files can be read. */
  readonly onTurnSettled: (threadId: string, turnId: string) => void;
  /** An open thread got a message no event tells of, so its history is to be read again. */
  readonly onReload: (threadId: string) => void;
  /** The thread's history is let go of, so its channel need not be followed. */
  readonly onModelDropped: (threadId: string) => void;
}

export const NO_HOOKS: FalqStoreHooks = {
  onUnknownTurn: () => {},
  onTurnSettled: () => {},
  onReload: () => {},
  onModelDropped: () => {},
};

type Listener<Item> = (item: Item) => void;

/** Idle thread histories kept so that going back to a thread is immediate. */
const KEPT_THREADS = 32;
const MAX_SETUP_OUTPUT_CHARS = 20_000;
/** Maximum entries kept in long-lived attachment and delivery caches. */
export const MAX_CACHE_ENTRIES = 2_000;

/** Bounded LRU map that evicts the least recently accessed entry when full. */
export class LruMap<K, V> extends Map<K, V> {
  readonly #maxSize: number;

  constructor(maxSize: number = MAX_CACHE_ENTRIES) {
    super();
    this.#maxSize = Math.max(1, maxSize);
  }

  override get(key: K): V | undefined {
    if (!super.has(key)) return undefined;
    const value = super.get(key) as V;
    super.delete(key);
    super.set(key, value);
    return value;
  }

  override set(key: K, value: V): this {
    if (super.has(key)) super.delete(key);
    super.set(key, value);
    while (this.size > this.#maxSize) {
      const oldest = this.keys().next();
      if (oldest.done) break;
      super.delete(oldest.value);
    }
    return this;
  }
}

/** Bounded set that evicts the oldest entry when full. */
export class BoundedSet<T> extends Set<T> {
  readonly #maxSize: number;

  constructor(maxSize: number = MAX_CACHE_ENTRIES) {
    super();
    this.#maxSize = Math.max(1, maxSize);
  }

  override add(value: T): this {
    if (super.has(value)) super.delete(value);
    super.add(value);
    while (this.size > this.#maxSize) {
      const oldest = this.values().next();
      if (oldest.done) break;
      super.delete(oldest.value);
    }
    return this;
  }
}

const NO_PR_LINKS: ReadonlyArray<ThreadPullRequestLink> = [];

const folderKey = (path: string) => path.replace(/[\\/]+$/, "") || path;

export interface FalqBtwNotification {
  readonly threadId: string;
  readonly event: FalqBtwEvent;
  readonly state: FalqBtwTurnState;
}

const TASK_STATUS: Readonly<Record<string, FalqSubagentState["status"]>> = {
  running: "running",
  completed: "completed",
  cancelled: "cancelled",
};

const PERSISTED_RUN_STATUS: Readonly<Record<string, FalqThreadActivity["status"]>> = {
  completed: "completed",
  done: "completed",
  failed: "failed",
  error: "failed",
  interrupted: "interrupted",
  cancelled: "interrupted",
  running: "running",
  queued: "queued",
  waiting: "waiting",
};

export interface FalqLocalServerSnapshot {
  readonly servers: ReadonlyArray<FalqLocalServer>;
  readonly scannedAtMs: number;
}

export class FalqStore {
  readonly cursors: FalqCursors = new Map();
  readonly #prChecks = new Map<string, { readonly checks: unknown; readonly updatedAtMs: number }>();
  descriptor: ExecutionEnvironmentDescriptor;
  hooks: FalqStoreHooks = NO_HOOKS;
  /** The epoch of the bootstrap this holds; empty until there is one to trust. */
  epoch = "";
  /** Files by blob id, which Falq's rows only name. */
  readonly attachments: Map<string, ChatAttachment> = new LruMap<string, ChatAttachment>(
    MAX_CACHE_ENTRIES,
  );

  readonly #now: () => number;
  readonly #projects = new Map<string, FalqProject>();
  readonly #projectIdentities = new Map<string, FalqProjectIdentity>();
  readonly #threads = new Map<string, FalqThread>();
  readonly #activity = new Map<string, FalqThreadActivity>();
  readonly #visitedAt = new Map<string, number>();
  readonly #explicitUnread = new Set<string>();
  readonly #models = new Map<string, FalqThreadModel>();
  readonly #lineage = new Map<string, FalqLineage>();
  readonly #subagents = new Map<string, FalqSubagentState>();
  readonly #worktreeSetups = new Map<string, FalqWorktreeSetupState>();
  readonly #waitingThreads = new Set<string>();
  readonly #threadPrLinks = new Map<string, ReadonlyArray<ThreadPullRequestLink>>();
  /** The branch each folder last had checked out; null for none. */
  readonly #branches = new Map<string, string | null>();
  /** The branch PR each folder last reported; null for none. */
  readonly #branchPrs = new Map<string, ThreadLinkedPullRequest | null>();
  /** Wire-format branch PRs retained for hot-snapshot export. */
  readonly #wireBranchPrs = new Map<string, FalqGitPr>();
  /** Cached raw `t3.json` contents by project id from bootstrap; invalidated on mutation/watch. */
  readonly #projectT3Json = new Map<string, string>();
  /** Projects whose `t3.json` presence/absence is currently known from bootstrap. */
  readonly #knownT3JsonProjects = new Set<string>();
  #bootstrapExtensions: unknown = null;
  readonly #bootstrapExtensionsListeners = new Set<Listener<unknown>>();
  readonly #extensionEventListeners = new Set<Listener<FalqExtensionEvent>>();
  readonly #liveSpliceListeners = new Set<Listener<FalqLiveSpliceEvent>>();
  #coalescer: FalqRequestCoalescer | null = null;
  /** The agent settings chosen for a thread, which Falq takes with a message and does not keep. */
  readonly #selections = new Map<string, ModelSelection>();
  readonly #clones = new Map<string, FalqClone>();
  readonly #cloneListeners = new Set<Listener<ReadonlyArray<FalqClone>>>();
  readonly #guestShares = new Map<string, ThreadGuestShare | null>();
  readonly #limitRecoveries = new Map<string, OrchestrationV2LimitRecovery | null>();
  #bootstrapTerminals: ReadonlyArray<FalqTerminal> = [];
  readonly #runningTerminals = new Map<
    string,
    { readonly threadId: string; readonly terminalId: string; readonly label: string }
  >();
  #localServers: FalqLocalServerSnapshot = { servers: [], scannedAtMs: 0 };
  readonly #localServerListeners = new Set<Listener<FalqLocalServerSnapshot>>();
  #socketConnected = false;
  readonly #socketConnectedListeners = new Set<Listener<boolean>>();
  #systemPressure: Record<string, unknown> | null = null;
  readonly #systemPressureListeners = new Set<Listener<Record<string, unknown>>>();
  readonly #routineAlerts: Array<FalqRoutineAlertEvent> = [];
  readonly #routineAlertListeners = new Set<Listener<FalqRoutineAlertEvent>>();
  readonly #workflowRunsChangedListeners = new Set<Listener<FalqWorkflowRunsChangedEvent>>();
  readonly #extensionBuildErrors: Array<FalqExtensionBuildErrorEvent> = [];
  readonly #extensionBuildErrorListeners = new Set<Listener<FalqExtensionBuildErrorEvent>>();
  readonly #threadLinkedIssues = new Map<string, Set<number>>();
  #settings: FalqSettings = {};
  #projectFields: FalqProjectFieldsById = {};
  readonly #eventListeners = new Set<Listener<FalqEvent>>();
  readonly #shellListeners = new Set<Listener<OrchestrationV2ShellStreamItem>>();
  readonly #configListeners = new Set<Listener<ServerConfigStreamEvent>>();
  readonly #machineListeners = new Set<Listener<ReadonlyArray<FalqMachine>>>();
  readonly #worktreeSetupListeners = new Set<Listener<FalqWorktreeSetupState>>();
  readonly #btwListeners = new Set<Listener<FalqBtwNotification>>();
  #catalog: Pick<
    FalqBootstrap,
    | "models"
    | "harnesses"
    | "commands"
    | "harness_commands"
    | "machines"
    | "server_time_ms"
    | "scratch_workspace_root"
    | "projects_dir"
  > = {
    machines: [],
    models: [],
    harnesses: [],
    commands: [],
    server_time_ms: 0,
    scratch_workspace_root: "",
    projects_dir: "",
  };
  readonly #workspaceSnapshots = new Map<string, Map<string, ServerProviderWorkspaceSnapshot>>();
  #sequence = 0;
  /** App events that arrive while a bootstrap is being read; null when none is. */
  #held: Array<{ readonly event: FalqEvent; readonly cursor: FalqCursor }> | null = null;

  constructor(descriptor: ExecutionEnvironmentDescriptor, now: () => number = Date.now) {
    this.descriptor = descriptor;
    this.#now = now;
  }

  readonly nextSequence = (): number => ++this.#sequence;
  get sequence(): number {
    return this.#sequence;
  }
  now(): number {
    return this.#now();
  }

  // ---- bootstrap and app events ----

  /** Holds app events until `applyBootstrap`, which knows which of them it already covers. */
  holdEvents(): void {
    this.#held ??= [];
  }

  /** Lets held events through when the bootstrap they waited for did not arrive. */
  releaseEvents(): void {
    const held = this.#held ?? [];
    this.#held = null;
    for (const { event } of held) this.#apply(event);
  }

  setCoalescer(coalescer: FalqRequestCoalescer | null): void {
    this.#coalescer = coalescer;
  }

  /**
   * Synchronously hydrates the store from a cached hot-snapshot bootstrap before live network
   * arrives, preserving `epoch === ""` so the live `/api/v1/bootstrap` still runs and reconciles.
   */
  hydrateFromBootstrap(bootstrap: FalqBootstrap): void {
    this.#hydrate(bootstrap);
  }

  #hydrate(bootstrap: FalqBootstrap): void {
    const wasEmpty = this.epoch === "";
    const previousCursor = this.cursors.get(FALQ_APP_CHANNEL);
    this.applyBootstrap(bootstrap, bootstrap.pending_turns, bootstrap.pending_requests);
    if (wasEmpty) {
      this.epoch = "";
    }
    if (previousCursor === undefined) {
      this.cursors.delete(FALQ_APP_CHANNEL);
    } else {
      this.cursors.set(FALQ_APP_CHANNEL, previousCursor);
    }
  }

  #lastActiveThread: { readonly threadId: string; readonly snapshot: FalqThreadSnapshot } | null =
    null;
  #wirePendingTurns: ReadonlyArray<FalqTurn> = [];
  #wirePendingRequests: ReadonlyArray<FalqPendingCard> = [];
  #wireThreadPrLinks: ReadonlyArray<FalqThreadPrLink> = [];

  setActiveThreadSnapshot(threadId: string, snapshot: FalqThreadSnapshot): void {
    this.#lastActiveThread = { threadId, snapshot };
  }

  /** Synchronously hydrates projects, threads, branches, PR badges, active thread, and catalog state from a local hot snapshot. */
  hydrateFromHotSnapshot(snapshot: {
    readonly epoch: string;
    readonly sequence: number;
    readonly projects: ReadonlyArray<unknown>;
    readonly threads: ReadonlyArray<unknown>;
    readonly threadBranches: Readonly<Record<string, string>>;
    readonly branchPrs: Readonly<Record<string, unknown>>;
    readonly activeThread?: { readonly threadId: string; readonly snapshot: unknown } | null;
    readonly extensions?: unknown;
    readonly models?: ReadonlyArray<unknown>;
    readonly harnesses?: ReadonlyArray<unknown>;
    readonly pending_turns?: ReadonlyArray<unknown>;
    readonly pending_requests?: ReadonlyArray<unknown>;
    readonly thread_pull_requests?: ReadonlyArray<unknown>;
    readonly waiting_thread_ids?: ReadonlyArray<unknown>;
    readonly project_t3_json?: Readonly<Record<string, unknown>>;
  }): void {
    if (this.epoch !== "") return;
    const decoded = tryDecode(parseFalqBootstrap, {
      epoch: snapshot.epoch,
      sequence: snapshot.sequence,
      projects: snapshot.projects,
      threads: snapshot.threads,
      thread_branches: snapshot.threadBranches,
      branch_prs: snapshot.branchPrs,
      ...(snapshot.extensions != null ? { extensions: snapshot.extensions } : {}),
      ...(snapshot.models != null ? { models: snapshot.models } : {}),
      ...(snapshot.harnesses != null ? { harnesses: snapshot.harnesses } : {}),
      ...(snapshot.pending_turns != null ? { pending_turns: snapshot.pending_turns } : {}),
      ...(snapshot.pending_requests != null ? { pending_requests: snapshot.pending_requests } : {}),
      ...(snapshot.thread_pull_requests != null
        ? { thread_pull_requests: snapshot.thread_pull_requests }
        : {}),
      ...(snapshot.waiting_thread_ids != null
        ? { waiting_thread_ids: snapshot.waiting_thread_ids }
        : {}),
      ...(snapshot.project_t3_json != null ? { project_t3_json: snapshot.project_t3_json } : {}),
    });
    if (decoded !== null) {
      this.hydrateFromBootstrap(decoded);
    }
    if (snapshot.activeThread != null) {
      const decodedThread = tryDecode(parseFalqThreadSnapshot, snapshot.activeThread.snapshot);
      if (decodedThread !== null) {
        const threadId = snapshot.activeThread.threadId;
        if (decodedThread.thread != null && !this.#threads.has(threadId)) {
          this.#threads.set(threadId, decodedThread.thread);
        }
        const model = this.openModel(threadId);
        if (model !== undefined) {
          model.load({
            items: decodedThread.items,
            pending: decodedThread.pending_turns,
            cards: decodedThread.pending_requests,
            queue: decodedThread.queue,
            todos: decodedThread.todos,
            held: [],
            since: [],
          });
          if (decodedThread.context_tokens > 0) model.setContextUsage(decodedThread.context_tokens);
          if (decodedThread.deferred_turns !== undefined && decodedThread.deferred_turns.length > 0) {
            model.setDeferredTurns(decodedThread.deferred_turns);
          }
          model.setHistoryPagination(
            decodedThread.has_more,
            decodedThread.has_more ? String(decodedThread.oldest_seq) : null,
          );
          model.staleFromCache = true;
        }
        this.#lastActiveThread = { threadId, snapshot: decodedThread };
      }
    }
  }

  /** Exports a bounded, serializable hot snapshot for `localStorage["falq:hot-snapshot:v2"]`. */
  exportHotSnapshot(
    options: {
      readonly maxThreads?: number;
      readonly activeThread?: FalqHotSnapshotV1["activeThread"];
    } = {},
  ): FalqHotSnapshotV1 {
    const maxThreads = Math.max(1, options.maxThreads ?? 40);
    const threads = this.threads()
      .toSorted((left, right) => right.updated_at - left.updated_at)
      .slice(0, maxThreads);
    const threadBranches: Record<string, string> = {};
    for (const [cwd, branch] of this.#branches) {
      if (branch !== null && branch !== "") threadBranches[cwd] = branch;
    }
    const branchPrs: Record<string, FalqGitPr> = {};
    for (const [cwd, pr] of this.#wireBranchPrs) {
      branchPrs[cwd] = pr;
    }
    const projectT3Json: Record<string, string> = {};
    for (const [projectId, content] of this.#projectT3Json) {
      projectT3Json[projectId] = content;
    }
    return {
      v: 1,
      savedAtMs: this.#now(),
      httpBaseUrl: this.httpBaseUrl ?? "",
      environmentId: this.descriptor.environmentId,
      epoch: this.epoch,
      sequence: this.cursors.get(FALQ_APP_CHANNEL)?.offset ?? 0,
      projects: this.projects(),
      threads,
      threadBranches,
      branchPrs,
      activeThread: options.activeThread ?? this.#lastActiveThread,
      extensions: this.#bootstrapExtensions,
      models: this.#catalog.models,
      harnesses: this.#catalog.harnesses,
      pending_turns: this.#wirePendingTurns,
      pending_requests: this.#wirePendingRequests,
      thread_pull_requests: this.#wireThreadPrLinks,
      waiting_thread_ids: [...this.#waitingThreads],
      project_t3_json: projectT3Json,
    };
  }

  applyBootstrap(
    bootstrap: FalqBootstrap,
    pending: ReadonlyArray<FalqTurn> = [],
    pendingRequests: ReadonlyArray<FalqPendingCard> = [],
  ): void {
    this.#applyBootstrap(bootstrap, pending, pendingRequests);
  }

  #applyBootstrap(
    bootstrap: FalqBootstrap,
    pending: ReadonlyArray<FalqTurn>,
    pendingRequests: ReadonlyArray<FalqPendingCard>,
  ): void {
    const epochChanged = this.epoch !== "" && this.epoch !== bootstrap.epoch;
    this.epoch = bootstrap.epoch;
    if (epochChanged) {
      this.#sequence = bootstrap.sequence;
    } else {
      this.#sequence = Math.max(this.#sequence, bootstrap.sequence);
    }
    if (
      bootstrap.hostname !== "" ||
      bootstrap.version !== "" ||
      bootstrap.os !== "" ||
      bootstrap.environment_id !== "" ||
      typeof bootstrap.tailscale_peer === "boolean"
    ) {
      const nextPlatform =
        bootstrap.os.trim() !== ""
          ? { ...this.descriptor.platform, os: falqPlatformOs(bootstrap.os) }
          : this.descriptor.platform;
      const nextEnvId =
        bootstrap.environment_id.trim() !== "" && this.httpBaseUrl !== null
          ? falqEnvironmentId(this.httpBaseUrl, bootstrap.environment_id)
          : this.descriptor.environmentId;
      const currentFileAttachments = this.descriptor.capabilities.fileAttachments;
      const nextCapabilities =
        typeof bootstrap.tailscale_peer === "boolean" && currentFileAttachments !== undefined
          ? {
              ...this.descriptor.capabilities,
              fileAttachments: {
                maxUploadBytes: currentFileAttachments.maxUploadBytes,
                ...(bootstrap.tailscale_peer ? { tailscalePeer: true as const } : {}),
              },
            }
          : this.descriptor.capabilities;
      this.descriptor = {
        ...this.descriptor,
        environmentId: nextEnvId,
        platform: nextPlatform,
        capabilities: nextCapabilities,
        ...(bootstrap.hostname.trim() !== "" ? { label: bootstrap.hostname.trim() } : {}),
        ...(bootstrap.version.trim() !== "" ? { serverVersion: bootstrap.version.trim() } : {}),
      };
    }
    const serverSettings = decodeFalqSettingsJson(bootstrap.settings_json);
    if (serverSettings !== null) {
      this.#settings = serverSettings;
    }
    this.#projects.clear();
    for (const project of bootstrap.projects) {
      this.#projects.set(project.id, project);
    }
    this.#projectIdentities.clear();
    let nextProjectFields: Record<string, FalqProjectFields> | null = null;
    for (const project of bootstrap.projects) {
      if (project.repository_identity != null) {
        this.#projectIdentities.set(project.id, project.repository_identity);
      }
      const serverUiMeta = decodeFalqProjectUiMetaJson(project.ui_meta_json);
      if (serverUiMeta !== null) {
        nextProjectFields ??= { ...this.#projectFields };
        nextProjectFields[project.id] = serverUiMeta;
      }
    }
    if (nextProjectFields !== null) {
      this.#projectFields = nextProjectFields;
    }
    for (const [projectId, identity] of Object.entries(bootstrap.project_identities)) {
      this.#projectIdentities.set(projectId, identity);
    }
    const rows = new Map<string, FalqThread>();
    for (const { lineage, ...thread } of [...bootstrap.threads, ...bootstrap.child_threads]) {
      rows.set(thread.id, thread);
      if (lineage != null) this.#lineage.set(thread.id, lineage);
      const lastVisitedAtMs = thread.last_visited_at_ms ?? 0;
      if (lastVisitedAtMs > 0) {
        this.#visitedAt.set(
          thread.id,
          Math.max(this.#visitedAt.get(thread.id) ?? 0, lastVisitedAtMs),
        );
      }
      if (thread.limit_recovery !== undefined) {
        this.#limitRecoveries.set(thread.id, falqLimitRecoveryFromWire(thread.limit_recovery));
      }
      const lastRunId = thread.last_run_id ?? "";
      const lastRunStatus = thread.last_run_status ?? "";
      const lastRunRequestedAtMs = thread.last_run_requested_at_ms ?? 0;
      const lastRunCompletedAtMs = thread.last_run_completed_at_ms ?? 0;
      const lastRunError = thread.last_run_error ?? "";
      if (lastRunId !== "") {
        const mappedStatus =
          PERSISTED_RUN_STATUS[lastRunStatus] ??
          (lastRunCompletedAtMs > 0 ? "completed" : undefined);
        if (mappedStatus !== undefined) {
          const requestedAtMs =
            lastRunRequestedAtMs > 0
              ? lastRunRequestedAtMs
              : lastRunCompletedAtMs > 0
                ? lastRunCompletedAtMs
                : thread.updated_at;
          const completedAtMs =
            lastRunCompletedAtMs > 0
              ? lastRunCompletedAtMs
              : isOpenRun(mappedStatus)
                ? null
                : requestedAtMs;
          const parsedLimit =
            mappedStatus === "failed" && lastRunError !== ""
              ? parseUsageLimitFromText(lastRunError, completedAtMs ?? thread.updated_at)
              : { isUsageLimit: false, errorCode: null, resetAt: null };
          this.#activity.set(thread.id, {
            turnId: lastRunId,
            status: mappedStatus,
            requestedAtMs,
            completedAtMs,
            error: mappedStatus === "failed" && lastRunError !== "" ? lastRunError : null,
            ...(mappedStatus === "failed"
              ? {
                  errorClass: parsedLimit.isUsageLimit
                    ? ("usage_limit" as const)
                    : ("provider_error" as const),
                  errorCode: parsedLimit.errorCode,
                  resetAt: parsedLimit.resetAt,
                }
              : {}),
            request: null,
          });
        }
      }
    }
    this.#threads.clear();
    for (const [id, thread] of rows) {
      this.#threads.set(id, thread);
    }
    if (bootstrap.subagents.length > 0) {
      this.setSubagents(bootstrap.subagents);
    }
    // Refresh any already-known subagents with child thread metadata (harness/model/title).
    for (const [id, task] of this.#subagents) {
      const row = this.#threads.get(id);
      if (row === undefined) continue;
      const harness = row.harness || task.harness;
      const model = row.model || task.model;
      const title = row.title || task.title;
      if (harness !== task.harness || model !== task.model || title !== task.title) {
        this.#setTask({ ...task, harness, model, title });
      }
    }
    for (const [cwd, branch] of Object.entries(bootstrap.thread_branches)) {
      if (cwd !== "" && branch !== "" && branch !== "HEAD") {
        this.#branches.set(folderKey(cwd), branch);
      }
    }
    for (const [cwd, pr] of Object.entries(bootstrap.branch_prs)) {
      if (cwd !== "") {
        this.#wireBranchPrs.set(folderKey(cwd), pr);
        this.#setBranchPrFromWire(cwd, pr, false);
      }
    }
    this.#projectT3Json.clear();
    this.#knownT3JsonProjects.clear();
    for (const project of bootstrap.projects) {
      this.#knownT3JsonProjects.add(project.id);
    }
    for (const [projectId, content] of Object.entries(bootstrap.project_t3_json)) {
      if (projectId !== "") {
        this.#knownT3JsonProjects.add(projectId);
        this.#projectT3Json.set(projectId, content);
      }
    }
    if (bootstrap.extensions !== undefined && bootstrap.extensions !== null) {
      this.#bootstrapExtensions = bootstrap.extensions;
    }
    this.#waitingThreads.clear();
    for (const threadId of bootstrap.waiting_thread_ids) {
      if (threadId !== "") this.#waitingThreads.add(threadId);
    }
    const groupedPrLinks = new Map<string, Array<ThreadPullRequestLink>>();
    for (const rawLink of bootstrap.thread_pull_requests) {
      const mapped = falqThreadPrLink(rawLink);
      if (mapped === null || rawLink.thread_id === "") continue;
      const list = groupedPrLinks.get(rawLink.thread_id) ?? [];
      list.push(mapped);
      groupedPrLinks.set(rawLink.thread_id, list);
    }
    this.#wireThreadPrLinks = bootstrap.thread_pull_requests;
    this.#threadPrLinks.clear();
    for (const [threadId, links] of groupedPrLinks) {
      this.#threadPrLinks.set(threadId, links);
    }
    this.#bootstrapTerminals = bootstrap.terminals;
    this.#runningTerminals.clear();
    for (const term of bootstrap.terminals) {
      if (!term.has_running_subprocess || term.status === "exited" || term.status === "closed") {
        continue;
      }
      const key = falqTerminalKey(term.id);
      if (key === null) continue;
      this.#runningTerminals.set(term.id, {
        threadId: key.threadId,
        terminalId: key.terminalId,
        label: term.label.trim(),
      });
    }
    this.#localServers = {
      servers: bootstrap.local_servers,
      scannedAtMs: bootstrap.server_time_ms || this.#now(),
    };
    this.#catalog = bootstrap;
    // Combine bootstrap pending turns with any explicit pending turns passed by callers.
    const allPending = new Map<string, FalqTurn>();
    for (const turn of [...bootstrap.pending_turns, ...pending]) {
      allPending.set(turn.id, turn);
    }
    const pendingList = [...allPending.values()];
    this.#wirePendingTurns = pendingList;
    const running = new Set(pendingList.map((turn) => turn.thread_id));
    for (const [threadId, activity] of this.#activity) {
      if (isOpenRun(activity.status) && !running.has(threadId)) this.#activity.delete(threadId);
    }
    // Combine bootstrap pending requests with any explicit pending requests passed by callers.
    const allRequests = new Map<string, FalqPendingCard>();
    for (const card of [...bootstrap.pending_requests, ...pendingRequests]) {
      allRequests.set(card.call_id, card);
    }
    this.#wirePendingRequests = [...allRequests.values()];
    const requestByThread = new Map<string, FalqPendingCard>();
    for (const card of allRequests.values()) {
      const threadId =
        card.thread_id ||
        pendingList.find((turn) => turn.id === card.turn_id)?.thread_id ||
        threadIdOfTurn(card.turn_id, (id) => this.#threads.has(id)) ||
        "";
      if (threadId === "") continue;
      const existing = requestByThread.get(threadId);
      if (existing?.kind === "approval" && card.kind !== "approval") continue;
      requestByThread.set(threadId, card);
    }
    // A thread runs its oldest pending turn, so that one is written last.
    for (const turn of pendingList.toReversed()) {
      const card = requestByThread.get(turn.thread_id);
      const request =
        card === undefined
          ? null
          : {
              callId: card.call_id,
              kind: cardRequestKind(card),
              atMs: card.created_at || this.#now(),
            };
      this.#activity.set(turn.thread_id, {
        turnId: turn.id,
        status:
          request !== null
            ? "waiting"
            : turn.phase === "queued"
              ? "queued"
              : turn.pending_call_id === ""
                ? "running"
                : "waiting",
        requestedAtMs: turn.created_at,
        completedAtMs: null,
        error: null,
        request,
      });
    }
    // Also surface any pending request whose turn wasn't in `pendingList`.
    for (const [threadId, card] of requestByThread) {
      if (running.has(threadId)) continue;
      this.#activity.set(threadId, {
        turnId: card.turn_id,
        status: "waiting",
        requestedAtMs: card.created_at || this.#now(),
        completedAtMs: null,
        error: null,
        request: {
          callId: card.call_id,
          kind: cardRequestKind(card),
          atMs: card.created_at || this.#now(),
        },
      });
    }
    // Later events than the snapshot are still news; earlier ones it already contains.
    const held = this.#held ?? [];
    this.#held = null;
    const cursor = this.cursors.get(FALQ_APP_CHANNEL);
    if (cursor?.epoch !== bootstrap.epoch || cursor.offset < bootstrap.sequence) {
      this.cursors.set(FALQ_APP_CHANNEL, { epoch: bootstrap.epoch, offset: bootstrap.sequence });
    }
    for (const { event, cursor: at } of held) {
      if (at.epoch === bootstrap.epoch && at.offset > bootstrap.sequence) this.#apply(event);
    }
    for (const [id, model] of [...this.#models]) {
      const modelActivity = model.loaded ? model.activity() : undefined;
      const staleOpen =
        modelActivity !== undefined && isOpenRun(modelActivity.status) && !running.has(id);
      if (!epochChanged && !staleOpen) continue;
      if (!model.observed) {
        this.dropModel(id);
      } else {
        if (staleOpen) {
          const reconciled = this.#activity.get(id);
          model.apply({
            event: "turn_settled",
            data: {
              thread_id: id,
              turn_id: modelActivity.turnId,
              phase:
                reconciled?.status === "failed"
                  ? "failed"
                  : reconciled?.status === "interrupted"
                    ? "cancelled"
                    : "done",
              text: "",
              error: reconciled?.error ?? "",
              completed_at: reconciled?.completedAtMs ?? this.#now(),
              has_proposed_plan: false,
            },
          });
        }
        this.reloadThread(id);
      }
    }
    for (const id of this.#models.keys()) this.#syncModel(id);
    this.#emitShell({ kind: "snapshot", snapshot: this.shellSnapshot() });
    this.#emitConfig();
    this.#emitMachines();
    this.#emitLocalServers();
    if (this.#bootstrapExtensions !== null) {
      for (const listener of this.#bootstrapExtensionsListeners) {
        listener(this.#bootstrapExtensions);
      }
    }
  }

  setPrChecks(host: string, repository: string, number: number, checks: unknown): void {
    const key = `${(host.trim() || "github.com").toLowerCase()}:${repository.trim().toLowerCase()}:${number}`;
    this.#prChecks.set(key, { checks, updatedAtMs: this.#now() });
  }

  prChecks(host: string | undefined, repository: string, number: number): unknown | undefined {
    const key = `${(host?.trim() || "github.com").toLowerCase()}:${repository.trim().toLowerCase()}:${number}`;
    return this.#prChecks.get(key)?.checks;
  }

  applyEvent(event: FalqEvent, cursor: FalqCursor): void {
    if (this.#held === null) this.#apply(event);
    else this.#held.push({ event, cursor });
  }

  #apply(event: FalqEvent): void {
    this.#absorb(event);
    for (const listener of this.#eventListeners) listener(event);
  }

  /** Reports every app event once what this holds is up to date with it. */
  listenEvents(listener: Listener<FalqEvent>): () => void {
    this.#eventListeners.add(listener);
    return () => void this.#eventListeners.delete(listener);
  }

  #absorb(event: FalqEvent): void {
    switch (event.event) {
      case "thread_updated":
        this.#coalescer?.invalidate("/api/v1/threads/");
        if (event.data.lineage != null) this.setLineage([event.data.lineage]);
        if (event.data.pull_requests !== undefined) {
          this.setThreadPullRequests(event.data.thread.id, event.data.pull_requests);
        }
        return this.setThread(event.data.thread);
      case "thread_removed":
        this.#coalescer?.invalidate("/api/v1/threads/");
        return this.removeThread(event.data.thread_id);
      case "goal_updated": {
        const { thread_id: threadId, goal } = event.data;
        if (threadId !== "") this.setThreadGoal(threadId, goal);
        return;
      }
      case "thread_limit_recovery_updated": {
        const { thread_id: threadId, limit_recovery } = event.data;
        if (threadId !== "") {
          this.setLimitRecovery(threadId, falqLimitRecoveryFromWire(limit_recovery));
        }
        return;
      }
      case "terminal_updated": {
        const { terminal_id: wireId, kind, has_running_subprocess: running, label } = event.data;
        const key = falqTerminalKey(wireId);
        if (key === null) return;
        const prev = this.#runningTerminals.get(wireId);
        const active = running && kind !== "closed" && kind !== "exited";
        if (active) {
          const next = { threadId: key.threadId, terminalId: key.terminalId, label: label.trim() };
          if (
            prev !== undefined &&
            prev.threadId === next.threadId &&
            prev.terminalId === next.terminalId &&
            prev.label === next.label
          ) {
            return;
          }
          this.#runningTerminals.set(wireId, next);
        } else {
          if (prev === undefined) return;
          this.#runningTerminals.delete(wireId);
        }
        this.#models
          .get(key.threadId)
          ?.setRunningTerminals(this.#runningTerminalsOf(key.threadId));
        this.#emitThread(key.threadId);
        return;
      }
      case "thread_wait_changed": {
        const { thread_id: id, waiting } = event.data;
        const had = this.#waitingThreads.has(id);
        if (waiting === had) return;
        if (waiting) this.#waitingThreads.add(id);
        else this.#waitingThreads.delete(id);
        this.#emitThread(id);
        return;
      }
      case "local_servers_updated":
        this.setLocalServers(event.data.servers, event.data.scanned_at_ms || this.#now());
        return;
      case "preview_event":
        this.#coalescer?.invalidate("/api/v1/preview/");
        return;
      case "peer_links_updated":
        this.#coalescer?.invalidate("/api/v1/peer-links");
        return;
      case "device_state_updated":
        this.#coalescer?.invalidate("/api/v1/devices");
        return;
      case "machine_status_changed": {
        const { machine_id: id, status } = event.data;
        const machines = this.#catalog.machines.map((machine) =>
          machine.id === id ? { ...machine, status } : machine,
        );
        this.#catalog = { ...this.#catalog, machines };
        this.#emitMachines();
        this.#emitConfig();
        return;
      }
      case "vcs_status_changed":
        this.#coalescer?.invalidate("/api/v1/git/");
        // A server that leaves the branch out has not said that there is none.
        if (event.data.branch !== "") this.setBranch(event.data.cwd, event.data.branch);
        if (event.data.pr !== undefined) {
          this.setBranchPrFromWire(event.data.cwd, event.data.pr);
        }
        return;
      case "workspace_changed":
        this.invalidateProjectT3Json(event.data.workspace_id || undefined);
        this.#coalescer?.invalidate("/api/v1/workspace/file");
        this.#coalescer?.invalidate("/api/v1/projects/");
        this.#coalescer?.invalidate("/api/v1/git/status");
        return;
      case "pr_checks_updated":
        this.#coalescer?.invalidate("/api/v1/pull-requests/checks");
        this.#coalescer?.invalidate("/api/v1/pull-requests/view");
        if (event.data.repository !== "" && event.data.number > 0 && event.data.checks !== undefined) {
          const checksPayload = Array.isArray(event.data.checks)
            ? {
                ...(event.data.observedAt !== undefined
                  ? { observedAt: event.data.observedAt }
                  : {}),
                state: event.data.state || event.data.status || "open",
                checks: event.data.checks,
                ...(event.data.workflowApprovalsRequired !== undefined
                  ? { workflowApprovalsRequired: event.data.workflowApprovalsRequired }
                  : {}),
              }
            : event.data.checks;
          this.setPrChecks(
            event.data.host,
            event.data.repository,
            event.data.number,
            checksPayload,
          );
        }
        return;
      case "extensions_reloaded":
      case "marks_updated":
      case "ext_kv_updated":
      case "ext_ui_updated":
      case "theme_updated":
      case "mode_open":
      case "ext_push_notice":
        for (const listener of this.#extensionEventListeners) listener(event);
        return;
      case "guest_message_added":
        this.#coalescer?.invalidate("/api/v1/threads/");
        return;
      case "extensions_build_error":
        this.recordExtensionBuildError(event.data);
        for (const listener of this.#extensionEventListeners) listener(event);
        return;
      case "system_pressure_updated":
        this.setSystemPressure(event.data);
        return;
      case "routine_alert":
        this.pushRoutineAlert(event.data);
        return;
      case "workflow_runs_changed":
        this.#coalescer?.invalidate("/api/v1/workflows");
        this.emitWorkflowRunsChanged(event.data);
        return;
      case "mcp_tools_changed":
      case "mcp_reloaded":
        this.#coalescer?.invalidate("/api/v1/mcp/");
        this.#emitConfig();
        return;
      case "mcp_progress":
      case "mcp_notification":
        this.#coalescer?.invalidate("/api/v1/mcp/");
        return;
      case "phone_rpc_request":
        this.#coalescer?.invalidate("/api/v1/phone/");
        return;
      case "doc_updated":
        this.#coalescer?.invalidate("/api/v1/docs");
        return;
      case "memory_updated":
        this.#coalescer?.invalidate("/api/v1/memory/");
        return;
      case "live_splice":
        this.#coalescer?.invalidate("/api/v1/live/");
        for (const listener of this.#liveSpliceListeners) listener(event.data);
        return;
      case "config_reloaded": {
        this.#coalescer?.invalidate("/api/v1/bootstrap");
        this.#coalescer?.invalidate("/api/v1/settings");
        if (event.data.settings_json !== "") {
          const next = decodeFalqSettingsJson(event.data.settings_json);
          if (next !== null) {
            this.setSettings(next);
            return;
          }
        }
        this.#emitConfig();
        return;
      }
      case "thread_issue_linked": {
        this.#coalescer?.invalidate("/api/v1/github/issues/");
        this.#coalescer?.invalidate("/api/v1/threads/");
        const { thread_id: threadId, issue_number: issueNumber, action } = event.data;
        if (threadId !== "" && issueNumber > 0) {
          let issues = this.#threadLinkedIssues.get(threadId);
          if (issues === undefined) {
            issues = new Set<number>();
            this.#threadLinkedIssues.set(threadId, issues);
          }
          if (action === "unlinked" || action === "removed") {
            issues.delete(issueNumber);
          } else {
            issues.add(issueNumber);
          }
          this.#emitThread(threadId);
        }
        return;
      }
      case "thread_read": {
        const { thread_id: threadId, updated_at_ms: updatedAtMs } = event.data;
        const existing = this.#threads.get(threadId);
        if (existing !== undefined) {
          const nextVisited = Math.max(existing.last_visited_at_ms ?? 0, updatedAtMs);
          if (existing.unread || nextVisited !== (existing.last_visited_at_ms ?? 0)) {
            this.#threads.set(threadId, {
              ...existing,
              unread: false,
              last_visited_at_ms: nextVisited,
            });
            this.#emitThread(threadId);
          }
        }
        return;
      }
      case "worktree_setup": {
        const { data } = event;
        const { thread_id: threadId, worktree_path: worktreePath, status, chunk } = data;
        const known = this.#worktreeSetups.get(threadId || worktreePath);
        const old = known?.terminalId === data.terminal_id ? known : undefined;
        this.#setWorktreeSetup({
          threadId,
          worktreePath: worktreePath || old?.worktreePath || "",
          status: old?.status === "cancelled" ? old.status : status,
          error: data.error,
          updatedAtMs: this.#now(),
          projectId: data.project_id || old?.projectId || "",
          terminalId: data.terminal_id,
          startedAtMs: old?.startedAtMs ?? this.#now(),
          output: `${old?.output ?? ""}${chunk}`.slice(-MAX_SETUP_OUTPUT_CHARS),
          sequence: (old?.sequence ?? -1) + 1,
        });
        return;
      }
      case "btw_delta":
      case "btw_done": {
        const threadId = event.data.thread_id;
        const model = threadId !== "" ? this.#models.get(threadId) : undefined;
        if (model !== undefined) {
          model.apply(event);
          return;
        }
        const state: FalqBtwTurnState =
          event.event === "btw_delta"
            ? {
                topicId: event.data.topic_id,
                turnId: event.data.turn_id,
                status: "streaming",
                answer: event.data.delta,
                injectText: "",
                error: "",
              }
            : {
                topicId: event.data.topic_id,
                turnId: event.data.turn_id,
                status:
                  event.data.status === "cancelled"
                    ? "cancelled"
                    : event.data.status === "error" || event.data.error !== ""
                      ? "error"
                      : "complete",
                answer: event.data.answer,
                injectText: event.data.inject_text,
                error: event.data.error,
              };
        this.#emitBtw(threadId, event, state);
        return;
      }
      case "subagent_started":
        return this.setSubagents([event.data]);
      case "subagent_progress": {
        const task = this.#subagents.get(event.data.task_id);
        if (task !== undefined) this.#setTask({ ...task, progress: event.data.progress });
        return;
      }
      case "subagent_finished":
        return this.setSubagents([{ ...event.data, error_msg: event.data.error }]);
      case "project_updated":
        return this.setProject(event.data.project);
      case "project_removed":
        return this.removeProject(event.data.project_id);
      case "models_updated":
        return this.setModels(event.data.models);
      case "settings_updated": {
        const next = decodeFalqSettingsJson(event.data.settings_json);
        if (next !== null) this.setSettings(next);
        return;
      }
      case "harness_updated":
        if (event.data.commands !== undefined) {
          this.setHarnessCommands(event.data.harness_id, event.data.commands);
        }
        return;
      case "turn_started": {
        const { thread_id: threadId, turn_id: turnId, prompt, created_at: atMs } = event.data;
        const model = this.#models.get(threadId);
        if (model?.loaded) model.start(turnId, { text: prompt, atMs: atMs || this.#now() });
        this.#setActivity(threadId, { turnId, status: "running", completedAtMs: null });
        return;
      }
      case "turn_settled": {
        this.#coalescer?.invalidate("/api/v1/threads/");
        this.#coalescer?.invalidate("/api/v1/git/status");
        const {
          turn_id: turnId,
          phase,
          error,
          error_code: errorCode,
          reset_at: resetAt,
          completed_at: completedAt,
          has_proposed_plan: hasPlan,
        } = event.data;
        const threadId =
          event.data.thread_id || threadIdOfTurn(turnId, (id) => this.#threads.has(id));
        if (threadId === null) return;
        const existing = this.activity(threadId);
        const stored = this.#activity.get(threadId);
        const completedAtMs =
          (completedAt > 0 ? completedAt : null) ??
          (existing?.turnId === turnId ? existing.completedAtMs : null) ??
          (stored?.turnId === turnId ? stored.completedAtMs : null) ??
          this.#now();
        const visitedAt = this.#visitedAt.get(threadId) ?? 0;
        const shouldMarkUnread = visitedAt < completedAtMs;
        const row = this.#threads.get(threadId);
        if (
          row !== undefined &&
          ((shouldMarkUnread && !row.unread) || (hasPlan && !row.has_proposed_plan))
        ) {
          this.#threads.set(threadId, {
            ...row,
            ...(shouldMarkUnread ? { unread: true } : {}),
            ...(hasPlan ? { has_proposed_plan: true } : {}),
          });
        }
        const model = this.#models.get(threadId);
        if (model?.loaded) {
          const modelActivity = model.activity();
          if (modelActivity !== undefined && isOpenRun(modelActivity.status)) {
            model.apply(event);
          }
        }
        const failed = phase !== "done" && phase !== "cancelled";
        const parsedLimit = failed
          ? parseUsageLimitFromText(error, completedAtMs || this.#now())
          : { isUsageLimit: false, errorCode: null, resetAt: null };
        const rawCode = failed ? (errorCode?.trim() || null) : null;
        const resolvedErrorCode = failed ? (rawCode ?? parsedLimit.errorCode) : null;
        const resolvedErrorClass = failed
          ? isUsageLimitErrorCode(resolvedErrorCode) || parsedLimit.isUsageLimit
            ? ("usage_limit" as const)
            : ("provider_error" as const)
          : null;
        const resolvedResetAt = failed
          ? (normalizeIsoDateTime(resetAt) ?? (parsedLimit.isUsageLimit ? parsedLimit.resetAt : null))
          : null;
        this.#setActivity(threadId, {
          turnId,
          status: phase === "done" ? "completed" : phase === "cancelled" ? "interrupted" : "failed",
          completedAtMs,
          error: failed ? error : null,
          errorClass: resolvedErrorClass,
          errorCode: resolvedErrorCode,
          resetAt: resolvedResetAt,
        });
        return;
      }
      case "proposed_plan": {
        const threadId =
          event.data.thread_id || threadIdOfTurn(event.data.turn_id, (id) => this.#threads.has(id));
        if (threadId === null || threadId === "") return;
        const row = this.#threads.get(threadId);
        if (row !== undefined && !row.has_proposed_plan) {
          this.#threads.set(threadId, { ...row, has_proposed_plan: true });
          this.#emitThread(threadId);
        }
        return;
      }
      case "request_resolved":
      case "card_resolved": {
        const threadId =
          event.data.thread_id || threadIdOfTurn(event.data.turn_id, (id) => this.#threads.has(id));
        if (threadId === null || threadId === "") return;
        const model = this.#models.get(threadId);
        if (model?.loaded && model.pendingRequest(event.data.call_id) !== undefined) {
          model.apply(event);
        }
        this.clearPendingRequest(threadId, event.data.call_id);
        return;
      }
      case "confirm_requested":
      case "approval_pending":
      case "question_requested":
      case "secret_requested":
      case "link_requested":
      case "handoff_requested": {
        const rawThreadId = event.data.thread_id ?? "";
        const rawTurnId = event.data.turn_id ?? "";
        const threadId =
          rawThreadId || (rawTurnId !== "" ? threadIdOfTurn(rawTurnId, (id) => this.#threads.has(id)) : null);
        if (threadId === null || threadId === "") return;
        const kind: ProviderRequestKind | "user_input" =
          event.event === "confirm_requested" || event.event === "approval_pending"
            ? resolveApprovalKind(event.data.tool, event.data.request_kind)
            : "user_input";
        const model = this.#models.get(threadId);
        if (model?.loaded && event.event !== "approval_pending") {
          model.apply(event);
        }
        this.#setActivity(threadId, {
          turnId: rawTurnId || this.#activity.get(threadId)?.turnId || "",
          status: "waiting",
          completedAtMs: null,
          request: {
            callId: event.data.call_id,
            kind,
            atMs: this.#now(),
          },
        });
        return;
      }
      default:
        return;
    }
  }

  // ---- threads ----

  thread(id: string): FalqThread | undefined {
    return this.#threads.get(id);
  }

  threads(): ReadonlyArray<FalqThread> {
    return [...this.#threads.values()];
  }

  setThread(row: FalqThread): void {
    this.#setThread(row);
  }

  #setThread(row: FalqThread): void {
    const before = this.#threads.get(row.id);
    const known = before !== undefined;
    const localVisitedAt = this.#visitedAt.get(row.id) ?? 0;
    const effectiveRow =
      row.unread === true &&
      !this.#explicitUnread.has(row.id) &&
      localVisitedAt > 0 &&
      row.updated_at <= localVisitedAt
        ? {
            ...row,
            unread: false,
            last_visited_at_ms: Math.max(row.last_visited_at_ms ?? 0, localVisitedAt),
          }
        : row;
    this.#threads.set(effectiveRow.id, effectiveRow);
    // Read on another device: what this one saw last must not keep it unread here.
    if (before?.unread === true && !effectiveRow.unread) {
      this.#explicitUnread.delete(effectiveRow.id);
      this.#markVisited(effectiveRow, 0);
    }
    this.#syncModel(effectiveRow.id);
    // Keep any parent subagent card in sync with the child thread's real harness/model/title.
    const subagent = this.#subagents.get(effectiveRow.id);
    if (subagent !== undefined) {
      const harness = effectiveRow.harness || subagent.harness;
      const model = effectiveRow.model || subagent.model;
      const title = effectiveRow.title || subagent.title;
      if (harness !== subagent.harness || model !== subagent.model || title !== subagent.title) {
        this.#setTask({ ...subagent, harness, model, title });
      }
    }
    // A thread in a folder no project covers brings that folder's own entry with it.
    if (!known && findFalqProject(this.#projects.values(), effectiveRow.cwd) === null) {
      this.#emitShell({
        kind: "project.updated",
        sequence: this.nextSequence(),
        project: this.projectShell(this.projectOf(effectiveRow)),
      });
    }
    this.#emitThread(effectiveRow.id);
  }

  setThreadGoal(threadId: string, goal: FalqGoal | null): void {
    const row = this.#threads.get(threadId);
    if (row === undefined) return;
    const goal_json = goal === null ? "" : JSON.stringify(goal);
    if ((row.goal_json ?? "") === goal_json) return;
    this.#threads.set(threadId, { ...row, goal_json });
    this.#syncModel(threadId);
    this.#emitThread(threadId);
  }

  removeThread(id: string): void {
    this.#removeThread(id);
  }

  #removeThread(id: string): void {
    const row = this.#threads.get(id);
    if (row === undefined) return;
    this.#threads.delete(id);
    this.#activity.delete(id);
    this.#visitedAt.delete(id);
    this.#explicitUnread.delete(id);
    this.#lineage.delete(id);
    this.#limitRecoveries.delete(id);
    this.#guestShares.delete(id);
    this.#selections.delete(id);
    this.#worktreeSetups.delete(id);
    for (const [wireId, term] of this.#runningTerminals) {
      if (term.threadId === id) this.#runningTerminals.delete(wireId);
    }
    this.dropModel(id);
    this.#emitShell({
      kind: "thread.removed",
      sequence: this.nextSequence(),
      location: row.archived ? "archive" : "active",
      threadId: ThreadId.make(id),
    });
  }

  /** Moves the thread's read mark, which Falq keeps only as an `unread` flag. */
  visit(id: string, atMs: number): void {
    const row = this.#threads.get(id);
    if (row === undefined) return;
    this.#explicitUnread.delete(id);
    this.#markVisited(row, atMs);
    const expiredSnooze = row.snoozed_until_ms > 0 && row.snoozed_until_ms <= atMs;
    const prevVisited = row.last_visited_at_ms ?? 0;
    const nextVisited = Math.max(prevVisited, this.#visitedAt.get(id) ?? atMs);
    if (row.unread || expiredSnooze || nextVisited !== prevVisited) {
      this.#threads.set(id, {
        ...row,
        unread: false,
        ...(expiredSnooze ? { snoozed_until_ms: 0 } : {}),
        last_visited_at_ms: nextVisited,
      });
    }
    this.#syncModel(id);
    this.#emitThread(id);
  }

  /** Puts the read mark after all there is to read, whatever this device's clock says. */
  #markVisited(row: FalqThread, atMs: number): void {
    this.#visitedAt.set(
      row.id,
      Math.max(
        atMs,
        this.#visitedAt.get(row.id) ?? 0,
        row.last_visited_at_ms ?? 0,
        this.activity(row.id)?.completedAtMs ?? 0,
        this.#activity.get(row.id)?.completedAtMs ?? 0,
        row.updated_at,
      ),
    );
  }

  markUnread(id: string): void {
    const row = this.#threads.get(id);
    if (row === undefined) return;
    this.#explicitUnread.add(id);
    const unreadAt = (this.activity(id)?.completedAtMs ?? row.updated_at) - 1;
    this.#visitedAt.set(id, unreadAt);
    this.#threads.set(id, { ...row, unread: true, last_visited_at_ms: Math.max(0, unreadAt) });
    this.#syncModel(id);
    this.#emitThread(id);
  }

  /** What `cwd` last reported as its checked-out branch, or undefined if unknown. */
  branchFor(cwd: string): string | null | undefined {
    if (cwd === "") return undefined;
    return this.#branches.get(folderKey(cwd));
  }

  /** Notes what `cwd` has checked out, as git or an event just told. */
  setBranch(cwd: string, branch: string | null): void {
    if (cwd === "") return;
    const key = folderKey(cwd);
    const name = branch === null || branch === "" || branch === "HEAD" ? null : branch;
    if (this.#branches.get(key) === name) return;
    const before = new Map(this.threads().map((row) => [row.id, this.#branchOf(row)]));
    this.#branches.set(key, name);
    for (const row of this.threads()) {
      if (this.#branchOf(row) === before.get(row.id)) continue;
      this.#syncModel(row.id);
      this.#emitThread(row.id);
    }
  }

  /** What the thread's folder has checked out, or its project's when it is inside that. */
  #branchOf(row: FalqThread): string | null {
    const own = this.#branches.get(folderKey(row.cwd));
    if (own !== undefined) return own;
    const found = findFalqProject(this.#projects.values(), row.cwd);
    return found?.path == null ? null : (this.#branches.get(folderKey(found.project.cwd)) ?? null);
  }

  #runningTerminalsOf(threadId: string): ReadonlyArray<FalqRunningTerminal> {
    const out: Array<FalqRunningTerminal> = [];
    for (const term of this.#runningTerminals.values()) {
      if (term.threadId === threadId) {
        out.push({ terminalId: term.terminalId, label: term.label });
      }
    }
    return out;
  }

  #extras(row: FalqThread): FalqThreadExtras {
    const tasks = this.#tasksOf(row.id);
    const runningTerminals = this.#runningTerminalsOf(row.id);
    const modelSelection =
      this.selection(row) ?? falqModelSelection(row.harness, row.model, row.model_options_json);
    const pullRequests = this.#threadPrLinks.get(row.id);
    const branchPullRequest = this.#branchPrOf(row);
    return {
      branch: this.#branchOf(row),
      runningSubagentCount: tasks.filter(({ status }) => status === "running").length,
      pendingBackgroundTasks: pendingBackgroundTasksOf(
        tasks,
        modelSelection.instanceId,
        runningTerminals,
      ),
      blockedOnThreadWait: this.#waitingThreads.has(row.id),
      requestedAtMs: this.activity(row.id)?.requestedAtMs,
      hasActionableProposedPlan:
        (row.has_proposed_plan ?? false) || this.#models.get(row.id)?.hasProposedPlan() === true,
      goal: falqGoalFromJson(row.goal_json),
      ...(pullRequests !== undefined ? { pullRequests } : {}),
      ...(branchPullRequest !== undefined ? { branchPullRequest } : {}),
    };
  }

  /** Clears a pending request on `#activity` even when the thread's model is closed. */
  clearPendingRequest(threadId: string, callId?: string): void {
    const current = this.#activity.get(threadId);
    if (current?.request != null && (callId === undefined || current.request.callId === callId)) {
      this.#activity.set(threadId, {
        ...current,
        status: isOpenRun(current.status) ? "running" : current.status,
        request: null,
      });
      this.#emitThread(threadId);
    }
  }

  setThreadPullRequests(threadId: string, rawLinks: ReadonlyArray<FalqThreadPrLink>): void {
    const links = rawLinks.flatMap((raw) => {
      const mapped = falqThreadPrLink(raw);
      return mapped === null ? [] : [mapped];
    });
    this.#threadPrLinks.set(threadId, links);
    this.#syncModel(threadId);
    this.#emitThread(threadId);
  }

  threadPullRequests(threadId: string): ReadonlyArray<ThreadPullRequestLink> {
    return this.#threadPrLinks.get(threadId) ?? NO_PR_LINKS;
  }

  setBranchPullRequest(cwd: string, pr: ThreadLinkedPullRequest | null, emit = true): void {
    if (cwd === "") return;
    const key = folderKey(cwd);
    const prev = this.#branchPrs.get(key) ?? null;
    if (
      prev === pr ||
      (prev !== null &&
        pr !== null &&
        prev.projectId === pr.projectId &&
        prev.repository === pr.repository &&
        prev.number === pr.number &&
        prev.url === pr.url)
    ) {
      return;
    }
    this.#branchPrs.set(key, pr);
    if (!emit) return;
    for (const row of this.threads()) {
      if (folderKey(row.cwd) === key) {
        this.#syncModel(row.id);
        this.#emitThread(row.id);
      }
    }
  }

  #setBranchPrFromWire(
    cwd: string,
    pr: { readonly number: number; readonly url: string } | null | undefined,
    emit: boolean,
  ): void {
    if (cwd === "") return;
    if (pr == null || pr.number <= 0 || pr.url === "") {
      this.#wireBranchPrs.delete(folderKey(cwd));
      this.setBranchPullRequest(cwd, null, emit);
      return;
    }
    const found = findFalqProject(this.#projects.values(), cwd);
    const project = found?.project;
    if (project === undefined) return;
    const identity = this.#projectIdentities.get(project.id) ?? project.repository_identity;
    const repoFromIdentity =
      identity && identity.owner !== "" && identity.name !== ""
        ? `${identity.owner}/${identity.name}`
        : "";
    const repoFromUrl = /github\.com\/([^/]+\/[^/]+)\/pull\//.exec(pr.url)?.[1] ?? "";
    const repository = repoFromIdentity || repoFromUrl;
    if (repository === "") return;
    this.setBranchPullRequest(
      cwd,
      {
        projectId: ProjectId.make(project.id),
        repository,
        number: pr.number,
        url: pr.url,
      },
      emit,
    );
  }

  setBranchPrFromWire(
    cwd: string,
    pr: { readonly number: number; readonly url: string } | null | undefined,
  ): void {
    this.#setBranchPrFromWire(cwd, pr, true);
  }

  /** Returns cached `t3.json` presence/content from bootstrap if still valid. */
  projectT3Json(projectId: string): {
    readonly known: boolean;
    readonly content: string | null;
  } {
    if (!this.#knownT3JsonProjects.has(projectId)) {
      return { known: false, content: null };
    }
    return { known: true, content: this.#projectT3Json.get(projectId) ?? null };
  }

  invalidateProjectT3Json(projectId?: string): void {
    if (projectId !== undefined && projectId !== "") {
      this.#knownT3JsonProjects.delete(projectId);
      this.#projectT3Json.delete(projectId);
      return;
    }
    this.#knownT3JsonProjects.clear();
    this.#projectT3Json.clear();
  }

  /** Extension listing delivered inside `GET /api/v1/bootstrap`, or null if none yet. */
  bootstrapExtensions(): unknown {
    return this.#bootstrapExtensions;
  }

  listenBootstrapExtensions(listener: Listener<unknown>): () => void {
    if (this.#bootstrapExtensions !== null) listener(this.#bootstrapExtensions);
    this.#bootstrapExtensionsListeners.add(listener);
    return () => void this.#bootstrapExtensionsListeners.delete(listener);
  }

  listenLiveSplices(listener: Listener<FalqLiveSpliceEvent>): () => void {
    this.#liveSpliceListeners.add(listener);
    return () => void this.#liveSpliceListeners.delete(listener);
  }

  listenExtensionEvents(listener: Listener<FalqExtensionEvent>): () => void {
    this.#extensionEventListeners.add(listener);
    return () => void this.#extensionEventListeners.delete(listener);
  }

  #branchPrOf(row: FalqThread): ThreadLinkedPullRequest | null | undefined {
    const own = this.#branchPrs.get(folderKey(row.cwd));
    if (own !== undefined) return own;
    const found = findFalqProject(this.#projects.values(), row.cwd);
    return found?.path == null ? undefined : this.#branchPrs.get(folderKey(found.project.cwd));
  }

  bootstrapTerminals(): ReadonlyArray<FalqTerminal> {
    return this.#bootstrapTerminals;
  }

  localServers(): FalqLocalServerSnapshot {
    return this.#localServers;
  }

  setLocalServers(servers: ReadonlyArray<FalqLocalServer>, scannedAtMs: number): void {
    this.#localServers = { servers, scannedAtMs };
    this.#emitLocalServers();
  }

  listenLocalServers(listener: Listener<FalqLocalServerSnapshot>): () => void {
    listener(this.#localServers);
    this.#localServerListeners.add(listener);
    return () => void this.#localServerListeners.delete(listener);
  }

  #emitLocalServers(): void {
    for (const listener of this.#localServerListeners) listener(this.#localServers);
  }

  projectIdentity(projectId: string): FalqProjectIdentity | undefined {
    return this.#projectIdentities.get(projectId);
  }

  threadShell(row: FalqThread): OrchestrationV2ThreadShell {
    const shell = falqThreadShell(
      row,
      this.projectOf(row),
      this.activity(row.id),
      this.#visitedAt.get(row.id),
      this.#lineage.get(row.id),
      this.selection(row),
      this.#guestShares.get(row.id),
      this.#extras(row),
    );
    return {
      ...shell,
      limitRecovery: this.#limitRecoveries.get(row.id) ?? null,
    };
  }

  // ---- families ----

  /** Records which threads came from which, which their rows leave out. */
  setLineage(lineages: ReadonlyArray<FalqLineage>): void {
    for (const lineage of lineages) {
      const { thread_id: id } = lineage;
      const known = this.#lineage.get(id);
      this.#lineage.set(id, lineage);
      if (
        known !== undefined &&
        known.parent_thread_id === lineage.parent_thread_id &&
        known.is_side_chat === lineage.is_side_chat &&
        known.forked_from_turn_id === lineage.forked_from_turn_id &&
        known.worktree_path === lineage.worktree_path &&
        known.worktree_branch === lineage.worktree_branch
      ) {
        continue;
      }
      this.#syncModel(id);
      this.#emitThread(id);
    }
  }

  lineage(id: string): FalqLineage | undefined {
    return this.#lineage.get(id);
  }

  /** Delegated tasks as Falq tells of them; what it leaves out is kept from before. */
  setSubagents(tasks: ReadonlyArray<Pick<FalqSubagent, "task_id"> & Partial<FalqSubagent>>): void {
    for (const task of tasks) {
      const { task_id: id, status = "running" } = task;
      const known = this.#subagents.get(id);
      const parentThreadId = task.parent_thread_id || known?.parentThreadId || "";
      const row = this.#threads.get(id);
      const running = status === "running";
      this.#setTask({
        id,
        parentThreadId,
        prompt: task.prompt || known?.prompt || row?.title || "",
        status: TASK_STATUS[status] ?? "failed",
        progress: known?.progress ?? "",
        result: task.result_text || task.error_msg || "",
        startedAtMs: known?.startedAtMs ?? row?.created_at ?? this.#now(),
        completedAtMs: running ? null : (known?.completedAtMs ?? row?.updated_at ?? this.#now()),
        harness: task.harness || row?.harness || known?.harness || "",
        model: task.model || row?.model || known?.model || "",
        title: task.title || row?.title || known?.title || "",
      });
      if (parentThreadId !== "" && !this.#lineage.has(id)) {
        this.setLineage([
          {
            thread_id: id,
            parent_thread_id: parentThreadId,
            root_thread_id: this.#lineage.get(parentThreadId)?.root_thread_id || parentThreadId,
            relationship: "subagent",
            is_side_chat: false,
            forked_from_turn_id: "",
            worktree_path: "",
            worktree_branch: "",
          },
        ]);
      }
    }
  }

  #setTask(task: FalqSubagentState): void {
    const before = this.#subagents.get(task.id);
    this.#subagents.set(task.id, task);
    this.#models.get(task.parentThreadId)?.setSubagents(this.#tasksOf(task.parentThreadId));
    if (before?.status === task.status && before.parentThreadId === task.parentThreadId) return;
    this.#emitThread(task.parentThreadId);
    if (before !== undefined && before.parentThreadId !== task.parentThreadId) {
      this.#emitThread(before.parentThreadId);
    }
  }

  readonly #runningTasks = (threadId: string) =>
    this.#tasksOf(threadId).filter(({ status }) => status === "running").length;

  readonly #tasksOf = (threadId: string) =>
    [...this.#subagents.values()].filter((task) => task.parentThreadId === threadId);

  // ---- agent settings ----

  /** The thread's model, with the settings chosen for it here. */
  selection(row: FalqThread): ModelSelection | undefined {
    const chosen = this.#selections.get(row.id);
    if (chosen === undefined) return undefined;
    const { harness, model, model_options_json } = falqModelFields(chosen);
    const rowOptions = (row.model_options_json ?? "{}").trim() || "{}";
    if (harness !== (row.harness || harness) || model !== row.model) return undefined;
    // If another client or server persisted a different option set, prefer the server row.
    if (rowOptions !== "{}" && rowOptions !== model_options_json) return undefined;
    return chosen;
  }

  select(id: string, selection: ModelSelection): void {
    this.#selections.set(id, selection);
    this.#syncModel(id);
  }

  /** An open thread knows its turns; otherwise `app:events` says what runs. */
  activity(id: string): FalqThreadActivity | undefined {
    const model = this.#models.get(id);
    return (model?.loaded ? model.activity() : undefined) ?? this.#activity.get(id);
  }

  #setActivity(
    id: string,
    change: Partial<FalqThreadActivity> & Pick<FalqThreadActivity, "turnId" | "status">,
  ): void {
    const previous = this.#activity.get(id);
    const nowMs = this.#now();
    const same = previous?.turnId === change.turnId ? previous : undefined;
    const requestedAtMs = same?.requestedAtMs ?? nowMs;
    // Without a visit on record, a turn that ends now would count as already read.
    if (!this.#visitedAt.has(id)) this.#visitedAt.set(id, requestedAtMs - 1);
    this.#activity.set(id, {
      requestedAtMs,
      completedAtMs: null,
      error: null,
      request: null,
      ...change,
    });
    this.#emitThread(id);
  }

  // ---- open threads ----

  model(id: string): FalqThreadModel | undefined {
    return this.#models.get(id);
  }

  /** The thread's history holder, made on first use. Undefined for a thread Falq does not have. */
  openModel(id: string): FalqThreadModel | undefined {
    const existing = this.#models.get(id);
    if (existing !== undefined) {
      // Moves it to the end, so the least recently opened is dropped first.
      this.#models.delete(id);
      this.#models.set(id, existing);
      return existing;
    }
    const row = this.#threads.get(id);
    if (row === undefined) return undefined;
    const model = new FalqThreadModel({
      thread: this.#appThread(row),
      cwd: row.cwd,
      contextWindow: this.#contextWindow(row),
      goal: falqGoalFromJson(row.goal_json),
      attachments: this.attachments,
      nextSequence: this.nextSequence,
      now: this.#now,
      onUnknownTurn: () => this.hooks.onUnknownTurn(id),
      onSettled: (turnId) => this.hooks.onTurnSettled(id, turnId),
      onBtw: (event, state) => this.#emitBtw(id, event, state),
    });
    const setup = this.#worktreeSetups.get(id);
    if (setup !== undefined) model.setWorktreeSetup(setup);
    model.setSubagents(this.#tasksOf(id));
    model.setRunningTerminals(this.#runningTerminalsOf(id));
    this.#models.set(id, model);
    for (const [other, candidate] of this.#models) {
      if (this.#models.size <= KEPT_THREADS) break;
      if (other !== id && !candidate.observed) this.dropModel(other);
    }
    return model;
  }

  dropModel(id: string): void {
    const model = this.#models.get(id);
    if (model === undefined) return;
    model.dispose();
    this.#models.delete(id);
    this.hooks.onModelDropped(id);
    // Its history starts over with the next model.
    this.cursors.delete(falqThreadChannel(id));
  }

  reloadThread(id: string): void {
    if (this.#models.get(id)?.loaded === true) this.hooks.onReload(id);
  }

  /** Runs `change` on an open thread and reports its new status to the sidebar. */
  updateModel(id: string, change: (model: FalqThreadModel) => void): void {
    this.#updateModel(id, change);
  }

  #updateModel(id: string, change: (model: FalqThreadModel) => void): void {
    const model = this.#models.get(id);
    if (model === undefined) return;
    const before = this.#activity.get(id);
    change(model);
    const after = model.loaded ? model.activity() : this.#activity.get(id);
    if (
      after !== undefined &&
      (before?.turnId !== after.turnId ||
        before.status !== after.status ||
        before.request?.callId !== after.request?.callId)
    ) {
      const liveTransition =
        (before !== undefined && isOpenRun(before.status)) || isOpenRun(after.status);
      if (liveTransition) {
        if (!this.#visitedAt.has(id)) this.#visitedAt.set(id, after.requestedAtMs - 1);
      } else if (before === undefined) {
        const row = this.#threads.get(id);
        if (row !== undefined && !row.unread) {
          this.#visitedAt.set(
            id,
            Math.max(
              this.#visitedAt.get(id) ?? 0,
              row.last_visited_at_ms ?? 0,
              after.completedAtMs ?? 0,
              row.updated_at,
            ),
          );
        }
      }
      this.#activity.set(id, after);
      this.#emitThread(id);
    }
  }

  #appThread(row: FalqThread) {
    const thread = falqAppThread(
      row,
      this.projectOf(row),
      this.#visitedAt.get(row.id),
      this.activity(row.id)?.completedAtMs ?? null,
      this.#lineage.get(row.id),
      this.selection(row),
      this.#guestShares.get(row.id),
      this.#extras(row),
    );
    return {
      ...thread,
      limitRecovery: this.#limitRecoveries.get(row.id) ?? null,
    };
  }

  #contextWindow(row: FalqThread): number | null {
    const size = this.#catalog.models.find((model) => model.id === row.model)?.context_length ?? 0;
    return size > 0 ? size : null;
  }

  #syncModel(id: string): void {
    const row = this.#threads.get(id);
    if (row === undefined) return;
    this.#models
      .get(id)
      ?.setThread(
        this.#appThread(row),
        row.cwd,
        this.#contextWindow(row),
        falqGoalFromJson(row.goal_json),
      );
  }

  // ---- projects ----

  projects(): ReadonlyArray<FalqProject> {
    return [...this.#projects.values()];
  }

  project(id: string): FalqProject | undefined {
    return this.#projects.get(id);
  }

  projectOf(row: FalqThread): FalqProject {
    return (
      findFalqProject(this.#projects.values(), row.cwd)?.project ??
      falqFolderProject(row.cwd, row.created_at)
    );
  }

  setProject(project: FalqProject): void {
    this.#projects.set(project.id, project);
    const serverUiMeta = decodeFalqProjectUiMetaJson(project.ui_meta_json);
    if (serverUiMeta !== null) {
      this.#projectFields = { ...this.#projectFields, [project.id]: serverUiMeta };
    }
    this.#emitProjects();
  }

  removeProject(id: string): void {
    if (this.#projects.delete(id)) this.#emitProjects();
  }

  /** A project's folder decides which threads are its own, so changing one can move many. */
  #emitProjects(): void {
    for (const id of this.#models.keys()) this.#syncModel(id);
    this.#emitShell({ kind: "snapshot", snapshot: this.shellSnapshot() });
  }

  projectShells(threads: Iterable<FalqThread>): ReadonlyArray<OrchestrationProjectShell> {
    const projects = new Map(this.#projects);
    for (const row of threads) {
      const project = this.projectOf(row);
      if (!projects.has(project.id)) projects.set(project.id, project);
    }
    return [...projects.values()].map((project) => this.projectShell(project));
  }

  projectShell(project: FalqProject): OrchestrationProjectShell {
    return falqProjectShell(
      project,
      this.#projectFields[project.id],
      this.#projectIdentities.get(project.id),
      this.#catalog.scratch_workspace_root,
    );
  }

  /** What this browser keeps of its projects, which Falq has no place for. */
  get projectFields(): FalqProjectFieldsById {
    return this.#projectFields;
  }

  setProjectFields(fields: FalqProjectFieldsById): void {
    this.#projectFields = fields;
    this.#emitProjects();
  }

  changeProjectFields(id: string, change: FalqProjectFields): void {
    const fields = { ...this.#projectFields[id], ...change };
    this.setProjectFields({ ...this.#projectFields, [id]: fields });
  }

  // ---- subscriptions ----

  shellSnapshot() {
    const active = this.threads().filter((row) => !row.archived);
    return {
      schemaVersion: 1,
      snapshotSequence: this.#sequence,
      eventLogId: this.epoch,
      projects: this.projectShells(active),
      threads: active.map((row) => this.threadShell(row)),
      archivedThreads: [],
    };
  }

  listenShell(
    listener: Listener<OrchestrationV2ShellStreamItem>,
    resume?: { readonly afterSequence?: number; readonly eventLogId?: string },
  ): () => void {
    const canResume =
      resume?.eventLogId !== undefined &&
      resume.eventLogId === this.epoch &&
      this.epoch !== "" &&
      resume.afterSequence !== undefined &&
      resume.afterSequence >= this.#sequence;
    if (!canResume) {
      listener({ kind: "snapshot", snapshot: this.shellSnapshot() });
    }
    listener({ kind: "synchronized", eventLogId: this.epoch });
    this.#shellListeners.add(listener);
    return () => void this.#shellListeners.delete(listener);
  }

  setModels(models: FalqBootstrap["models"]): void {
    this.#catalog = { ...this.#catalog, models };
    this.#emitConfig();
  }

  /** The machines Falq can run threads on. */
  machines(): ReadonlyArray<FalqMachine> {
    return this.#catalog.machines;
  }

  machine(id: string): FalqMachine | undefined {
    return this.machines().find((machine) => machine.id === id);
  }

  /** The machines other than the server's own, as environments of their own. */
  machineEnvironments(): ReadonlyArray<FalqMachineEnvironment> {
    return falqMachineEnvironments(this.machines());
  }

  machineIdOfThread(threadId: string): string {
    return this.#threads.get(threadId)?.machine_id || FALQ_LOCAL_MACHINE;
  }

  threadsOn(machineId: string): ReadonlyArray<FalqThread> {
    return this.threads().filter((row) => (row.machine_id || FALQ_LOCAL_MACHINE) === machineId);
  }

  projectsOn(machineId: string): ReadonlyArray<FalqProject> {
    return this.projects().filter((row) => (row.machine_id || FALQ_LOCAL_MACHINE) === machineId);
  }

  listenMachines(listener: Listener<ReadonlyArray<FalqMachine>>): () => void {
    listener(this.machines());
    this.#machineListeners.add(listener);
    return () => void this.#machineListeners.delete(listener);
  }

  /** The setup of the worktree a thread works in; Falq does not always name the thread. */
  worktreeSetup(threadId: string): FalqWorktreeSetupState | undefined {
    const cwd = this.#threads.get(threadId)?.cwd ?? "";
    return this.#worktreeSetups.get(threadId) ?? this.#worktreeSetups.get(cwd);
  }

  /** Notes that the user ended a setup, which Falq reports as one that failed. */
  cancelWorktreeSetup(state: FalqWorktreeSetupState): void {
    this.#setWorktreeSetup({
      ...state,
      status: "cancelled",
      updatedAtMs: this.#now(),
      sequence: state.sequence + 1,
    });
  }

  #setWorktreeSetup(state: FalqWorktreeSetupState): void {
    const { threadId, worktreePath } = state;
    const key = threadId || worktreePath;
    if (key !== "") this.#worktreeSetups.set(key, state);
    if (threadId !== "") this.#models.get(threadId)?.setWorktreeSetup(state);
    for (const listener of this.#worktreeSetupListeners) listener(state);
  }

  worktreeSetups(): ReadonlyArray<FalqWorktreeSetupState> {
    return [...this.#worktreeSetups.values()];
  }

  listenWorktreeSetup(listener: Listener<FalqWorktreeSetupState>): () => void {
    this.#worktreeSetupListeners.add(listener);
    return () => void this.#worktreeSetupListeners.delete(listener);
  }

  listenBtw(listener: Listener<FalqBtwNotification>): () => void {
    this.#btwListeners.add(listener);
    return () => void this.#btwListeners.delete(listener);
  }

  // ---- clones, guests and settings ----

  /** Clones this page started, by the project id each becomes. */
  clones(): ReadonlyArray<FalqClone> {
    return [...this.#clones.values()];
  }

  clone(projectId: string): FalqClone | undefined {
    return this.#clones.get(projectId);
  }

  setClone(clone: FalqClone): void {
    this.#clones.set(clone.snapshot.projectId, clone);
    for (const listener of this.#cloneListeners) listener(this.clones());
  }

  listenClones(listener: Listener<ReadonlyArray<FalqClone>>): () => void {
    listener(this.clones());
    this.#cloneListeners.add(listener);
    return () => void this.#cloneListeners.delete(listener);
  }

  guestShare(threadId: string): ThreadGuestShare | null {
    return this.#guestShares.get(threadId) ?? null;
  }

  get isSocketConnected(): boolean {
    return this.#socketConnected;
  }

  setSocketConnected(connected: boolean): void {
    if (this.#socketConnected === connected) return;
    this.#socketConnected = connected;
    for (const listener of this.#socketConnectedListeners) listener(connected);
  }

  listenSocketConnected(listener: Listener<boolean>): () => void {
    this.#socketConnectedListeners.add(listener);
    return () => void this.#socketConnectedListeners.delete(listener);
  }

  systemPressure(): Record<string, unknown> | null {
    return this.#systemPressure;
  }

  setSystemPressure(pressure: Record<string, unknown>): void {
    this.#systemPressure = pressure;
    for (const listener of this.#systemPressureListeners) listener(pressure);
  }

  listenSystemPressure(listener: Listener<Record<string, unknown>>): () => void {
    this.#systemPressureListeners.add(listener);
    return () => void this.#systemPressureListeners.delete(listener);
  }

  routineAlerts(): ReadonlyArray<FalqRoutineAlertEvent> {
    return this.#routineAlerts;
  }

  pushRoutineAlert(alert: FalqRoutineAlertEvent): void {
    this.#routineAlerts.push(alert);
    if (this.#routineAlerts.length > 50) {
      this.#routineAlerts.splice(0, this.#routineAlerts.length - 50);
    }
    for (const listener of this.#routineAlertListeners) listener(alert);
  }

  listenRoutineAlerts(listener: Listener<FalqRoutineAlertEvent>): () => void {
    this.#routineAlertListeners.add(listener);
    return () => void this.#routineAlertListeners.delete(listener);
  }

  emitWorkflowRunsChanged(delta: FalqWorkflowRunsChangedEvent): void {
    for (const listener of this.#workflowRunsChangedListeners) listener(delta);
  }

  listenWorkflowRunsChanged(listener: Listener<FalqWorkflowRunsChangedEvent>): () => void {
    this.#workflowRunsChangedListeners.add(listener);
    return () => void this.#workflowRunsChangedListeners.delete(listener);
  }

  extensionBuildErrors(): ReadonlyArray<FalqExtensionBuildErrorEvent> {
    return this.#extensionBuildErrors;
  }

  recordExtensionBuildError(error: FalqExtensionBuildErrorEvent): void {
    this.#extensionBuildErrors.push(error);
    if (this.#extensionBuildErrors.length > 50) {
      this.#extensionBuildErrors.splice(0, this.#extensionBuildErrors.length - 50);
    }
    for (const listener of this.#extensionBuildErrorListeners) listener(error);
  }

  listenExtensionBuildErrors(listener: Listener<FalqExtensionBuildErrorEvent>): () => void {
    this.#extensionBuildErrorListeners.add(listener);
    return () => void this.#extensionBuildErrorListeners.delete(listener);
  }

  threadLinkedIssues(threadId: string): ReadonlyArray<number> {
    return Array.from(this.#threadLinkedIssues.get(threadId) ?? []);
  }

  /** Shows or takes away a thread's guest link, which its row does not tell of. */
  setGuestShare(threadId: string, share: ThreadGuestShare | null): void {
    this.#guestShares.set(threadId, share);
    this.#syncModel(threadId);
    this.#emitThread(threadId);
  }

  limitRecovery(threadId: string): OrchestrationV2LimitRecovery | null {
    return this.#limitRecoveries.get(threadId) ?? null;
  }

  /** Stores or clears a thread's usage-limit recovery state and emits a thread update. */
  setLimitRecovery(threadId: string, recovery: OrchestrationV2LimitRecovery | null): void {
    const prev = this.#limitRecoveries.get(threadId) ?? null;
    if (JSON.stringify(prev) === JSON.stringify(recovery)) return;
    if (recovery === null) this.#limitRecoveries.delete(threadId);
    else this.#limitRecoveries.set(threadId, recovery);
    this.#models.get(threadId)?.setLimitRecovery(recovery);
    this.#syncModel(threadId);
    this.#emitThread(threadId);
  }

  get settings(): FalqSettings {
    return this.#settings;
  }

  setSettings(settings: FalqSettings): void {
    this.#settings = settings;
    this.#emitConfig();
  }

  setHarnesses(harnesses: FalqBootstrap["harnesses"]): void {
    this.#catalog = { ...this.#catalog, harnesses };
    this.#emitConfig();
  }

  setHarnessCommands(harnessId: string, commands: ReadonlyArray<FalqHarnessCommand>): void {
    const id = harnessId === "agy" ? "antigravity" : harnessId;
    this.#catalog = {
      ...this.#catalog,
      harness_commands: {
        ...this.#catalog.harness_commands,
        [id]: commands,
      },
    };
    this.#emitConfig();
  }

  mergeHarnessCommands(
    byHarness: Readonly<Record<string, ReadonlyArray<FalqHarnessCommand>>>,
  ): void {
    const entries = Object.entries(byHarness);
    if (entries.length === 0) return;
    const next: Record<string, ReadonlyArray<FalqHarnessCommand>> = {
      ...this.#catalog.harness_commands,
    };
    for (const [rawId, commands] of entries) {
      const id = rawId === "agy" ? "antigravity" : rawId;
      next[id] = commands;
    }
    this.#catalog = { ...this.#catalog, harness_commands: next };
    this.#emitConfig();
  }

  setWorkspaceCatalog(cwd: string, catalog: FalqHarnessCatalog): void {
    const targetCwd = (catalog.cwd || cwd).trim();
    if (targetCwd === "") return;
    const checkedAt = new Date(this.#now()).toISOString();
    const globalCommands = catalog.commands ?? this.#catalog.commands;
    const topLevelSkills =
      catalog.skills !== undefined
        ? falqSkillsFromCommands(
            catalog.skills.map((skill) => ({
              id: skill.name.startsWith("skill:") ? skill.name : `skill:${skill.name}`,
              description: skill.description,
              owner: skill.source,
              ...(skill.path !== "" ? { path: skill.path } : {}),
              ...(skill.scope !== "" ? { scope: skill.scope } : {}),
            })),
          )
        : falqSkillsFromCommands(globalCommands);
    const mergedHarnessCommands: Record<string, ReadonlyArray<FalqHarnessCommand>> = {
      ...this.#catalog.harness_commands,
    };
    if (catalog.harness_commands !== undefined) {
      for (const [rawId, commands] of Object.entries(catalog.harness_commands)) {
        const id = rawId === "agy" ? "antigravity" : rawId;
        mergedHarnessCommands[id] = commands;
      }
    }
    for (const entry of catalog.harnesses) {
      const id = entry.harness_id === "agy" ? "antigravity" : entry.harness_id;
      if (entry.commands.length > 0) mergedHarnessCommands[id] = entry.commands;
      let byCwd = this.#workspaceSnapshots.get(id);
      if (byCwd === undefined) {
        byCwd = new Map();
        this.#workspaceSnapshots.set(id, byCwd);
      }
      byCwd.set(targetCwd, {
        cwd: targetCwd,
        checkedAt,
        slashCommands: falqSlashCommands(id, globalCommands, mergedHarnessCommands),
        skills:
          entry.skills.length > 0 ? falqSkillsFromCommands(entry.skills) : topLevelSkills,
      });
    }
    if (catalog.harnesses.length === 0) {
      for (const harness of this.#catalog.harnesses) {
        const id = harness.id === "agy" ? "antigravity" : harness.id;
        let byCwd = this.#workspaceSnapshots.get(id);
        if (byCwd === undefined) {
          byCwd = new Map();
          this.#workspaceSnapshots.set(id, byCwd);
        }
        byCwd.set(targetCwd, {
          cwd: targetCwd,
          checkedAt,
          slashCommands: falqSlashCommands(id, globalCommands, mergedHarnessCommands),
          skills: topLevelSkills,
        });
      }
    }
    this.#catalog = { ...this.#catalog, harness_commands: mergedHarnessCommands };
    this.#emitConfig();
  }

  /** Where the server is reached; null until a connection says. */
  httpBaseUrl: string | null = null;
  #usageLimitsByProvider: Record<string, ServerProviderUsageLimits> = {};
  #usageLimitSources: ReadonlyArray<UsageLimitSourceSnapshot> = [];

  setProviderUsageLimits(raw: Record<string, unknown> | null | undefined): void {
    if (!raw || typeof raw !== "object") return;
    const providers = raw.providers;
    let changed = false;
    if (providers && typeof providers === "object" && !Array.isArray(providers)) {
      const next: Record<string, ServerProviderUsageLimits> = { ...this.#usageLimitsByProvider };
      for (const [id, limits] of Object.entries(providers as Record<string, unknown>)) {
        if (limits && typeof limits === "object" && !Array.isArray(limits)) {
          next[id] = limits as ServerProviderUsageLimits;
          changed = true;
        }
      }
      this.#usageLimitsByProvider = next;
    }
    if (Array.isArray(raw.sources)) {
      this.#usageLimitSources = raw.sources as ReadonlyArray<UsageLimitSourceSnapshot>;
      changed = true;
    }
    if (changed) this.#emitConfig();
  }

  /** A server that tells of its projects folder is one that can start an editor. */
  #editors(): ReadonlyArray<EditorId> {
    const host = this.httpBaseUrl === null ? "" : new URL(this.httpBaseUrl).hostname;
    // An editor opens on the server's machine, which only a browser there can see.
    const isHere = host === "localhost" || host === "[::1]" || /^127(?:\.\d+){3}$/.test(host);
    return isHere && this.#catalog.projects_dir !== "" ? FALQ_EDITOR_IDS : [];
  }

  config(): ServerConfig {
    const { environmentName } = this.#settings;
    const named = typeof environmentName === "string" && environmentName.trim() !== "";
    const workspaceSnapshots: Record<string, ReadonlyArray<ServerProviderWorkspaceSnapshot>> = {};
    for (const [id, byCwd] of this.#workspaceSnapshots) {
      if (byCwd.size > 0) workspaceSnapshots[id] = [...byCwd.values()];
    }
    return falqServerConfig({
      descriptor: named ? { ...this.descriptor, label: environmentName.trim() } : this.descriptor,
      bootstrap: this.#catalog,
      workspaceSnapshots,
      usageLimitsByProvider: this.#usageLimitsByProvider,
      usageLimitSources: this.#usageLimitSources,
      settings: this.#settings,
      editors: this.#editors(),
      cwd: this.projects()[0]?.cwd ?? "",
    });
  }

  listenConfig(listener: Listener<ServerConfigStreamEvent>): () => void {
    listener({ version: 1, type: "snapshot", config: this.config() });
    this.#configListeners.add(listener);
    return () => void this.#configListeners.delete(listener);
  }

  #emitMachines(): void {
    if (this.#machineListeners.size === 0) return;
    const machines = this.machines();
    for (const listener of this.#machineListeners) listener(machines);
  }

  #emitBtw(threadId: string, event: FalqBtwEvent, state: FalqBtwTurnState): void {
    if (this.#btwListeners.size === 0) return;
    const notification: FalqBtwNotification = { threadId, event, state };
    for (const listener of this.#btwListeners) listener(notification);
  }

  #emitConfig(): void {
    if (this.#configListeners.size === 0) return;
    const item: ServerConfigStreamEvent = { version: 1, type: "snapshot", config: this.config() };
    for (const listener of this.#configListeners) listener(item);
  }

  #emitShell(item: OrchestrationV2ShellStreamItem): void {
    for (const listener of this.#shellListeners) listener(item);
  }

  #emitThread(id: string): void {
    const row = this.#threads.get(id);
    if (row === undefined || this.#shellListeners.size === 0) return;
    this.#emitShell({
      kind: "thread.updated",
      sequence: this.nextSequence(),
      location: row.archived ? "archive" : "active",
      thread: this.threadShell(row),
    });
  }
}

export const projectIdOf = (project: FalqProject) => ProjectId.make(project.id);
