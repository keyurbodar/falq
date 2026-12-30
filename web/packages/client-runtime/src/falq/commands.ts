/** The app's thread commands as Falq API calls. */
import type { ChatAttachment } from "@falq/contracts/chatAttachment";
import { ComposerContextRecord, type OrchestrationMessageContext } from "@falq/contracts/composerContext";
import type { MessageId } from "@falq/contracts/baseSchemas";
import {
  parseGoalCommand, sameThreadGroup,
  type OrchestrationV2Command, type OrchestrationV2ServerCommand, type OrchestrationV2ThreadLaunchInput, type ThreadGroup,
} from "@falq/contracts/orchestrationV2";
import type { ModelSelection } from "@falq/contracts/modelSelection";
import type { ProviderInteractionMode, RuntimeMode } from "@falq/contracts/providerPolicy";
import { projectComposerContextForProvider } from "@falq/shared/composerContextReferences";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type { FalqClient, FalqConfirmInput, FalqLimitRecoverySetInput, FalqThreadPatch } from "./client.ts";
import { falqRejection, type FalqRequestError, FalqUnsupportedError, isMissingRoute } from "./errors.ts";
import {
  FALQ_BUILTIN_HARNESS, falqConfigOverrides, falqGoalFromJson, falqModelFields, falqThreadModes,
  falqThreadWorktreePath, falqWorktreePath, isFolderProjectId, isOpenRun, toFalqModes,
} from "./mapping.ts";
import { openFalqGuestShare } from "./guests.ts";
import { isLocalFalqMachine } from "./machines.ts";
import { type FalqOrganization, falqOrganization, falqTags, falqTagsJson } from "./organize.ts";
import type { FalqStore } from "./store.ts";
import { falqLimitRecoveryFromWire, falqQuestionAnswer } from "./thread.ts";
import type { FalqPrompt } from "./turns.ts";
import type { FalqGoal, FalqProject, FalqQueuedMessage, FalqThread } from "./wire.ts";

export type FalqCommandError = FalqRequestError | FalqUnsupportedError;
const isContextRecord = Schema.is(ComposerContextRecord);

interface OutgoingMessage {
  readonly messageId: MessageId;
  readonly text: string;
  readonly attachments: ReadonlyArray<ChatAttachment>;
  readonly context?: OrchestrationMessageContext | undefined;
}

const promptText = (m: OutgoingMessage) => projectComposerContextForProvider({ text: m.text, records: (m.context?.records ?? []).filter(isContextRecord) });
const blobIds = (m: Pick<OutgoingMessage, "attachments">) => m.attachments.map((a) => a.id);

export interface FalqCommandContext {
  readonly client: FalqClient;
  readonly store: FalqStore;
  readonly delivered: Set<string>;
}

const requireThread = ({ store }: FalqCommandContext, id: string) =>
  Effect.suspend(() => {
    const row = store.thread(id);
    return row === undefined ? Effect.fail(falqRejection(`Falq has no thread '${id}'.`)) : Effect.succeed(row);
  });

export const updateFalqThread = Effect.fnUntraced(function* (context: FalqCommandContext, id: string, patch: FalqThreadPatch) {
  const { thread } = yield* context.client.updateThread(id, patch);
  if (thread != null) context.store.setThread(thread);
});

const promptOf = ({ store }: FalqCommandContext, m: OutgoingMessage, attachments = m.attachments): FalqPrompt => ({
  messageId: m.messageId, text: m.text, attachments, ...(m.context === undefined ? {} : { context: m.context }), atMs: store.now(),
});

const sendMessage = Effect.fnUntraced(function* (
  context: FalqCommandContext, threadId: string, message: OutgoingMessage, selection: ModelSelection | undefined,
) {
  const { client, store } = context;
  const row = yield* requireThread(context, threadId);
  const { interactionMode, runtimeMode } = falqThreadModes(row);
  const turnId = `turn:${threadId}:${message.messageId}`;
  const sent = store.model(threadId)?.turns.some((turn) => turn.id === turnId) ?? false;
  const effectiveSelection = selection ?? store.selection(row);
  const overrides = falqConfigOverrides(effectiveSelection);
  store.openModel(threadId);
  store.updateModel(threadId, (model) => model.send(turnId, promptOf(context, message), effectiveSelection));
  yield* client.send(threadId, {
    prompt: promptText(message), op_id: message.messageId,
    ...(selection === undefined ? {} : falqModelFields(selection)),
    interaction_mode: toFalqModes(interactionMode, runtimeMode).interaction_mode ?? "default",
    attachment_ids: blobIds(message),
    ...(overrides === undefined ? {} : { config_overrides: overrides }),
  }).pipe(Effect.tapError(() => Effect.sync(() => { if (!sent) store.updateModel(threadId, (m) => m.unsend(turnId)); })));
});

const once = <E>({ delivered }: FalqCommandContext, messageId: string, deliver: Effect.Effect<void, E>) =>
  Effect.suspend(() => {
    if (delivered.has(messageId)) return Effect.void;
    delivered.add(messageId);
    return deliver.pipe(Effect.tapError(() => Effect.sync(() => delivered.delete(messageId))));
  }).pipe(Effect.uninterruptible);

const steerMessage = (context: FalqCommandContext, threadId: string, message: OutgoingMessage) =>
  once(context, message.messageId, Effect.gen(function* () {
    const { client, store } = context;
    const text = promptText(message);
    const prompt = promptOf(context, message, []);
    store.updateModel(threadId, (m) => m.steering(text, prompt));
    const reply = yield* client.steer(threadId, { prompt: text, op_id: message.messageId })
      .pipe(Effect.tapError(() => Effect.sync(() => store.updateModel(threadId, (m) => m.steered(prompt, null)))));
    store.updateModel(threadId, (m) => {
      m.steered(prompt, reply.steered ? reply.turn_id : null);
      if (!reply.steered) m.send(reply.turn_id, prompt);
    });
  }));

const queueMessage = (context: FalqCommandContext, threadId: string, message: OutgoingMessage, selection: ModelSelection | undefined) =>
  once(context, message.messageId, Effect.gen(function* () {
    const { client, store } = context;
    const { interactionMode, runtimeMode } = falqThreadModes(yield* requireThread(context, threadId));
    const row = yield* client.enqueue(threadId, {
      content: promptText(message), attachments_json: JSON.stringify(blobIds(message)),
      ...(selection === undefined ? {} : falqModelFields(selection)), ...toFalqModes(interactionMode, runtimeMode),
    });
    store.updateModel(threadId, (m) => m.queued(row, promptOf(context, message)));
  }));

const interruptCompactionIfRunning = ({ client, store }: FalqCommandContext, threadId: string) =>
  Effect.gen(function* () {
    if (store.model(threadId)?.hasRunningCompaction() !== true) return;
    yield* client.overrideCompaction(threadId).pipe(
      Effect.asVoid,
      Effect.catchIf((e) => e._tag === "FalqUnsupportedError" || isMissingRoute(e), () => Effect.void),
    );
    store.updateModel(threadId, (m) => m.interruptCompaction());
  });

const stopTurn = (context: FalqCommandContext, threadId: string, holdQueue: boolean) =>
  Effect.gen(function* () {
    yield* interruptCompactionIfRunning(context, threadId);
    yield* context.client.abort(threadId, { hold_queue: holdQueue })
      .pipe(Effect.asVoid, Effect.catchIf((e) => e.code === "rejected", () => Effect.void));
  });

const COMPACT = /^\/compact(?:\s+([\s\S]*))?$/i;

const goalWithStatus = (g: NonNullable<ReturnType<typeof falqGoalFromJson>>, status: string): FalqGoal => ({
  objective: g.objective, status,
  ...(g.tokensUsed !== undefined ? { tokens_used: g.tokensUsed } : {}),
  ...(g.tokenBudget !== undefined ? { token_budget: g.tokenBudget } : {}),
  ...(g.timeUsedSeconds !== undefined ? { time_used_seconds: g.timeUsedSeconds } : {}),
  ...(g.checks !== undefined ? { checks: g.checks } : {}),
  ...(g.lastCheck !== undefined ? { last_check: g.lastCheck } : {}),
  ...(g.resumeOnWake === true ? { resume_on_wake: true } : {}),
});

const dispatchMessage = Effect.fnUntraced(function* (
  context: FalqCommandContext, command: Extract<OrchestrationV2Command, { type: "message.dispatch" }>,
) {
  const { client, store } = context;
  const { threadId } = command;
  const activity = store.activity(threadId);
  const running = activity !== undefined && (activity.status === "starting" || activity.status === "running" || activity.status === "waiting");
  if (command.modelSelection !== undefined) {
    const row = yield* requireThread(context, threadId);
    const { harness, model, model_options_json } = falqModelFields(command.modelSelection);
    store.select(threadId, command.modelSelection);
    if (row.harness !== harness || row.model !== model || (row.model_options_json ?? "{}") !== model_options_json) {
      yield* updateFalqThread(context, threadId, { harness, model, model_options_json });
    }
  }
  const own = (store.thread(threadId)?.harness || FALQ_BUILTIN_HARNESS) === FALQ_BUILTIN_HARNESS;
  const compact = own && command.attachments.length === 0 ? COMPACT.exec(command.text.trim()) : null;
  if (compact !== null) { yield* client.compactThread(threadId, compact[1]?.trim() ?? ""); return; }
  const goalCommand = parseGoalCommand(command);
  if (goalCommand !== null) {
    const existingGoal = falqGoalFromJson(store.thread(threadId)?.goal_json);
    if (goalCommand.type === "set") store.setThreadGoal(threadId, { objective: goalCommand.objective, status: "active" });
    else if (goalCommand.type === "clear") store.setThreadGoal(threadId, null);
    else if ((goalCommand.type === "pause" || goalCommand.type === "resume") && existingGoal !== null) {
      store.setThreadGoal(threadId, goalWithStatus(existingGoal, goalCommand.type === "pause" ? "paused" : "active"));
    }
  }
  yield* interruptCompactionIfRunning(context, threadId);
  const { type: mode } = command.dispatchMode;
  if (running && (command.deliveryIntent === "restart" || mode === "restart_active")) {
    const held = store.model(threadId)?.queueHeld === true;
    yield* stopTurn(context, threadId, true);
    yield* sendMessage(context, threadId, command, command.modelSelection);
    if (!held) yield* resumeQueue(context, threadId);
    return;
  }
  if (running) {
    return yield* mode === "queue_after_active" || command.attachments.length > 0
      ? queueMessage(context, threadId, command, command.modelSelection)
      : steerMessage(context, threadId, command);
  }
  yield* sendMessage(context, threadId, command, command.modelSelection);
});

// ---- follow-ups ----

const resumeQueue = ({ client, store }: FalqCommandContext, threadId: string) =>
  client.resumeQueue(threadId).pipe(
    Effect.map(({ items, held }) => {
      store.updateModel(threadId, (m) => {
        m.apply({ event: "queue_held", data: { thread_id: threadId, held } });
        m.apply({ event: "queue_updated", data: { thread_id: threadId, items } });
      });
      return true;
    }),
    Effect.catchIf(isMissingRoute, () => Effect.succeed(false)),
  );

type QueueCommand = Extract<OrchestrationV2Command, { type: "queued-run.edit" | "queued-run.cancel" | "queued-run.reorder" | "queued-run.start" | "queued-message.promote-to-steer" | "queue.resume" }>;
const queueIdOf = (threadId: string, runId: string) => (runId.startsWith(`turn:${threadId}:`) ? runId.slice(`turn:${threadId}:`.length) : runId);
const showQueue = ({ store }: FalqCommandContext, threadId: string, items: ReadonlyArray<FalqQueuedMessage>) =>
  store.updateModel(threadId, (m) => m.apply({ event: "queue_updated", data: { thread_id: threadId, items } }));

const promote = Effect.fnUntraced(function* ({ client, store }: FalqCommandContext, threadId: string, queueId: string) {
  const model = store.model(threadId);
  const row = model?.queue.find(({ id }) => id === queueId);
  const prompt = model?.queuedPrompt(queueId);
  const steers = row !== undefined && prompt !== undefined;
  if (steers) store.updateModel(threadId, (c) => c.steering(row.content, prompt));
  const reply = yield* client.promoteQueued(threadId, queueId)
    .pipe(Effect.tapError(() => Effect.sync(() => { if (steers) store.updateModel(threadId, (c) => c.steered(prompt, null)); })));
  if (!steers) return;
  store.updateModel(threadId, (c) => c.steered(prompt, reply.mode === "steered" ? (store.activity(threadId)?.turnId ?? null) : null));
});

const changeQueue = Effect.fnUntraced(function* (context: FalqCommandContext, command: QueueCommand) {
  const { client, store } = context;
  const { threadId } = command;
  switch (command.type) {
    case "queued-run.edit": {
      const id = queueIdOf(threadId, command.runId);
      const before = store.model(threadId)?.queuedPrompt(id);
      const message: OutgoingMessage = {
        messageId: (before?.messageId ?? id) as MessageId, text: command.text,
        attachments: command.attachments ?? before?.attachments ?? [], context: command.context ?? before?.context,
      };
      const content = promptText(message);
      const { items } = yield* client.updateQueued(threadId, id, {
        content,
        ...(command.attachments === undefined ? {} : { attachments_json: JSON.stringify(blobIds(message)) }),
        ...(command.modelSelection === undefined ? {} : { model: falqModelFields(command.modelSelection).model }),
      });
      store.updateModel(threadId, (m) => m.queued({ id, content }, promptOf(context, message)));
      return showQueue(context, threadId, items);
    }
    case "queued-run.reorder": {
      const { items } = yield* client.updateQueued(threadId, queueIdOf(threadId, command.runId), {
        reorder: true, ...(command.beforeRunId === null ? {} : { before_id: queueIdOf(threadId, command.beforeRunId) }),
      });
      return showQueue(context, threadId, items);
    }
    case "queued-run.cancel": {
      const id = queueIdOf(threadId, command.runId);
      yield* client.deleteQueued(threadId, id);
      return showQueue(context, threadId, store.model(threadId)?.queue.filter((r) => r.id !== id) ?? []);
    }
    case "queued-run.start": return yield* promote(context, threadId, queueIdOf(threadId, command.runId));
    case "queued-message.promote-to-steer": return yield* promote(context, threadId, queueIdOf(threadId, command.queuedRunId));
    case "queue.resume": {
      if (yield* resumeQueue(context, threadId)) return;
      const [first] = (yield* client.queue(threadId)).items;
      if (first !== undefined) yield* promote(context, threadId, first.id);
    }
  }
});

// ---- creating threads ----

const requireProject = ({ store }: FalqCommandContext, id: string) =>
  Effect.suspend(() => {
    if (isFolderProjectId(id)) {
      const row = store.threads().find((t) => store.projectOf(t).id === id);
      if (row !== undefined) return Effect.succeed(store.projectOf(row));
    }
    const project = store.project(id);
    return project === undefined ? Effect.fail(falqRejection(`Falq has no project '${id}'.`)) : Effect.succeed(project);
  });

export const createFalqWorktree = Effect.fnUntraced(function* (
  { client }: Pick<FalqCommandContext, "client">, repo: string,
  input: { readonly branch: string; readonly create: boolean; readonly baseRef?: string | undefined },
) {
  const path = falqWorktreePath(repo, input.branch);
  const { worktrees } = yield* client.gitWorktrees(repo);
  if (worktrees.some((t) => t.path === path && t.branch.endsWith(input.branch))) return path;
  if (input.create && (yield* client.gitBranches(repo)).branches.some((b) => b.name === input.branch)) {
    return yield* falqRejection(`A branch named '${input.branch}' already exists.`);
  }
  yield* client.gitCreateWorktree({ repo_dir: repo, path, branch: input.branch, ...(input.baseRef === undefined ? {} : { base_ref: input.baseRef }) });
  return path;
});

function isMoreSpecificCwd(candidate: string, base: string): boolean {
  if (candidate === "" || candidate === base) return false;
  const nc = candidate.replace(/\/+$/, "");
  const nb = base.replace(/\/+$/, "");
  if (nc === nb) return false;
  return nb === "" || nb === "/" ? nc !== "" && nc !== "/" : nc.startsWith(`${nb}/`);
}

export const createFalqThread = Effect.fnUntraced(function* (
  context: FalqCommandContext,
  input: {
    readonly id: string; readonly title: string; readonly cwd: string; readonly modelSelection: ModelSelection;
    readonly runtimeMode: RuntimeMode; readonly interactionMode: ProviderInteractionMode; readonly machineId: string; readonly group?: ThreadGroup | undefined;
  },
) {
  const nowMs = context.store.now();
  const row: FalqThread = {
    id: input.id, title: input.title, cwd: input.cwd, ...falqModelFields(input.modelSelection),
    machine_id: input.machineId, interaction_mode: "default", runtime_mode: "full-access",
    ...toFalqModes(input.interactionMode, input.runtimeMode),
    status: "idle", brief: "", provider_session_ids_json: "{}",
    created_at: context.store.thread(input.id)?.created_at ?? nowMs, updated_at: nowMs,
    pinned: false, archived: false, settled: false, snoozed_until_ms: 0, unread: false,
    tags_json: falqTagsJson({ tags_json: "[]" }, { organize: { group: input.group } }),
    last_visited_at_ms: 0, last_run_id: "", last_run_status: "", last_run_requested_at_ms: 0, last_run_completed_at_ms: 0, last_run_error: "", has_proposed_plan: false,
  };
  const reply = yield* context.client.createThread(row);
  const existing = context.store.thread(input.id);
  const canonical = reply.thread ?? row;
  context.store.setThread(existing !== undefined && isMoreSpecificCwd(existing.cwd, canonical.cwd) ? { ...canonical, cwd: existing.cwd } : canonical);
  context.store.select(input.id, input.modelSelection);
});

const threadFolder = (project: FalqProject, worktreePath: string | null) => worktreePath ?? project.cwd;

export const launchFalqThread = Effect.fnUntraced(function* (
  context: FalqCommandContext, input: Omit<OrchestrationV2ThreadLaunchInput, "commandId">,
) {
  const project = yield* requireProject(context, input.projectId);
  const id = input.threadId ?? crypto.randomUUID();
  if (input.threadId !== undefined && context.store.machineEnvironments().length > 0 && context.store.thread(id) === undefined) {
    const { thread } = yield* context.client.thread(id);
    if (thread != null) context.store.setThread(thread);
  }
  const existing = context.store.thread(id);
  const strategy = input.workspaceStrategy;
  const targetMachineId = existing?.machine_id ?? project.machine_id;
  if (existing === undefined || (strategy.type === "worktree" && existing.cwd === project.cwd)) {
    if (existing !== undefined && (yield* context.client.timeline(id, 0, 1)).items.length > 0) {
      return yield* falqRejection("Falq cannot move a thread to a worktree once it has started.");
    }
    let cwd = strategy.type === "existing_worktree" ? strategy.worktreePath : project.cwd;
    if (strategy.type === "worktree") {
      const { baseRef } = strategy;
      const branch = strategy.branch ?? `falq/${id.slice(0, 8)}`;
      const resolvedBase = strategy.startFromOrigin === true && baseRef !== undefined && !baseRef.startsWith("origin/") ? `origin/${baseRef}` : baseRef;
      if (!isLocalFalqMachine(targetMachineId)) {
        const wtPath = `${project.cwd.replace(/\/+$/, "")}-wt-${id.slice(0, 8)}`;
        const created = yield* context.client.machineGitWorktree(targetMachineId, {
          op: "create", cwd: project.cwd, path: wtPath, branch, ...(resolvedBase !== undefined ? { base_ref: resolvedBase } : {}),
        }).pipe(Effect.catchIf(isMissingRoute, () => context.client.gitCreateWorktree({
          repo_dir: project.cwd, path: wtPath, branch, ...(resolvedBase !== undefined ? { base_ref: resolvedBase } : {}), machine_id: targetMachineId,
        }).pipe(Effect.as({ ok: true, path: wtPath, error: "" }))));
        if (!created.ok) return yield* falqRejection(created.error || "Failed to create worktree on remote machine.");
        cwd = created.path || wtPath;
      } else {
        cwd = yield* createFalqWorktree(context, project.cwd, { branch, create: true, baseRef: resolvedBase });
      }
      context.store.setBranch(cwd, branch);
    }
    yield* createFalqThread(context, { ...input, id, cwd, title: existing?.title ?? input.title, machineId: project.machine_id });
  }
  if (input.initialMessage !== undefined) {
    yield* sendMessage(context, id, { ...input.initialMessage, messageId: input.initialMessage.messageId ?? (crypto.randomUUID() as MessageId) }, input.modelSelection);
  }
  return { threadId: id, resumed: existing !== undefined };
});

// ---- requests, fork, rollback, workspace, guests ----

const DECISIONS = {
  accept: "accept", acceptForSession: "accept_for_session", acceptAlways: "accept_always", decline: "decline", cancel: "cancel",
} as const satisfies Record<string, NonNullable<FalqConfirmInput["decision"]>>;

const respond = Effect.fnUntraced(function* (
  context: FalqCommandContext, command: Extract<OrchestrationV2Command, { type: "runtime-request.respond" }>,
) {
  const { client, store } = context;
  const { threadId, requestId, decision, feedback, answers = {} } = command;
  if (decision !== undefined) {
    const approved = decision !== "decline" && decision !== "cancel";
    yield* client.confirm(threadId, { call_id: requestId, approved, decision: DECISIONS[decision], ...(feedback === undefined ? {} : { feedback }) });
    if (decision === "cancel") yield* stopTurn(context, threadId, true);
    store.updateModel(threadId, (m) => m.answer(requestId, approved ? "resolved" : "declined"));
    store.clearPendingRequest(threadId, requestId);
    return;
  }
  const asked = store.model(threadId)?.pendingRequest(requestId);
  yield* client.answer(threadId, { call_id: requestId, ...falqQuestionAnswer(asked?.kind === "question" ? asked.question : "", answers) });
  store.updateModel(threadId, (m) => m.answer(requestId, "resolved", answers));
  store.clearPendingRequest(threadId, requestId);
});

const turnAt = (s: Extract<OrchestrationV2Command, { type: "thread.fork" }>["sourcePoint"]) =>
  s.type === "run" ? s.runId : s.type === "checkpoint" ? s.checkpointId : undefined;

const forkThread = Effect.fnUntraced(function* (
  { client, store }: FalqCommandContext, command: Extract<OrchestrationV2Command, { type: "thread.fork" }>,
) {
  const { sourceThreadId, targetThreadId, title } = command;
  if (store.thread(targetThreadId) !== undefined) return;
  const sideChat = command.sideChat === true;
  const turnId = turnAt(command.sourcePoint);
  const lineage = {
    thread_id: targetThreadId, parent_thread_id: sourceThreadId,
    root_thread_id: store.lineage(sourceThreadId)?.root_thread_id || sourceThreadId,
    relationship: "fork", is_side_chat: sideChat, forked_from_turn_id: turnId ?? "", worktree_path: "", worktree_branch: "",
  };
  const source = store.thread(sourceThreadId);
  const optimistic = source !== undefined;
  if (optimistic) {
    const nowMs = store.now();
    const inheritedSelection = store.selection(source);
    store.setLineage([lineage]);
    store.setThread({
      ...source, id: targetThreadId, title: title !== undefined && title.trim() !== "" ? title.trim() : source.title,
      created_at: nowMs, updated_at: nowMs, pinned: false, archived: false, settled: false, snoozed_until_ms: 0, unread: false,
    });
    if (inheritedSelection !== undefined) store.select(targetThreadId, inheritedSelection);
    const sourceModel = store.model(sourceThreadId);
    if (sourceModel?.loaded) {
      const parentTurns = sourceModel.turns;
      const cutIndex = turnId === undefined ? -1 : parentTurns.findIndex((c) => c.id === turnId);
      const copied = cutIndex >= 0 ? parentTurns.slice(0, cutIndex + 1) : parentTurns;
      const preservePagination = cutIndex < 0 && sourceModel.hasMoreHistory;
      store.openModel(targetThreadId)?.seedForkTurns(copied, {
        hasMoreHistory: preservePagination, historyCursor: preservePagination ? sourceModel.historyCursor : null,
      });
    }
  }
  const { thread } = yield* client.forkThread(sourceThreadId, {
    new_id: targetThreadId, ...(title === undefined ? {} : { title }), side_chat: sideChat,
    ...(turnId === undefined ? {} : { up_to_turn_id: turnId }),
  }).pipe(Effect.tapError(() => Effect.sync(() => { if (optimistic) store.removeThread(targetThreadId); })));
  if (thread == null) return;
  if (!optimistic) store.setLineage([lineage]);
  store.setThread(thread);
  if (optimistic) {
    const childModel = store.model(targetThreadId);
    if (childModel !== undefined) {
      if (childModel.observed) store.reloadThread(targetThreadId);
      else store.dropModel(targetThreadId);
    }
  }
});

const mergeBack = Effect.fnUntraced(function* ({ client, store }: FalqCommandContext, command: Extract<OrchestrationV2Command, { type: "thread.merge_back" }>) {
  const reply = yield* client.mergeBack(command.sourceThreadId, { summary: "", apply_patch: false });
  if (reply.parent_thread_id !== command.targetThreadId) return yield* falqRejection("Falq merges a fork back only into the thread it came from.");
  store.reloadThread(command.targetThreadId);
});

const rollback = Effect.fnUntraced(function* ({ client, store }: FalqCommandContext, command: Extract<OrchestrationV2Command, { type: "checkpoint.rollback" }>) {
  const { threadId, checkpointId } = command;
  const turns = store.model(threadId)?.turns ?? [];
  const kept = turns.findIndex((t) => t.id === checkpointId);
  if (kept === -1) return yield* falqRejection("Falq has no such checkpoint in this thread.");
  if (turns.some((t) => isOpenRun(t.status))) return yield* falqRejection("Stop the running turn before going back.");
  if (command.restoreFiles !== false) {
    yield* Effect.forEach(turns.slice(kept + 1).filter((t) => t.files?.length !== 0).toReversed(), (t) => client.undoTurn(t.id), { discard: true });
  }
  yield* client.rewindThread(threadId, checkpointId);
  store.reloadThread(threadId);
});

export const moveFalqThread = Effect.fnUntraced(function* (context: FalqCommandContext, threadId: string, cwd: string) {
  const row = yield* requireThread(context, threadId);
  if (row.cwd === cwd) return;
  yield* updateFalqThread(context, threadId, { cwd });
  const updated = context.store.thread(threadId);
  if (updated !== undefined && updated.cwd === row.cwd) context.store.setThread({ ...updated, cwd });
});

const UNPLACED = { active: undefined, activeAt: undefined };
const organizeThread = Effect.fnUntraced(function* (
  context: FalqCommandContext, id: string,
  organize: { readonly [K in keyof FalqOrganization]: FalqOrganization[K] | undefined },
  patch: FalqThreadPatch = {},
) {
  const row = yield* requireThread(context, id);
  const tags_json = falqTagsJson(row, { organize });
  yield* updateFalqThread(context, id, { ...patch, ...(tags_json === falqTagsJson(row, {}) ? {} : { tags_json }) });
});

const moveWorkspace = Effect.fnUntraced(function* (
  context: FalqCommandContext, command: Extract<OrchestrationV2ServerCommand, { type: "thread.workspace.move" }>,
) {
  const row = yield* requireThread(context, command.threadId);
  const from = context.store.projectOf(row);
  if (from.id !== command.expectedProjectId || falqThreadWorktreePath(row, from, context.store.lineage(row.id)) !== command.expectedWorktreePath) {
    return yield* falqRejection("The thread has moved to another folder in the meantime.");
  }
  const project = yield* requireProject(context, command.projectId);
  yield* moveFalqThread(context, command.threadId, threadFolder(project, command.worktreePath));
});

type GuestCommand = Extract<OrchestrationV2ServerCommand, { type: `thread.guest-share.${string}` | `thread.guest-message.${string}` }>;
const requireShare = ({ store }: FalqCommandContext, threadId: string, shareId?: string) =>
  Effect.suspend(() => {
    const share = store.guestShare(threadId);
    return share === null || (shareId !== undefined && share.id !== shareId)
      ? Effect.fail(falqRejection("This guest link is no longer open.")) : Effect.succeed(share);
  });

const changeGuests = Effect.fnUntraced(function* (context: FalqCommandContext, command: GuestCommand) {
  const { client, store } = context;
  const { threadId } = command;
  switch (command.type) {
    case "thread.guest-share.open":
      yield* requireThread(context, threadId);
      yield* openFalqGuestShare(context, threadId, Date.parse(command.expiresAt));
      return;
    case "thread.guest-share.close":
      yield* client.closeGuestShare(threadId);
      return store.setGuestShare(threadId, null);
    case "thread.guest-share.redeem": {
      const share = yield* requireShare(context, threadId, command.shareId);
      yield* client.redeemGuestShare(threadId, { share_id: command.shareId, guest_name: command.guestName });
      return store.setGuestShare(threadId, { ...share, guestName: command.guestName });
    }
    case "thread.guest-message.submit": {
      const { shareId, guestMessageId: id, text, attachments = [] } = command;
      const share = yield* requireShare(context, threadId, shareId);
      const attachmentIds: Array<string> = [];
      for (const a of attachments) {
        const rawUrl = "url" in a && typeof a.url === "string" ? a.url : "";
        if (rawUrl.startsWith("data:")) {
          const match = /^data:([^;,]+)?(?:;base64)?,(.*)$/s.exec(rawUrl);
          const up = yield* client.uploadBlobJson({ mime_type: match?.[1]?.trim() || a.mimeType || "application/octet-stream", filename: a.name, base64_data: match?.[2] ?? "" });
          attachmentIds.push((typeof up.id === "string" && up.id) || (typeof up.blob_id === "string" && up.blob_id) || a.id);
        } else attachmentIds.push(a.id);
      }
      yield* client.addGuestMessage(threadId, { id, share_id: shareId, author_name: share.guestName ?? "", content: text, ...(attachmentIds.length > 0 ? { attachment_ids: attachmentIds } : {}) });
      return store.setGuestShare(threadId, {
        ...share,
        messages: [...share.messages.filter((m) => m.id !== id), { id, text, ...(attachments.length > 0 ? { attachments } : {}), status: "pending", submittedAt: new Date(store.now()).toISOString() }],
      });
    }
    case "thread.guest-message.dismiss": {
      yield* client.dismissGuestMessage(threadId, command.guestMessageId);
      const share = store.guestShare(threadId);
      if (share === null) return;
      store.setGuestShare(threadId, { ...share, messages: share.messages.map((m) => m.id === command.guestMessageId ? { ...m, status: "dismissed" } : m) });
    }
  }
});

export function dispatchFalqCommand(context: FalqCommandContext, command: OrchestrationV2ServerCommand): Effect.Effect<void, FalqCommandError> {
  const { client, store } = context;
  const patch = (id: string, change: FalqThreadPatch) => updateFalqThread(context, id, change);
  switch (command.type) {
    case "message.dispatch": return dispatchMessage(context, command);
    case "thread.create":
      return Effect.gen(function* () {
        const project = yield* requireProject(context, command.projectId);
        if (store.thread(command.threadId) !== undefined) return;
        yield* createFalqThread(context, { ...command, id: command.threadId, cwd: threadFolder(project, command.worktreePath), machineId: project.machine_id });
      });
    case "thread.delete":
      return Effect.gen(function* () {
        if (command.onlyIfUnused === true && (store.activity(command.threadId) !== undefined || (yield* client.timeline(command.threadId, 0, 1)).items.length > 0)) return;
        yield* client.deleteThread(command.threadId);
        store.removeThread(command.threadId);
      });
    case "thread.archive": return patch(command.threadId, { archived: true });
    case "thread.unarchive": return patch(command.threadId, { archived: false });
    case "thread.settle":
      return organizeThread(context, command.threadId, {
        ...UNPLACED, settledAt: command.settledAt === undefined ? store.now() : DateTime.toEpochMillis(command.settledAt), unsettledAt: undefined,
      }, { settled: true });
    case "thread.unsettle": {
      const r = command.restoreUnsettledAt;
      return organizeThread(context, command.threadId, {
        ...UNPLACED, settledAt: undefined, unsettledAt: r === undefined ? store.now() : r === null ? undefined : Date.parse(r),
      }, { settled: false });
    }
    case "thread.snooze":
      return organizeThread(context, command.threadId, { snoozedAt: store.now() }, { snoozed_until_ms: DateTime.toEpochMillis(DateTime.makeUnsafe(command.snoozedUntil)) });
    case "thread.unsnooze": return organizeThread(context, command.threadId, { snoozedAt: undefined }, { snoozed_until_ms: 0 });
    case "thread.pin":
      return command.orderKey === undefined ? patch(command.threadId, { pinned: true }) : organizeThread(context, command.threadId, { pin: command.orderKey }, { pinned: true });
    case "thread.unpin": return organizeThread(context, command.threadId, { pin: undefined }, { pinned: false });
    case "thread.pin.reorder": return organizeThread(context, command.threadId, { pin: command.orderKey });
    case "thread.active.reorder": return organizeThread(context, command.threadId, { active: command.orderKey, activeAt: store.now() });
    case "thread.auto-settle":
      return Effect.gen(function* () {
        yield* client.autoSettleThread(command.threadId, { reason: "auto-settle" });
        const row = store.thread(command.threadId);
        if (row !== undefined) store.setThread({ ...row, settled: true });
      });
    case "thread.auto-settle.set": return organizeThread(context, command.threadId, { autoSettleOffAt: command.enabled ? undefined : store.now() });
    case "thread.tool-overrides.set": return client.setThreadToolOverrides(command.threadId, command.toolOverrides).pipe(Effect.asVoid);
    case "thread.issue.link":
      return client.linkThreadIssue(command.threadId, { repository: command.scope, host: command.host, number: Number.parseInt(command.key.replace(/^#/, ""), 10) || 0, url: command.url, title: command.title }).pipe(Effect.asVoid);
    case "thread.issue.unlink":
      return client.unlinkThreadIssue(command.threadId, { repository: command.scope, host: command.host, number: Number.parseInt(command.key.replace(/^#/, ""), 10) || 0 }).pipe(Effect.asVoid);
    case "thread.title.regeneration.complete": return command.title !== undefined ? patch(command.threadId, { title: command.title }) : Effect.void;
    case "provider-session.detach":
      return client.detachThreadSession(command.threadId, { provider_session_id: command.providerSessionId, ...(command.reason !== undefined ? { reason: command.reason } : {}) }).pipe(Effect.asVoid);
    case "thread.group.set":
      return Effect.gen(function* () {
        const { group = null } = falqOrganization(yield* requireThread(context, command.threadId));
        if (command.expectedGroup !== undefined && !sameThreadGroup(group, command.expectedGroup)) return yield* falqRejection("The thread group changed.");
        yield* organizeThread(context, command.threadId, { group: command.group ?? undefined });
      });
    case "thread.workspace.move": return moveWorkspace(context, command);
    case "thread.guest-share.open": case "thread.guest-share.close": case "thread.guest-share.redeem":
    case "thread.guest-message.submit": case "thread.guest-message.dismiss": return changeGuests(context, command);
    case "thread.tag.set":
      return Effect.gen(function* () {
        const row = yield* requireThread(context, command.threadId);
        const tags = falqTags(row).filter((t) => t !== command.tag);
        yield* patch(command.threadId, { tags_json: falqTagsJson(row, { tags: command.tagged ? [...tags, command.tag] : tags }) });
      });
    case "thread.visit":
      return Effect.gen(function* () {
        const row = yield* requireThread(context, command.threadId);
        const visitedAtMs = DateTime.toEpochMillis(DateTime.makeUnsafe(command.visitedAt));
        store.visit(command.threadId, visitedAtMs);
        yield* patch(command.threadId, {
          last_visited_at_ms: visitedAtMs, unread: false,
          ...(row.snoozed_until_ms > 0 && row.snoozed_until_ms <= visitedAtMs ? { snoozed_until_ms: 0 } : {}),
        }).pipe(Effect.tapError(() => Effect.sync(() => { if (row.unread) store.markUnread(command.threadId); })));
      });
    case "thread.mark-unread":
      return Effect.gen(function* () {
        const row = yield* requireThread(context, command.threadId);
        store.markUnread(command.threadId);
        yield* patch(command.threadId, { unread: true }).pipe(Effect.tapError(() => Effect.sync(() => { if (!row.unread) store.visit(command.threadId, 0); })));
      });
    case "thread.metadata.update":
      return Effect.gen(function* () {
        const row = yield* requireThread(context, command.threadId);
        const project = store.projectOf(row);
        const current = falqThreadWorktreePath(row, project, store.lineage(row.id));
        const cwd = command.worktreePath === undefined || command.worktreePath === current ? row.cwd : threadFolder(project, command.worktreePath);
        if (cwd !== row.cwd) yield* moveFalqThread(context, command.threadId, cwd);
        if (command.title !== undefined) yield* patch(command.threadId, { title: command.title });
        if (command.regenerateTitle === true) yield* patch(command.threadId, { regenerate_title: true });
        if (command.limitRecovery !== undefined) {
          const lr = command.limitRecovery;
          const body: FalqLimitRecoverySetInput = lr === null ? { clear: true } : {
            run_id: lr.runId, reset_at: lr.resetAt,
            ...(lr.autoResume !== undefined ? { auto_resume: lr.autoResume } : {}),
            ...(lr.snooze !== undefined ? { snooze: lr.snooze } : {}),
          };
          const reply = yield* client.setLimitRecovery(command.threadId, body);
          store.setLimitRecovery(command.threadId, falqLimitRecoveryFromWire(reply.limit_recovery));
          if (lr !== null && lr.snooze !== undefined) {
            const currentRow = store.thread(command.threadId);
            if (currentRow !== undefined) {
              const resetMs = Date.parse(lr.resetAt);
              const nextSnoozedUntilMs = lr.snooze && Number.isFinite(resetMs) && resetMs > store.now() ? resetMs : 0;
              if (currentRow.snoozed_until_ms !== nextSnoozedUntilMs) store.setThread({ ...currentRow, snoozed_until_ms: nextSnoozedUntilMs });
            }
          }
        }
      });
    case "thread.model-selection.set":
    case "provider.switch":
      return Effect.suspend(() => { store.select(command.threadId, command.modelSelection); return patch(command.threadId, falqModelFields(command.modelSelection)); });
    case "thread.runtime-mode.set":
      return Effect.gen(function* () { yield* patch(command.threadId, toFalqModes(falqThreadModes(yield* requireThread(context, command.threadId)).interactionMode, command.runtimeMode)); });
    case "thread.interaction-mode.set":
      return Effect.gen(function* () { yield* patch(command.threadId, toFalqModes(command.interactionMode, falqThreadModes(yield* requireThread(context, command.threadId)).runtimeMode)); });
    case "thread.stop": return stopTurn(context, command.threadId, true);
    case "run.interrupt": return stopTurn(context, command.threadId, command.holdQueue ?? true);
    case "subagent.stop": return client.cancelSubagent(command.subagentId).pipe(Effect.asVoid);
    case "runtime-request.respond": return respond(context, command);
    case "thread.user-input.dismiss":
      return client.answer(command.threadId, { call_id: command.requestId, answer: "", dismissed: true }).pipe(
        Effect.map(() => { store.updateModel(command.threadId, (m) => m.answer(command.requestId, "cancelled")); store.clearPendingRequest(command.threadId, command.requestId); }),
      );
    case "thread.pull-request.link":
      return Effect.gen(function* () {
        const reviewTarget = "reviewTarget" in command && typeof command.reviewTarget === "boolean" ? command.reviewTarget : undefined;
        const { links } = yield* client.linkThreadPr(command.threadId, {
          host: command.host, repository: command.repository, number: command.number, url: command.url, source: command.source,
          ...(command.repositoryWebUrl === undefined ? {} : { repository_web_url: command.repositoryWebUrl }),
          ...(reviewTarget === undefined ? {} : { reviewTarget }),
        });
        store.setThreadPullRequests(command.threadId, links);
      });
    case "thread.pull-request.unlink":
      return Effect.gen(function* () {
        const dismissStack = "dismissStack" in command && typeof command.dismissStack === "boolean" ? command.dismissStack : undefined;
        const { links } = yield* client.unlinkThreadPr(command.threadId, {
          host: command.host, repository: command.repository, number: command.number,
          ...(dismissStack === undefined ? {} : { dismissStack }),
        });
        store.setThreadPullRequests(command.threadId, links);
      });
    case "thread.pull-request-link.sync":
      return Effect.gen(function* () {
        const { links } = yield* client.syncThreadPr(command.threadId, {
          host: command.host, repository: command.repository, number: command.number,
          ...(command.url === undefined ? {} : { url: command.url }), snapshot: command.snapshot, stack: command.stack,
        });
        store.setThreadPullRequests(command.threadId, links);
      });
    case "thread.pull-request.watch":
      return Effect.gen(function* () {
        const { links } = yield* client.watchThreadPr(command.threadId, {
          host: command.host, repository: command.repository, number: command.number, watching: command.watching,
          ...(command.until === undefined ? {} : { until: command.until }),
          ...(command.checksPending === undefined ? {} : { checks_pending: command.checksPending }),
          ...(command.expectedEndedWatch === undefined ? {} : { expected_ended_watch: command.expectedEndedWatch }),
          ...(command.link === undefined ? {} : { link: command.link }),
        });
        store.setThreadPullRequests(command.threadId, links);
      });
    case "thread.pull-request.sync":
      return Effect.gen(function* () {
        const row = yield* requireThread(context, command.threadId);
        store.setBranchPullRequest(row.cwd, command.branchPullRequest);
        if (command.linkedPullRequest !== undefined) {
          let host = store.projectIdentity(store.projectOf(row).id)?.host || "github.com";
          try { const h = new URL(command.linkedPullRequest.url).host; if (h !== "") host = h; } catch { /* fallback */ }
          const { links } = yield* client.linkThreadPr(command.threadId, {
            host, repository: command.linkedPullRequest.repository, number: command.linkedPullRequest.number, url: command.linkedPullRequest.url, source: "created",
          });
          store.setThreadPullRequests(command.threadId, links);
        }
      });
    case "queued-run.edit": case "queued-run.cancel": case "queued-run.reorder":
    case "queued-run.start": case "queued-message.promote-to-steer": case "queue.resume": return changeQueue(context, command);
    case "thread.fork": return forkThread(context, command);
    case "thread.merge_back": return mergeBack(context, command);
    case "checkpoint.rollback": return rollback(context, command);
    default: return Effect.fail(new FalqUnsupportedError({ method: command.type }));
  }
}
