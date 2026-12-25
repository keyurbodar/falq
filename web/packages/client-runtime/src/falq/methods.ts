/** The app's RPC methods, answered from Falq's HTTP API and sockets. */
import {
  AssetAttachmentNotFoundError,
  AssetProjectFaviconNotFoundError,
  AssetWorkspaceAssetNotFoundError,
  AssetWorkspaceContextNotFoundError,
  type AssetResource,
} from "@t3tools/contracts/assets";
import { CommandId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  GitActionProgressEvent,
  GitRunStackedActionInput,
  GitRunStackedActionResult,
  VcsStatusLocalResult,
  VcsStatusRemoteResult,
} from "@t3tools/contracts/git";
import {
  ORCHESTRATION_V2_WS_METHODS,
  OrchestrationV2DispatchCommandError,
  OrchestrationV2GetThreadProjectionError,
  OrchestrationV2ThreadLaunchError,
  type OrchestrationV2ThreadStreamItem,
} from "@t3tools/contracts/orchestrationV2";
import { ProjectMutationError } from "@t3tools/contracts/project";
import type { ReviewDiffPreviewSource } from "@t3tools/contracts/review";
import { WS_METHODS, WsRpcGroup } from "@t3tools/contracts/rpc";
import { TerminalNotRunningError } from "@t3tools/contracts/terminal";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import type * as Rpc from "effect/rpc/Rpc";
import type * as RpcGroup from "effect/rpc/RpcGroup";
import * as RpcSchema from "effect/rpc/RpcSchema";

import type { WsRpcProtocolClient } from "../rpc/protocol.ts";
import {
  FALQ_BLOB_UPLOAD_PATH,
  falqBlobPath,
  type FalqClient,
  falqWorkspaceRawPath,
} from "./client.ts";
import {
  createFalqWorktree,
  dispatchFalqCommand,
  falqRejection,
  type FalqCommandContext,
  launchFalqThread,
} from "./commands.ts";
import { FalqUnsupportedError } from "./errors.ts";
import { falqProjectShell, findFalqProject, isFolderProjectId } from "./mapping.ts";
import { readFalqPatch } from "./patch.ts";
import { type FalqStore, projectIdOf } from "./store.ts";
import { falqTerminalId, falqTerminalKey, type FalqTerminals } from "./terminals.ts";
import type { FalqProject } from "./wire.ts";

type AnyRpc = RpcGroup.Rpcs<typeof WsRpcGroup>;
type Answer<R extends Rpc.Any> =
  Rpc.SuccessSchema<R> extends RpcSchema.Stream<infer Item, infer _>
    ? Stream.Stream<Item["Type"], Error>
    : Effect.Effect<Rpc.Success<R>, Error>;
type Handlers = {
  readonly [R in AnyRpc as R["_tag"]]?: (input: Rpc.Payload<R>) => Answer<R>;
};

export interface FalqMethodContext extends FalqCommandContext {
  readonly client: FalqClient;
  readonly store: FalqStore;
  readonly terminals: FalqTerminals;
  /** Loads the thread's history and follows its channel. False when Falq does not have it. */
  readonly openThread: (threadId: string) => Effect.Effect<boolean, Error>;
  /** Turns a path of this server into a URL a plain `<img>` or link can open. */
  readonly assetUrl: (path: string) => Effect.Effect<string, Error>;
}

/** A stream of what `listen` reports, for as long as it is read. */
const listening = <Item>(listen: (emit: (item: Item) => void) => () => void): Stream.Stream<Item> =>
  Stream.unwrap(
    Effect.gen(function* () {
      const queue = yield* Queue.unbounded<Item>();
      const stop = listen((item) => void Queue.offerUnsafe(queue, item));
      yield* Effect.addFinalizer(() => Effect.sync(stop));
      return Stream.fromQueue(queue);
    }),
  );

const ASSET_URL_TTL_MS = 60 * 60_000;
const UPLOAD_URL_TTL_MS = 10 * 60_000;
/** Falq names a blob only once it has the bytes, so an upload starts under a stand-in id. */
const PENDING_UPLOAD_PREFIX = "pending-";
const SEARCH_ENTRY_LIMIT = 200;

const escapeRegex = (text: string) => text.replace(/[\\^$.*+?()[\]{}|]/g, "\\$&");

/** `path` relative to the project folder, or null when it is outside. */
function relativePath(project: FalqProject, base: string | null, path: string): string | null {
  const root = project.cwd.replace(/\/+$/, "");
  const joined = path.startsWith("/") ? path : `${root}/${base ?? ""}/${path}`;
  const parts: Array<string> = [];
  for (const part of joined.split("/")) {
    if (part === "" || part === ".") continue;
    if (part === "..") parts.pop();
    else parts.push(part);
  }
  const resolved = `/${parts.join("/")}`;
  if (resolved === root) return "";
  return resolved.startsWith(`${root}/`) ? resolved.slice(root.length + 1) : null;
}

const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error));

function hashText(text: string): string {
  let hash = 0x811c9dc5;
  for (let index = 0; index < text.length; index += 1) {
    hash = Math.imul(hash ^ text.charCodeAt(index), 0x01000193);
  }
  return `${text.length.toString(36)}-${(hash >>> 0).toString(36)}`;
}

// ---- git ----

const readGitStatus = Effect.fnUntraced(function* (client: FalqClient, cwd: string) {
  const { ok, summary } = yield* client.gitStatus(cwd);
  if (!ok || summary == null) {
    return {
      isRepo: false,
      hasPrimaryRemote: false,
      isDefaultRef: false,
      refName: null,
      hasWorkingTreeChanges: false,
      workingTree: { files: [], insertions: 0, deletions: 0 },
    } satisfies VcsStatusLocalResult;
  }
  const patches =
    summary.changed_files === 0
      ? []
      : yield* Effect.all([client.gitDiff(cwd), client.gitDiff(cwd, true)], { concurrency: 2 });
  const files = new Map<string, { path: string; insertions: number; deletions: number }>();
  for (const { patch } of patches) {
    for (const file of readFalqPatch(patch)) {
      const known = files.get(file.path);
      files.set(file.path, {
        path: file.path,
        insertions: (known?.insertions ?? 0) + file.additions,
        deletions: (known?.deletions ?? 0) + file.deletions,
      });
    }
  }
  const listed = [...files.values()];
  const branch = summary.branch === "" || summary.branch === "HEAD" ? null : summary.branch;
  return {
    isRepo: true,
    // Falq lists no remotes, and pushing to a missing one fails with git's own message.
    hasPrimaryRemote: true,
    isDefaultRef: branch === "main" || branch === "master",
    refName: branch,
    ...(summary.head_oid === "" ? {} : { headSha: summary.head_oid }),
    hasWorkingTreeChanges: summary.changed_files > 0,
    workingTree: {
      ...(summary.repo_root === "" ? {} : { rootPath: summary.repo_root }),
      files: listed,
      // Untracked files are in Falq's count but not in its diff.
      fileCount: Math.max(summary.changed_files, listed.length),
      insertions: listed.reduce((total, file) => total + file.insertions, 0),
      deletions: listed.reduce((total, file) => total + file.deletions, 0),
    },
  } satisfies VcsStatusLocalResult;
});

/** Falq does not compare a branch with its upstream. */
const REMOTE_STATUS: VcsStatusRemoteResult = {
  hasUpstream: false,
  aheadCount: 0,
  behindCount: 0,
  pr: null,
};

const requireBranch = Effect.fnUntraced(function* (client: FalqClient, cwd: string) {
  const { branches } = yield* client.gitBranches(cwd);
  const current = branches.find((branch) => branch.current)?.name;
  return current ?? (yield* falqRejection("No branch is checked out."));
});

const runGitAction = Effect.fnUntraced(function* (
  client: FalqClient,
  input: GitRunStackedActionInput,
  report: (event: GitActionProgressEvent) => void,
) {
  const { actionId, cwd, action } = input;
  const base = { actionId, cwd, action };
  if (action === "create_pr" || action === "commit_push_pr") {
    return yield* new FalqUnsupportedError({ method: "creating pull requests" });
  }
  if (input.featureBranch === true) {
    return yield* new FalqUnsupportedError({ method: "naming a feature branch for a commit" });
  }
  const commits = action !== "push";
  const pushes = action !== "commit";
  const branch = yield* requireBranch(client, cwd);
  if (input.expectedBranch !== undefined && input.expectedBranch !== branch) {
    return yield* falqRejection(`'${branch}' is checked out, not '${input.expectedBranch}'.`);
  }
  if (commits && input.commitMessage === undefined) {
    return yield* falqRejection("Write a commit message: Falq does not generate one.");
  }
  report({
    ...base,
    kind: "action_started",
    phases: [...(commits ? (["commit"] as const) : []), ...(pushes ? (["push"] as const) : [])],
  });
  let commit: GitRunStackedActionResult["commit"] = { status: "skipped_not_requested" };
  if (commits && input.commitMessage !== undefined) {
    report({ ...base, kind: "phase_started", phase: "commit", label: "Committing..." });
    const { summary } = yield* client.gitStatus(cwd);
    if (summary?.changed_files === 0) commit = { status: "skipped_no_changes" };
    else {
      if (input.filePaths === undefined) yield* client.gitStage(cwd, "all");
      const { error: hash } = yield* client.gitCommit(
        cwd,
        input.commitMessage,
        input.filePaths ?? [],
      );
      const subject = input.commitMessage.split("\n")[0]?.trim() ?? "";
      commit = {
        status: "created",
        ...(hash.trim() === "" ? {} : { commitSha: hash.trim() }),
        ...(subject === "" ? {} : { subject }),
      };
    }
  }
  let push: GitRunStackedActionResult["push"] = { status: "skipped_not_requested" };
  if (pushes) {
    report({ ...base, kind: "phase_started", phase: "push", label: "Pushing..." });
    yield* client.gitPush(cwd, { branch, set_upstream: true });
    push = { status: "pushed", branch };
  }
  const done = [
    ...(commit.status === "created" ? ["Committed"] : []),
    ...(push.status === "pushed" ? ["Pushed"] : []),
  ].join(" and ");
  return {
    action,
    branch: { status: "skipped_not_requested" },
    commit,
    push,
    pr: { status: "skipped_not_requested" },
    toast: {
      title: done === "" ? "Nothing to commit" : `${done} ${branch}`,
      ...(commit.subject === undefined ? {} : { description: commit.subject }),
      cta: { kind: "none" },
    },
  } satisfies GitRunStackedActionResult;
});

// ---- the table ----

export function makeFalqMethods(context: FalqMethodContext): WsRpcProtocolClient {
  const { client, store, terminals, openThread } = context;

  /** Falq's file endpoints take a project and a path inside it, where the app has a folder. */
  const locate = (cwd: string) =>
    Effect.suspend(() => {
      const found = findFalqProject(store.projects(), cwd);
      return found === null || found.path === null
        ? Effect.fail(
            falqRejection(`Falq only reads files inside a project's folder, and '${cwd}' is not.`),
          )
        : Effect.succeed({ project: found.project, base: found.path });
    });
  const locatePath = Effect.fnUntraced(function* (cwd: string, path: string) {
    const { project, base } = yield* locate(cwd);
    const relative = relativePath(project, base, path);
    if (relative === null) {
      return yield* falqRejection(`'${path}' is outside the project's folder.`);
    }
    return { project, base, relative };
  });
  /** Drops the folder of `cwd` from a project path, giving the path the app asked about. */
  const fromBase = (base: string, path: string) =>
    base !== "" && path.startsWith(`${base}/`) ? path.slice(base.length + 1) : path;
  const isInBase = (base: string, path: string) => base === "" || path.startsWith(`${base}/`);

  const projection = Effect.fnUntraced(function* (threadId: string) {
    const found = yield* openThread(threadId);
    const model = store.model(threadId);
    if (!found || model === undefined) {
      return yield* new OrchestrationV2GetThreadProjectionError({
        threadId: ThreadId.make(threadId),
        message: `Falq has no thread '${threadId}'.`,
      });
    }
    return model.projection();
  });

  const turnPatch = Effect.fnUntraced(function* (
    threadId: string,
    fromTurnCount: number,
    toTurnCount: number,
  ) {
    yield* openThread(threadId);
    const turns = store.model(threadId)?.turns ?? [];
    const last = turns.findLast((turn) => turn.completedAtMs !== null)?.ordinal ?? 0;
    const turn = turns.find((candidate) => candidate.ordinal === toTurnCount);
    if (turn !== undefined && fromTurnCount === toTurnCount - 1) {
      return (yield* client.turnDiff(turn.id)).patch;
    }
    if (fromTurnCount === 0 && toTurnCount >= last)
      return (yield* client.threadDiff(threadId)).patch;
    return yield* falqRejection(
      "Falq compares one turn or the whole thread, not a range of turns.",
    );
  });

  const refreshModels = client.refreshModels.pipe(
    Effect.tap(({ models }) => Effect.sync(() => store.setModels(models))),
  );

  /** The path of `resource` on this server, or the error the app shows when it has none. */
  const assetPath = Effect.fnUntraced(function* (resource: AssetResource) {
    switch (resource._tag) {
      case "attachment": {
        const path = falqBlobPath(resource.attachmentId);
        if (yield* client.reachable(path)) return path;
        return yield* new AssetAttachmentNotFoundError({
          resource: { _tag: "attachment", attachmentId: resource.attachmentId },
        });
      }
      case "workspace-file":
      case "media-file":
      case "draft-workspace-file": {
        const cwd =
          resource._tag === "draft-workspace-file"
            ? resource.cwd
            : store.thread(resource.threadId)?.cwd;
        if (cwd === undefined) {
          return yield* new AssetWorkspaceContextNotFoundError({ resource });
        }
        const { project, relative } = yield* locatePath(cwd, resource.path);
        const path = falqWorkspaceRawPath(project.id, relative);
        if (yield* client.reachable(path)) return path;
        return yield* new AssetWorkspaceAssetNotFoundError({ resource });
      }
      case "project-favicon":
        return yield* new AssetProjectFaviconNotFoundError({ resource });
      default:
        return yield* new FalqUnsupportedError({ method: `the '${resource._tag}' asset` });
    }
  });

  const terminalSize = (input: {
    readonly threadId: string;
    readonly cwd?: string | undefined;
    readonly rows?: number | undefined;
    readonly cols?: number | undefined;
  }) => ({
    cwd: input.cwd ?? store.thread(input.threadId)?.cwd ?? "",
    ...(input.rows === undefined ? {} : { rows: input.rows }),
    ...(input.cols === undefined ? {} : { cols: input.cols }),
  });
  const notRunning = (input: { readonly threadId: string; readonly terminalId: string }) =>
    new TerminalNotRunningError({ threadId: input.threadId, terminalId: input.terminalId });

  const threadStream = (threadId: string, textDeltas: boolean) =>
    Stream.unwrap(
      projection(threadId).pipe(
        Effect.map(() =>
          listening<OrchestrationV2ThreadStreamItem>((emit) => {
            const stop = store.model(threadId)?.listen({ emit, textDeltas });
            emit({ kind: "synchronized", eventLogId: store.epoch });
            return stop ?? (() => {});
          }),
        ),
      ),
    );

  const handlers: Handlers = {
    // ---- server ----
    [WS_METHODS.serverGetConfig]: () => Effect.sync(() => store.config()),
    [WS_METHODS.subscribeServerConfig]: () => listening((emit) => store.listenConfig(emit)),
    [WS_METHODS.serverRefreshProviders]: (input) =>
      (input.refreshModels === true || input.fresh === true
        ? Effect.asVoid(refreshModels)
        : Effect.void
      ).pipe(Effect.map(() => ({ providers: store.config().providers }))),

    // ---- threads ----
    [ORCHESTRATION_V2_WS_METHODS.subscribeShell]: () =>
      listening((emit) => store.listenShell(emit)),
    [ORCHESTRATION_V2_WS_METHODS.subscribeThread]: (input) =>
      threadStream(input.threadId, input.acceptTextDeltas === true),
    [ORCHESTRATION_V2_WS_METHODS.getThreadProjection]: (input) => projection(input.threadId),
    [ORCHESTRATION_V2_WS_METHODS.dispatchCommand]: (command) =>
      dispatchFalqCommand(context, command).pipe(
        Effect.map(() => ({ sequence: store.nextSequence() })),
        Effect.mapError(
          (error) =>
            new OrchestrationV2DispatchCommandError({
              commandId: command.commandId,
              commandType: command.type,
              message: error.message,
              cause: error,
            }),
        ),
      ),
    [ORCHESTRATION_V2_WS_METHODS.launchThread]: (input) =>
      launchFalqThread(context, input).pipe(
        Effect.flatMap(({ threadId, resumed }) =>
          projection(threadId).pipe(
            Effect.map((thread) => ({
              threadId: ThreadId.make(threadId),
              projection: thread,
              resumed,
              sequence: store.nextSequence(),
            })),
          ),
        ),
        Effect.mapError(
          (error) =>
            new OrchestrationV2ThreadLaunchError({
              commandId: input.commandId,
              projectId: input.projectId,
              message: messageOf(error),
              cause: error,
            }),
        ),
      ),
    [ORCHESTRATION_V2_WS_METHODS.getArchivedShellSnapshot]: () =>
      Effect.sync(() => {
        const archived = store.threads().filter((row) => row.archived);
        return {
          schemaVersion: 1,
          snapshotSequence: store.sequence,
          projects: store.projectShells(archived),
          threads: archived.map((row) => store.threadShell(row)),
        };
      }),
    // Falq's forks and subagents are threads of their own, so a family is one thread.
    [ORCHESTRATION_V2_WS_METHODS.getThreadFamily]: ({ threadId }) =>
      Effect.sync(() => {
        const row = store.thread(threadId);
        return {
          snapshotSequence: store.sequence,
          threads: row === undefined || row.archived ? [] : [store.threadShell(row)],
        };
      }),
    [ORCHESTRATION_V2_WS_METHODS.getThreadTitles]: ({ threadIds }) =>
      Effect.sync(() =>
        Object.fromEntries(
          threadIds.flatMap((id) => {
            const row = store.thread(id);
            return row === undefined ? [] : [[id, store.threadShell(row).title]];
          }),
        ),
      ),
    [ORCHESTRATION_V2_WS_METHODS.getWorktreeThreadIds]: ({ worktreePath }) =>
      Effect.sync(() => ({
        threadIds: store
          .threads()
          .filter(({ cwd }) => cwd === worktreePath || cwd.startsWith(`${worktreePath}/`))
          .map(({ id }) => ThreadId.make(id)),
      })),
    [ORCHESTRATION_V2_WS_METHODS.searchThreads]: Effect.fnUntraced(function* (input) {
      if (input.titlesOnly === true) return { matches: [] };
      const { threads } = yield* client.searchThreads(input.query, input.limit ?? 20);
      const wanted = input.projectIds === undefined ? null : new Set<string>(input.projectIds);
      return {
        matches: threads.flatMap((row) => {
          const projectId = projectIdOf(store.projectOf(row));
          if (wanted !== null && !wanted.has(projectId)) return [];
          // Falq names the threads that match, not the message.
          return [
            {
              threadId: ThreadId.make(row.id),
              projectId,
              source: "user" as const,
              snippet: (row.brief === "" ? row.title : row.brief).slice(0, 240),
              messageCreatedAt: null,
            },
          ];
        }),
      };
    }),
    [ORCHESTRATION_V2_WS_METHODS.getTurnItem]: Effect.fnUntraced(function* (input) {
      const { turnItems } = yield* projection(input.threadId);
      return { item: turnItems.find((candidate) => candidate.id === input.itemId) ?? null };
    }),
    [ORCHESTRATION_V2_WS_METHODS.getTurnDiff]: (input) =>
      turnPatch(input.threadId, input.fromTurnCount, input.toTurnCount).pipe(
        Effect.map((diff) => ({
          threadId: input.threadId,
          fromTurnCount: input.fromTurnCount,
          toTurnCount: input.toTurnCount,
          diff,
        })),
      ),
    [ORCHESTRATION_V2_WS_METHODS.getFullThreadDiff]: (input) =>
      turnPatch(input.threadId, 0, input.toTurnCount).pipe(
        Effect.map((diff) => ({
          threadId: input.threadId,
          fromTurnCount: 0,
          toTurnCount: input.toTurnCount,
          diff,
        })),
      ),

    // ---- projects and files ----
    [WS_METHODS.projectsMutate]: Effect.fnUntraced(function* (mutation) {
      const fail = (error: Error) =>
        new ProjectMutationError({
          commandId: CommandId.make(mutation.commandId),
          message: error.message,
          cause: error,
        });
      const id: string = mutation.projectId;
      // Deleting answers with the project as it was.
      const before = store.project(id);
      if (mutation.type === "project.create") {
        const nowMs = store.now();
        const project: FalqProject = {
          id,
          name: mutation.title,
          cwd: mutation.workspaceRoot,
          machine_id: "local",
          setup_script: "",
          created_at: nowMs,
          updated_at: nowMs,
          default_model: mutation.defaultModelSelection?.model ?? "",
        };
        yield* client.createProject(project).pipe(Effect.mapError(fail));
        store.setProject(project);
      } else if (isFolderProjectId(id)) {
        return yield* fail(
          falqRejection("This folder is not a Falq project. Add it as one to change it."),
        );
      } else if (mutation.type === "project.delete") {
        yield* client.deleteProject(id).pipe(Effect.mapError(fail));
        store.removeProject(id);
      } else {
        const { title, workspaceRoot, defaultModelSelection } = mutation;
        if (
          title === undefined &&
          workspaceRoot === undefined &&
          defaultModelSelection === undefined
        ) {
          return yield* fail(new FalqUnsupportedError({ method: "this project setting" }));
        }
        const { project } = yield* client
          .updateProject(id, {
            ...(title === undefined ? {} : { name: title }),
            ...(workspaceRoot === undefined ? {} : { root_path: workspaceRoot }),
            ...(defaultModelSelection === undefined
              ? {}
              : { default_model: defaultModelSelection?.model ?? "" }),
          })
          .pipe(Effect.mapError(fail));
        if (project != null) store.setProject(project);
      }
      const current = store.project(id) ?? before;
      return current === undefined
        ? yield* fail(falqRejection(`Falq has no project '${id}'.`))
        : {
            ...falqProjectShell(current),
            deletedAt:
              mutation.type === "project.delete" ? new Date(store.now()).toISOString() : null,
          };
    }),
    [WS_METHODS.projectsListEntries]: Effect.fnUntraced(function* (input) {
      const { project, base, relative } = yield* locatePath(input.cwd, input.directoryPath ?? "");
      const reply = yield* client.workspaceEntries(project.id, {
        path: relative,
        // Without a folder the app wants the whole tree; with one, what is directly inside.
        ...(input.directoryPath === undefined ? { depth: 0 } : {}),
      });
      return {
        entries: reply.entries.map((entry) => ({
          path: fromBase(base, entry.path),
          kind: entry.kind === "dir" ? ("directory" as const) : ("file" as const),
        })),
        truncated: reply.truncated,
      };
    }),
    [WS_METHODS.projectsSearchEntries]: Effect.fnUntraced(function* (input) {
      const { project, base } = yield* locate(input.cwd);
      const folder = base === "" ? {} : { path: base };
      const listed = input.query === "" || input.kind === "directory";
      const found = listed
        ? yield* client.workspaceEntries(project.id, { ...folder, depth: 0 }).pipe(
            Effect.map(({ entries, truncated }) => ({
              truncated,
              entries: entries.flatMap(({ path, kind }) =>
                path.toLowerCase().includes(input.query.toLowerCase())
                  ? [{ path, kind: kind === "dir" ? ("directory" as const) : ("file" as const) }]
                  : [],
              ),
            })),
          )
        : yield* client.workspaceSearch(project.id, input.query, SEARCH_ENTRY_LIMIT).pipe(
            Effect.map(({ results, truncated }) => ({
              truncated,
              entries: results.map(({ path }) => ({ path, kind: "file" as const })),
            })),
          );
      const entries = found.entries.flatMap((entry) =>
        !isInBase(base, entry.path) ||
        (input.kind !== undefined && entry.kind !== input.kind) ||
        (input.imageOnly === true && !/\.(?:avif|gif|ico|jpe?g|png|svg|webp)$/i.test(entry.path))
          ? []
          : [{ ...entry, path: fromBase(base, entry.path) }],
      );
      return {
        entries: entries.slice(0, input.limit),
        truncated: found.truncated || entries.length > input.limit,
      };
    }),
    [WS_METHODS.projectsSearchContents]: Effect.fnUntraced(function* (input) {
      const { project, base } = yield* locate(input.cwd);
      const literal = input.useRegex ? input.query : escapeRegex(input.query);
      const pattern = input.wholeWord ? `\\b(?:${literal})\\b` : literal;
      const reply = yield* client.workspaceGrep(
        project.id,
        input.caseSensitive ? pattern : `(?i)${pattern}`,
        input.limit,
      );
      // Falq reports where a line's first match starts; the rest are found here.
      let ranges: RegExp | null = null;
      try {
        ranges = new RegExp(pattern, input.caseSensitive ? "gu" : "giu");
      } catch {
        // PCRE takes some patterns JavaScript does not: those lines show no highlight.
      }
      return {
        matches: reply.matches.flatMap((match) =>
          isInBase(base, match.path)
            ? [
                {
                  path: fromBase(base, match.path),
                  lineNumber: match.line,
                  lineContent: match.snippet,
                  matchRanges:
                    ranges === null
                      ? []
                      : [...match.snippet.matchAll(ranges)].flatMap(({ 0: text, index }) =>
                          text === "" ? [] : [{ start: index, end: index + text.length }],
                        ),
                },
              ]
            : [],
        ),
        truncated: reply.truncated,
      };
    }),
    [WS_METHODS.projectsReadFile]: Effect.fnUntraced(function* (input) {
      const { project, relative } = yield* locatePath(input.cwd, input.relativePath);
      const missing = { relativePath: input.relativePath, contents: "", byteLength: 0 };
      const file = yield* client.readFile(project.id, relative).pipe(
        Effect.catchIf(
          (error) => error.status === 404 && input.allowMissing === true,
          () => Effect.succeed(null),
        ),
      );
      if (file === null) return { ...missing, truncated: false, exists: false };
      if (file.is_binary) return yield* falqRejection("This file is not text.");
      return {
        relativePath: input.relativePath,
        contents: file.content,
        byteLength: file.size_bytes,
        truncated: false,
        exists: true,
      };
    }),
    [WS_METHODS.projectsWriteFile]: Effect.fnUntraced(function* (input) {
      const { project, relative } = yield* locatePath(input.cwd, input.relativePath);
      yield* client.writeFile(project.id, relative, input.contents);
      return { relativePath: input.relativePath };
    }),

    // ---- git ----
    [WS_METHODS.subscribeVcsStatus]: (input) =>
      // The app asks again whenever a turn ends or a panel opens.
      Stream.fromEffect(
        readGitStatus(client, input.cwd).pipe(
          Effect.map((local) => ({
            _tag: "snapshot" as const,
            local,
            remote: local.isRepo ? REMOTE_STATUS : null,
          })),
        ),
      ).pipe(Stream.concat(Stream.never)),
    [WS_METHODS.vcsRefreshStatus]: (input) =>
      readGitStatus(client, input.cwd).pipe(
        Effect.map((local) => ({ ...local, ...REMOTE_STATUS })),
      ),
    [WS_METHODS.vcsListRefs]: Effect.fnUntraced(function* (input) {
      const { ok } = yield* client.gitStatus(input.cwd);
      if (!ok) {
        return {
          refs: [],
          isRepo: false,
          hasPrimaryRemote: false,
          nextCursor: null,
          totalCount: 0,
        };
      }
      const [{ branches }, { worktrees }] = yield* Effect.all(
        [client.gitBranches(input.cwd), client.gitWorktrees(input.cwd)],
        { concurrency: 2 },
      );
      const query = input.query?.toLowerCase() ?? "";
      const found = branches.filter(
        ({ name }) => input.refKind !== "remote" && name.toLowerCase().includes(query),
      );
      const start = input.cursor ?? 0;
      const end = start + (input.limit ?? 100);
      return {
        isRepo: true,
        hasPrimaryRemote: true,
        refs: found.slice(start, end).map(({ name, current }) => ({
          name,
          current,
          isDefault: name === "main" || name === "master",
          worktreePath:
            worktrees.find(({ branch }) => branch === name || branch === `refs/heads/${name}`)
              ?.path ?? null,
        })),
        nextCursor: end < found.length ? end : null,
        totalCount: found.length,
      };
    }),
    [WS_METHODS.vcsCreateRef]: Effect.fnUntraced(function* (input) {
      if (input.switchRef !== true) {
        return yield* new FalqUnsupportedError({
          method: "creating a branch without checking it out",
        });
      }
      yield* client.gitCheckout(input.cwd, input.refName, true);
      return { refName: input.refName };
    }),
    [WS_METHODS.vcsSwitchRef]: (input) =>
      client
        .gitCheckout(input.cwd, input.refName)
        .pipe(Effect.as({ refName: input.refName as string | null })),
    [WS_METHODS.vcsPull]: Effect.fnUntraced(function* (input) {
      const before = (yield* client.gitStatus(input.cwd)).summary?.head_oid;
      yield* client.gitPull(input.cwd);
      const { summary } = yield* client.gitStatus(input.cwd);
      return {
        status:
          summary?.head_oid === before ? ("skipped_up_to_date" as const) : ("pulled" as const),
        refName: summary?.branch ?? (yield* requireBranch(client, input.cwd)),
        upstreamRef: null,
      };
    }),
    [WS_METHODS.vcsCreateWorktree]: Effect.fnUntraced(function* (input) {
      if (input.newRefName === undefined) {
        return yield* new FalqUnsupportedError({ method: "a worktree of an existing branch" });
      }
      const path = yield* createFalqWorktree(context, input.cwd, {
        branch: input.newRefName,
        baseRef: input.refName,
        path: input.path ?? undefined,
      });
      return { worktree: { path, refName: input.newRefName } };
    }),
    [WS_METHODS.vcsRemoveWorktree]: (input) =>
      client.gitRemoveWorktree(input.cwd, input.path).pipe(Effect.asVoid),
    [WS_METHODS.gitRunStackedAction]: (input) =>
      Stream.unwrap(
        Effect.gen(function* () {
          const events = yield* Queue.unbounded<GitActionProgressEvent>();
          const ended = yield* Deferred.make<void>();
          const report = (event: GitActionProgressEvent) => void Queue.offerUnsafe(events, event);
          const { actionId, cwd, action } = input;
          let phase: "commit" | "push" | null = null;
          yield* runGitAction(client, input, (event) => {
            if (event.kind === "phase_started") phase = event.phase === "push" ? "push" : "commit";
            report(event);
          }).pipe(
            Effect.match({
              onSuccess: (result) =>
                report({ actionId, cwd, action, kind: "action_finished", result }),
              onFailure: (error) =>
                report({
                  actionId,
                  cwd,
                  action,
                  kind: "action_failed",
                  phase,
                  message: error.message.trim() || "Git failed.",
                }),
            }),
            Effect.andThen(Deferred.succeed(ended, undefined)),
            Effect.forkScoped,
          );
          return Stream.fromQueue(events).pipe(
            Stream.takeUntil(({ kind }) => kind === "action_finished" || kind === "action_failed"),
          );
        }),
      ),
    [WS_METHODS.reviewGetDiffPreview]: Effect.fnUntraced(function* (input) {
      // Falq diffs against the last commit alone, so that is the base when the app leaves it open.
      const { baseRef = "HEAD", sourceKind: kind = "working-tree" } = input;
      if (input.commitSha !== undefined || baseRef !== "HEAD") {
        return yield* new FalqUnsupportedError({ method: "comparing branches or commits" });
      }
      const [unstaged, staged] = yield* Effect.all(
        [client.gitDiff(input.cwd), client.gitDiff(input.cwd, true)],
        { concurrency: 2 },
      );
      const wanted =
        input.files === undefined && input.file === undefined
          ? null
          : new Set(
              [...(input.files ?? []), ...(input.file ? [input.file] : [])].map((f) => f.path),
            );
      const diff = [staged.patch, unstaged.patch].filter((patch) => patch !== "").join("");
      const files = readFalqPatch(diff).map((file) => ({
        path: file.path,
        previousPath: file.previousPath,
        changeType:
          file.change === "added"
            ? ("new" as const)
            : file.change === "deleted"
              ? ("deleted" as const)
              : file.change === "renamed"
                ? ("rename-changed" as const)
                : ("change" as const),
        additions: file.additions,
        deletions: file.deletions,
      }));
      const source: ReviewDiffPreviewSource = {
        id: kind,
        kind,
        title: "Working tree",
        baseRef,
        headRef: null,
        diff,
        diffHash: hashText(diff),
        truncated: false,
        files: wanted === null ? files : files.filter(({ path }) => wanted.has(path)),
      };
      return { cwd: input.cwd, generatedAt: yield* DateTime.now, sources: [source] };
    }),

    // ---- terminals ----
    [WS_METHODS.terminalOpen]: (input) =>
      Effect.sync(() => terminals.open(input, terminalSize(input))),
    [WS_METHODS.terminalAttach]: (input) =>
      listening((emit) => terminals.attach(input, terminalSize(input), emit)),
    [WS_METHODS.terminalWrite]: (input) =>
      Effect.suspend(() => {
        // A panel can type into a terminal another tab opened.
        if (!terminals.has(input)) terminals.open(input, terminalSize(input));
        return terminals.write(input, input.data, input.binary === true)
          ? Effect.void
          : Effect.fail(notRunning(input));
      }),
    [WS_METHODS.terminalResize]: (input) =>
      Effect.suspend(() =>
        terminals.resize(input, input.rows, input.cols)
          ? Effect.void
          : Effect.fail(notRunning(input)),
      ),
    [WS_METHODS.terminalClear]: (input) => Effect.sync(() => terminals.clear(input)),
    [WS_METHODS.terminalClose]: (input) =>
      Effect.gen(function* () {
        const { terminalId, threadId } = input;
        const keys =
          terminalId === undefined ? terminals.ofThread(threadId) : [{ threadId, terminalId }];
        yield* Effect.forEach(
          keys,
          (key) =>
            client.closeTerminal(falqTerminalId(key)).pipe(
              // One that already ended is as closed as it gets.
              Effect.catchIf(
                (error) => error.status === 404 || error.code === "rejected",
                () => Effect.void,
              ),
              Effect.andThen(Effect.sync(() => terminals.closed(key))),
            ),
          { discard: true },
        );
      }),
    [WS_METHODS.subscribeTerminalMetadata]: () =>
      Stream.unwrap(
        client.terminals.pipe(
          Effect.map((reply) =>
            listening((emit) => {
              const stop = terminals.listenMetadata(emit);
              emit({
                type: "snapshot",
                terminals: reply.terminals.flatMap(({ id, cwd }) => {
                  const key = falqTerminalKey(id);
                  return key === null ? [] : [terminals.summary(key, cwd)];
                }),
              });
              return stop;
            }),
          ),
        ),
      ),

    // ---- attachments and requests ----
    [WS_METHODS.attachmentsCreateUploadUrl]: () =>
      Effect.sync(() => ({
        attachmentId: `${PENDING_UPLOAD_PREFIX}${crypto.randomUUID()}`,
        relativeUrl: FALQ_BLOB_UPLOAD_PATH,
        expiresAt: store.now() + UPLOAD_URL_TTL_MS,
      })),
    [WS_METHODS.attachmentsDelete]: ({ attachmentId }) =>
      attachmentId.startsWith(PENDING_UPLOAD_PREFIX)
        ? Effect.void
        : client.deleteBlob(attachmentId).pipe(Effect.asVoid),
    [WS_METHODS.assetsCreateUrl]: Effect.fnUntraced(function* ({ resource }) {
      const path = yield* assetPath(resource);
      return {
        relativeUrl: yield* context.assetUrl(path),
        expiresAt: store.now() + ASSET_URL_TTL_MS,
      };
    }),
    [WS_METHODS.secretsAnswerRequest]: Effect.fnUntraced(function* (input) {
      const secret = store.model(input.threadId)?.pendingSecret(input.turnItemId);
      if (secret === undefined) {
        return yield* falqRejection("The agent no longer waits for this secret.");
      }
      const { answer } = input;
      if (answer.type === "reference") {
        return yield* new FalqUnsupportedError({ method: "secret references" });
      }
      const value =
        answer.type === "decline"
          ? ""
          : "secret" in answer
            ? answer.secret
            : (Object.values(answer.values)[0] ?? "");
      // Falq reads an empty value as the user declining.
      yield* client.secret(input.threadId, secret.callId, secret.key, value);
      store.updateModel(input.threadId, (model) =>
        model.answer(secret.callId, value === "" ? "declined" : "resolved"),
      );
    }),
  };

  return new Proxy(handlers as Record<string, unknown>, {
    get: (target, method) => {
      if (typeof method !== "string" || method in target) return target[method as string];
      const rpc = WsRpcGroup.requests.get(method);
      if (rpc === undefined) return undefined;
      // Falq never has news on a subject it does not know, and refuses a request for one.
      return RpcSchema.isStreamSchema(rpc.successSchema) && method.includes("ubscribe")
        ? () => Stream.never
        : RpcSchema.isStreamSchema(rpc.successSchema)
          ? () => Stream.fail(new FalqUnsupportedError({ method }))
          : () => Effect.fail(new FalqUnsupportedError({ method }));
    },
  }) as unknown as WsRpcProtocolClient;
}
