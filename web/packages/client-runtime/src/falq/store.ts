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
import type { OrchestrationV2LimitRecovery, OrchestrationV2ShellStreamItem, OrchestrationV2ThreadShell } from "@falq/contracts/orchestrationV2";
import type { ProviderRequestKind } from "@falq/contracts/providerPolicy";
import type { ServerProviderUsageLimits, UsageLimitSourceSnapshot } from "@falq/contracts/providerUsageLimits";
import type { ServerConfig, ServerConfigStreamEvent, ServerProviderWorkspaceSnapshot } from "@falq/contracts/server";
import type { ThreadLinkedPullRequest, ThreadPullRequestLink } from "@falq/contracts/threadPullRequest";
import type { FalqRequestCoalescer } from "./client.ts";
import type { FalqClone } from "./clones.ts";
import { FALQ_EDITOR_IDS } from "./editors.ts";
import { FALQ_LOCAL_MACHINE, type FalqMachineEnvironment, falqMachineEnvironments } from "./machines.ts";
import {
  falqAppThread, falqEnvironmentId, falqFolderProject, falqGoalFromJson, falqModelFields, falqModelSelection,
  falqPlatformOs, falqProjectShell, falqServerConfig, falqSkillsFromCommands, falqSlashCommands,
  type FalqThreadActivity, type FalqThreadExtras, falqThreadPrLink, falqThreadShell,
  findFalqProject, isOpenRun, isUsageLimitErrorCode, normalizeIsoDateTime,
} from "./mapping.ts";
import { decodeFalqProjectUiMetaJson, decodeFalqSettingsJson, type FalqProjectFields, type FalqProjectFieldsById, type FalqSettings } from "./settings.ts";
import type { FalqCursor, FalqCursors } from "./socket.ts";
import { falqTerminalKey } from "./terminals.ts";
import {
  type FalqBtwEvent, type FalqBtwTurnState, falqLimitRecoveryFromWire, type FalqRunningTerminal,
  type FalqSubagentState, FalqThreadModel, type FalqWorktreeSetupState, parseUsageLimitFromText,
  pendingBackgroundTasksOf, resolveApprovalKind,
} from "./thread.ts";
import {
  FALQ_APP_CHANNEL, type FalqBootstrap, type FalqEvent, type FalqExtensionBuildErrorEvent, type FalqExtensionEvent,
  type FalqGitPr, type FalqGoal, type FalqHarnessCatalog, type FalqHarnessCommand, type FalqHotSnapshotV1,
  type FalqLineage, type FalqLiveSpliceEvent, type FalqLocalServer, type FalqMachine, type FalqPendingCard,
  type FalqProject, type FalqProjectIdentity, type FalqRoutineAlertEvent, type FalqSubagent, type FalqTerminal,
  type FalqThread, falqThreadChannel, type FalqThreadPrLink, type FalqThreadSnapshot, type FalqTurn,
  type FalqWorkflowRunsChangedEvent, parseFalqBootstrap, parseFalqThreadSnapshot, readJsonRecord, threadIdOfTurn, tryDecode,
} from "./wire.ts";

function cardRequestKind(card: FalqPendingCard): ProviderRequestKind | "user_input" {
  if (card.kind !== "approval") return "user_input";
  const payload = readJsonRecord(card.payload_json);
  return resolveApprovalKind(typeof payload.tool === "string" ? payload.tool : "", typeof payload.request_kind === "string" ? payload.request_kind : undefined);
}

export interface FalqStoreHooks {
  readonly onUnknownTurn: (threadId: string) => void;
  readonly onTurnSettled: (threadId: string, turnId: string) => void;
  readonly onReload: (threadId: string) => void;
  readonly onModelDropped: (threadId: string) => void;
}
export const NO_HOOKS: FalqStoreHooks = { onUnknownTurn: () => {}, onTurnSettled: () => {}, onReload: () => {}, onModelDropped: () => {} };

type Listener<Item> = (item: Item) => void;
const KEPT_THREADS = 32;
const MAX_SETUP_OUTPUT_CHARS = 20_000;
export const MAX_CACHE_ENTRIES = 2_000;

export class LruMap<K, V> extends Map<K, V> {
  readonly #maxSize: number;
  constructor(maxSize: number = MAX_CACHE_ENTRIES) { super(); this.#maxSize = Math.max(1, maxSize); }
  override get(key: K): V | undefined {
    if (!super.has(key)) return undefined;
    const value = super.get(key) as V;
    super.delete(key); super.set(key, value);
    return value;
  }
  override set(key: K, value: V): this {
    if (super.has(key)) super.delete(key);
    super.set(key, value);
    while (this.size > this.#maxSize) { const oldest = this.keys().next(); if (oldest.done) break; super.delete(oldest.value); }
    return this;
  }
}

export class BoundedSet<T> extends Set<T> {
  readonly #maxSize: number;
  constructor(maxSize: number = MAX_CACHE_ENTRIES) { super(); this.#maxSize = Math.max(1, maxSize); }
  override add(value: T): this {
    if (super.has(value)) super.delete(value);
    super.add(value);
    while (this.size > this.#maxSize) { const oldest = this.values().next(); if (oldest.done) break; super.delete(oldest.value); }
    return this;
  }
}

const NO_PR_LINKS: ReadonlyArray<ThreadPullRequestLink> = [];
const folderKey = (path: string) => path.replace(/[\\/]+$/, "") || path;
const normHarness = (id: string) => (id === "agy" ? "antigravity" : id);
const prCheckKey = (host: string | undefined, repo: string, num: number) => `${(host?.trim() || "github.com").toLowerCase()}:${repo.trim().toLowerCase()}:${num}`;
const sub = <T>(set: Set<Listener<T>>, listener: Listener<T>, initial?: () => T | null): (() => void) => {
  if (initial !== undefined) { const v = initial(); if (v !== null) listener(v); }
  set.add(listener);
  return () => void set.delete(listener);
};
const fire = <T>(set: Set<Listener<T>>, value: T): void => { for (const l of set) l(value); };

export interface FalqBtwNotification { readonly threadId: string; readonly event: FalqBtwEvent; readonly state: FalqBtwTurnState; }
export interface FalqLocalServerSnapshot { readonly servers: ReadonlyArray<FalqLocalServer>; readonly scannedAtMs: number; }

const TASK_STATUS: Readonly<Record<string, FalqSubagentState["status"]>> = { running: "running", completed: "completed", cancelled: "cancelled" };
const PERSISTED_RUN_STATUS: Readonly<Record<string, FalqThreadActivity["status"]>> = {
  completed: "completed", done: "completed", failed: "failed", error: "failed",
  interrupted: "interrupted", cancelled: "interrupted", running: "running", queued: "queued", waiting: "waiting",
};

export class FalqStore {
  readonly cursors: FalqCursors = new Map();
  readonly #prChecks = new Map<string, { readonly checks: unknown; readonly updatedAtMs: number }>();
  descriptor: ExecutionEnvironmentDescriptor;
  hooks: FalqStoreHooks = NO_HOOKS;
  epoch = "";
  httpBaseUrl: string | null = null;
  readonly attachments: Map<string, ChatAttachment> = new LruMap<string, ChatAttachment>(MAX_CACHE_ENTRIES);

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
  readonly #branches = new Map<string, string | null>();
  readonly #branchPrs = new Map<string, ThreadLinkedPullRequest | null>();
  readonly #wireBranchPrs = new Map<string, FalqGitPr>();
  readonly #projectT3Json = new Map<string, string>();
  readonly #knownT3JsonProjects = new Set<string>();
  readonly #selections = new Map<string, ModelSelection>();
  readonly #clones = new Map<string, FalqClone>();
  readonly #guestShares = new Map<string, ThreadGuestShare | null>();
  readonly #limitRecoveries = new Map<string, OrchestrationV2LimitRecovery | null>();
  readonly #runningTerminals = new Map<string, { readonly threadId: string; readonly terminalId: string; readonly label: string }>();
  readonly #threadLinkedIssues = new Map<string, Set<number>>();
  readonly #workspaceSnapshots = new Map<string, Map<string, ServerProviderWorkspaceSnapshot>>();

  #bootstrapExtensions: unknown = null;
  #coalescer: FalqRequestCoalescer | null = null;
  #bootstrapTerminals: ReadonlyArray<FalqTerminal> = [];
  #localServers: FalqLocalServerSnapshot = { servers: [], scannedAtMs: 0 };
  #socketConnected = false;
  #systemPressure: Record<string, unknown> | null = null;
  readonly #routineAlerts: Array<FalqRoutineAlertEvent> = [];
  readonly #extensionBuildErrors: Array<FalqExtensionBuildErrorEvent> = [];
  #settings: FalqSettings = {};
  #projectFields: FalqProjectFieldsById = {};
  #usageLimitsByProvider: Record<string, ServerProviderUsageLimits> = {};
  #usageLimitSources: ReadonlyArray<UsageLimitSourceSnapshot> = [];
  #catalog: Pick<FalqBootstrap, "models" | "harnesses" | "commands" | "harness_commands" | "machines" | "server_time_ms" | "scratch_workspace_root" | "projects_dir"> = {
    machines: [], models: [], harnesses: [], commands: [], server_time_ms: 0, scratch_workspace_root: "", projects_dir: "",
  };
  #sequence = 0;
  #held: Array<{ readonly event: FalqEvent; readonly cursor: FalqCursor }> | null = null;
  #lastActiveThread: { readonly threadId: string; readonly snapshot: FalqThreadSnapshot } | null = null;
  #wirePendingTurns: ReadonlyArray<FalqTurn> = [];
  #wirePendingRequests: ReadonlyArray<FalqPendingCard> = [];
  #wireThreadPrLinks: ReadonlyArray<FalqThreadPrLink> = [];

  readonly #bootstrapExtensionsListeners = new Set<Listener<unknown>>();
  readonly #extensionEventListeners = new Set<Listener<FalqExtensionEvent>>();
  readonly #liveSpliceListeners = new Set<Listener<FalqLiveSpliceEvent>>();
  readonly #cloneListeners = new Set<Listener<ReadonlyArray<FalqClone>>>();
  readonly #localServerListeners = new Set<Listener<FalqLocalServerSnapshot>>();
  readonly #socketConnectedListeners = new Set<Listener<boolean>>();
  readonly #systemPressureListeners = new Set<Listener<Record<string, unknown>>>();
  readonly #routineAlertListeners = new Set<Listener<FalqRoutineAlertEvent>>();
  readonly #workflowRunsChangedListeners = new Set<Listener<FalqWorkflowRunsChangedEvent>>();
  readonly #extensionBuildErrorListeners = new Set<Listener<FalqExtensionBuildErrorEvent>>();
  readonly #eventListeners = new Set<Listener<FalqEvent>>();
  readonly #shellListeners = new Set<Listener<OrchestrationV2ShellStreamItem>>();
  readonly #configListeners = new Set<Listener<ServerConfigStreamEvent>>();
  readonly #machineListeners = new Set<Listener<ReadonlyArray<FalqMachine>>>();
  readonly #worktreeSetupListeners = new Set<Listener<FalqWorktreeSetupState>>();
  readonly #btwListeners = new Set<Listener<FalqBtwNotification>>();

  constructor(descriptor: ExecutionEnvironmentDescriptor, now: () => number = Date.now) {
    this.descriptor = descriptor;
    this.#now = now;
  }

  readonly nextSequence = (): number => ++this.#sequence;
  get sequence(): number { return this.#sequence; }
  now(): number { return this.#now(); }

  // ---- bootstrap and app events ----

  holdEvents(): void { this.#held ??= []; }
  releaseEvents(): void { const held = this.#held ?? []; this.#held = null; for (const { event } of held) this.#apply(event); }
  setCoalescer(coalescer: FalqRequestCoalescer | null): void { this.#coalescer = coalescer; }
  setActiveThreadSnapshot(threadId: string, snapshot: FalqThreadSnapshot): void { this.#lastActiveThread = { threadId, snapshot }; }

  hydrateFromBootstrap(bootstrap: FalqBootstrap): void {
    const wasEmpty = this.epoch === "";
    const previousCursor = this.cursors.get(FALQ_APP_CHANNEL);
    this.applyBootstrap(bootstrap, bootstrap.pending_turns, bootstrap.pending_requests);
    if (wasEmpty) this.epoch = "";
    if (previousCursor === undefined) this.cursors.delete(FALQ_APP_CHANNEL);
    else this.cursors.set(FALQ_APP_CHANNEL, previousCursor);
  }

  hydrateFromHotSnapshot(snapshot: {
    readonly epoch: string; readonly sequence: number;
    readonly projects: ReadonlyArray<unknown>; readonly threads: ReadonlyArray<unknown>;
    readonly threadBranches: Readonly<Record<string, string>>; readonly branchPrs: Readonly<Record<string, unknown>>;
    readonly activeThread?: { readonly threadId: string; readonly snapshot: unknown } | null;
    readonly extensions?: unknown; readonly models?: ReadonlyArray<unknown>; readonly harnesses?: ReadonlyArray<unknown>;
    readonly pending_turns?: ReadonlyArray<unknown>; readonly pending_requests?: ReadonlyArray<unknown>;
    readonly thread_pull_requests?: ReadonlyArray<unknown>; readonly waiting_thread_ids?: ReadonlyArray<unknown>;
    readonly project_t3_json?: Readonly<Record<string, unknown>>;
  }): void {
    if (this.epoch !== "") return;
    const raw: Record<string, unknown> = {
      epoch: snapshot.epoch, sequence: snapshot.sequence, projects: snapshot.projects, threads: snapshot.threads,
      thread_branches: snapshot.threadBranches, branch_prs: snapshot.branchPrs,
    };
    for (const k of ["extensions", "models", "harnesses", "pending_turns", "pending_requests", "thread_pull_requests", "waiting_thread_ids", "project_t3_json"] as const) {
      if (snapshot[k] != null) raw[k] = snapshot[k];
    }
    const decoded = tryDecode(parseFalqBootstrap, raw);
    if (decoded !== null) this.hydrateFromBootstrap(decoded);
    if (snapshot.activeThread != null) {
      const dt = tryDecode(parseFalqThreadSnapshot, snapshot.activeThread.snapshot);
      if (dt !== null) {
        const { threadId } = snapshot.activeThread;
        if (dt.thread != null && !this.#threads.has(threadId)) this.#threads.set(threadId, dt.thread);
        const model = this.openModel(threadId);
        if (model !== undefined) {
          model.load({ items: dt.items, pending: dt.pending_turns, cards: dt.pending_requests, queue: dt.queue, todos: dt.todos, held: [], since: [] });
          if (dt.context_tokens > 0) model.setContextUsage(dt.context_tokens);
          if (dt.deferred_turns !== undefined && dt.deferred_turns.length > 0) model.setDeferredTurns(dt.deferred_turns);
          model.setHistoryPagination(dt.has_more, dt.has_more ? String(dt.oldest_seq) : null);
          model.staleFromCache = true;
        }
        this.#lastActiveThread = { threadId, snapshot: dt };
      }
    }
  }

  exportHotSnapshot(options: { readonly maxThreads?: number; readonly activeThread?: FalqHotSnapshotV1["activeThread"] } = {}): FalqHotSnapshotV1 {
    const threadBranches: Record<string, string> = {};
    for (const [cwd, b] of this.#branches) if (b) threadBranches[cwd] = b;
    return {
      v: 1, savedAtMs: this.#now(), httpBaseUrl: this.httpBaseUrl ?? "", environmentId: this.descriptor.environmentId,
      epoch: this.epoch, sequence: this.cursors.get(FALQ_APP_CHANNEL)?.offset ?? 0,
      projects: this.projects(),
      threads: this.threads().toSorted((a, b) => b.updated_at - a.updated_at).slice(0, Math.max(1, options.maxThreads ?? 40)),
      threadBranches, branchPrs: Object.fromEntries(this.#wireBranchPrs),
      activeThread: options.activeThread ?? this.#lastActiveThread,
      extensions: this.#bootstrapExtensions, models: this.#catalog.models, harnesses: this.#catalog.harnesses,
      pending_turns: this.#wirePendingTurns, pending_requests: this.#wirePendingRequests,
      thread_pull_requests: this.#wireThreadPrLinks, waiting_thread_ids: [...this.#waitingThreads],
      project_t3_json: Object.fromEntries(this.#projectT3Json),
    };
  }

  applyBootstrap(bootstrap: FalqBootstrap, pending: ReadonlyArray<FalqTurn> = [], pendingRequests: ReadonlyArray<FalqPendingCard> = []): void {
    const epochChanged = this.epoch !== "" && this.epoch !== bootstrap.epoch;
    this.epoch = bootstrap.epoch;
    this.#sequence = epochChanged ? bootstrap.sequence : Math.max(this.#sequence, bootstrap.sequence);
    if (bootstrap.hostname !== "" || bootstrap.version !== "" || bootstrap.os !== "" || bootstrap.environment_id !== "" || typeof bootstrap.tailscale_peer === "boolean") {
      const fa = this.descriptor.capabilities.fileAttachments;
      this.descriptor = {
        ...this.descriptor,
        environmentId: bootstrap.environment_id.trim() !== "" && this.httpBaseUrl !== null ? falqEnvironmentId(this.httpBaseUrl, bootstrap.environment_id) : this.descriptor.environmentId,
        platform: bootstrap.os.trim() !== "" ? { ...this.descriptor.platform, os: falqPlatformOs(bootstrap.os) } : this.descriptor.platform,
        capabilities: typeof bootstrap.tailscale_peer === "boolean" && fa !== undefined
          ? { ...this.descriptor.capabilities, fileAttachments: { maxUploadBytes: fa.maxUploadBytes, ...(bootstrap.tailscale_peer ? { tailscalePeer: true as const } : {}) } }
          : this.descriptor.capabilities,
        ...(bootstrap.hostname.trim() !== "" ? { label: bootstrap.hostname.trim() } : {}),
        ...(bootstrap.version.trim() !== "" ? { serverVersion: bootstrap.version.trim() } : {}),
      };
    }
    const serverSettings = decodeFalqSettingsJson(bootstrap.settings_json);
    if (serverSettings !== null) this.#settings = serverSettings;

    this.#projects.clear();
    this.#projectIdentities.clear();
    let nextProjectFields: Record<string, FalqProjectFields> | null = null;
    for (const project of bootstrap.projects) {
      this.#projects.set(project.id, project);
      if (project.repository_identity != null) this.#projectIdentities.set(project.id, project.repository_identity);
      const meta = decodeFalqProjectUiMetaJson(project.ui_meta_json);
      if (meta !== null) (nextProjectFields ??= { ...this.#projectFields })[project.id] = meta;
    }
    if (nextProjectFields !== null) this.#projectFields = nextProjectFields;
    for (const [id, identity] of Object.entries(bootstrap.project_identities)) this.#projectIdentities.set(id, identity);

    this.#threads.clear();
    for (const { lineage, ...thread } of [...bootstrap.threads, ...bootstrap.child_threads]) {
      this.#threads.set(thread.id, thread);
      if (lineage != null) this.#lineage.set(thread.id, lineage);
      if ((thread.last_visited_at_ms ?? 0) > 0) this.#visitedAt.set(thread.id, Math.max(this.#visitedAt.get(thread.id) ?? 0, thread.last_visited_at_ms!));
      if (thread.limit_recovery !== undefined) this.#limitRecoveries.set(thread.id, falqLimitRecoveryFromWire(thread.limit_recovery));
      const lastRunId = thread.last_run_id ?? "";
      const lastRunCompletedAtMs = thread.last_run_completed_at_ms ?? 0;
      const mappedStatus = lastRunId !== "" ? (PERSISTED_RUN_STATUS[thread.last_run_status ?? ""] ?? (lastRunCompletedAtMs > 0 ? "completed" : undefined)) : undefined;
      if (mappedStatus !== undefined) {
        const requestedAtMs = (thread.last_run_requested_at_ms ?? 0) > 0 ? thread.last_run_requested_at_ms! : lastRunCompletedAtMs > 0 ? lastRunCompletedAtMs : thread.updated_at;
        const completedAtMs = lastRunCompletedAtMs > 0 ? lastRunCompletedAtMs : isOpenRun(mappedStatus) ? null : requestedAtMs;
        const err = thread.last_run_error ?? "";
        const lim = mappedStatus === "failed" && err !== "" ? parseUsageLimitFromText(err, completedAtMs ?? thread.updated_at) : { isUsageLimit: false, errorCode: null, resetAt: null };
        this.#activity.set(thread.id, {
          turnId: lastRunId, status: mappedStatus, requestedAtMs, completedAtMs, error: mappedStatus === "failed" && err !== "" ? err : null,
          ...(mappedStatus === "failed" ? { errorClass: lim.isUsageLimit ? ("usage_limit" as const) : ("provider_error" as const), errorCode: lim.errorCode, resetAt: lim.resetAt } : {}),
          request: null,
        });
      }
    }
    if (bootstrap.subagents.length > 0) this.setSubagents(bootstrap.subagents);
    for (const [id, task] of this.#subagents) {
      const row = this.#threads.get(id);
      if (row === undefined) continue;
      const h = row.harness || task.harness, m = row.model || task.model, t = row.title || task.title;
      if (h !== task.harness || m !== task.model || t !== task.title) this.#setTask({ ...task, harness: h, model: m, title: t });
    }
    for (const [cwd, branch] of Object.entries(bootstrap.thread_branches)) if (cwd !== "" && branch !== "" && branch !== "HEAD") this.#branches.set(folderKey(cwd), branch);
    for (const [cwd, pr] of Object.entries(bootstrap.branch_prs)) if (cwd !== "") { this.#wireBranchPrs.set(folderKey(cwd), pr); this.#setBranchPrFromWire(cwd, pr, false); }

    this.#projectT3Json.clear();
    this.#knownT3JsonProjects.clear();
    for (const p of bootstrap.projects) this.#knownT3JsonProjects.add(p.id);
    for (const [id, content] of Object.entries(bootstrap.project_t3_json)) if (id !== "") { this.#knownT3JsonProjects.add(id); this.#projectT3Json.set(id, content); }
    if (bootstrap.extensions != null) this.#bootstrapExtensions = bootstrap.extensions;

    this.#waitingThreads.clear();
    for (const id of bootstrap.waiting_thread_ids) if (id !== "") this.#waitingThreads.add(id);

    this.#wireThreadPrLinks = bootstrap.thread_pull_requests;
    this.#threadPrLinks.clear();
    const groupedPr = new Map<string, Array<ThreadPullRequestLink>>();
    for (const raw of bootstrap.thread_pull_requests) {
      const mapped = falqThreadPrLink(raw);
      if (mapped !== null && raw.thread_id !== "") {
        let list = groupedPr.get(raw.thread_id);
        if (!list) groupedPr.set(raw.thread_id, (list = []));
        list.push(mapped);
      }
    }
    for (const [id, links] of groupedPr) this.#threadPrLinks.set(id, links);

    this.#bootstrapTerminals = bootstrap.terminals;
    this.#runningTerminals.clear();
    for (const term of bootstrap.terminals) {
      if (!term.has_running_subprocess || term.status === "exited" || term.status === "closed") continue;
      const key = falqTerminalKey(term.id);
      if (key !== null) this.#runningTerminals.set(term.id, { threadId: key.threadId, terminalId: key.terminalId, label: term.label.trim() });
    }
    this.#localServers = { servers: bootstrap.local_servers, scannedAtMs: bootstrap.server_time_ms || this.#now() };
    this.#catalog = bootstrap;

    const allPending = new Map<string, FalqTurn>([...bootstrap.pending_turns, ...pending].map((t) => [t.id, t]));
    const pendingList = [...allPending.values()];
    this.#wirePendingTurns = pendingList;
    const running = new Set(pendingList.map((t) => t.thread_id));
    for (const [id, act] of this.#activity) if (isOpenRun(act.status) && !running.has(id)) this.#activity.delete(id);

    const allRequests = new Map<string, FalqPendingCard>([...bootstrap.pending_requests, ...pendingRequests].map((c) => [c.call_id, c]));
    this.#wirePendingRequests = [...allRequests.values()];
    const requestByThread = new Map<string, FalqPendingCard>();
    for (const card of allRequests.values()) {
      const tid = card.thread_id || pendingList.find((t) => t.id === card.turn_id)?.thread_id || threadIdOfTurn(card.turn_id, (id) => this.#threads.has(id)) || "";
      if (tid === "" || (requestByThread.get(tid)?.kind === "approval" && card.kind !== "approval")) continue;
      requestByThread.set(tid, card);
    }
    for (const turn of pendingList.toReversed()) {
      const card = requestByThread.get(turn.thread_id);
      const request = card === undefined ? null : { callId: card.call_id, kind: cardRequestKind(card), atMs: card.created_at || this.#now() };
      this.#activity.set(turn.thread_id, {
        turnId: turn.id,
        status: request !== null ? "waiting" : turn.phase === "queued" ? "queued" : turn.pending_call_id === "" ? "running" : "waiting",
        requestedAtMs: turn.created_at, completedAtMs: null, error: null, request,
      });
    }
    for (const [tid, card] of requestByThread) {
      if (!running.has(tid)) {
        this.#activity.set(tid, {
          turnId: card.turn_id, status: "waiting", requestedAtMs: card.created_at || this.#now(), completedAtMs: null, error: null,
          request: { callId: card.call_id, kind: cardRequestKind(card), atMs: card.created_at || this.#now() },
        });
      }
    }

    const held = this.#held ?? [];
    this.#held = null;
    const cursor = this.cursors.get(FALQ_APP_CHANNEL);
    if (cursor?.epoch !== bootstrap.epoch || cursor.offset < bootstrap.sequence) this.cursors.set(FALQ_APP_CHANNEL, { epoch: bootstrap.epoch, offset: bootstrap.sequence });
    for (const { event, cursor: at } of held) if (at.epoch === bootstrap.epoch && at.offset > bootstrap.sequence) this.#apply(event);

    for (const [id, model] of [...this.#models]) {
      const act = model.loaded ? model.activity() : undefined;
      const staleOpen = act !== undefined && isOpenRun(act.status) && !running.has(id);
      if (!epochChanged && !staleOpen) continue;
      if (!model.observed) { this.dropModel(id); continue; }
      if (staleOpen) {
        const rec = this.#activity.get(id);
        model.apply({ event: "turn_settled", data: { thread_id: id, turn_id: act.turnId, phase: rec?.status === "failed" ? "failed" : rec?.status === "interrupted" ? "cancelled" : "done", text: "", error: rec?.error ?? "", completed_at: rec?.completedAtMs ?? this.#now(), has_proposed_plan: false } });
      }
      this.reloadThread(id);
    }
    for (const id of this.#models.keys()) this.#syncModel(id);
    fire(this.#shellListeners, { kind: "snapshot", snapshot: this.shellSnapshot() });
    this.#emitConfig();
    this.#emitMachines();
    fire(this.#localServerListeners, this.#localServers);
    if (this.#bootstrapExtensions !== null) fire(this.#bootstrapExtensionsListeners, this.#bootstrapExtensions);
  }

  setPrChecks(host: string, repository: string, number: number, checks: unknown): void { this.#prChecks.set(prCheckKey(host, repository, number), { checks, updatedAtMs: this.#now() }); }
  prChecks(host: string | undefined, repository: string, number: number): unknown | undefined { return this.#prChecks.get(prCheckKey(host, repository, number))?.checks; }
  applyEvent(event: FalqEvent, cursor: FalqCursor): void { if (this.#held === null) this.#apply(event); else this.#held.push({ event, cursor }); }
  #apply(event: FalqEvent): void { this.#absorb(event); fire(this.#eventListeners, event); }
  listenEvents(listener: Listener<FalqEvent>): () => void { return sub(this.#eventListeners, listener); }

  #absorb(event: FalqEvent): void {
    switch (event.event) {
      case "thread_updated":
        this.#coalescer?.invalidate("/api/v1/threads/");
        if (event.data.lineage != null) this.setLineage([event.data.lineage]);
        if (event.data.pull_requests !== undefined) this.setThreadPullRequests(event.data.thread.id, event.data.pull_requests);
        return this.setThread(event.data.thread);
      case "thread_removed":
        this.#coalescer?.invalidate("/api/v1/threads/");
        return this.removeThread(event.data.thread_id);
      case "goal_updated":
        if (event.data.thread_id !== "") this.setThreadGoal(event.data.thread_id, event.data.goal);
        return;
      case "thread_limit_recovery_updated":
        if (event.data.thread_id !== "") this.setLimitRecovery(event.data.thread_id, falqLimitRecoveryFromWire(event.data.limit_recovery));
        return;
      case "terminal_updated": {
        const { terminal_id: wireId, kind, has_running_subprocess: running, label } = event.data;
        const key = falqTerminalKey(wireId);
        if (key === null) return;
        const prev = this.#runningTerminals.get(wireId);
        if (running && kind !== "closed" && kind !== "exited") {
          const next = { threadId: key.threadId, terminalId: key.terminalId, label: label.trim() };
          if (prev && prev.threadId === next.threadId && prev.terminalId === next.terminalId && prev.label === next.label) return;
          this.#runningTerminals.set(wireId, next);
        } else {
          if (prev === undefined) return;
          this.#runningTerminals.delete(wireId);
        }
        this.#models.get(key.threadId)?.setRunningTerminals(this.#runningTerminalsOf(key.threadId));
        this.#emitThread(key.threadId);
        return;
      }
      case "thread_wait_changed": {
        const { thread_id: id, waiting } = event.data;
        if (waiting === this.#waitingThreads.has(id)) return;
        if (waiting) this.#waitingThreads.add(id); else this.#waitingThreads.delete(id);
        this.#emitThread(id);
        return;
      }
      case "local_servers_updated": this.setLocalServers(event.data.servers, event.data.scanned_at_ms || this.#now()); return;
      case "preview_event": this.#coalescer?.invalidate("/api/v1/preview/"); return;
      case "peer_links_updated": this.#coalescer?.invalidate("/api/v1/peer-links"); return;
      case "device_state_updated": this.#coalescer?.invalidate("/api/v1/devices"); return;
      case "machine_status_changed":
        this.#catalog = { ...this.#catalog, machines: this.#catalog.machines.map((m) => (m.id === event.data.machine_id ? { ...m, status: event.data.status } : m)) };
        this.#emitMachines(); this.#emitConfig(); return;
      case "vcs_status_changed":
        this.#coalescer?.invalidate("/api/v1/git/");
        if (event.data.branch !== "") this.setBranch(event.data.cwd, event.data.branch);
        if (event.data.pr !== undefined) this.setBranchPrFromWire(event.data.cwd, event.data.pr);
        return;
      case "workspace_changed":
        this.invalidateProjectT3Json(event.data.workspace_id || undefined);
        this.#coalescer?.invalidate("/api/v1/workspace/file"); this.#coalescer?.invalidate("/api/v1/projects/"); this.#coalescer?.invalidate("/api/v1/git/status");
        return;
      case "pr_checks_updated":
        this.#coalescer?.invalidate("/api/v1/pull-requests/checks"); this.#coalescer?.invalidate("/api/v1/pull-requests/view");
        if (event.data.repository !== "" && event.data.number > 0 && event.data.checks !== undefined) {
          this.setPrChecks(event.data.host, event.data.repository, event.data.number, Array.isArray(event.data.checks) ? {
            ...(event.data.observedAt !== undefined ? { observedAt: event.data.observedAt } : {}),
            state: event.data.state || event.data.status || "open", checks: event.data.checks,
            ...(event.data.workflowApprovalsRequired !== undefined ? { workflowApprovalsRequired: event.data.workflowApprovalsRequired } : {}),
          } : event.data.checks);
        }
        return;
      case "extensions_reloaded": case "marks_updated": case "ext_kv_updated": case "ext_ui_updated":
      case "theme_updated": case "mode_open": case "ext_push_notice":
        fire(this.#extensionEventListeners, event); return;
      case "guest_message_added": this.#coalescer?.invalidate("/api/v1/threads/"); return;
      case "extensions_build_error": this.recordExtensionBuildError(event.data); fire(this.#extensionEventListeners, event); return;
      case "system_pressure_updated": this.setSystemPressure(event.data); return;
      case "routine_alert": this.pushRoutineAlert(event.data); return;
      case "workflow_runs_changed": this.#coalescer?.invalidate("/api/v1/workflows"); this.emitWorkflowRunsChanged(event.data); return;
      case "mcp_tools_changed": case "mcp_reloaded": this.#coalescer?.invalidate("/api/v1/mcp/"); this.#emitConfig(); return;
      case "mcp_progress": case "mcp_notification": this.#coalescer?.invalidate("/api/v1/mcp/"); return;
      case "phone_rpc_request": this.#coalescer?.invalidate("/api/v1/phone/"); return;
      case "doc_updated": this.#coalescer?.invalidate("/api/v1/docs"); return;
      case "memory_updated": this.#coalescer?.invalidate("/api/v1/memory/"); return;
      case "live_splice": this.#coalescer?.invalidate("/api/v1/live/"); fire(this.#liveSpliceListeners, event.data); return;
      case "plugin_prefs_updated": this.#coalescer?.invalidate("/api/v1/live/"); this.#coalescer?.invalidate("/api/v1/extensions/"); return;
      case "bg_task_killed": case "bg_task_still_running": case "in_turn_timer_fired": case "in_turn_timer_scheduled":
        if (event.data.thread_id) this.#emitThread(event.data.thread_id);
        return;
      case "pr_watch_triggered":
        this.#coalescer?.invalidate("/api/v1/pull-requests");
        if (event.data.thread_id) this.#emitThread(event.data.thread_id);
        return;
      case "schedule_created":
        this.#coalescer?.invalidate("/api/v1/routines");
        this.#emitConfig();
        return;
      case "thread_hibernated":
        if (event.data.thread_id) {
          this.#coalescer?.invalidate(`/api/v1/threads/${encodeURIComponent(event.data.thread_id)}`);
          this.#emitThread(event.data.thread_id);
        }
        return;
      case "config_reloaded": {
        this.#coalescer?.invalidate("/api/v1/bootstrap"); this.#coalescer?.invalidate("/api/v1/settings");
        const next = event.data.settings_json !== "" ? decodeFalqSettingsJson(event.data.settings_json) : null;
        if (next !== null) this.setSettings(next); else this.#emitConfig();
        return;
      }
      case "thread_issue_linked": {
        this.#coalescer?.invalidate("/api/v1/github/issues/"); this.#coalescer?.invalidate("/api/v1/threads/");
        const { thread_id: tid, issue_number: num, action } = event.data;
        if (tid !== "" && num > 0) {
          let issues = this.#threadLinkedIssues.get(tid);
          if (!issues) this.#threadLinkedIssues.set(tid, (issues = new Set()));
          if (action === "unlinked" || action === "removed") issues.delete(num); else issues.add(num);
          this.#emitThread(tid);
        }
        return;
      }
      case "thread_read": {
        const existing = this.#threads.get(event.data.thread_id);
        if (existing !== undefined) {
          const nextVisited = Math.max(existing.last_visited_at_ms ?? 0, event.data.updated_at_ms);
          if (existing.unread || nextVisited !== (existing.last_visited_at_ms ?? 0)) {
            this.#threads.set(event.data.thread_id, { ...existing, unread: false, last_visited_at_ms: nextVisited });
            this.#emitThread(event.data.thread_id);
          }
        }
        return;
      }
      case "worktree_setup": {
        const d = event.data;
        const known = this.#worktreeSetups.get(d.thread_id || d.worktree_path);
        const old = known?.terminalId === d.terminal_id ? known : undefined;
        this.#setWorktreeSetup({
          threadId: d.thread_id, worktreePath: d.worktree_path || old?.worktreePath || "",
          status: old?.status === "cancelled" ? old.status : d.status, error: d.error, updatedAtMs: this.#now(),
          projectId: d.project_id || old?.projectId || "", terminalId: d.terminal_id,
          startedAtMs: old?.startedAtMs ?? this.#now(), output: `${old?.output ?? ""}${d.chunk}`.slice(-MAX_SETUP_OUTPUT_CHARS),
          sequence: (old?.sequence ?? -1) + 1,
        });
        return;
      }
      case "btw_delta":
      case "btw_done": {
        const tid = event.data.thread_id;
        const model = tid !== "" ? this.#models.get(tid) : undefined;
        if (model !== undefined) { model.apply(event); return; }
        const state: FalqBtwTurnState = event.event === "btw_delta"
          ? { topicId: event.data.topic_id, turnId: event.data.turn_id, status: "streaming", answer: event.data.delta, injectText: "", error: "" }
          : {
              topicId: event.data.topic_id, turnId: event.data.turn_id,
              status: event.data.status === "cancelled" ? "cancelled" : event.data.status === "error" || event.data.error !== "" ? "error" : "complete",
              answer: event.data.answer, injectText: event.data.inject_text, error: event.data.error,
            };
        this.#emitBtw(tid, event, state);
        return;
      }
      case "subagent_started": return this.setSubagents([event.data]);
      case "subagent_progress": { const t = this.#subagents.get(event.data.task_id); if (t !== undefined) this.#setTask({ ...t, progress: event.data.progress }); return; }
      case "subagent_finished": return this.setSubagents([{ ...event.data, error_msg: event.data.error }]);
      case "project_updated": return this.setProject(event.data.project);
      case "project_removed": return this.removeProject(event.data.project_id);
      case "models_updated": return this.setModels(event.data.models);
      case "settings_updated": { const next = decodeFalqSettingsJson(event.data.settings_json); if (next !== null) this.setSettings(next); return; }
      case "harness_updated": if (event.data.commands !== undefined) this.setHarnessCommands(event.data.harness_id, event.data.commands); return;
      case "turn_started": {
        const { thread_id: tid, turn_id: turnId, prompt, created_at: atMs } = event.data;
        const model = this.#models.get(tid);
        if (model?.loaded) model.start(turnId, { text: prompt, atMs: atMs || this.#now() });
        this.#setActivity(tid, { turnId, status: "running", completedAtMs: null });
        return;
      }
      case "turn_settled": {
        this.#coalescer?.invalidate("/api/v1/threads/"); this.#coalescer?.invalidate("/api/v1/git/status");
        const { turn_id: turnId, phase, error, error_code: errorCode, reset_at: resetAt, completed_at: completedAt, has_proposed_plan: hasPlan } = event.data;
        const tid = event.data.thread_id || threadIdOfTurn(turnId, (id) => this.#threads.has(id));
        if (tid === null) return;
        const existing = this.activity(tid), stored = this.#activity.get(tid);
        const completedAtMs = (completedAt > 0 ? completedAt : null) ?? (existing?.turnId === turnId ? existing.completedAtMs : null) ?? (stored?.turnId === turnId ? stored.completedAtMs : null) ?? this.#now();
        const shouldMarkUnread = (this.#visitedAt.get(tid) ?? 0) < completedAtMs;
        const row = this.#threads.get(tid);
        if (row !== undefined && ((shouldMarkUnread && !row.unread) || (hasPlan && !row.has_proposed_plan))) {
          this.#threads.set(tid, { ...row, ...(shouldMarkUnread ? { unread: true } : {}), ...(hasPlan ? { has_proposed_plan: true } : {}) });
        }
        const model = this.#models.get(tid);
        if (model?.loaded) { const ma = model.activity(); if (ma !== undefined && isOpenRun(ma.status)) model.apply(event); }
        const failed = phase !== "done" && phase !== "cancelled";
        const parsedLimit = failed ? parseUsageLimitFromText(error, completedAtMs || this.#now()) : { isUsageLimit: false, errorCode: null, resetAt: null };
        const resolvedErrorCode = failed ? ((errorCode?.trim() || null) ?? parsedLimit.errorCode) : null;
        this.#setActivity(tid, {
          turnId, status: phase === "done" ? "completed" : phase === "cancelled" ? "interrupted" : "failed", completedAtMs,
          error: failed ? error : null,
          errorClass: failed ? (isUsageLimitErrorCode(resolvedErrorCode) || parsedLimit.isUsageLimit ? "usage_limit" : "provider_error") : null,
          errorCode: resolvedErrorCode,
          resetAt: failed ? (normalizeIsoDateTime(resetAt) ?? (parsedLimit.isUsageLimit ? parsedLimit.resetAt : null)) : null,
        });
        return;
      }
      case "proposed_plan": {
        const tid = event.data.thread_id || threadIdOfTurn(event.data.turn_id, (id) => this.#threads.has(id));
        const row = tid ? this.#threads.get(tid) : undefined;
        if (row !== undefined && !row.has_proposed_plan) { this.#threads.set(tid!, { ...row, has_proposed_plan: true }); this.#emitThread(tid!); }
        return;
      }
      case "request_resolved":
      case "card_resolved": {
        const tid = event.data.thread_id || threadIdOfTurn(event.data.turn_id, (id) => this.#threads.has(id));
        if (!tid) return;
        const model = this.#models.get(tid);
        if (model?.loaded && model.pendingRequest(event.data.call_id) !== undefined) model.apply(event);
        this.clearPendingRequest(tid, event.data.call_id);
        return;
      }
      case "confirm_requested": case "approval_pending": case "question_requested":
      case "secret_requested": case "link_requested": case "handoff_requested": {
        const rawTid = event.data.thread_id ?? "", rawTurnId = event.data.turn_id ?? "";
        const tid = rawTid || (rawTurnId !== "" ? threadIdOfTurn(rawTurnId, (id) => this.#threads.has(id)) : null);
        if (!tid) return;
        const kind: ProviderRequestKind | "user_input" = event.event === "confirm_requested" || event.event === "approval_pending"
          ? resolveApprovalKind(event.data.tool, event.data.request_kind) : "user_input";
        const model = this.#models.get(tid);
        if (model?.loaded && event.event !== "approval_pending") model.apply(event);
        this.#setActivity(tid, {
          turnId: rawTurnId || this.#activity.get(tid)?.turnId || "", status: "waiting", completedAtMs: null,
          request: { callId: event.data.call_id, kind, atMs: this.#now() },
        });
        return;
      }
      default: return;
    }
  }

  // ---- threads ----

  thread(id: string): FalqThread | undefined { return this.#threads.get(id); }
  threads(): ReadonlyArray<FalqThread> { return [...this.#threads.values()]; }

  setThread(row: FalqThread): void {
    const before = this.#threads.get(row.id);
    const localVisitedAt = this.#visitedAt.get(row.id) ?? 0;
    const effective = row.unread === true && !this.#explicitUnread.has(row.id) && localVisitedAt > 0 && row.updated_at <= localVisitedAt
      ? { ...row, unread: false, last_visited_at_ms: Math.max(row.last_visited_at_ms ?? 0, localVisitedAt) } : row;
    this.#threads.set(effective.id, effective);
    if (before?.unread === true && !effective.unread) { this.#explicitUnread.delete(effective.id); this.#markVisited(effective, 0); }
    this.#syncModel(effective.id);
    const subagent = this.#subagents.get(effective.id);
    if (subagent !== undefined) {
      const h = effective.harness || subagent.harness, m = effective.model || subagent.model, t = effective.title || subagent.title;
      if (h !== subagent.harness || m !== subagent.model || t !== subagent.title) this.#setTask({ ...subagent, harness: h, model: m, title: t });
    }
    if (before === undefined && findFalqProject(this.#projects.values(), effective.cwd) === null) {
      fire(this.#shellListeners, { kind: "project.updated", sequence: this.nextSequence(), project: this.projectShell(this.projectOf(effective)) });
    }
    this.#emitThread(effective.id);
  }

  setThreadGoal(threadId: string, goal: FalqGoal | null): void {
    const row = this.#threads.get(threadId);
    const goal_json = goal === null ? "" : JSON.stringify(goal);
    if (row === undefined || (row.goal_json ?? "") === goal_json) return;
    this.#threads.set(threadId, { ...row, goal_json });
    this.#syncModel(threadId); this.#emitThread(threadId);
  }

  removeThread(id: string): void {
    const row = this.#threads.get(id);
    if (row === undefined) return;
    this.#threads.delete(id); this.#activity.delete(id); this.#visitedAt.delete(id); this.#explicitUnread.delete(id);
    this.#lineage.delete(id); this.#limitRecoveries.delete(id); this.#guestShares.delete(id); this.#selections.delete(id); this.#worktreeSetups.delete(id);
    for (const [wireId, term] of this.#runningTerminals) if (term.threadId === id) this.#runningTerminals.delete(wireId);
    this.dropModel(id);
    fire(this.#shellListeners, { kind: "thread.removed", sequence: this.nextSequence(), location: row.archived ? "archive" : "active", threadId: ThreadId.make(id) });
  }

  visit(id: string, atMs: number): void {
    const row = this.#threads.get(id);
    if (row === undefined) return;
    this.#explicitUnread.delete(id);
    this.#markVisited(row, atMs);
    const expiredSnooze = row.snoozed_until_ms > 0 && row.snoozed_until_ms <= atMs;
    const nextVisited = Math.max(row.last_visited_at_ms ?? 0, this.#visitedAt.get(id) ?? atMs);
    if (row.unread || expiredSnooze || nextVisited !== (row.last_visited_at_ms ?? 0)) {
      this.#threads.set(id, { ...row, unread: false, ...(expiredSnooze ? { snoozed_until_ms: 0 } : {}), last_visited_at_ms: nextVisited });
    }
    this.#syncModel(id); this.#emitThread(id);
  }

  #markVisited(row: FalqThread, atMs: number): void {
    this.#visitedAt.set(row.id, Math.max(atMs, this.#visitedAt.get(row.id) ?? 0, row.last_visited_at_ms ?? 0, this.activity(row.id)?.completedAtMs ?? 0, this.#activity.get(row.id)?.completedAtMs ?? 0, row.updated_at));
  }

  markUnread(id: string): void {
    const row = this.#threads.get(id);
    if (row === undefined) return;
    this.#explicitUnread.add(id);
    const unreadAt = (this.activity(id)?.completedAtMs ?? row.updated_at) - 1;
    this.#visitedAt.set(id, unreadAt);
    this.#threads.set(id, { ...row, unread: true, last_visited_at_ms: Math.max(0, unreadAt) });
    this.#syncModel(id); this.#emitThread(id);
  }

  branchFor(cwd: string): string | null | undefined { return cwd === "" ? undefined : this.#branches.get(folderKey(cwd)); }
  setBranch(cwd: string, branch: string | null): void {
    if (cwd === "") return;
    const key = folderKey(cwd);
    const name = !branch || branch === "HEAD" ? null : branch;
    if (this.#branches.get(key) === name) return;
    const before = new Map(this.threads().map((r) => [r.id, this.#branchOf(r)]));
    this.#branches.set(key, name);
    for (const row of this.threads()) { if (this.#branchOf(row) !== before.get(row.id)) { this.#syncModel(row.id); this.#emitThread(row.id); } }
  }

  #branchOf(row: FalqThread): string | null {
    const own = this.#branches.get(folderKey(row.cwd));
    if (own !== undefined) return own;
    const found = findFalqProject(this.#projects.values(), row.cwd);
    return found?.path == null ? null : (this.#branches.get(folderKey(found.project.cwd)) ?? null);
  }

  #runningTerminalsOf(threadId: string): ReadonlyArray<FalqRunningTerminal> {
    const out: Array<FalqRunningTerminal> = [];
    for (const t of this.#runningTerminals.values()) if (t.threadId === threadId) out.push({ terminalId: t.terminalId, label: t.label });
    return out;
  }

  #extras(row: FalqThread): FalqThreadExtras {
    const tasks = this.#tasksOf(row.id);
    const modelSelection = this.selection(row) ?? falqModelSelection(row.harness, row.model, row.model_options_json);
    const pullRequests = this.#threadPrLinks.get(row.id);
    const branchPullRequest = this.#branchPrOf(row);
    return {
      branch: this.#branchOf(row),
      runningSubagentCount: tasks.filter(({ status }) => status === "running").length,
      pendingBackgroundTasks: pendingBackgroundTasksOf(tasks, modelSelection.instanceId, this.#runningTerminalsOf(row.id)),
      blockedOnThreadWait: this.#waitingThreads.has(row.id),
      requestedAtMs: this.activity(row.id)?.requestedAtMs,
      hasActionableProposedPlan: (row.has_proposed_plan ?? false) || this.#models.get(row.id)?.hasProposedPlan() === true,
      goal: falqGoalFromJson(row.goal_json),
      ...(pullRequests !== undefined ? { pullRequests } : {}),
      ...(branchPullRequest !== undefined ? { branchPullRequest } : {}),
    };
  }

  clearPendingRequest(threadId: string, callId?: string): void {
    const cur = this.#activity.get(threadId);
    if (cur?.request != null && (callId === undefined || cur.request.callId === callId)) {
      this.#activity.set(threadId, { ...cur, status: isOpenRun(cur.status) ? "running" : cur.status, request: null });
      this.#emitThread(threadId);
    }
  }

  setThreadPullRequests(threadId: string, rawLinks: ReadonlyArray<FalqThreadPrLink>): void {
    this.#threadPrLinks.set(threadId, rawLinks.flatMap((r) => { const m = falqThreadPrLink(r); return m === null ? [] : [m]; }));
    this.#syncModel(threadId); this.#emitThread(threadId);
  }
  threadPullRequests(threadId: string): ReadonlyArray<ThreadPullRequestLink> { return this.#threadPrLinks.get(threadId) ?? NO_PR_LINKS; }

  setBranchPullRequest(cwd: string, pr: ThreadLinkedPullRequest | null, emit = true): void {
    if (cwd === "") return;
    const key = folderKey(cwd);
    const prev = this.#branchPrs.get(key) ?? null;
    if (prev === pr || (prev !== null && pr !== null && prev.projectId === pr.projectId && prev.repository === pr.repository && prev.number === pr.number && prev.url === pr.url)) return;
    this.#branchPrs.set(key, pr);
    if (!emit) return;
    for (const row of this.threads()) if (folderKey(row.cwd) === key) { this.#syncModel(row.id); this.#emitThread(row.id); }
  }

  #setBranchPrFromWire(cwd: string, pr: { readonly number: number; readonly url: string } | null | undefined, emit: boolean): void {
    if (cwd === "") return;
    if (pr == null || pr.number <= 0 || pr.url === "") { this.#wireBranchPrs.delete(folderKey(cwd)); this.setBranchPullRequest(cwd, null, emit); return; }
    const project = findFalqProject(this.#projects.values(), cwd)?.project;
    if (project === undefined) return;
    const id = this.#projectIdentities.get(project.id) ?? project.repository_identity;
    const repository = (id && id.owner !== "" && id.name !== "" ? `${id.owner}/${id.name}` : "") || (/github\.com\/([^/]+\/[^/]+)\/pull\//.exec(pr.url)?.[1] ?? "");
    if (repository !== "") this.setBranchPullRequest(cwd, { projectId: ProjectId.make(project.id), repository, number: pr.number, url: pr.url }, emit);
  }

  setBranchPrFromWire(cwd: string, pr: { readonly number: number; readonly url: string } | null | undefined): void { this.#setBranchPrFromWire(cwd, pr, true); }
  projectT3Json(projectId: string): { readonly known: boolean; readonly content: string | null } {
    return this.#knownT3JsonProjects.has(projectId) ? { known: true, content: this.#projectT3Json.get(projectId) ?? null } : { known: false, content: null };
  }
  invalidateProjectT3Json(projectId?: string): void {
    if (projectId) { this.#knownT3JsonProjects.delete(projectId); this.#projectT3Json.delete(projectId); }
    else { this.#knownT3JsonProjects.clear(); this.#projectT3Json.clear(); }
  }

  bootstrapExtensions(): unknown { return this.#bootstrapExtensions; }
  listenBootstrapExtensions(l: Listener<unknown>): () => void { return sub(this.#bootstrapExtensionsListeners, l, () => this.#bootstrapExtensions); }
  listenLiveSplices(l: Listener<FalqLiveSpliceEvent>): () => void { return sub(this.#liveSpliceListeners, l); }
  listenExtensionEvents(l: Listener<FalqExtensionEvent>): () => void { return sub(this.#extensionEventListeners, l); }

  #branchPrOf(row: FalqThread): ThreadLinkedPullRequest | null | undefined {
    const own = this.#branchPrs.get(folderKey(row.cwd));
    if (own !== undefined) return own;
    const found = findFalqProject(this.#projects.values(), row.cwd);
    return found?.path == null ? undefined : this.#branchPrs.get(folderKey(found.project.cwd));
  }

  bootstrapTerminals(): ReadonlyArray<FalqTerminal> { return this.#bootstrapTerminals; }
  localServers(): FalqLocalServerSnapshot { return this.#localServers; }
  setLocalServers(servers: ReadonlyArray<FalqLocalServer>, scannedAtMs: number): void { this.#localServers = { servers, scannedAtMs }; fire(this.#localServerListeners, this.#localServers); }
  listenLocalServers(l: Listener<FalqLocalServerSnapshot>): () => void { return sub(this.#localServerListeners, l, () => this.#localServers); }
  projectIdentity(projectId: string): FalqProjectIdentity | undefined { return this.#projectIdentities.get(projectId); }

  threadShell(row: FalqThread): OrchestrationV2ThreadShell {
    return {
      ...falqThreadShell(row, this.projectOf(row), this.activity(row.id), this.#visitedAt.get(row.id), this.#lineage.get(row.id), this.selection(row), this.#guestShares.get(row.id), this.#extras(row)),
      limitRecovery: this.#limitRecoveries.get(row.id) ?? null,
    };
  }

  // ---- families ----

  setLineage(lineages: ReadonlyArray<FalqLineage>): void {
    for (const l of lineages) {
      const k = this.#lineage.get(l.thread_id);
      this.#lineage.set(l.thread_id, l);
      if (k && k.parent_thread_id === l.parent_thread_id && k.is_side_chat === l.is_side_chat && k.forked_from_turn_id === l.forked_from_turn_id && k.worktree_path === l.worktree_path && k.worktree_branch === l.worktree_branch) continue;
      this.#syncModel(l.thread_id); this.#emitThread(l.thread_id);
    }
  }
  lineage(id: string): FalqLineage | undefined { return this.#lineage.get(id); }

  setSubagents(tasks: ReadonlyArray<Pick<FalqSubagent, "task_id"> & Partial<FalqSubagent>>): void {
    for (const task of tasks) {
      const { task_id: id, status = "running" } = task;
      const known = this.#subagents.get(id), row = this.#threads.get(id);
      const parentThreadId = task.parent_thread_id || known?.parentThreadId || "";
      this.#setTask({
        id, parentThreadId, prompt: task.prompt || known?.prompt || row?.title || "",
        status: TASK_STATUS[status] ?? "failed", progress: known?.progress ?? "", result: task.result_text || task.error_msg || "",
        startedAtMs: known?.startedAtMs ?? row?.created_at ?? this.#now(),
        completedAtMs: status === "running" ? null : (known?.completedAtMs ?? row?.updated_at ?? this.#now()),
        harness: task.harness || row?.harness || known?.harness || "", model: task.model || row?.model || known?.model || "", title: task.title || row?.title || known?.title || "",
      });
      if (parentThreadId !== "" && !this.#lineage.has(id)) {
        this.setLineage([{ thread_id: id, parent_thread_id: parentThreadId, root_thread_id: this.#lineage.get(parentThreadId)?.root_thread_id || parentThreadId, relationship: "subagent", is_side_chat: false, forked_from_turn_id: "", worktree_path: "", worktree_branch: "" }]);
      }
    }
  }

  #setTask(task: FalqSubagentState): void {
    const before = this.#subagents.get(task.id);
    this.#subagents.set(task.id, task);
    this.#models.get(task.parentThreadId)?.setSubagents(this.#tasksOf(task.parentThreadId));
    if (before?.status === task.status && before.parentThreadId === task.parentThreadId) return;
    this.#emitThread(task.parentThreadId);
    if (before !== undefined && before.parentThreadId !== task.parentThreadId) this.#emitThread(before.parentThreadId);
  }
  readonly #tasksOf = (threadId: string) => [...this.#subagents.values()].filter((t) => t.parentThreadId === threadId);

  // ---- agent settings & open threads ----

  selection(row: FalqThread): ModelSelection | undefined {
    const chosen = this.#selections.get(row.id);
    if (chosen === undefined) return undefined;
    const { harness, model, model_options_json } = falqModelFields(chosen);
    const rowOptions = (row.model_options_json ?? "{}").trim() || "{}";
    if (harness !== (row.harness || harness) || model !== row.model || (rowOptions !== "{}" && rowOptions !== model_options_json)) return undefined;
    return chosen;
  }
  select(id: string, selection: ModelSelection): void { this.#selections.set(id, selection); this.#syncModel(id); }

  activity(id: string): FalqThreadActivity | undefined {
    const model = this.#models.get(id);
    return (model?.loaded ? model.activity() : undefined) ?? this.#activity.get(id);
  }

  #setActivity(id: string, change: Partial<FalqThreadActivity> & Pick<FalqThreadActivity, "turnId" | "status">): void {
    const previous = this.#activity.get(id);
    const requestedAtMs = (previous?.turnId === change.turnId ? previous.requestedAtMs : undefined) ?? this.#now();
    if (!this.#visitedAt.has(id)) this.#visitedAt.set(id, requestedAtMs - 1);
    this.#activity.set(id, { requestedAtMs, completedAtMs: null, error: null, request: null, ...change });
    this.#emitThread(id);
  }

  model(id: string): FalqThreadModel | undefined { return this.#models.get(id); }

  openModel(id: string): FalqThreadModel | undefined {
    const existing = this.#models.get(id);
    if (existing !== undefined) { this.#models.delete(id); this.#models.set(id, existing); return existing; }
    const row = this.#threads.get(id);
    if (row === undefined) return undefined;
    const model = new FalqThreadModel({
      thread: this.#appThread(row), cwd: row.cwd, contextWindow: this.#contextWindow(row), goal: falqGoalFromJson(row.goal_json),
      attachments: this.attachments, nextSequence: this.nextSequence, now: this.#now,
      onUnknownTurn: () => this.hooks.onUnknownTurn(id), onSettled: (turnId) => this.hooks.onTurnSettled(id, turnId),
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
    model.dispose(); this.#models.delete(id); this.hooks.onModelDropped(id); this.cursors.delete(falqThreadChannel(id));
  }
  reloadThread(id: string): void { if (this.#models.get(id)?.loaded === true) this.hooks.onReload(id); }

  updateModel(id: string, change: (model: FalqThreadModel) => void): void {
    const model = this.#models.get(id);
    if (model === undefined) return;
    const before = this.#activity.get(id);
    change(model);
    const after = model.loaded ? model.activity() : this.#activity.get(id);
    if (after !== undefined && (before?.turnId !== after.turnId || before.status !== after.status || before.request?.callId !== after.request?.callId)) {
      if ((before !== undefined && isOpenRun(before.status)) || isOpenRun(after.status)) {
        if (!this.#visitedAt.has(id)) this.#visitedAt.set(id, after.requestedAtMs - 1);
      } else if (before === undefined) {
        const row = this.#threads.get(id);
        if (row !== undefined && !row.unread) this.#visitedAt.set(id, Math.max(this.#visitedAt.get(id) ?? 0, row.last_visited_at_ms ?? 0, after.completedAtMs ?? 0, row.updated_at));
      }
      this.#activity.set(id, after);
      this.#emitThread(id);
    }
  }

  #appThread(row: FalqThread) {
    return {
      ...falqAppThread(row, this.projectOf(row), this.#visitedAt.get(row.id), this.activity(row.id)?.completedAtMs ?? null, this.#lineage.get(row.id), this.selection(row), this.#guestShares.get(row.id), this.#extras(row)),
      limitRecovery: this.#limitRecoveries.get(row.id) ?? null,
    };
  }
  #contextWindow(row: FalqThread): number | null { const size = this.#catalog.models.find((m) => m.id === row.model)?.context_length ?? 0; return size > 0 ? size : null; }
  #syncModel(id: string): void { const row = this.#threads.get(id); if (row !== undefined) this.#models.get(id)?.setThread(this.#appThread(row), row.cwd, this.#contextWindow(row), falqGoalFromJson(row.goal_json)); }

  // ---- projects ----

  projects(): ReadonlyArray<FalqProject> { return [...this.#projects.values()]; }
  project(id: string): FalqProject | undefined { return this.#projects.get(id); }
  projectOf(row: FalqThread): FalqProject { return findFalqProject(this.#projects.values(), row.cwd)?.project ?? falqFolderProject(row.cwd, row.created_at); }

  setProject(project: FalqProject): void {
    this.#projects.set(project.id, project);
    const meta = decodeFalqProjectUiMetaJson(project.ui_meta_json);
    if (meta !== null) this.#projectFields = { ...this.#projectFields, [project.id]: meta };
    this.#emitProjects();
  }
  removeProject(id: string): void { if (this.#projects.delete(id)) this.#emitProjects(); }
  #emitProjects(): void { for (const id of this.#models.keys()) this.#syncModel(id); fire(this.#shellListeners, { kind: "snapshot", snapshot: this.shellSnapshot() }); }

  projectShells(threads: Iterable<FalqThread>): ReadonlyArray<OrchestrationProjectShell> {
    const projects = new Map(this.#projects);
    for (const row of threads) { const p = this.projectOf(row); if (!projects.has(p.id)) projects.set(p.id, p); }
    return [...projects.values()].map((p) => this.projectShell(p));
  }
  projectShell(project: FalqProject): OrchestrationProjectShell {
    return falqProjectShell(project, this.#projectFields[project.id], this.#projectIdentities.get(project.id), this.#catalog.scratch_workspace_root);
  }
  get projectFields(): FalqProjectFieldsById { return this.#projectFields; }
  setProjectFields(fields: FalqProjectFieldsById): void { this.#projectFields = fields; this.#emitProjects(); }
  changeProjectFields(id: string, change: FalqProjectFields): void { this.setProjectFields({ ...this.#projectFields, [id]: { ...this.#projectFields[id], ...change } }); }

  // ---- subscriptions & misc state ----

  shellSnapshot() {
    const active = this.threads().filter((r) => !r.archived);
    return { schemaVersion: 1, snapshotSequence: this.#sequence, eventLogId: this.epoch, projects: this.projectShells(active), threads: active.map((r) => this.threadShell(r)), archivedThreads: [] };
  }
  listenShell(listener: Listener<OrchestrationV2ShellStreamItem>, resume?: { readonly afterSequence?: number; readonly eventLogId?: string }): () => void {
    const canResume = resume?.eventLogId !== undefined && resume.eventLogId === this.epoch && this.epoch !== "" && resume.afterSequence !== undefined && resume.afterSequence >= this.#sequence;
    if (!canResume) listener({ kind: "snapshot", snapshot: this.shellSnapshot() });
    listener({ kind: "synchronized", eventLogId: this.epoch });
    return sub(this.#shellListeners, listener);
  }

  setModels(models: FalqBootstrap["models"]): void { this.#catalog = { ...this.#catalog, models }; this.#emitConfig(); }
  machines(): ReadonlyArray<FalqMachine> { return this.#catalog.machines; }
  machine(id: string): FalqMachine | undefined { return this.machines().find((m) => m.id === id); }
  machineEnvironments(): ReadonlyArray<FalqMachineEnvironment> { return falqMachineEnvironments(this.machines()); }
  machineIdOfThread(threadId: string): string { return this.#threads.get(threadId)?.machine_id || FALQ_LOCAL_MACHINE; }
  threadsOn(machineId: string): ReadonlyArray<FalqThread> { return this.threads().filter((r) => (r.machine_id || FALQ_LOCAL_MACHINE) === machineId); }
  projectsOn(machineId: string): ReadonlyArray<FalqProject> { return this.projects().filter((r) => (r.machine_id || FALQ_LOCAL_MACHINE) === machineId); }
  listenMachines(l: Listener<ReadonlyArray<FalqMachine>>): () => void { return sub(this.#machineListeners, l, () => this.machines()); }

  worktreeSetup(threadId: string): FalqWorktreeSetupState | undefined { return this.#worktreeSetups.get(threadId) ?? this.#worktreeSetups.get(this.#threads.get(threadId)?.cwd ?? ""); }
  cancelWorktreeSetup(state: FalqWorktreeSetupState): void { this.#setWorktreeSetup({ ...state, status: "cancelled", updatedAtMs: this.#now(), sequence: state.sequence + 1 }); }
  #setWorktreeSetup(state: FalqWorktreeSetupState): void {
    const key = state.threadId || state.worktreePath;
    if (key !== "") this.#worktreeSetups.set(key, state);
    if (state.threadId !== "") this.#models.get(state.threadId)?.setWorktreeSetup(state);
    fire(this.#worktreeSetupListeners, state);
  }
  worktreeSetups(): ReadonlyArray<FalqWorktreeSetupState> { return [...this.#worktreeSetups.values()]; }
  listenWorktreeSetup(l: Listener<FalqWorktreeSetupState>): () => void { return sub(this.#worktreeSetupListeners, l); }
  listenBtw(l: Listener<FalqBtwNotification>): () => void { return sub(this.#btwListeners, l); }

  clones(): ReadonlyArray<FalqClone> { return [...this.#clones.values()]; }
  clone(projectId: string): FalqClone | undefined { return this.#clones.get(projectId); }
  setClone(clone: FalqClone): void { this.#clones.set(clone.snapshot.projectId, clone); fire(this.#cloneListeners, this.clones()); }
  listenClones(l: Listener<ReadonlyArray<FalqClone>>): () => void { return sub(this.#cloneListeners, l, () => this.clones()); }

  guestShare(threadId: string): ThreadGuestShare | null { return this.#guestShares.get(threadId) ?? null; }
  setGuestShare(threadId: string, share: ThreadGuestShare | null): void { this.#guestShares.set(threadId, share); this.#syncModel(threadId); this.#emitThread(threadId); }

  get isSocketConnected(): boolean { return this.#socketConnected; }
  setSocketConnected(connected: boolean): void { if (this.#socketConnected !== connected) { this.#socketConnected = connected; fire(this.#socketConnectedListeners, connected); } }
  listenSocketConnected(l: Listener<boolean>): () => void { return sub(this.#socketConnectedListeners, l); }

  systemPressure(): Record<string, unknown> | null { return this.#systemPressure; }
  setSystemPressure(p: Record<string, unknown>): void { this.#systemPressure = p; fire(this.#systemPressureListeners, p); }
  listenSystemPressure(l: Listener<Record<string, unknown>>): () => void { return sub(this.#systemPressureListeners, l); }

  routineAlerts(): ReadonlyArray<FalqRoutineAlertEvent> { return this.#routineAlerts; }
  pushRoutineAlert(a: FalqRoutineAlertEvent): void { this.#routineAlerts.push(a); if (this.#routineAlerts.length > 50) this.#routineAlerts.splice(0, this.#routineAlerts.length - 50); fire(this.#routineAlertListeners, a); }
  listenRoutineAlerts(l: Listener<FalqRoutineAlertEvent>): () => void { return sub(this.#routineAlertListeners, l); }

  emitWorkflowRunsChanged(d: FalqWorkflowRunsChangedEvent): void { fire(this.#workflowRunsChangedListeners, d); }
  listenWorkflowRunsChanged(l: Listener<FalqWorkflowRunsChangedEvent>): () => void { return sub(this.#workflowRunsChangedListeners, l); }

  extensionBuildErrors(): ReadonlyArray<FalqExtensionBuildErrorEvent> { return this.#extensionBuildErrors; }
  recordExtensionBuildError(e: FalqExtensionBuildErrorEvent): void { this.#extensionBuildErrors.push(e); if (this.#extensionBuildErrors.length > 50) this.#extensionBuildErrors.splice(0, this.#extensionBuildErrors.length - 50); fire(this.#extensionBuildErrorListeners, e); }
  listenExtensionBuildErrors(l: Listener<FalqExtensionBuildErrorEvent>): () => void { return sub(this.#extensionBuildErrorListeners, l); }
  threadLinkedIssues(threadId: string): ReadonlyArray<number> { return Array.from(this.#threadLinkedIssues.get(threadId) ?? []); }

  limitRecovery(threadId: string): OrchestrationV2LimitRecovery | null { return this.#limitRecoveries.get(threadId) ?? null; }
  setLimitRecovery(threadId: string, recovery: OrchestrationV2LimitRecovery | null): void {
    if (JSON.stringify(this.#limitRecoveries.get(threadId) ?? null) === JSON.stringify(recovery)) return;
    if (recovery === null) this.#limitRecoveries.delete(threadId); else this.#limitRecoveries.set(threadId, recovery);
    this.#models.get(threadId)?.setLimitRecovery(recovery);
    this.#syncModel(threadId); this.#emitThread(threadId);
  }

  get settings(): FalqSettings { return this.#settings; }
  setSettings(settings: FalqSettings): void { this.#settings = settings; this.#emitConfig(); }
  setHarnesses(harnesses: FalqBootstrap["harnesses"]): void { this.#catalog = { ...this.#catalog, harnesses }; this.#emitConfig(); }
  setHarnessCommands(harnessId: string, commands: ReadonlyArray<FalqHarnessCommand>): void {
    this.#catalog = { ...this.#catalog, harness_commands: { ...this.#catalog.harness_commands, [normHarness(harnessId)]: commands } };
    this.#emitConfig();
  }
  mergeHarnessCommands(byHarness: Readonly<Record<string, ReadonlyArray<FalqHarnessCommand>>>): void {
    const entries = Object.entries(byHarness);
    if (entries.length === 0) return;
    const next: Record<string, ReadonlyArray<FalqHarnessCommand>> = { ...this.#catalog.harness_commands };
    for (const [id, cmds] of entries) next[normHarness(id)] = cmds;
    this.#catalog = { ...this.#catalog, harness_commands: next };
    this.#emitConfig();
  }

  setWorkspaceCatalog(cwd: string, catalog: FalqHarnessCatalog): void {
    const targetCwd = (catalog.cwd || cwd).trim();
    if (targetCwd === "") return;
    const checkedAt = new Date(this.#now()).toISOString();
    const globalCommands = catalog.commands ?? this.#catalog.commands;
    const topLevelSkills = catalog.skills !== undefined
      ? falqSkillsFromCommands(catalog.skills.map((s) => ({
          id: s.name.startsWith("skill:") ? s.name : `skill:${s.name}`, description: s.description, owner: s.source,
          ...(s.path !== "" ? { path: s.path } : {}), ...(s.scope !== "" ? { scope: s.scope } : {}),
        })))
      : falqSkillsFromCommands(globalCommands);
    const merged: Record<string, ReadonlyArray<FalqHarnessCommand>> = { ...this.#catalog.harness_commands };
    for (const [id, cmds] of Object.entries(catalog.harness_commands ?? {})) merged[normHarness(id)] = cmds;
    const putSnap = (rawId: string, skills = topLevelSkills) => {
      const id = normHarness(rawId);
      let byCwd = this.#workspaceSnapshots.get(id);
      if (!byCwd) this.#workspaceSnapshots.set(id, (byCwd = new Map()));
      byCwd.set(targetCwd, { cwd: targetCwd, checkedAt, slashCommands: falqSlashCommands(id, globalCommands, merged), skills });
    };
    if (catalog.harnesses.length > 0) {
      for (const e of catalog.harnesses) {
        if (e.commands.length > 0) merged[normHarness(e.harness_id)] = e.commands;
        putSnap(e.harness_id, e.skills.length > 0 ? falqSkillsFromCommands(e.skills) : topLevelSkills);
      }
    } else for (const h of this.#catalog.harnesses) putSnap(h.id);
    this.#catalog = { ...this.#catalog, harness_commands: merged };
    this.#emitConfig();
  }

  setProviderUsageLimits(raw: Record<string, unknown> | null | undefined): void {
    if (!raw || typeof raw !== "object") return;
    let changed = false;
    if (raw.providers && typeof raw.providers === "object" && !Array.isArray(raw.providers)) {
      const next = { ...this.#usageLimitsByProvider };
      for (const [id, lim] of Object.entries(raw.providers as Record<string, unknown>)) {
        if (lim && typeof lim === "object" && !Array.isArray(lim)) { next[id] = lim as ServerProviderUsageLimits; changed = true; }
      }
      this.#usageLimitsByProvider = next;
    }
    if (Array.isArray(raw.sources)) { this.#usageLimitSources = raw.sources as ReadonlyArray<UsageLimitSourceSnapshot>; changed = true; }
    if (changed) this.#emitConfig();
  }

  #editors(): ReadonlyArray<EditorId> {
    const host = this.httpBaseUrl === null ? "" : new URL(this.httpBaseUrl).hostname;
    return (host === "localhost" || host === "[::1]" || /^127(?:\.\d+){3}$/.test(host)) && this.#catalog.projects_dir !== "" ? FALQ_EDITOR_IDS : [];
  }

  config(): ServerConfig {
    const { environmentName } = this.#settings;
    const workspaceSnapshots: Record<string, ReadonlyArray<ServerProviderWorkspaceSnapshot>> = {};
    for (const [id, byCwd] of this.#workspaceSnapshots) if (byCwd.size > 0) workspaceSnapshots[id] = [...byCwd.values()];
    return falqServerConfig({
      descriptor: typeof environmentName === "string" && environmentName.trim() !== "" ? { ...this.descriptor, label: environmentName.trim() } : this.descriptor,
      bootstrap: this.#catalog, workspaceSnapshots, usageLimitsByProvider: this.#usageLimitsByProvider, usageLimitSources: this.#usageLimitSources,
      settings: this.#settings, editors: this.#editors(), cwd: this.projects()[0]?.cwd ?? "",
    });
  }

  listenConfig(l: Listener<ServerConfigStreamEvent>): () => void { return sub(this.#configListeners, l, () => ({ version: 1 as const, type: "snapshot" as const, config: this.config() })); }
  #emitMachines(): void { if (this.#machineListeners.size > 0) fire(this.#machineListeners, this.machines()); }
  #emitBtw(threadId: string, event: FalqBtwEvent, state: FalqBtwTurnState): void { if (this.#btwListeners.size > 0) fire(this.#btwListeners, { threadId, event, state }); }
  #emitConfig(): void { if (this.#configListeners.size > 0) fire(this.#configListeners, { version: 1, type: "snapshot", config: this.config() }); }
  #emitThread(id: string): void {
    const row = this.#threads.get(id);
    if (row !== undefined && this.#shellListeners.size > 0) {
      fire(this.#shellListeners, { kind: "thread.updated", sequence: this.nextSequence(), location: row.archived ? "archive" : "active", thread: this.threadShell(row) });
    }
  }
}

export const projectIdOf = (project: FalqProject) => ProjectId.make(project.id);
