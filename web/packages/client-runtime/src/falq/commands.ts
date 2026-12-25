/** The app's thread commands as Falq API calls. */
import type { ChatAttachment } from "@t3tools/contracts/chatAttachment";
import { ComposerContextRecord } from "@t3tools/contracts/composerContext";
import type { MessageId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2Command,
  OrchestrationV2ThreadLaunchInput,
} from "@t3tools/contracts/orchestrationV2";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { OrchestrationMessageContext } from "@t3tools/contracts/composerContext";
import type { ProviderInteractionMode, RuntimeMode } from "@t3tools/contracts/providerPolicy";
import { projectComposerContextForProvider } from "@t3tools/shared/composerContextReferences";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import type { FalqClient, FalqThreadPatch } from "./client.ts";
import { FalqRequestError, FalqUnsupportedError } from "./errors.ts";
import {
  falqModelFields,
  falqTags,
  falqThreadModes,
  falqWorktreePath,
  isFolderProjectId,
  toFalqModes,
} from "./mapping.ts";
import type { FalqStore } from "./store.ts";
import { falqQuestionAnswer } from "./thread.ts";
import type { FalqPrompt } from "./turns.ts";
import type { FalqProject, FalqThread } from "./wire.ts";

export type FalqCommandError = FalqRequestError | FalqUnsupportedError;

export const falqRejection = (message: string) =>
  new FalqRequestError({ path: "", status: 0, code: "rejected", message });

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
  /** Messages this client has steered with, since Falq cannot tell a resend from a new one. */
  readonly steered: Set<string>;
}

const missingThread = (id: string) => falqRejection(`Falq has no thread '${id}'.`);

const requireThread = ({ store }: FalqCommandContext, id: string) =>
  Effect.suspend(() => {
    const row = store.thread(id);
    return row === undefined ? Effect.fail(missingThread(id)) : Effect.succeed(row);
  });

const patchThread = Effect.fnUntraced(function* (
  context: FalqCommandContext,
  id: string,
  patch: FalqThreadPatch,
) {
  const { thread } = yield* context.client.updateThread(id, patch);
  // `app:events` repeats it, but a caller reads its own change right after this returns.
  if (thread != null) context.store.setThread(thread);
});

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
  const prompt: FalqPrompt = {
    messageId: message.messageId,
    text: message.text,
    attachments: message.attachments,
    ...(message.context === undefined ? {} : { context: message.context }),
    atMs: store.now(),
  };
  // Falq keeps no prompt of a turn that fails, so a thread nobody has opened yet remembers it too.
  store.openModel(threadId);
  store.updateModel(threadId, (model) => model.send(turnId, prompt));
  yield* client
    .send(threadId, {
      prompt: promptText(message),
      op_id: message.messageId,
      ...(selection === undefined ? {} : falqModelFields(selection)),
      interaction_mode: toFalqModes(interactionMode, runtimeMode).interaction_mode ?? "default",
      attachment_ids: message.attachments.map((attachment) => attachment.id),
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

const steerMessage = Effect.fnUntraced(function* (
  { client, store, steered }: FalqCommandContext,
  threadId: string,
  message: OutgoingMessage,
) {
  if (steered.has(message.messageId)) return;
  steered.add(message.messageId);
  const reply = yield* client
    .steer(threadId, promptText(message))
    .pipe(Effect.tapError(() => Effect.sync(() => steered.delete(message.messageId))));
  const prompt: FalqPrompt = {
    messageId: message.messageId,
    text: message.text,
    attachments: [],
    ...(message.context === undefined ? {} : { context: message.context }),
    atMs: store.now(),
  };
  // The turn can end as the message arrives; Falq then starts a new one with it.
  store.updateModel(threadId, (model) => {
    if (!reply.steered || !model.steer(prompt)) model.send(reply.turn_id, prompt);
  });
}, Effect.uninterruptible);

const dispatchMessage = Effect.fnUntraced(function* (
  context: FalqCommandContext,
  command: Extract<OrchestrationV2Command, { type: "message.dispatch" }>,
) {
  const { threadId } = command;
  const activity = context.store.activity(threadId);
  const running =
    activity !== undefined && (activity.status === "running" || activity.status === "waiting");
  if (command.modelSelection !== undefined) {
    const row = yield* requireThread(context, threadId);
    const { harness, model } = falqModelFields(command.modelSelection);
    if (row.harness !== harness || row.model !== model) {
      yield* patchThread(context, threadId, { harness, model });
    }
  }
  const intent = command.deliveryIntent;
  if (running && (intent === "restart" || command.dispatchMode.type === "restart_active")) {
    yield* context.client.abort(threadId);
  } else if (
    running &&
    command.dispatchMode.type !== "queue_after_active" &&
    // A steer carries text alone, so a message with files waits its turn instead.
    command.attachments.length === 0
  ) {
    return yield* steerMessage(context, threadId, command);
  }
  yield* sendMessage(context, threadId, command, command.modelSelection);
});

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

/**
 * Makes a worktree on a new branch. Falq starts one from the checked-out commit and moves a branch
 * that already exists, so both a taken name and another base are refused.
 */
export const createFalqWorktree = Effect.fnUntraced(function* (
  { client }: Pick<FalqCommandContext, "client">,
  repo: string,
  input: {
    readonly branch: string;
    readonly path?: string | undefined;
    readonly baseRef?: string | undefined;
  },
) {
  const path = input.path ?? falqWorktreePath(repo, input.branch);
  const { worktrees } = yield* client.gitWorktrees(repo);
  // A resent request finds the worktree its first try made.
  if (worktrees.some((tree) => tree.path === path && tree.branch.endsWith(input.branch))) {
    return path;
  }
  const { branches } = yield* client.gitBranches(repo);
  const current = branches.find((branch) => branch.current)?.name;
  if (input.baseRef !== undefined && input.baseRef !== current) {
    return yield* falqRejection(
      `Falq starts a worktree from the checked-out branch${current === undefined ? "" : ` (${current})`}. Check out '${input.baseRef}' first.`,
    );
  }
  if (branches.some((branch) => branch.name === input.branch)) {
    return yield* falqRejection(`A branch named '${input.branch}' already exists.`);
  }
  yield* client.gitCreateWorktree(repo, path, input.branch);
  return path;
});

const createThread = Effect.fnUntraced(function* (
  context: FalqCommandContext,
  input: {
    readonly id: string;
    readonly title: string;
    readonly cwd: string;
    readonly modelSelection: ModelSelection;
    readonly runtimeMode: RuntimeMode;
    readonly interactionMode: ProviderInteractionMode;
    readonly machineId: string;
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
    tags_json: "[]",
  };
  yield* context.client.createThread(row);
  // Falq announces changed threads, not new ones.
  context.store.setThread(row);
});

const threadFolder = (project: FalqProject, worktreePath: string | null) =>
  worktreePath ?? project.cwd;

export const launchFalqThread = Effect.fnUntraced(function* (
  context: FalqCommandContext,
  input: OrchestrationV2ThreadLaunchInput,
) {
  const project = yield* requireProject(context, input.projectId);
  const id = input.threadId ?? crypto.randomUUID();
  const existing = context.store.thread(id);
  const strategy = input.workspaceStrategy;
  // A resent launch finds its thread in the worktree the first try made.
  const inWorktree = existing !== undefined && existing.cwd !== project.cwd;
  if (existing === undefined || (strategy.type === "worktree" && !inWorktree)) {
    if (existing !== undefined) {
      const { events } = yield* context.client.thread(id);
      if (events.length > 0) {
        return yield* falqRejection("Falq cannot move a thread to a worktree once it has started.");
      }
    }
    let cwd = project.cwd;
    if (strategy.type === "existing_worktree") cwd = strategy.worktreePath;
    if (strategy.type === "worktree") {
      if (strategy.startFromOrigin === true) {
        return yield* falqRejection("Falq starts worktrees from the local checkout, not origin.");
      }
      cwd = yield* createFalqWorktree(context, project.cwd, {
        branch: strategy.branch ?? `falq/${id.slice(0, 8)}`,
        baseRef: strategy.baseRef,
      });
    }
    yield* createThread(context, {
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

const respond = Effect.fnUntraced(function* (
  { client, store }: FalqCommandContext,
  command: Extract<OrchestrationV2Command, { type: "runtime-request.respond" }>,
) {
  const { threadId, requestId, decision, answers } = command;
  if (decision === "cancel") {
    yield* client.abort(threadId);
    return;
  }
  if (decision !== undefined) {
    const approved = decision !== "decline";
    yield* client.confirm(threadId, requestId, approved);
    store.updateModel(threadId, (model) =>
      model.answer(requestId, approved ? "resolved" : "declined"),
    );
    return;
  }
  const answer = falqQuestionAnswer(answers ?? {});
  yield* client.answer(threadId, requestId, answer);
  store.updateModel(threadId, (model) => model.answer(requestId, "resolved", answer));
});

export function dispatchFalqCommand(
  context: FalqCommandContext,
  command: OrchestrationV2Command,
): Effect.Effect<void, FalqCommandError> {
  const { client, store } = context;
  const patch = (id: string, change: FalqThreadPatch) => patchThread(context, id, change);
  switch (command.type) {
    case "message.dispatch":
      return dispatchMessage(context, command);
    case "thread.create":
      return Effect.gen(function* () {
        const project = yield* requireProject(context, command.projectId);
        // A resent create must not write over a thread that has since moved on.
        if (store.thread(command.threadId) !== undefined) return;
        yield* createThread(context, {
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
          const { events } = yield* client.thread(command.threadId);
          if (events.length > 0) return;
        }
        yield* client.deleteThread(command.threadId);
        store.removeThread(command.threadId);
      });
    case "thread.archive":
      return patch(command.threadId, { archived: true });
    case "thread.unarchive":
      return patch(command.threadId, { archived: false });
    case "thread.settle":
      return patch(command.threadId, { settled: true });
    case "thread.unsettle":
      return patch(command.threadId, { settled: false });
    case "thread.snooze":
      return patch(command.threadId, {
        snoozed_until_ms: DateTime.toEpochMillis(DateTime.makeUnsafe(command.snoozedUntil)),
      });
    case "thread.unsnooze":
      return patch(command.threadId, { snoozed_until_ms: 0 });
    case "thread.pin":
      return patch(command.threadId, { pinned: true });
    case "thread.unpin":
      return patch(command.threadId, { pinned: false });
    case "thread.tag.set":
      return Effect.gen(function* () {
        const row = yield* requireThread(context, command.threadId);
        const tags = falqTags(row).filter((tag) => tag !== command.tag);
        yield* patch(command.threadId, {
          tags_json: JSON.stringify(command.tagged ? [...tags, command.tag] : tags),
        });
      });
    case "thread.visit":
      return Effect.gen(function* () {
        const row = yield* requireThread(context, command.threadId);
        store.visit(
          command.threadId,
          DateTime.toEpochMillis(DateTime.makeUnsafe(command.visitedAt)),
        );
        if (row.unread) yield* patch(command.threadId, { unread: false });
      });
    case "thread.mark-unread":
      return patch(command.threadId, { unread: true });
    case "thread.metadata.update":
      return Effect.gen(function* () {
        const row = yield* requireThread(context, command.threadId);
        const project = store.projectOf(row);
        const cwd =
          command.worktreePath === undefined
            ? row.cwd
            : threadFolder(project, command.worktreePath);
        if (cwd !== row.cwd || command.regenerateTitle === true) {
          return yield* new FalqUnsupportedError({
            method: cwd === row.cwd ? "generating a title" : "moving a thread to another folder",
          });
        }
        // The branch is whatever the thread's folder has checked out, so there is none to store.
        if (command.title !== undefined) yield* patch(command.threadId, { title: command.title });
      });
    case "thread.model-selection.set":
      return patch(command.threadId, falqModelFields(command.modelSelection));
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
    case "run.interrupt":
      return client.abort(command.threadId).pipe(
        Effect.asVoid,
        // Nothing left to stop is what was asked for.
        Effect.catchIf(
          (error) => error.code === "rejected",
          () => Effect.void,
        ),
      );
    case "runtime-request.respond":
      return respond(context, command);
    default:
      return Effect.fail(new FalqUnsupportedError({ method: command.type }));
  }
}
