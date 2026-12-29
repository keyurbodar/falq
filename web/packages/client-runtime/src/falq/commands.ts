/** The app's thread commands as Falq API calls. */
import type { ChatAttachment } from "@falq/contracts/chatAttachment";
import { ComposerContextRecord } from "@falq/contracts/composerContext";
import type { MessageId } from "@falq/contracts/baseSchemas";
import type {
  OrchestrationV2Command,
  OrchestrationV2ServerCommand,
  OrchestrationV2ThreadLaunchInput,
  ThreadGroup,
} from "@falq/contracts/orchestrationV2";
import { parseGoalCommand, sameThreadGroup } from "@falq/contracts/orchestrationV2";
import type { ModelSelection } from "@falq/contracts/modelSelection";
import type { OrchestrationMessageContext } from "@falq/contracts/composerContext";
import type { ProviderInteractionMode, RuntimeMode } from "@falq/contracts/providerPolicy";
import { projectComposerContextForProvider } from "@falq/shared/composerContextReferences";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import type {
  FalqClient,
  FalqConfirmInput,
  FalqLimitRecoverySetInput,
  FalqThreadPatch,
} from "./client.ts";
import {
  falqRejection,
  type FalqRequestError,
  FalqUnsupportedError,
  isMissingRoute,
} from "./errors.ts";
import {
  FALQ_BUILTIN_HARNESS,
  falqConfigOverrides,
  falqGoalFromJson,
  falqModelFields,
  falqThreadModes,
  falqThreadWorktreePath,
  falqWorktreePath,
  isFolderProjectId,
  isOpenRun,
  toFalqModes,
} from "./mapping.ts";
import { openFalqGuestShare } from "./guests.ts";
import { isLocalFalqMachine } from "./machines.ts";
import { type FalqOrganization, falqOrganization, falqTags, falqTagsJson } from "./organize.ts";
import type { FalqStore } from "./store.ts";
import { falqLimitRecoveryFromWire, falqQuestionAnswer } from "./thread.ts";
import type { FalqPrompt } from "./turns.ts";
import type { FalqProject, FalqQueuedMessage, FalqThread } from "./wire.ts";

export type FalqCommandError = FalqRequestError | FalqUnsupportedError;

const isContextRecord = Schema.is(ComposerContextRecord);

interface OutgoingMessage {
  readonly messageId: MessageId;
  readonly text: string;
  readonly attachments: ReadonlyArray<ChatAttachment>;
  readonly context?: OrchestrationMessageContext | undefined;
}

/** What the agent reads: the message with the files and quotes its chips stand for written out. */
function promptText(message: OutgoingMessage): string {
  return projectComposerContextForProvider({
    text: message.text,
    records: (message.context?.records ?? []).filter(isContextRecord),
  });
}

export interface FalqCommandContext {
  readonly client: FalqClient;
  readonly store: FalqStore;
  /** Messages this client has steered with or queued, since Falq cannot tell a resend from a new one. */
  readonly delivered: Set<string>;
}

const missingThread = (id: string) => falqRejection(`Falq has no thread '${id}'.`);

const requireThread = ({ store }: FalqCommandContext, id: string) =>
  Effect.suspend(() => {
    const row = store.thread(id);
    return row === undefined ? Effect.fail(missingThread(id)) : Effect.succeed(row);
  });

export const updateFalqThread = Effect.fnUntraced(function* (
  context: FalqCommandContext,
  id: string,
  patch: FalqThreadPatch,
) {
  const { thread } = yield* context.client.updateThread(id, patch);
  // `app:events` repeats it, but a caller reads its own change right after this returns.
  if (thread != null) context.store.setThread(thread);
});

const promptOf = (
  { store }: FalqCommandContext,
  message: OutgoingMessage,
  attachments = message.attachments,
): FalqPrompt => ({
  messageId: message.messageId,
  text: message.text,
  attachments,
  ...(message.context === undefined ? {} : { context: message.context }),
  atMs: store.now(),
});

const blobIds = (message: Pick<OutgoingMessage, "attachments">) =>
  message.attachments.map((attachment) => attachment.id);

const sendMessage = Effect.fnUntraced(function* (
  context: FalqCommandContext,
  threadId: string,
  message: OutgoingMessage,
  selection: ModelSelection | undefined,
) {
  const { client, store } = context;
  const row = yield* requireThread(context, threadId);
  const { interactionMode, runtimeMode } = falqThreadModes(row);
  const turnId = `turn:${threadId}:${message.messageId}`;
  const sent = store.model(threadId)?.turns.some((turn) => turn.id === turnId) ?? false;
  const effectiveSelection = selection ?? store.selection(row);
  const overrides = falqConfigOverrides(effectiveSelection);
  // The timeline shows the prompt as the agent got it, so a thread nobody has opened yet remembers
  // it as the user wrote it.
  store.openModel(threadId);
  store.updateModel(threadId, (model) =>
    model.send(turnId, promptOf(context, message), effectiveSelection),
  );
  yield* client
    .send(threadId, {
      prompt: promptText(message),
      op_id: message.messageId,
      ...(selection === undefined ? {} : falqModelFields(selection)),
      interaction_mode: toFalqModes(interactionMode, runtimeMode).interaction_mode ?? "default",
      attachment_ids: blobIds(message),
      ...(overrides === undefined ? {} : { config_overrides: overrides }),
    })
    .pipe(
      // Should Falq have taken it after all, `turn_started` brings it back.
      Effect.tapError(() =>
        Effect.sync(() => {
          if (!sent) store.updateModel(threadId, (model) => model.unsend(turnId));
        }),
      ),
    );
});

/** Runs `deliver` once per message, however often the app sends it. */
const once = <E>(
  { delivered }: FalqCommandContext,
  messageId: string,
  deliver: Effect.Effect<void, E>,
) =>
  Effect.suspend(() => {
    if (delivered.has(messageId)) return Effect.void;
    delivered.add(messageId);
    return deliver.pipe(Effect.tapError(() => Effect.sync(() => delivered.delete(messageId))));
  }).pipe(Effect.uninterruptible);

const steerMessage = (context: FalqCommandContext, threadId: string, message: OutgoingMessage) =>
  once(
    context,
    message.messageId,
    Effect.gen(function* () {
      const { client, store } = context;
      const text = promptText(message);
      const prompt = promptOf(context, message, []);
      store.updateModel(threadId, (model) => model.steering(text, prompt));
      const reply = yield* client
        .steer(threadId, { prompt: text, op_id: message.messageId })
        .pipe(
          Effect.tapError(() =>
            Effect.sync(() => store.updateModel(threadId, (model) => model.steered(prompt, null))),
          ),
        );
      store.updateModel(threadId, (model) => {
        model.steered(prompt, reply.steered ? reply.turn_id : null);
        // The turn can end as the message arrives; Falq then starts a new one with it.
        if (!reply.steered) model.send(reply.turn_id, prompt);
      });
    }),
  );

/** Leaves the message with Falq, which starts it once the running turn ends. */
const queueMessage = (
  context: FalqCommandContext,
  threadId: string,
  message: OutgoingMessage,
  selection: ModelSelection | undefined,
) =>
  once(
    context,
    message.messageId,
    Effect.gen(function* () {
      const { client, store } = context;
      const { interactionMode, runtimeMode } = falqThreadModes(
        yield* requireThread(context, threadId),
      );
      const row = yield* client.enqueue(threadId, {
        content: promptText(message),
        attachments_json: JSON.stringify(blobIds(message)),
        ...(selection === undefined ? {} : falqModelFields(selection)),
        ...toFalqModes(interactionMode, runtimeMode),
      });
      store.updateModel(threadId, (model) => model.queued(row, promptOf(context, message)));
    }),
  );

/** `holdQueue` leaves the follow-ups waiting; otherwise the next one starts. */
const stopTurn = ({ client, store }: FalqCommandContext, threadId: string, holdQueue: boolean) =>
  Effect.gen(function* () {
    if (store.model(threadId)?.hasRunningCompaction() === true) {
      yield* client.overrideCompaction(threadId).pipe(
        Effect.asVoid,
        Effect.catchIf(
          (error) => error._tag === "FalqUnsupportedError" || isMissingRoute(error),
          () => Effect.void,
        ),
      );
      store.updateModel(threadId, (model) => model.interruptCompaction());
    }
    yield* client.abort(threadId, { hold_queue: holdQueue }).pipe(
      Effect.asVoid,
      // Nothing left to stop is what was asked for.
      Effect.catchIf(
        (error) => error.code === "rejected",
        () => Effect.void,
      ),
    );
  });

const COMPACT = /^\/compact(?:\s+([\s\S]*))?$/i;

const dispatchMessage = Effect.fnUntraced(function* (
  context: FalqCommandContext,
  command: Extract<OrchestrationV2Command, { type: "message.dispatch" }>,
) {
  const { client, store } = context;
  const { threadId } = command;
  const activity = store.activity(threadId);
  const running =
    activity !== undefined &&
    (activity.status === "starting" ||
      activity.status === "running" ||
      activity.status === "waiting");
  if (command.modelSelection !== undefined) {
    const row = yield* requireThread(context, threadId);
    const { harness, model, model_options_json } = falqModelFields(command.modelSelection);
    store.select(threadId, command.modelSelection);
    if (
      row.harness !== harness ||
      row.model !== model ||
      (row.model_options_json ?? "{}") !== model_options_json
    ) {
      yield* updateFalqThread(context, threadId, { harness, model, model_options_json });
    }
  }
  // Another agent's `/compact` is its own to carry out.
  const own = (store.thread(threadId)?.harness || FALQ_BUILTIN_HARNESS) === FALQ_BUILTIN_HARNESS;
  const compact =
    own && command.attachments.length === 0 ? COMPACT.exec(command.text.trim()) : null;
  if (compact !== null) {
    yield* client.compactThread(threadId, compact[1]?.trim() ?? "");
    return;
  }
  const goalCommand = parseGoalCommand(command);
  if (goalCommand !== null) {
    const existingGoal = falqGoalFromJson(store.thread(threadId)?.goal_json);
    switch (goalCommand.type) {
      case "set":
        store.setThreadGoal(threadId, {
          objective: goalCommand.objective,
          status: "active",
        });
        break;
      case "pause":
        if (existingGoal !== null) {
          store.setThreadGoal(threadId, {
            objective: existingGoal.objective,
            status: "paused",
            ...(existingGoal.tokensUsed !== undefined
              ? { tokens_used: existingGoal.tokensUsed }
              : {}),
            ...(existingGoal.tokenBudget !== undefined
              ? { token_budget: existingGoal.tokenBudget }
              : {}),
            ...(existingGoal.timeUsedSeconds !== undefined
              ? { time_used_seconds: existingGoal.timeUsedSeconds }
              : {}),
            ...(existingGoal.checks !== undefined ? { checks: existingGoal.checks } : {}),
            ...(existingGoal.lastCheck !== undefined
              ? { last_check: existingGoal.lastCheck }
              : {}),
            ...(existingGoal.resumeOnWake === true ? { resume_on_wake: true } : {}),
          });
        }
        break;
      case "resume":
        if (existingGoal !== null) {
          store.setThreadGoal(threadId, {
            objective: existingGoal.objective,
            status: "active",
            ...(existingGoal.tokensUsed !== undefined
              ? { tokens_used: existingGoal.tokensUsed }
              : {}),
            ...(existingGoal.tokenBudget !== undefined
              ? { token_budget: existingGoal.tokenBudget }
              : {}),
            ...(existingGoal.timeUsedSeconds !== undefined
              ? { time_used_seconds: existingGoal.timeUsedSeconds }
              : {}),
            ...(existingGoal.checks !== undefined ? { checks: existingGoal.checks } : {}),
            ...(existingGoal.lastCheck !== undefined
              ? { last_check: existingGoal.lastCheck }
              : {}),
            ...(existingGoal.resumeOnWake === true ? { resume_on_wake: true } : {}),
          });
        }
        break;
      case "clear":
        store.setThreadGoal(threadId, null);
        break;
      case "show":
        break;
    }
  }
  if (store.model(threadId)?.hasRunningCompaction() === true) {
    yield* client.overrideCompaction(threadId).pipe(
      Effect.asVoid,
      Effect.catchIf(
        (error) => error._tag === "FalqUnsupportedError" || isMissingRoute(error),
        () => Effect.void,
      ),
    );
    store.updateModel(threadId, (model) => model.interruptCompaction());
  }
  const { type: mode } = command.dispatchMode;
  if (running && (command.deliveryIntent === "restart" || mode === "restart_active")) {
    // The message itself goes on, so what was queued behind the turn waits for it.
    const held = store.model(threadId)?.queueHeld === true;
    yield* stopTurn(context, threadId, true);
    yield* sendMessage(context, threadId, command, command.modelSelection);
    if (!held) yield* resumeQueue(context, threadId);
    return;
  }
  if (running) {
    // A steer carries text alone, so a message with files waits its turn instead.
    return yield* mode === "queue_after_active" || command.attachments.length > 0
      ? queueMessage(context, threadId, command, command.modelSelection)
      : steerMessage(context, threadId, command);
  }
  yield* sendMessage(context, threadId, command, command.modelSelection);
});

// ---- follow-ups ----

/** Lets the follow-ups start again. False on a server that never holds them. */
const resumeQueue = ({ client, store }: FalqCommandContext, threadId: string) =>
  client.resumeQueue(threadId).pipe(
    Effect.map(({ items, held }) => {
      store.updateModel(threadId, (model) => {
        model.apply({ event: "queue_held", data: { thread_id: threadId, held } });
        model.apply({ event: "queue_updated", data: { thread_id: threadId, items } });
      });
      return true;
    }),
    Effect.catchIf(isMissingRoute, () => Effect.succeed(false)),
  );

type QueueCommand = Extract<
  OrchestrationV2Command,
  {
    type:
      | "queued-run.edit"
      | "queued-run.cancel"
      | "queued-run.reorder"
      | "queued-run.start"
      | "queued-message.promote-to-steer"
      | "queue.resume";
  }
>;

/** The queue id in the id of the run a follow-up becomes. */
const queueIdOf = (threadId: string, runId: string) => {
  const prefix = `turn:${threadId}:`;
  return runId.startsWith(prefix) ? runId.slice(prefix.length) : runId;
};

/** Sends a follow-up now: into the running turn, or as the next one. */
const promote = Effect.fnUntraced(function* (
  { client, store }: FalqCommandContext,
  threadId: string,
  queueId: string,
) {
  const model = store.model(threadId);
  const row = model?.queue.find(({ id }) => id === queueId);
  const prompt = model?.queuedPrompt(queueId);
  const steers = row !== undefined && prompt !== undefined;
  if (steers) store.updateModel(threadId, (current) => current.steering(row.content, prompt));
  const reply = yield* client.promoteQueued(threadId, queueId).pipe(
    Effect.tapError(() =>
      Effect.sync(() => {
        if (steers) store.updateModel(threadId, (current) => current.steered(prompt, null));
      }),
    ),
  );
  if (!steers) return;
  const running = reply.mode === "steered" ? (store.activity(threadId)?.turnId ?? null) : null;
  store.updateModel(threadId, (current) => current.steered(prompt, running));
});

const changeQueue = Effect.fnUntraced(function* (
  context: FalqCommandContext,
  command: QueueCommand,
) {
  const { client, store } = context;
  const { threadId } = command;
  switch (command.type) {
    case "queued-run.edit": {
      const id = queueIdOf(threadId, command.runId);
      const before = store.model(threadId)?.queuedPrompt(id);
      const message: OutgoingMessage = {
        messageId: (before?.messageId ?? id) as MessageId,
        text: command.text,
        attachments: command.attachments ?? before?.attachments ?? [],
        context: command.context ?? before?.context,
      };
      const content = promptText(message);
      const { items } = yield* client.updateQueued(threadId, id, {
        content,
        ...(command.attachments === undefined
          ? {}
          : { attachments_json: JSON.stringify(blobIds(message)) }),
        ...(command.modelSelection === undefined
          ? {}
          : { model: falqModelFields(command.modelSelection).model }),
      });
      store.updateModel(threadId, (model) =>
        model.queued({ id, content }, promptOf(context, message)),
      );
      return showQueue(context, threadId, items);
    }
    case "queued-run.reorder": {
      const { items } = yield* client.updateQueued(threadId, queueIdOf(threadId, command.runId), {
        reorder: true,
        ...(command.beforeRunId === null
          ? {}
          : { before_id: queueIdOf(threadId, command.beforeRunId) }),
      });
      return showQueue(context, threadId, items);
    }
    case "queued-run.cancel": {
      const id = queueIdOf(threadId, command.runId);
      yield* client.deleteQueued(threadId, id);
      const items = store.model(threadId)?.queue.filter((row) => row.id !== id) ?? [];
      return showQueue(context, threadId, items);
    }
    case "queued-run.start":
      return yield* promote(context, threadId, queueIdOf(threadId, command.runId));
    case "queued-message.promote-to-steer":
      return yield* promote(context, threadId, queueIdOf(threadId, command.queuedRunId));
    case "queue.resume": {
      if (yield* resumeQueue(context, threadId)) return;
      // The rest follow by themselves once the first one's turn ends.
      const { items } = yield* client.queue(threadId);
      const [first] = items;
      if (first !== undefined) yield* promote(context, threadId, first.id);
    }
  }
});

/** `queue_updated` repeats it, but a caller reads its own change right after this returns. */
const showQueue = (
  { store }: FalqCommandContext,
  threadId: string,
  items: ReadonlyArray<FalqQueuedMessage>,
) =>
  store.updateModel(threadId, (model) =>
    model.apply({ event: "queue_updated", data: { thread_id: threadId, items } }),
  );

// ---- creating threads ----

const requireProject = ({ store }: FalqCommandContext, id: string) =>
  Effect.suspend(() => {
    if (isFolderProjectId(id)) {
      const row = store.threads().find((thread) => store.projectOf(thread).id === id);
      if (row !== undefined) return Effect.succeed(store.projectOf(row));
    }
    const project = store.project(id);
    return project === undefined
      ? Effect.fail(falqRejection(`Falq has no project '${id}'.`))
      : Effect.succeed(project);
  });

/** Makes a worktree on a new branch from `baseRef`, or on an existing branch without one. */
export const createFalqWorktree = Effect.fnUntraced(function* (
  { client }: Pick<FalqCommandContext, "client">,
  repo: string,
  input: {
    readonly branch: string;
    /** Whether `branch` is to be made, from `baseRef` or what is checked out. */
    readonly create: boolean;
    readonly baseRef?: string | undefined;
  },
) {
  const path = falqWorktreePath(repo, input.branch);
  const { worktrees } = yield* client.gitWorktrees(repo);
  // A resent request finds the worktree its first try made.
  if (worktrees.some((tree) => tree.path === path && tree.branch.endsWith(input.branch))) {
    return path;
  }
  if (input.create) {
    // Falq checks out a branch that exists already, which here would be someone else's work.
    const { branches } = yield* client.gitBranches(repo);
    if (branches.some((branch) => branch.name === input.branch)) {
      return yield* falqRejection(`A branch named '${input.branch}' already exists.`);
    }
  }
  yield* client.gitCreateWorktree({
    repo_dir: repo,
    path,
    branch: input.branch,
    ...(input.baseRef === undefined ? {} : { base_ref: input.baseRef }),
  });
  return path;
});

export const createFalqThread = Effect.fnUntraced(function* (
  context: FalqCommandContext,
  input: {
    readonly id: string;
    readonly title: string;
    readonly cwd: string;
    readonly modelSelection: ModelSelection;
    readonly runtimeMode: RuntimeMode;
    readonly interactionMode: ProviderInteractionMode;
    readonly machineId: string;
    readonly group?: ThreadGroup | undefined;
  },
) {
  const nowMs = context.store.now();
  const row: FalqThread = {
    id: input.id,
    title: input.title,
    cwd: input.cwd,
    ...falqModelFields(input.modelSelection),
    machine_id: input.machineId,
    interaction_mode: "default",
    runtime_mode: "full-access",
    ...toFalqModes(input.interactionMode, input.runtimeMode),
    status: "idle",
    brief: "",
    provider_session_ids_json: "{}",
    created_at: context.store.thread(input.id)?.created_at ?? nowMs,
    updated_at: nowMs,
    pinned: false,
    archived: false,
    settled: false,
    snoozed_until_ms: 0,
    unread: false,
    tags_json: falqTagsJson({ tags_json: "[]" }, { organize: { group: input.group } }),
    last_visited_at_ms: 0,
    last_run_id: "",
    last_run_status: "",
    last_run_requested_at_ms: 0,
    last_run_completed_at_ms: 0,
    last_run_error: "",
    has_proposed_plan: false,
  };
  const reply = yield* context.client.createThread(row);
  // `app:events` repeats it, but the caller opens the thread right after this returns.
  // Never clobber a more specific cwd already promoted by an earlier WS `thread_updated`.
  const existing = context.store.thread(input.id);
  const canonical = reply.thread ?? row;
  const stored =
    existing !== undefined && isMoreSpecificCwd(existing.cwd, canonical.cwd)
      ? { ...canonical, cwd: existing.cwd }
      : canonical;
  context.store.setThread(stored);
  context.store.select(input.id, input.modelSelection);
});

function isMoreSpecificCwd(candidate: string, base: string): boolean {
  if (candidate === "" || candidate === base) return false;
  const normCandidate = candidate.replace(/\/+$/, "");
  const normBase = base.replace(/\/+$/, "");
  if (normCandidate === normBase) return false;
  if (normBase === "" || normBase === "/") return normCandidate !== "" && normCandidate !== "/";
  return normCandidate.startsWith(`${normBase}/`);
}

const threadFolder = (project: FalqProject, worktreePath: string | null) =>
  worktreePath ?? project.cwd;

/** Learns of a thread the store does not have yet. */
const findThread = Effect.fnUntraced(function* ({ client, store }: FalqCommandContext, id: string) {
  if (store.thread(id) !== undefined) return;
  const { thread } = yield* client.thread(id);
  if (thread != null) store.setThread(thread);
});

export const launchFalqThread = Effect.fnUntraced(function* (
  context: FalqCommandContext,
  input: Omit<OrchestrationV2ThreadLaunchInput, "commandId">,
) {
  const project = yield* requireProject(context, input.projectId);
  const id = input.threadId ?? crypto.randomUUID();
  if (input.threadId !== undefined && context.store.machineEnvironments().length > 0) {
    // The app makes a thread for another machine itself, and its news may still be on the way.
    yield* findThread(context, id);
  }
  const existing = context.store.thread(id);
  const strategy = input.workspaceStrategy;
  const targetMachineId = existing?.machine_id ?? project.machine_id;
  const isRemoteWorktree = strategy.type === "worktree" && !isLocalFalqMachine(targetMachineId);
  // A resent launch finds its thread in the worktree the first try made.
  const inWorktree = existing !== undefined && existing.cwd !== project.cwd;
  if (existing === undefined || (strategy.type === "worktree" && !inWorktree)) {
    if (existing !== undefined) {
      const { items } = yield* context.client.timeline(id, 0, 1);
      if (items.length > 0) {
        return yield* falqRejection("Falq cannot move a thread to a worktree once it has started.");
      }
    }
    let cwd = project.cwd;
    if (strategy.type === "existing_worktree") cwd = strategy.worktreePath;
    if (strategy.type === "worktree") {
      const { baseRef } = strategy;
      const remote = strategy.startFromOrigin === true && baseRef !== undefined;
      const branch = strategy.branch ?? `falq/${id.slice(0, 8)}`;
      const resolvedBase = remote && !baseRef.startsWith("origin/") ? `origin/${baseRef}` : baseRef;
      if (isRemoteWorktree) {
        const wtPath = `${project.cwd.replace(/\/+$/, "")}-wt-${id.slice(0, 8)}`;
        const created = yield* context.client
          .machineGitWorktree(targetMachineId, {
            op: "create",
            cwd: project.cwd,
            path: wtPath,
            branch,
            ...(resolvedBase !== undefined ? { base_ref: resolvedBase } : {}),
          })
          .pipe(
            Effect.catchIf(isMissingRoute, () =>
              context.client
                .gitCreateWorktree({
                  repo_dir: project.cwd,
                  path: wtPath,
                  branch,
                  ...(resolvedBase !== undefined ? { base_ref: resolvedBase } : {}),
                  machine_id: targetMachineId,
                })
                .pipe(Effect.as({ ok: true, path: wtPath, error: "" })),
            ),
          );
        if (!created.ok) {
          return yield* falqRejection(created.error || "Failed to create worktree on remote machine.");
        }
        cwd = created.path || wtPath;
      } else {
        cwd = yield* createFalqWorktree(context, project.cwd, {
          branch,
          create: true,
          baseRef: resolvedBase,
        });
      }
      context.store.setBranch(cwd, branch);
    }
    yield* createFalqThread(context, {
      ...input,
      id,
      cwd,
      title: existing?.title ?? input.title,
      machineId: project.machine_id,
    });
  }
  const message = input.initialMessage;
  if (message !== undefined) {
    const messageId = message.messageId ?? (crypto.randomUUID() as MessageId);
    yield* sendMessage(context, id, { ...message, messageId }, input.modelSelection);
  }
  return { threadId: id, resumed: existing !== undefined };
});

// ---- the rest ----

const DECISIONS = {
  accept: "accept",
  acceptForSession: "accept_for_session",
  acceptAlways: "accept_always",
  decline: "decline",
  cancel: "cancel",
} as const satisfies Record<string, NonNullable<FalqConfirmInput["decision"]>>;

const respond = Effect.fnUntraced(function* (
  context: FalqCommandContext,
  command: Extract<OrchestrationV2Command, { type: "runtime-request.respond" }>,
) {
  const { client, store } = context;
  const { threadId, requestId, decision, feedback, answers = {} } = command;
  if (decision !== undefined) {
    const approved = decision !== "decline" && decision !== "cancel";
    yield* client.confirm(threadId, {
      call_id: requestId,
      approved,
      decision: DECISIONS[decision],
      ...(feedback === undefined ? {} : { feedback }),
    });
    // Cancelling an approval ends the turn that asked for it.
    if (decision === "cancel") yield* stopTurn(context, threadId, true);
    store.updateModel(threadId, (model) =>
      model.answer(requestId, approved ? "resolved" : "declined"),
    );
    store.clearPendingRequest(threadId, requestId);
    return;
  }
  const asked = store.model(threadId)?.pendingRequest(requestId);
  yield* client.answer(threadId, {
    call_id: requestId,
    ...falqQuestionAnswer(asked?.kind === "question" ? asked.question : "", answers),
  });
  store.updateModel(threadId, (model) => model.answer(requestId, "resolved", answers));
  store.clearPendingRequest(threadId, requestId);
});

/** The turn a fork ends with, or undefined for all of them. A checkpoint is named after its turn. */
const turnAt = (source: Extract<OrchestrationV2Command, { type: "thread.fork" }>["sourcePoint"]) =>
  source.type === "run"
    ? source.runId
    : source.type === "checkpoint"
      ? source.checkpointId
      : undefined;

const forkThread = Effect.fnUntraced(function* (
  context: FalqCommandContext,
  command: Extract<OrchestrationV2Command, { type: "thread.fork" }>,
) {
  const { client, store } = context;
  const { sourceThreadId, targetThreadId, title } = command;
  // A resent fork finds the thread its first try made.
  if (store.thread(targetThreadId) !== undefined) return;
  const sideChat = command.sideChat === true;
  const turnId = turnAt(command.sourcePoint);
  const lineage = {
    thread_id: targetThreadId,
    parent_thread_id: sourceThreadId,
    root_thread_id: store.lineage(sourceThreadId)?.root_thread_id || sourceThreadId,
    relationship: "fork",
    is_side_chat: sideChat,
    forked_from_turn_id: turnId ?? "",
    worktree_path: "",
    worktree_branch: "",
  };
  const source = store.thread(sourceThreadId);
  const optimistic = source !== undefined;
  if (optimistic) {
    const nowMs = store.now();
    const inheritedSelection = store.selection(source);
    // Seed lineage, thread row, selection, and copied parent turns immediately so the pane opens at 0 ms.
    store.setLineage([lineage]);
    store.setThread({
      ...source,
      id: targetThreadId,
      title: title !== undefined && title.trim() !== "" ? title.trim() : source.title,
      created_at: nowMs,
      updated_at: nowMs,
      pinned: false,
      archived: false,
      settled: false,
      snoozed_until_ms: 0,
      unread: false,
    });
    if (inheritedSelection !== undefined) {
      store.select(targetThreadId, inheritedSelection);
    }
    const sourceModel = store.model(sourceThreadId);
    if (sourceModel?.loaded) {
      const parentTurns = sourceModel.turns;
      const cutIndex =
        turnId === undefined ? -1 : parentTurns.findIndex((candidate) => candidate.id === turnId);
      const copied = cutIndex >= 0 ? parentTurns.slice(0, cutIndex + 1) : parentTurns;
      const preservePagination = cutIndex < 0 && sourceModel.hasMoreHistory;
      store.openModel(targetThreadId)?.seedForkTurns(copied, {
        hasMoreHistory: preservePagination,
        historyCursor: preservePagination ? sourceModel.historyCursor : null,
      });
    }
  }
  const { thread } = yield* client
    .forkThread(sourceThreadId, {
      new_id: targetThreadId,
      ...(title === undefined ? {} : { title }),
      side_chat: sideChat,
      ...(turnId === undefined ? {} : { up_to_turn_id: turnId }),
    })
    .pipe(
      Effect.tapError(() =>
        Effect.sync(() => {
          if (optimistic) store.removeThread(targetThreadId);
        }),
      ),
    );
  if (thread == null) return;
  if (!optimistic) store.setLineage([lineage]);
  store.setThread(thread);
  if (optimistic) {
    const childModel = store.model(targetThreadId);
    if (childModel !== undefined) {
      if (childModel.observed) {
        store.reloadThread(targetThreadId);
      } else {
        store.dropModel(targetThreadId);
      }
    }
  }
});

/** Hands what the fork found out back to the thread it came from. */
const mergeBack = Effect.fnUntraced(function* (
  context: FalqCommandContext,
  command: Extract<OrchestrationV2Command, { type: "thread.merge_back" }>,
) {
  const { client, store } = context;
  const { sourceThreadId, targetThreadId } = command;
  const reply = yield* client.mergeBack(sourceThreadId, { summary: "", apply_patch: false });
  if (reply.parent_thread_id !== targetThreadId) {
    return yield* falqRejection("Falq merges a fork back only into the thread it came from.");
  }
  // The parent now has a message no turn of its own brought.
  store.reloadThread(targetThreadId);
});

/**
 * Takes the conversation back to the checkpoint's turn, and the files with it unless they are to
 * stay: the later turns are undone from the newest on.
 */
const rollback = Effect.fnUntraced(function* (
  { client, store }: FalqCommandContext,
  command: Extract<OrchestrationV2Command, { type: "checkpoint.rollback" }>,
) {
  const { threadId, checkpointId } = command;
  const turns = store.model(threadId)?.turns ?? [];
  const kept = turns.findIndex((turn) => turn.id === checkpointId);
  if (kept === -1) return yield* falqRejection("Falq has no such checkpoint in this thread.");
  if (turns.some((turn) => isOpenRun(turn.status))) {
    return yield* falqRejection("Stop the running turn before going back.");
  }
  if (command.restoreFiles !== false) {
    // A turn whose files were never read may have changed some; undoing one that did not is harmless.
    const later = turns.slice(kept + 1).filter((turn) => turn.files?.length !== 0);
    yield* Effect.forEach(later.toReversed(), (turn) => client.undoTurn(turn.id), {
      discard: true,
    });
  }
  // Only once the files are back, since the rewind forgets the turns that changed them.
  yield* client.rewindThread(threadId, checkpointId);
  // No event tells of the turns that are gone.
  store.reloadThread(threadId);
});

/** Moves the thread to `cwd`. */
export const moveFalqThread = Effect.fnUntraced(function* (
  context: FalqCommandContext,
  threadId: string,
  cwd: string,
) {
  const row = yield* requireThread(context, threadId);
  if (row.cwd === cwd) return;
  yield* updateFalqThread(context, threadId, { cwd });
  const updated = context.store.thread(threadId);
  if (updated !== undefined && updated.cwd === row.cwd) {
    context.store.setThread({ ...updated, cwd });
  }
});

/** Settling and unsettling move a thread, so where it was dragged to no longer counts. */
const UNPLACED = { active: undefined, activeAt: undefined };

/** Changes how the user arranged the thread; an undefined field is dropped. */
const organizeThread = Effect.fnUntraced(function* (
  context: FalqCommandContext,
  id: string,
  organize: { readonly [K in keyof FalqOrganization]: FalqOrganization[K] | undefined },
  patch: FalqThreadPatch = {},
) {
  const row = yield* requireThread(context, id);
  const tags_json = falqTagsJson(row, { organize });
  yield* updateFalqThread(context, id, {
    ...patch,
    ...(tags_json === falqTagsJson(row, {}) ? {} : { tags_json }),
  });
});

/** Moves the thread to another project or worktree, unless it has moved since the app looked. */
const moveWorkspace = Effect.fnUntraced(function* (
  context: FalqCommandContext,
  command: Extract<OrchestrationV2ServerCommand, { type: "thread.workspace.move" }>,
) {
  const { store } = context;
  const row = yield* requireThread(context, command.threadId);
  const from = store.projectOf(row);
  const worktree = falqThreadWorktreePath(row, from, store.lineage(row.id));
  if (from.id !== command.expectedProjectId || worktree !== command.expectedWorktreePath) {
    return yield* falqRejection("The thread has moved to another folder in the meantime.");
  }
  const project = yield* requireProject(context, command.projectId);
  yield* moveFalqThread(context, command.threadId, threadFolder(project, command.worktreePath));
});

type GuestCommand = Extract<
  OrchestrationV2ServerCommand,
  { type: `thread.guest-share.${string}` | `thread.guest-message.${string}` }
>;

const requireShare = ({ store }: FalqCommandContext, threadId: string, shareId?: string) =>
  Effect.suspend(() => {
    const share = store.guestShare(threadId);
    return share === null || (shareId !== undefined && share.id !== shareId)
      ? Effect.fail(falqRejection("This guest link is no longer open."))
      : Effect.succeed(share);
  });

const changeGuests = Effect.fnUntraced(function* (
  context: FalqCommandContext,
  command: GuestCommand,
) {
  const { client, store } = context;
  const { threadId } = command;
  switch (command.type) {
    case "thread.guest-share.open": {
      yield* requireThread(context, threadId);
      yield* openFalqGuestShare(context, threadId, Date.parse(command.expiresAt));
      return;
    }
    case "thread.guest-share.close":
      yield* client.closeGuestShare(threadId);
      return store.setGuestShare(threadId, null);
    case "thread.guest-share.redeem": {
      const { shareId, guestName } = command;
      const share = yield* requireShare(context, threadId, shareId);
      yield* client.redeemGuestShare(threadId, { share_id: shareId, guest_name: guestName });
      return store.setGuestShare(threadId, { ...share, guestName });
    }
    case "thread.guest-message.submit": {
      const { shareId, guestMessageId: id, text } = command;
      const share = yield* requireShare(context, threadId, shareId);
      const attachments = command.attachments ?? [];
      const attachmentIds: Array<string> = [];
      for (const attachment of attachments) {
        const rawUrl =
          "url" in attachment && typeof attachment.url === "string" ? attachment.url : "";
        if (rawUrl.startsWith("data:")) {
          const match = /^data:([^;,]+)?(?:;base64)?,(.*)$/s.exec(rawUrl);
          const uploaded = yield* client.uploadBlobJson({
            mime_type: match?.[1]?.trim() || attachment.mimeType || "application/octet-stream",
            filename: attachment.name,
            base64_data: match?.[2] ?? "",
          });
          const uploadedId =
            typeof uploaded.id === "string" && uploaded.id !== ""
              ? uploaded.id
              : typeof uploaded.blob_id === "string" && uploaded.blob_id !== ""
                ? uploaded.blob_id
                : attachment.id;
          attachmentIds.push(uploadedId);
        } else {
          attachmentIds.push(attachment.id);
        }
      }
      yield* client.addGuestMessage(threadId, {
        id,
        share_id: shareId,
        author_name: share.guestName ?? "",
        content: text,
        ...(attachmentIds.length > 0 ? { attachment_ids: attachmentIds } : {}),
      });
      const submittedAt = new Date(store.now()).toISOString();
      return store.setGuestShare(threadId, {
        ...share,
        messages: [
          ...share.messages.filter((message) => message.id !== id),
          {
            id,
            text,
            ...(attachments.length > 0 ? { attachments } : {}),
            status: "pending",
            submittedAt,
          },
        ],
      });
    }
    case "thread.guest-message.dismiss": {
      yield* client.dismissGuestMessage(threadId, command.guestMessageId);
      const share = store.guestShare(threadId);
      if (share === null) return;
      store.setGuestShare(threadId, {
        ...share,
        messages: share.messages.map((message) =>
          message.id === command.guestMessageId ? { ...message, status: "dismissed" } : message,
        ),
      });
    }
  }
});

export function dispatchFalqCommand(
  context: FalqCommandContext,
  command: OrchestrationV2ServerCommand,
): Effect.Effect<void, FalqCommandError> {
  const { client, store } = context;
  const patch = (id: string, change: FalqThreadPatch) => updateFalqThread(context, id, change);
  switch (command.type) {
    case "message.dispatch":
      return dispatchMessage(context, command);
    case "thread.create":
      return Effect.gen(function* () {
        const project = yield* requireProject(context, command.projectId);
        // A resent create must not write over a thread that has since moved on.
        if (store.thread(command.threadId) !== undefined) return;
        yield* createFalqThread(context, {
          ...command,
          id: command.threadId,
          cwd: threadFolder(project, command.worktreePath),
          machineId: project.machine_id,
        });
      });
    case "thread.delete":
      return Effect.gen(function* () {
        if (command.onlyIfUnused === true) {
          if (store.activity(command.threadId) !== undefined) return;
          const { items } = yield* client.timeline(command.threadId, 0, 1);
          if (items.length > 0) return;
        }
        yield* client.deleteThread(command.threadId);
        store.removeThread(command.threadId);
      });
    case "thread.archive":
      return patch(command.threadId, { archived: true });
    case "thread.unarchive":
      return patch(command.threadId, { archived: false });
    case "thread.settle":
      return organizeThread(
        context,
        command.threadId,
        {
          ...UNPLACED,
          settledAt:
            command.settledAt === undefined
              ? store.now()
              : DateTime.toEpochMillis(command.settledAt),
          unsettledAt: undefined,
        },
        { settled: true },
      );
    case "thread.unsettle": {
      // An undo puts back the time from before the thread was settled.
      const { restoreUnsettledAt: restored } = command;
      return organizeThread(
        context,
        command.threadId,
        {
          ...UNPLACED,
          settledAt: undefined,
          unsettledAt:
            restored === undefined
              ? store.now()
              : restored === null
                ? undefined
                : Date.parse(restored),
        },
        { settled: false },
      );
    }
    case "thread.snooze":
      return organizeThread(
        context,
        command.threadId,
        { snoozedAt: store.now() },
        { snoozed_until_ms: DateTime.toEpochMillis(DateTime.makeUnsafe(command.snoozedUntil)) },
      );
    case "thread.unsnooze":
      return organizeThread(
        context,
        command.threadId,
        { snoozedAt: undefined },
        { snoozed_until_ms: 0 },
      );
    case "thread.pin":
      return command.orderKey === undefined
        ? patch(command.threadId, { pinned: true })
        : organizeThread(context, command.threadId, { pin: command.orderKey }, { pinned: true });
    case "thread.unpin":
      return organizeThread(context, command.threadId, { pin: undefined }, { pinned: false });
    case "thread.pin.reorder":
      return organizeThread(context, command.threadId, { pin: command.orderKey });
    case "thread.active.reorder":
      return organizeThread(context, command.threadId, {
        active: command.orderKey,
        activeAt: store.now(),
      });
    case "thread.auto-settle":
      return Effect.gen(function* () {
        yield* client.autoSettleThread(command.threadId, { reason: "auto-settle" });
        const row = store.thread(command.threadId);
        if (row !== undefined) store.setThread({ ...row, settled: true });
      });
    case "thread.auto-settle.set":
      return organizeThread(context, command.threadId, {
        autoSettleOffAt: command.enabled ? undefined : store.now(),
      });
    case "thread.tool-overrides.set":
      return client.setThreadToolOverrides(command.threadId, command.toolOverrides).pipe(
        Effect.asVoid,
      );
    case "thread.issue.link":
      return Effect.gen(function* () {
        const number = Number.parseInt(command.key.replace(/^#/, ""), 10) || 0;
        yield* client.linkThreadIssue(command.threadId, {
          repository: command.scope,
          host: command.host,
          number,
          url: command.url,
          title: command.title,
        });
      });
    case "thread.issue.unlink":
      return Effect.gen(function* () {
        const number = Number.parseInt(command.key.replace(/^#/, ""), 10) || 0;
        yield* client.unlinkThreadIssue(command.threadId, {
          repository: command.scope,
          host: command.host,
          number,
        });
      });
    case "thread.title.regeneration.complete":
      return command.title !== undefined
        ? patch(command.threadId, { title: command.title })
        : Effect.void;
    case "provider-session.detach":
      return client
        .detachThreadSession(command.threadId, {
          provider_session_id: command.providerSessionId,
          ...(command.reason !== undefined ? { reason: command.reason } : {}),
        })
        .pipe(Effect.asVoid);
    case "thread.group.set":
      return Effect.gen(function* () {
        const { group = null } = falqOrganization(yield* requireThread(context, command.threadId));
        if (command.expectedGroup !== undefined && !sameThreadGroup(group, command.expectedGroup)) {
          return yield* falqRejection("The thread group changed.");
        }
        yield* organizeThread(context, command.threadId, { group: command.group ?? undefined });
      });
    case "thread.workspace.move":
      return moveWorkspace(context, command);
    case "thread.guest-share.open":
    case "thread.guest-share.close":
    case "thread.guest-share.redeem":
    case "thread.guest-message.submit":
    case "thread.guest-message.dismiss":
      return changeGuests(context, command);
    case "thread.tag.set":
      return Effect.gen(function* () {
        const row = yield* requireThread(context, command.threadId);
        const tags = falqTags(row).filter((tag) => tag !== command.tag);
        yield* patch(command.threadId, {
          tags_json: falqTagsJson(row, { tags: command.tagged ? [...tags, command.tag] : tags }),
        });
      });
    case "thread.visit":
      return Effect.gen(function* () {
        const row = yield* requireThread(context, command.threadId);
        const visitedAtMs = DateTime.toEpochMillis(DateTime.makeUnsafe(command.visitedAt));
        const expiredSnooze = row.snoozed_until_ms > 0 && row.snoozed_until_ms <= visitedAtMs;
        store.visit(command.threadId, visitedAtMs);
        yield* patch(command.threadId, {
          last_visited_at_ms: visitedAtMs,
          unread: false,
          ...(expiredSnooze ? { snoozed_until_ms: 0 } : {}),
        }).pipe(
          Effect.tapError(() =>
            Effect.sync(() => {
              if (row.unread) store.markUnread(command.threadId);
            }),
          ),
        );
      });
    case "thread.mark-unread":
      return Effect.gen(function* () {
        const row = yield* requireThread(context, command.threadId);
        store.markUnread(command.threadId);
        yield* patch(command.threadId, { unread: true }).pipe(
          Effect.tapError(() =>
            Effect.sync(() => {
              if (!row.unread) store.visit(command.threadId, 0);
            }),
          ),
        );
      });
    case "thread.metadata.update":
      return Effect.gen(function* () {
        const row = yield* requireThread(context, command.threadId);
        const project = store.projectOf(row);
        // The app names the worktree it knows of along with other changes, which is no move.
        const current = falqThreadWorktreePath(row, project, store.lineage(row.id));
        const cwd =
          command.worktreePath === undefined || command.worktreePath === current
            ? row.cwd
            : threadFolder(project, command.worktreePath);
        if (cwd !== row.cwd) yield* moveFalqThread(context, command.threadId, cwd);
        // The branch is whatever the thread's folder has checked out, so there is none to store.
        if (command.title !== undefined) yield* patch(command.threadId, { title: command.title });
        // The new title comes with `thread_updated`, once the model has written it.
        if (command.regenerateTitle === true) {
          yield* patch(command.threadId, { regenerate_title: true });
        }
        if (command.limitRecovery !== undefined) {
          const body: FalqLimitRecoverySetInput =
            command.limitRecovery === null
              ? { clear: true }
              : {
                  run_id: command.limitRecovery.runId,
                  reset_at: command.limitRecovery.resetAt,
                  ...(command.limitRecovery.autoResume !== undefined
                    ? { auto_resume: command.limitRecovery.autoResume }
                    : {}),
                  ...(command.limitRecovery.snooze !== undefined
                    ? { snooze: command.limitRecovery.snooze }
                    : {}),
                };
          const reply = yield* client.setLimitRecovery(command.threadId, body);
          store.setLimitRecovery(command.threadId, falqLimitRecoveryFromWire(reply.limit_recovery));
          if (command.limitRecovery !== null && command.limitRecovery.snooze !== undefined) {
            const currentRow = store.thread(command.threadId);
            if (currentRow !== undefined) {
              const resetMs = Date.parse(command.limitRecovery.resetAt);
              const nextSnoozedUntilMs =
                command.limitRecovery.snooze && Number.isFinite(resetMs) && resetMs > store.now()
                  ? resetMs
                  : 0;
              if (currentRow.snoozed_until_ms !== nextSnoozedUntilMs) {
                store.setThread({ ...currentRow, snoozed_until_ms: nextSnoozedUntilMs });
              }
            }
          }
        }
      });
    case "thread.model-selection.set":
    case "provider.switch":
      return Effect.suspend(() => {
        store.select(command.threadId, command.modelSelection);
        return patch(command.threadId, falqModelFields(command.modelSelection));
      });
    case "thread.runtime-mode.set":
      return Effect.gen(function* () {
        const { interactionMode } = falqThreadModes(
          yield* requireThread(context, command.threadId),
        );
        yield* patch(command.threadId, toFalqModes(interactionMode, command.runtimeMode));
      });
    case "thread.interaction-mode.set":
      return Effect.gen(function* () {
        const row = yield* requireThread(context, command.threadId);
        yield* patch(
          command.threadId,
          toFalqModes(command.interactionMode, falqThreadModes(row).runtimeMode),
        );
      });
    case "thread.stop":
      return stopTurn(context, command.threadId, true);
    case "run.interrupt":
      return stopTurn(context, command.threadId, command.holdQueue ?? true);
    case "subagent.stop":
      return client.cancelSubagent(command.subagentId).pipe(Effect.asVoid);
    case "runtime-request.respond":
      return respond(context, command);
    case "thread.user-input.dismiss":
      return client
        .answer(command.threadId, { call_id: command.requestId, answer: "", dismissed: true })
        .pipe(
          Effect.map(() => {
            store.updateModel(command.threadId, (model) =>
              model.answer(command.requestId, "cancelled"),
            );
            store.clearPendingRequest(command.threadId, command.requestId);
          }),
        );
    case "thread.pull-request.link":
      return Effect.gen(function* () {
        const reviewTarget =
          "reviewTarget" in command && typeof command.reviewTarget === "boolean"
            ? command.reviewTarget
            : undefined;
        const { links } = yield* client.linkThreadPr(command.threadId, {
          host: command.host,
          repository: command.repository,
          number: command.number,
          url: command.url,
          source: command.source,
          ...(command.repositoryWebUrl === undefined
            ? {}
            : { repository_web_url: command.repositoryWebUrl }),
          ...(reviewTarget === undefined ? {} : { reviewTarget }),
        });
        store.setThreadPullRequests(command.threadId, links);
      });
    case "thread.pull-request.unlink":
      return Effect.gen(function* () {
        const dismissStack =
          "dismissStack" in command && typeof command.dismissStack === "boolean"
            ? command.dismissStack
            : undefined;
        const { links } = yield* client.unlinkThreadPr(command.threadId, {
          host: command.host,
          repository: command.repository,
          number: command.number,
          ...(dismissStack === undefined ? {} : { dismissStack }),
        });
        store.setThreadPullRequests(command.threadId, links);
      });
    case "thread.pull-request-link.sync":
      return Effect.gen(function* () {
        const { links } = yield* client.syncThreadPr(command.threadId, {
          host: command.host,
          repository: command.repository,
          number: command.number,
          ...(command.url === undefined ? {} : { url: command.url }),
          snapshot: command.snapshot,
          stack: command.stack,
        });
        store.setThreadPullRequests(command.threadId, links);
      });
    case "thread.pull-request.watch":
      return Effect.gen(function* () {
        const { links } = yield* client.watchThreadPr(command.threadId, {
          host: command.host,
          repository: command.repository,
          number: command.number,
          watching: command.watching,
          ...(command.until === undefined ? {} : { until: command.until }),
          ...(command.checksPending === undefined ? {} : { checks_pending: command.checksPending }),
          ...(command.expectedEndedWatch === undefined
            ? {}
            : { expected_ended_watch: command.expectedEndedWatch }),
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
          try {
            const parsedHost = new URL(command.linkedPullRequest.url).host;
            if (parsedHost !== "") host = parsedHost;
          } catch {
            // Fall back to project identity host when URL is not absolute.
          }
          const { links } = yield* client.linkThreadPr(command.threadId, {
            host,
            repository: command.linkedPullRequest.repository,
            number: command.linkedPullRequest.number,
            url: command.linkedPullRequest.url,
            source: "created",
          });
          store.setThreadPullRequests(command.threadId, links);
        }
      });
    case "queued-run.edit":
    case "queued-run.cancel":
    case "queued-run.reorder":
    case "queued-run.start":
    case "queued-message.promote-to-steer":
    case "queue.resume":
      return changeQueue(context, command);
    case "thread.fork":
      return forkThread(context, command);
    case "thread.merge_back":
      return mergeBack(context, command);
    case "checkpoint.rollback":
      return rollback(context, command);
    default:
      return Effect.fail(new FalqUnsupportedError({ method: command.type }));
  }
}
