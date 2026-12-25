/**
 * What this client knows of one Falq server: the bootstrap snapshot kept current by `app:events`.
 * It outlives connections, so a reconnect resumes from its cursors instead of loading again.
 */
import { ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ExecutionEnvironmentDescriptor } from "@t3tools/contracts/environment";
import type { OrchestrationProjectShell } from "@t3tools/contracts/orchestrationProject";
import type {
  OrchestrationV2ShellStreamItem,
  OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";
import type { ServerConfig, ServerConfigStreamEvent } from "@t3tools/contracts/server";

import {
  falqAppThread,
  falqFolderProject,
  type FalqThreadActivity,
  falqProjectShell,
  falqServerConfig,
  falqThreadShell,
  findFalqProject,
  isOpenRun,
} from "./mapping.ts";
import type { FalqCursor, FalqCursors } from "./socket.ts";
import { FalqThreadModel } from "./thread.ts";
import {
  FALQ_APP_CHANNEL,
  type FalqBootstrap,
  type FalqEvent,
  type FalqProject,
  type FalqThread,
  falqThreadChannel,
  type FalqTurn,
  threadIdOfTurn,
} from "./wire.ts";

export interface FalqStoreHooks {
  /** A turn this client was not told about is running on an open thread. */
  readonly onUnknownTurn: (threadId: string) => void;
  /** An open thread's turn ended, so its changed files can be read. */
  readonly onTurnSettled: (threadId: string, turnId: string) => void;
  /** The thread's history is let go of, so its channel need not be followed. */
  readonly onModelDropped: (threadId: string) => void;
}

export const NO_HOOKS: FalqStoreHooks = {
  onUnknownTurn: () => {},
  onTurnSettled: () => {},
  onModelDropped: () => {},
};

type Listener<Item> = (item: Item) => void;

/** Idle thread histories kept so that going back to a thread is immediate. */
const KEPT_THREADS = 8;

export class FalqStore {
  readonly cursors: FalqCursors = new Map();
  descriptor: ExecutionEnvironmentDescriptor;
  hooks: FalqStoreHooks = NO_HOOKS;
  /** The epoch of the bootstrap this holds; empty until there is one to trust. */
  epoch = "";

  readonly #now: () => number;
  readonly #projects = new Map<string, FalqProject>();
  readonly #threads = new Map<string, FalqThread>();
  readonly #activity = new Map<string, FalqThreadActivity>();
  readonly #visitedAt = new Map<string, number>();
  readonly #models = new Map<string, FalqThreadModel>();
  readonly #shellListeners = new Set<Listener<OrchestrationV2ShellStreamItem>>();
  readonly #configListeners = new Set<Listener<ServerConfigStreamEvent>>();
  #catalog: Pick<FalqBootstrap, "models" | "harnesses" | "commands" | "server_time_ms"> = {
    models: [],
    harnesses: [],
    commands: [],
    server_time_ms: 0,
  };
  /** Starts at the clock, so it stays ahead of any number an earlier page load handed out. */
  #sequence: number;
  /** App events that arrive while a bootstrap is being read; null when none is. */
  #held: Array<{ readonly event: FalqEvent; readonly cursor: FalqCursor }> | null = null;

  constructor(descriptor: ExecutionEnvironmentDescriptor, now: () => number = Date.now) {
    this.descriptor = descriptor;
    this.#now = now;
    this.#sequence = now();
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

  applyBootstrap(bootstrap: FalqBootstrap, pending: ReadonlyArray<FalqTurn>): void {
    this.epoch = bootstrap.epoch;
    this.#projects.clear();
    for (const project of bootstrap.projects) this.#projects.set(project.id, project);
    this.#threads.clear();
    for (const thread of bootstrap.threads) this.#threads.set(thread.id, thread);
    this.#catalog = bootstrap;
    const running = new Set(pending.map((turn) => turn.thread_id));
    for (const [threadId, activity] of this.#activity) {
      if (isOpenRun(activity.status) && !running.has(threadId)) this.#activity.delete(threadId);
    }
    // A thread runs its oldest pending turn, so that one is written last.
    for (const turn of pending.toReversed()) {
      this.#activity.set(turn.thread_id, {
        turnId: turn.id,
        status:
          turn.phase === "queued" ? "queued" : turn.pending_call_id === "" ? "running" : "waiting",
        requestedAtMs: turn.created_at,
        completedAtMs: null,
        error: null,
        request: null,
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
    for (const id of this.#models.keys()) this.#syncModel(id);
    this.#emitShell({ kind: "snapshot", snapshot: this.shellSnapshot() });
    this.#emitConfig();
  }

  applyEvent(event: FalqEvent, cursor: FalqCursor): void {
    if (this.#held === null) this.#apply(event);
    else this.#held.push({ event, cursor });
  }

  #apply(event: FalqEvent): void {
    switch (event.event) {
      case "thread_updated":
        return this.setThread(event.data.thread);
      case "project_updated":
        return this.setProject(event.data.project);
      case "project_removed":
        return this.removeProject(event.data.project_id);
      case "models_updated":
        return this.setModels(event.data.models);
      case "turn_started": {
        const { thread_id: threadId, turn_id: turnId } = event.data;
        const model = this.#models.get(threadId);
        if (model?.loaded) {
          if (model.turns.some((turn) => turn.id === turnId)) model.start(turnId, null);
          // Its prompt is only in Falq's list of running turns.
          else this.hooks.onUnknownTurn(threadId);
        }
        this.#setActivity(threadId, { turnId, status: "running", completedAtMs: null });
        return;
      }
      case "turn_settled": {
        const { turn_id: turnId, phase, error } = event.data;
        const threadId = threadIdOfTurn(turnId, (id) => this.#threads.has(id));
        if (threadId === null) return;
        this.#setActivity(threadId, {
          turnId,
          status: phase === "done" ? "completed" : phase === "cancelled" ? "interrupted" : "failed",
          completedAtMs: this.#now(),
          error: phase === "failed" ? error : null,
        });
        return;
      }
      case "approval_pending":
      case "question_requested":
      case "secret_requested": {
        const { thread_id: threadId, turn_id: turnId, call_id: callId } = event.data;
        this.#setActivity(threadId, {
          turnId,
          status: "waiting",
          completedAtMs: null,
          request: {
            callId,
            kind: event.event === "approval_pending" ? "command" : "user_input",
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
    const known = this.#threads.has(row.id);
    this.#threads.set(row.id, row);
    this.#syncModel(row.id);
    // A thread in a folder no project covers brings that folder's own entry with it.
    if (!known && findFalqProject(this.#projects.values(), row.cwd) === null) {
      this.#emitShell({
        kind: "project.updated",
        sequence: this.nextSequence(),
        project: falqProjectShell(this.projectOf(row)),
      });
    }
    this.#emitThread(row.id);
  }

  removeThread(id: string): void {
    const row = this.#threads.get(id);
    if (row === undefined) return;
    this.#threads.delete(id);
    this.#activity.delete(id);
    this.#visitedAt.delete(id);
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
    this.#visitedAt.set(id, Math.max(atMs, this.#visitedAt.get(id) ?? 0));
    this.#syncModel(id);
    this.#emitThread(id);
  }

  threadShell(row: FalqThread): OrchestrationV2ThreadShell {
    return falqThreadShell(
      row,
      this.projectOf(row),
      this.activity(row.id),
      this.#visitedAt.get(row.id),
    );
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
      nextSequence: this.nextSequence,
      now: this.#now,
      onUnknownTurn: () => this.hooks.onUnknownTurn(id),
      onSettled: (turnId) => this.hooks.onTurnSettled(id, turnId),
    });
    this.#models.set(id, model);
    for (const [other, candidate] of this.#models) {
      if (this.#models.size <= KEPT_THREADS) break;
      if (other !== id && !candidate.observed) this.dropModel(other);
    }
    return model;
  }

  dropModel(id: string): void {
    if (!this.#models.delete(id)) return;
    this.hooks.onModelDropped(id);
    // Its history starts over with the next model.
    this.cursors.delete(falqThreadChannel(id));
  }

  /** Runs `change` on an open thread and reports its new status to the sidebar. */
  updateModel(id: string, change: (model: FalqThreadModel) => void): void {
    const model = this.#models.get(id);
    if (model === undefined) return;
    const before = this.activity(id);
    change(model);
    const after = this.activity(id);
    if (
      after !== undefined &&
      (before?.turnId !== after.turnId ||
        before.status !== after.status ||
        before.request?.callId !== after.request?.callId)
    ) {
      if (!this.#visitedAt.has(id)) this.#visitedAt.set(id, after.requestedAtMs - 1);
      this.#activity.set(id, after);
      this.#emitThread(id);
    }
  }

  #appThread(row: FalqThread) {
    return falqAppThread(
      row,
      this.projectOf(row),
      this.#visitedAt.get(row.id),
      this.activity(row.id)?.completedAtMs ?? null,
    );
  }

  #syncModel(id: string): void {
    const row = this.#threads.get(id);
    if (row !== undefined) this.#models.get(id)?.setThread(this.#appThread(row), row.cwd);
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
    return [...projects.values()].map(falqProjectShell);
  }

  // ---- subscriptions ----

  shellSnapshot() {
    const active = this.threads().filter((row) => !row.archived);
    return {
      schemaVersion: 1,
      snapshotSequence: this.nextSequence(),
      eventLogId: this.epoch,
      projects: this.projectShells(active),
      threads: active.map((row) => this.threadShell(row)),
      archivedThreads: [],
    };
  }

  listenShell(listener: Listener<OrchestrationV2ShellStreamItem>): () => void {
    listener({ kind: "snapshot", snapshot: this.shellSnapshot() });
    listener({ kind: "synchronized", eventLogId: this.epoch });
    this.#shellListeners.add(listener);
    return () => void this.#shellListeners.delete(listener);
  }

  setModels(models: FalqBootstrap["models"]): void {
    this.#catalog = { ...this.#catalog, models };
    this.#emitConfig();
  }

  config(): ServerConfig {
    return falqServerConfig({
      descriptor: this.descriptor,
      bootstrap: this.#catalog,
      cwd: this.projects()[0]?.cwd ?? "",
    });
  }

  listenConfig(listener: Listener<ServerConfigStreamEvent>): () => void {
    listener({ version: 1, type: "snapshot", config: this.config() });
    this.#configListeners.add(listener);
    return () => void this.#configListeners.delete(listener);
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
