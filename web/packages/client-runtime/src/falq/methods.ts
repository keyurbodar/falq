/** The app's RPC methods, answered from Falq's HTTP API and sockets. */
import { AgentFeedbackRequestError } from "@falq/contracts/agentFeedback";
import {
  type AgentToolsList,
  type AgentToolsMcpServer,
  type AgentToolsSkill,
  McpServerName,
} from "@falq/contracts/agentTools";
import {
  AssetAttachmentNotFoundError,
  AssetProjectFaviconNotFoundError,
  AssetWorkspaceAssetNotFoundError,
  AssetWorkspaceContextNotFoundError,
  type AssetResource,
} from "@falq/contracts/assets";
import {
  CommandId,
  ProjectId,
  type RunId,
  ScheduledTaskId,
  ThreadId,
} from "@falq/contracts/baseSchemas";
import type { ModelSelection } from "@falq/contracts/modelSelection";
import type {
  GitActionProgressEvent,
  GitActionProgressPhase,
  GitRunStackedActionInput,
  GitRunStackedActionResult,
  VcsStatusStreamEvent,
} from "@falq/contracts/git";
import {
  ORCHESTRATION_V2_WS_METHODS,
  type OrchestrationV2CommandOutputFrame,
  OrchestrationV2DispatchCommandError,
  OrchestrationV2ForceStopThreadError,
  type OrchestrationV2GetNativeChildWorkResult,
  OrchestrationV2GetThreadProjectionError,
  type OrchestrationV2GetWorkflowScriptResult,
  type OrchestrationV2NativeChildWork,
  type OrchestrationV2PromptSuggestion,
  OrchestrationV2SearchThreadError,
  type OrchestrationV2SearchThreadInput,
  type OrchestrationV2SearchThreadResult,
  OrchestrationV2ThreadLaunchError,
  type OrchestrationV2ThreadStreamItem,
  type OrchestrationV2TurnItem,
} from "@falq/contracts/orchestrationV2";
import { FilesystemBrowseError } from "@falq/contracts/filesystem";
import { PeerLinkRequestError, ThreadHandoffError } from "@falq/contracts/peerLink";
import {
  type DiscoveredLocalServer,
  type DiscoveredLocalServerList,
  PreviewStopLocalServerError,
} from "@falq/contracts/preview";
import {
  type ProjectMutation,
  ProjectMutationError,
  ProjectWriteFileError,
} from "@falq/contracts/project";
import { WS_METHODS, wsRpcMethodKind } from "@falq/contracts/rpc";
import {
  ScheduledTaskError,
  type ScheduledTaskWebhookDelivery,
  ScheduledTaskWebhookDeliveryId,
  type ScheduledTaskWebhookDeliverySummary,
} from "@falq/contracts/scheduledTask";
import { TerminalNotRunningError } from "@falq/contracts/terminal";
import {
  type TaskFolder,
  TaskFolderError,
  type WorkspaceFolder,
  type WorkspaceScannedFolder,
  type WorktreeLayoutCommand,
} from "@falq/contracts/workspaceFolders";
import { resolveAutoFeatureBranchName } from "@falq/shared/git";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";

import type { WsRpcProtocolClient } from "../rpc/protocol.ts";
import {
  cacheFalqInlineSyntax,
  FALQ_BLOB_UPLOAD_PATH,
  falqBlobPath,
  type FalqClient,
  falqWorkspaceRawPath,
} from "./client.ts";
import { agentHandlers } from "./agents.ts";
import { cloneHandlers } from "./clones.ts";
import { diagnosticsHandlers } from "./diagnostics.ts";
import { githubIssueHandlers } from "./githubIssues.ts";
import { orcaParityHandlers } from "./orcaParity.ts";
import { previewAndDeviceHandlers } from "./previewAndDevices.ts";
import { providerAuthHandlers } from "./providerAuth.ts";
import { serverAndPeerHandlers } from "./serverAndPeers.ts";
import { workflowHandlers } from "./workflows.ts";
import {
  createFalqWorktree,
  dispatchFalqCommand,
  type FalqCommandContext,
  launchFalqThread,
  moveFalqThread,
} from "./commands.ts";
import { falqRejection, FalqUnsupportedError } from "./errors.ts";
import {
  falqVcsStatusFromRich,
  hasRichGitFields,
  readFalqBranchCommits,
  readFalqDiffContents,
  readFalqDiffSources,
  readFalqRefs,
  readFalqUpstream,
  readFalqVcsStatus,
  splitRemoteBranch,
} from "./git.ts";
import { pullRequestHandlers } from "./pullRequests.ts";
import {
  falqMachineEnvironmentId,
  falqMachineIdOf,
  isFalqMachineOnline,
  isLocalFalqMachine,
} from "./machines.ts";
import {
  at,
  falqFolderProject,
  falqModelFields,
  findFalqProject,
  isFolderProjectId,
} from "./mapping.ts";
import { type Handlers, listening, messageOf, rereading } from "./rpc.ts";
import { falqScheduledTask, routineHandlers } from "./routines.ts";
import { serviceHandlers } from "./services.ts";
import type { FalqProjectFields, FalqProjectFieldsById, FalqSettings } from "./settings.ts";
import { type FalqLocalServerSnapshot, type FalqStore, projectIdOf } from "./store.ts";
import { falqTerminalId, falqTerminalKey, type FalqTerminals } from "./terminals.ts";
import type {
  FalqBrowse,
  FalqEvent,
  FalqGitStatus,
  FalqLocalServer,
  FalqProject,
  FalqThread,
} from "./wire.ts";
import { worktreeSetupHandlers } from "./worktreeSetup.ts";

export interface FalqMethodContext extends FalqCommandContext {
  readonly client: FalqClient;
  readonly store: FalqStore;
  readonly terminals: FalqTerminals;
  /** Loads the thread's history and follows its channel. False when Falq does not have it. */
  readonly openThread: (threadId: string) => Effect.Effect<boolean, Error>;
  /** Turns a path of this server into a URL a plain `<img>` or link can open. */
  readonly assetUrl: (path: string) => Effect.Effect<string, Error>;
  /** Runs what goes on after the call that asked for it, for as long as the session lasts. */
  readonly run: (effect: Effect.Effect<unknown>) => unknown;
  /** Has `listener` get app events until the session ends. */
  readonly onEvent: (listener: (event: FalqEvent) => void) => void;
  readonly saveSettings: (settings: FalqSettings) => void;
  readonly saveProjectFields: (fields: FalqProjectFieldsById, changedProjectId?: string) => void;
}

const ASSET_URL_TTL_MS = 60 * 60_000;
const UPLOAD_URL_TTL_MS = 10 * 60_000;
/** Falq names a blob only once it has the bytes, so an upload starts under a stand-in id. */
const PENDING_UPLOAD_PREFIX = "pending-";
const SEARCH_ENTRY_LIMIT = 200;
/** The most text the app is given of a file that is over Falq's own limit. */
const PARTIAL_FILE_BYTES = 1024 * 1024;
/** Files change in bursts, and one read of the status covers them all. */
const VCS_SETTLE_MS = 300;
const SNIPPET_CHARS = 240;
const IGNORED_FILE_LIMIT = 2_000;
/** How often terminals are asked about, since no event tells when what runs in one ends. */
const MAX_SEARCH_NAVIGATION_ENTRIES = 17;

const escapeRegex = (text: string) => text.replace(/[\\^$.*+?()[\]{}|]/g, "\\$&");

/** `path` from `base`, without `.` and `..`. */
function resolvePath(base: string, path: string): string {
  const parts: Array<string> = [];
  for (const part of (path.startsWith("/") ? path : `${base}/${path}`).split("/")) {
    if (part === "" || part === ".") continue;
    if (part === "..") parts.pop();
    else parts.push(part);
  }
  return `/${parts.join("/")}`;
}

/** `path` relative to `root`, or null when it is outside. */
function pathInside(root: string, path: string): string | null {
  const top = root.replace(/\/+$/, "");
  if (path === top || path === `${top}/`) return "";
  return path.startsWith(`${top}/`) ? path.slice(top.length + 1) : null;
}

/** Whether the event can have changed what git says about `folders`. */
function touchesFolder(store: FalqStore, event: FalqEvent, folders: ReadonlyArray<string>) {
  const within = (path: string) =>
    path !== "" &&
    folders.some(
      (folder) => pathInside(folder, path) !== null || pathInside(path, folder) !== null,
    );
  switch (event.event) {
    case "vcs_status_changed":
      return within(event.data.cwd);
    case "workspace_changed":
      return within(event.data.path);
    case "turn_settled":
      // Falq watches projects, and a thread can work in a folder that is none.
      return within(store.thread(event.data.thread_id)?.cwd ?? "");
    default:
      return false;
  }
}

/** The part of `text` around `query`, as one line. */
function snippetOf(text: string, query: string): string {
  const lower = text.toLowerCase();
  const normalized = query.trim().toLowerCase();
  let at = lower.indexOf(normalized);
  let matchLen = normalized.length;
  if (at < 0) {
    const tokens = normalized.split(/\s+/).filter((token) => token.length > 0);
    for (const token of tokens) {
      const idx = lower.indexOf(token);
      if (idx >= 0) {
        at = idx;
        matchLen = token.length;
        break;
      }
    }
  }
  const start = Math.max(0, at - Math.floor((SNIPPET_CHARS - matchLen) / 2));
  return text
    .slice(start, start + SNIPPET_CHARS)
    .replace(/\s+/g, " ")
    .trim();
}

function generateDeterministicCommitMessage(filePaths: ReadonlyArray<string>): string {
  const names = filePaths
    .map((path) => path.split("/").pop() ?? path)
    .filter((name) => name !== "");
  if (names.length === 0) return "chore: update workspace";
  if (names.length <= 2) return `chore: update ${names.join(", ")}`;
  return `chore: update ${names.slice(0, 2).join(", ")} (+${names.length - 2} more)`;
}

function searchableEntryOf(
  item: OrchestrationV2TurnItem,
): { readonly entryId: string; readonly runId: RunId | null; readonly text: string } | null {
  switch (item.type) {
    case "user_message":
    case "assistant_message":
      return { entryId: item.messageId, runId: item.runId, text: item.text };
    case "proposed_plan":
      return { entryId: item.id, runId: item.runId, text: item.markdown };
    case "reasoning":
      return { entryId: item.id, runId: item.runId, text: item.text };
    case "notification":
      return { entryId: item.id, runId: item.runId, text: item.summary };
    case "command_execution":
      return {
        entryId: item.id,
        runId: item.runId,
        text: [item.input, item.description ?? "", item.output ?? ""]
          .filter((part) => part !== "")
          .join("\n"),
      };
    case "dynamic_tool": {
      const parts = [
        item.toolName ?? "",
        typeof item.input === "string" ? item.input : item.input ? JSON.stringify(item.input) : "",
        typeof item.output === "string"
          ? item.output
          : item.output
            ? JSON.stringify(item.output)
            : "",
      ].filter((part) => part !== "");
      return { entryId: item.id, runId: item.runId, text: parts.join("\n") };
    }
    case "file_change":
      return {
        entryId: item.id,
        runId: item.runId,
        text: [
          item.fileName,
          item.diffStr ?? "",
          ...(item.changes?.map((change) => change.path) ?? []),
        ]
          .filter((part) => part !== "")
          .join("\n"),
      };
    case "user_input_request": {
      const promptText = item.questions
        .flatMap((question) => [question.header, question.question])
        .join("\n");
      return { entryId: item.id, runId: item.runId, text: promptText };
    }
    default:
      return null;
  }
}

function countSubstringOccurrences(haystack: string, needleLower: string): number {
  if (needleLower === "" || haystack === "") return 0;
  const lower = haystack.toLowerCase();
  let count = 0;
  let pos = 0;
  while (pos <= lower.length - needleLower.length) {
    const found = lower.indexOf(needleLower, pos);
    if (found < 0) break;
    count += 1;
    pos = found + needleLower.length;
  }
  return count;
}

interface SearchMatchEntry {
  readonly entryId: string;
  readonly runId: RunId | null;
  readonly startIndex: number;
  readonly count: number;
}

function buildSearchThreadResult(
  entries: ReadonlyArray<SearchMatchEntry>,
  totalMatches: number,
  input: OrchestrationV2SearchThreadInput,
  snapshotSequence: number,
): OrchestrationV2SearchThreadResult {
  if (totalMatches === 0) {
    return {
      complete: true,
      snapshotSequence,
      totalMatches: 0,
      activeIndex: 0,
      match: null,
      navigation: [],
    };
  }
  let baseIndex = 0;
  if (input.start !== undefined) {
    const found = entries.find((entry) => entry.entryId === input.start!.entryId);
    if (found !== undefined) {
      baseIndex = found.startIndex + Math.min(input.start.occurrence, found.count - 1);
    }
  } else if (input.index !== undefined) {
    baseIndex = Math.min(Math.max(0, input.index), totalMatches - 1);
  }
  const delta = input.offset ?? 0;
  const activeIndex = (((baseIndex + delta) % totalMatches) + totalMatches) % totalMatches;
  const activeEntryPos = entries.findIndex(
    (entry) => activeIndex >= entry.startIndex && activeIndex < entry.startIndex + entry.count,
  );
  const activeEntry = entries[activeEntryPos >= 0 ? activeEntryPos : 0]!;
  const navStart = Math.max(
    0,
    Math.min(
      Math.max(0, entries.length - MAX_SEARCH_NAVIGATION_ENTRIES),
      Math.max(0, activeEntryPos) - Math.floor(MAX_SEARCH_NAVIGATION_ENTRIES / 2),
    ),
  );
  return {
    complete: true,
    snapshotSequence,
    totalMatches,
    activeIndex,
    match: {
      entryId: activeEntry.entryId,
      runId: activeEntry.runId,
      occurrence: activeIndex - activeEntry.startIndex,
    },
    navigation: entries.slice(navStart, navStart + MAX_SEARCH_NAVIGATION_ENTRIES),
  };
}

function searchTurnItems(
  items: ReadonlyArray<OrchestrationV2TurnItem>,
  input: OrchestrationV2SearchThreadInput,
  snapshotSequence: number,
): OrchestrationV2SearchThreadResult {
  const needleLower = input.query.trim().toLowerCase();
  const entries: Array<SearchMatchEntry> = [];
  let totalMatches = 0;
  for (const item of items) {
    const entry = searchableEntryOf(item);
    if (entry === null) continue;
    const count = countSubstringOccurrences(entry.text, needleLower);
    if (count === 0) continue;
    entries.push({
      entryId: entry.entryId,
      runId: entry.runId,
      startIndex: totalMatches,
      count,
    });
    totalMatches += count;
  }
  return buildSearchThreadResult(entries, totalMatches, input, snapshotSequence);
}

/** The model and agent a project's new threads start with, which "" leaves to Falq. */
function defaultModelFields(selection: ModelSelection | null | undefined) {
  const { model, harness } =
    selection == null ? { model: "", harness: "" } : falqModelFields(selection);
  return { default_model: model, default_harness: harness };
}

/** The part of a project change this browser keeps, which Falq has no place for. */
function keptProjectFields(
  change: Extract<ProjectMutation, { type: "project.update" }>,
  nowMs: number,
): FalqProjectFields {
  const { projectIcon, faviconPath, defaultThreadEnvMode, scripts, pinned, archived } = change;
  const now = new Date(nowMs).toISOString();
  return {
    ...(projectIcon === undefined ? {} : { projectIcon }),
    ...(faviconPath === undefined ? {} : { faviconPath }),
    ...(defaultThreadEnvMode === undefined ? {} : { defaultThreadEnvMode }),
    ...(scripts === undefined ? {} : { scripts }),
    ...(pinned === undefined ? {} : { pinnedAt: pinned ? now : null }),
    ...(archived === undefined ? {} : { archivedAt: archived ? now : null }),
  };
}

/** Project settings only a server at work on the project could carry out. */
const WORKED_FIELDS = ["autoPull", "trackedFolders", "trackFolders", "untrackFolders"] as const;
/** Turning such a setting off asks for nothing. */
const isAsked = (value: boolean | ReadonlyArray<unknown> | undefined) =>
  typeof value === "object" ? value.length > 0 : value === true;

/** Whether the app asked for ignored files too, which its contract does not name. */
const wantsIgnored = (input: object) => "includeIgnored" in input && input.includeIgnored === true;

// ---- git ----

const currentBranch = Effect.fnUntraced(function* (
  branches: ReadonlyArray<{ readonly name: string; readonly current: boolean }>,
) {
  const current = branches.find((branch) => branch.current)?.name;
  return current ?? (yield* falqRejection("No branch is checked out."));
});

const requireBranch = (client: FalqClient, cwd: string) =>
  client.gitBranches(cwd).pipe(Effect.flatMap(({ branches }) => currentBranch(branches)));

const runGitAction = Effect.fnUntraced(function* (
  client: FalqClient,
  input: GitRunStackedActionInput,
  report: (event: GitActionProgressEvent) => void,
  onBranch: (branch: string) => void,
  onPr?: (pr: { readonly number: number; readonly url: string }) => void,
) {
  const { actionId, cwd, action } = input;
  const base = { actionId, cwd, action };
  const createsPr = action === "create_pr" || action === "commit_push_pr";
  const commits = action === "commit" || action === "commit_push" || action === "commit_push_pr";
  const pushes =
    action === "push" ||
    action === "commit_push" ||
    action === "commit_push_pr" ||
    action === "create_pr";
  const { branches } = yield* client.gitBranches(cwd);
  let branch = yield* currentBranch(branches);
  if (input.expectedBranch !== undefined && input.expectedBranch !== branch) {
    return yield* falqRejection(`'${branch}' is checked out, not '${input.expectedBranch}'.`);
  }
  const branchesOff = input.featureBranch === true;
  if (branchesOff && !commits) {
    return yield* falqRejection("Only a commit can go to a new feature branch.");
  }
  let resolvedCommitMessage = input.commitMessage?.trim() ?? "";
  let cachedStatus: FalqGitStatus | null = null;
  if (commits && resolvedCommitMessage === "") {
    if (input.filePaths !== undefined && input.filePaths.length > 0) {
      resolvedCommitMessage = generateDeterministicCommitMessage(input.filePaths);
    } else {
      const status = yield* client.gitStatus(cwd);
      cachedStatus = status;
      resolvedCommitMessage = generateDeterministicCommitMessage(
        status.files.map(({ path }) => path),
      );
    }
  }
  report({
    ...base,
    kind: "action_started",
    phases: [
      ...(branchesOff ? (["branch"] as const) : []),
      ...(commits ? (["commit"] as const) : []),
      ...(pushes ? (["push"] as const) : []),
      ...(createsPr ? (["pr"] as const) : []),
    ],
  });
  let made: GitRunStackedActionResult["branch"] = { status: "skipped_not_requested" };
  if (branchesOff) {
    report({ ...base, kind: "phase_started", phase: "branch", label: "Preparing branch..." });
    const status = cachedStatus ?? (yield* client.gitStatus(cwd));
    cachedStatus = status;
    if (status.summary?.changed_files === 0) {
      return yield* falqRejection("There are no changes to commit to a new branch.");
    }
    branch = resolveAutoFeatureBranchName(
      branches.map(({ name }) => name),
      resolvedCommitMessage.split("\n")[0],
    );
    yield* client.gitCreateBranch(cwd, { branch, switch_to: true });
    made = { status: "created", name: branch };
    onBranch(branch);
  }
  let commit: GitRunStackedActionResult["commit"] = { status: "skipped_not_requested" };
  if (commits) {
    report({
      ...base,
      kind: "phase_started",
      phase: "commit",
      label: "Committing...",
      ...(made.name === undefined ? {} : { createdBranch: made.name }),
    });
    const status = cachedStatus ?? (yield* client.gitStatus(cwd));
    if (status.summary?.changed_files === 0) commit = { status: "skipped_no_changes" };
    else {
      if (input.filePaths === undefined) yield* client.gitStage(cwd, "all");
      const { error: hash } = yield* client.gitCommit(
        cwd,
        resolvedCommitMessage,
        input.filePaths ?? [],
      );
      const subject = resolvedCommitMessage.split("\n")[0]?.trim() ?? "";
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
  let pr: GitRunStackedActionResult["pr"] = { status: "skipped_not_requested" };
  if (createsPr) {
    report({ ...base, kind: "phase_started", phase: "pr", label: "Creating pull request..." });
    const title = commit.subject || branch;
    const created = yield* client.gitPrCreate({ cwd, title });
    pr = {
      status: "created",
      ...(created.url !== "" ? { url: created.url } : {}),
      ...(created.number > 0 ? { number: created.number } : {}),
      ...(created.base_ref !== "" ? { baseBranch: created.base_ref } : {}),
      ...(created.head_ref !== "" ? { headBranch: created.head_ref } : {}),
      ...(created.title !== "" ? { title: created.title } : {}),
    };
    if (created.number > 0 && created.url !== "") {
      onPr?.({ number: created.number, url: created.url });
    }
  }
  const done = [
    ...(commit.status === "created" ? ["Committed"] : []),
    ...(push.status === "pushed" ? ["Pushed"] : []),
    ...(pr.status === "created" ? ["Created PR for"] : []),
  ].join(" and ");
  return {
    action,
    branch: made,
    commit,
    push,
    pr,
    toast: {
      title: done === "" ? "Nothing to commit" : `${done} ${branch}`,
      ...(pr.title !== undefined
        ? { description: pr.title }
        : commit.subject !== undefined
          ? { description: commit.subject }
          : {}),
      cta:
        pr.status === "created" && pr.url !== undefined
          ? { kind: "open_pr", label: "Open PR", url: pr.url }
          : { kind: "none" },
    },
  } satisfies GitRunStackedActionResult;
});

// ---- the table ----

export function makeFalqMethods(context: FalqMethodContext): WsRpcProtocolClient {
  const { client, store, terminals, openThread } = context;

  /**
   * Searches a thread's history: always queries Blood's FTS5 endpoint
   * (`POST /api/v1/threads/{id}/search`) first so exact `item_id`/`occurrence_count`/`offsets`
   * are used for both short and long threads, with local fallback only if the server route is
   * unavailable.
   */
  const searchThreadImpl = Effect.fnUntraced(function* (input: OrchestrationV2SearchThreadInput) {
    let model = store.model(input.threadId);
    if (model === undefined || !model.loaded) {
      yield* openThread(input.threadId).pipe(
        Effect.mapError((cause) => new OrchestrationV2SearchThreadError({ cause })),
      );
      model = store.model(input.threadId);
    }
    const trimmed = input.query.trim();
    if (trimmed === "") {
      return buildSearchThreadResult([], 0, input, store.sequence);
    }
    const serverReply = yield* client.searchThreadEvents(input.threadId, trimmed, 200).pipe(
      Effect.catch(() => Effect.succeed(null)),
    );
    if (serverReply !== null) {
      const needleLower = trimmed.toLowerCase();
      const loadedTextById = new Map<
        string,
        { readonly entryId: string; readonly text: string; readonly runId: RunId | null }
      >();
      const loadedByTurnKind = new Map<
        string,
        { readonly entryId: string; readonly text: string; readonly runId: RunId | null }
      >();
      const loadedByTurn = new Map<
        string,
        { readonly entryId: string; readonly text: string; readonly runId: RunId | null }
      >();
      const normalizeSearchKind = (raw: string | undefined): string => {
        switch (raw) {
          case "user":
          case "user_message":
            return "user_message";
          case "assistant":
          case "assistant_message":
            return "assistant_message";
          case "thinking":
          case "reasoning":
            return "reasoning";
          case "plan":
          case "proposed_plan":
            return "proposed_plan";
          case "tool_call":
          case "tool_result":
          case "dynamic_tool":
            return "dynamic_tool";
          case "command":
          case "command_execution":
            return "command_execution";
          case "file_change":
            return "file_change";
          default:
            return raw ?? "";
        }
      };
      if (model !== undefined && model.loaded) {
        for (const item of model.projection().turnItems) {
          const entry = searchableEntryOf(item);
          if (entry !== null) {
            const rec = { entryId: entry.entryId, text: entry.text, runId: entry.runId };
            loadedTextById.set(entry.entryId, rec);
            if (entry.runId !== null) {
              const turnKey = `${entry.runId}:${item.type}`;
              if (!loadedByTurnKind.has(turnKey)) loadedByTurnKind.set(turnKey, rec);
              if (!loadedByTurn.has(entry.runId)) loadedByTurn.set(entry.runId, rec);
            }
          }
        }
      }
      const entries: Array<SearchMatchEntry> = [];
      let totalMatches = 0;
      for (const hit of serverReply.matches) {
        const directId =
          hit.item_id !== undefined && hit.item_id !== "" ? hit.item_id : hit.event_id;
        const normalizedKind = normalizeSearchKind(hit.kind || hit.role);
        const loaded =
          (directId !== "" ? loadedTextById.get(directId) : undefined) ??
          (hit.event_id !== "" ? loadedTextById.get(hit.event_id) : undefined) ??
          (hit.turn_id !== undefined && normalizedKind !== ""
            ? loadedByTurnKind.get(`${hit.turn_id}:${normalizedKind}`)
            : undefined) ??
          (hit.turn_id !== undefined ? loadedByTurn.get(hit.turn_id) : undefined);
        const entryId = loaded?.entryId ?? directId;
        if (entryId === "") continue;
        const serverCount =
          hit.occurrence_count !== undefined && hit.occurrence_count > 0
            ? hit.occurrence_count
            : hit.offsets !== undefined && hit.offsets.length > 0
              ? hit.offsets.length
              : null;
        const count =
          serverCount !== null
            ? serverCount
            : loaded !== undefined
              ? Math.max(1, countSubstringOccurrences(loaded.text, needleLower))
              : Math.max(1, countSubstringOccurrences(hit.snippet, needleLower));
        entries.push({
          entryId,
          runId: loaded?.runId ?? (hit.turn_id !== undefined ? (hit.turn_id as RunId) : null),
          startIndex: totalMatches,
          count,
        });
        totalMatches += count;
      }
      return buildSearchThreadResult(entries, totalMatches, input, store.sequence);
    }
    if (model !== undefined && model.loaded) {
      return searchTurnItems(model.projection().turnItems, input, store.sequence);
    }
    const detail = yield* client
      .thread(input.threadId)
      .pipe(Effect.mapError((cause) => new OrchestrationV2SearchThreadError({ cause })));
    const needleLower = trimmed.toLowerCase();
    const entries: Array<SearchMatchEntry> = [];
    let totalMatches = 0;
    for (const ev of detail.events) {
      const count = countSubstringOccurrences(ev.text, needleLower);
      if (count === 0) continue;
      entries.push({
        entryId: ev.id,
        runId: null,
        startIndex: totalMatches,
        count,
      });
      totalMatches += count;
    }
    return buildSearchThreadResult(entries, totalMatches, input, store.sequence);
  });

  /** The checkouts that folders outside every project belong to, by folder. */
  const checkouts = new Map<string, { readonly project: FalqProject; readonly cwd: string }>();

  /**
   * Falq's file endpoints take a project and, for a worktree of it, the worktree's folder. `root`
   * is what their paths start from, and `base` where in it `cwd` is.
   */
  const locate = Effect.fnUntraced(function* (cwd: string) {
    const found = findFalqProject(store.projects(), cwd);
    if (found !== null && found.path !== null) {
      return { project: found.project, root: found.project.cwd, base: found.path, folder: {} };
    }
    let checkout = checkouts.get(cwd);
    if (checkout !== undefined) {
      const current = store.project(checkout.project.id);
      if (current === undefined || current.cwd !== checkout.project.cwd) {
        checkouts.delete(cwd);
        checkout = undefined;
      }
    }
    if (checkout === undefined) {
      const trees = yield* client.gitWorktrees(cwd).pipe(
        Effect.map(({ worktrees }) => worktrees.map(({ path }) => path)),
        Effect.orElseSucceed((): ReadonlyArray<string> => []),
      );
      const holder = trees
        .filter((path) => pathInside(path, cwd) !== null)
        .toSorted((left, right) => right.length - left.length)[0];
      const project =
        found?.project ?? store.projects().find((candidate) => trees.includes(candidate.cwd));
      checkout = {
        // A folder of no project at all goes to Falq as it is, which then says what it wants.
        project: project ?? falqFolderProject(cwd, store.now()),
        cwd: holder ?? cwd,
      };
      if (project !== undefined && holder !== undefined) checkouts.set(cwd, checkout);
    }
    return {
      project: checkout.project,
      root: checkout.cwd,
      base: pathInside(checkout.cwd, cwd) ?? "",
      folder: { cwd: checkout.cwd },
    };
  });
  const locatePath = Effect.fnUntraced(function* (cwd: string, path: string) {
    const place = yield* locate(cwd);
    const relative = pathInside(place.root, resolvePath(`${place.root}/${place.base}`, path));
    if (relative === null) {
      return yield* falqRejection(`'${path}' is outside the project's folder.`);
    }
    return { ...place, relative };
  });
  /** Drops the folder of `cwd` from a project path, giving the path the app asked about. */
  const fromBase = (base: string, path: string) =>
    base !== "" && path.startsWith(`${base}/`) ? path.slice(base.length + 1) : path;
  const isInBase = (base: string, path: string) => base === "" || path.startsWith(`${base}/`);
  const IGNORED_CACHE_TTL_MS = 10_000;
  const ignoredCache = new Map<
    string,
    { readonly paths: ReadonlyArray<string>; readonly truncated: boolean; readonly atMs: number }
  >();
  store.listenEvents((event) => {
    if (event.event === "workspace_changed" || event.event === "vcs_status_changed") {
      ignoredCache.clear();
    }
  });
  /** The files git ignores, by path in the project; none on a server that cannot list them. */
  const ignoredPaths = (input: object, projectId: string, folder: { readonly cwd?: string }) =>
    wantsIgnored(input)
      ? Effect.suspend(() => {
          const cacheKey = `${projectId}\0${folder.cwd ?? ""}`;
          const nowMs = store.now();
          const cached = ignoredCache.get(cacheKey);
          if (cached !== undefined && nowMs - cached.atMs < IGNORED_CACHE_TTL_MS) {
            return Effect.succeed({ paths: cached.paths, truncated: cached.truncated });
          }
          return client.ignoredFiles(projectId, folder).pipe(
            Effect.tap((reply) =>
              Effect.sync(() => {
                ignoredCache.set(cacheKey, {
                  paths: reply.paths,
                  truncated: reply.truncated,
                  atMs: store.now(),
                });
              }),
            ),
            Effect.catchIf(
              (error) => error._tag === "FalqUnsupportedError",
              () => Effect.succeed({ paths: [], truncated: false }),
            ),
          );
        })
      : Effect.succeed({ paths: [], truncated: false });

  /** A text file's content. One over Falq's limit is cut short. */
  const readText = Effect.fnUntraced(function* (cwd: string, path: string) {
    const { project, folder, relative } = yield* locatePath(cwd, path);
    const file = yield* client.readFile(project.id, { path: relative, ...folder, syntax: true });
    if (file.is_binary) return yield* falqRejection("This file is not text.");
    if (file.ok) {
      cacheFalqInlineSyntax(project.id, relative, file.content, file.syntax);
      return {
        contents: file.content,
        byteLength: file.size_bytes,
        truncated: file.truncated,
      };
    }
    if (file.size_bytes === 0) {
      return yield* falqRejection(
        file.error === "" ? "Falq could not read this file." : file.error,
      );
    }
    const raw = falqWorkspaceRawPath(project.id, { path: relative, ...folder });
    return {
      contents: yield* client.textStart(raw, PARTIAL_FILE_BYTES),
      byteLength: file.size_bytes,
      truncated: true,
    };
  });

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
        return falqBlobPath(resource.attachmentId);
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
        const { project, folder, relative } = yield* locatePath(cwd, resource.path);
        const path = falqWorkspaceRawPath(project.id, { path: relative, ...folder });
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
  }) => {
    const thread = store.thread(input.threadId);
    const machineId =
      thread?.machine_id !== undefined &&
      thread.machine_id !== "" &&
      thread.machine_id !== "local"
        ? thread.machine_id
        : undefined;
    return {
      cwd: input.cwd ?? thread?.cwd ?? "",
      ...(input.rows === undefined ? {} : { rows: input.rows }),
      ...(input.cols === undefined ? {} : { cols: input.cols }),
      ...(machineId === undefined ? {} : { machineId }),
    };
  };
  const notRunning = (input: { readonly threadId: string; readonly terminalId: string }) =>
    new TerminalNotRunningError({ threadId: input.threadId, terminalId: input.terminalId });

  const refreshTerminals = client.terminals.pipe(
    Effect.map((reply) => terminals.listed(reply.terminals)),
    Effect.ignore,
  );

  const threadStream = (
    threadId: string,
    textDeltas: boolean,
    resume?: { readonly afterSequence?: number; readonly eventLogId?: string },
  ) =>
    Stream.unwrap(
      Effect.suspend(() => {
        const model = store.model(threadId);
        const canResume =
          model?.loaded === true &&
          resume?.eventLogId !== undefined &&
          resume.eventLogId === store.epoch &&
          store.epoch !== "" &&
          resume.afterSequence !== undefined &&
          resume.afterSequence >= store.sequence;
        if (canResume) {
          return openThread(threadId).pipe(
            Effect.map(() =>
              listening<OrchestrationV2ThreadStreamItem>((emit) => {
                let emittedSync = false;
                const stop = (store.model(threadId) ?? model).listen({
                  emit: (item) => {
                    // Skip the initial snapshot when resuming at the latest sequence.
                    if (item.kind === "snapshot" && !emittedSync) return;
                    emit(item);
                  },
                  textDeltas,
                });
                emittedSync = true;
                emit({ kind: "synchronized", eventLogId: store.epoch });
                return stop;
              }),
            ),
          );
        }
        return projection(threadId).pipe(
          Effect.map(() =>
            listening<OrchestrationV2ThreadStreamItem>((emit) => {
              const stop = store.model(threadId)?.listen({ emit, textDeltas });
              emit({ kind: "synchronized", eventLogId: store.epoch });
              return stop ?? (() => {});
            }),
          ),
        );
      }),
    );

  const readVcsStatus = (cwd: string) =>
    readFalqVcsStatus(client, cwd).pipe(
      Effect.tap(({ local, remote }) =>
        Effect.sync(() => {
          store.setBranch(cwd, local.refName);
          // Threads of the project's own folder follow a status read further inside it.
          const root = local.workingTree.rootPath;
          if (root !== undefined) store.setBranch(root, local.refName);
          if (remote?.pr !== undefined) {
            store.setBranchPrFromWire(cwd, remote.pr);
          }
        }),
      ),
    );

  /** Has the branch of a folder read again, by folder. */
  const branchWatchers = new Set<{ readonly cwd: string; readonly notify: () => void }>();

  /** Deduplicated & short-TTL cached `/api/v1/fs/browse` calls so sibling metadata lookups share 1 request. */
  const BROWSE_CACHE_TTL_MS = 5_000;
  const browseCache = new Map<string, { readonly reply: FalqBrowse; readonly atMs: number }>();
  const browseInFlight = new Map<string, Deferred.Deferred<FalqBrowse, Error>>();
  let cachedHomeDir: string | null = null;

  const browseCached = (parent?: string): Effect.Effect<FalqBrowse, Error> =>
    Effect.suspend(() => {
      const key = parent ?? "";
      const nowMs = store.now();
      const cached = browseCache.get(key);
      if (cached !== undefined && nowMs - cached.atMs < BROWSE_CACHE_TTL_MS) {
        return Effect.succeed(cached.reply);
      }
      const existing = browseInFlight.get(key);
      if (existing !== undefined) return Deferred.await(existing);
      const deferred = Deferred.makeUnsafe<FalqBrowse, Error>();
      browseInFlight.set(key, deferred);
      return client.browse(parent).pipe(
        Effect.tap((reply) =>
          Effect.sync(() => {
            browseCache.set(key, { reply, atMs: store.now() });
            if (parent === undefined && reply.path !== "") cachedHomeDir = reply.path;
            browseInFlight.delete(key);
            Deferred.doneUnsafe(deferred, Effect.succeed(reply));
          }),
        ),
        Effect.tapError((error) =>
          Effect.sync(() => {
            browseInFlight.delete(key);
            Deferred.doneUnsafe(deferred, Effect.fail(error));
          }),
        ),
      );
    });

  const homeDir = (): Effect.Effect<string, Error> =>
    cachedHomeDir !== null
      ? Effect.succeed(cachedHomeDir)
      : browseCached().pipe(Effect.map(({ path }) => path));

  /** What is at an absolute path of the server's machine; null when nothing is, or it is hidden. */
  const metadataAt = Effect.fnUntraced(function* (path: string, home: string) {
    const target = resolvePath("/", path.replace(/^~(?=\/|$)/, home));
    const parent = target.slice(0, target.lastIndexOf("/")) || "/";
    const found = findFalqProject(store.projects(), target);
    if (found !== null) {
      const place = yield* locatePath(found.path === "" ? target : parent, target);
      const entry = yield* client.pathMetadata(place.project.id, {
        path: place.relative,
        ...place.folder,
      });
      if (!entry.exists) return null;
      return entry.is_dir
        ? { kind: "directory" as const }
        : entry.is_file
          ? { kind: "file" as const, byteLength: entry.size_bytes }
          : { kind: "other" as const };
    }
    if (target === "/") return { kind: "directory" as const };
    // Falq describes only what is in a project, but lists any folder.
    const { entries } = yield* browseCached(parent);
    const entry = entries.find((candidate) => candidate.path === target);
    return entry === undefined
      ? null
      : { kind: entry.kind === "dir" ? ("directory" as const) : ("file" as const) };
  });

  const mapLocalServer = (server: FalqLocalServer): DiscoveredLocalServer | null => {
    if (server.port <= 0 || server.port >= 65536) return null;
    const host = server.host.trim() || "127.0.0.1";
    const url = server.url.trim() || `http://${host}:${server.port}`;
    const terminalKey = server.terminal_id !== "" ? falqTerminalKey(server.terminal_id) : null;
    const terminal =
      terminalKey !== null
        ? { threadId: ThreadId.make(terminalKey.threadId), terminalId: terminalKey.terminalId }
        : server.terminal_id !== "" && server.thread_id !== ""
          ? { threadId: ThreadId.make(server.thread_id), terminalId: server.terminal_id }
          : null;
    return {
      host,
      port: server.port,
      url,
      processName: server.process_name.trim() || null,
      pid: server.pid > 0 ? server.pid : null,
      terminal,
      agent:
        server.source === "agent" && server.thread_id !== ""
          ? { threadId: ThreadId.make(server.thread_id) }
          : null,
    };
  };

  const toLocalServerList = (snapshot: FalqLocalServerSnapshot): DiscoveredLocalServerList => ({
    servers: snapshot.servers.flatMap((s) => {
      const mapped = mapLocalServer(s);
      return mapped === null ? [] : [mapped];
    }),
    scannedAt: new Date(snapshot.scannedAtMs || store.now()).toISOString(),
  });

  const handlers: Handlers = {
    ...serviceHandlers(context),
    ...routineHandlers(context),
    ...agentHandlers(context),
    ...cloneHandlers(context),
    ...worktreeSetupHandlers(context),
    ...pullRequestHandlers(context),
    ...diagnosticsHandlers(context),
    ...githubIssueHandlers(context),
    ...workflowHandlers(context),
    ...providerAuthHandlers(context),
    ...previewAndDeviceHandlers(context),
    ...serverAndPeerHandlers(context),

    // ---- server ----
    [WS_METHODS.serverGetConfig]: () => Effect.sync(() => store.config()),
    [WS_METHODS.subscribeServerConfig]: () => listening((emit) => store.listenConfig(emit)),
    [WS_METHODS.serverRefreshProviders]: Effect.fnUntraced(function* (input) {
      if (input.refreshModels === true || input.fresh === true) {
        yield* Effect.asVoid(refreshModels);
      }
      const usageLimitsReply = yield* (
        input.usageLimitsCommand === true || input.fresh === true
          ? client.refreshProviderUsageLimits()
          : client.providerUsageLimits()
      ).pipe(Effect.catch(() => Effect.succeed(null)));
      if (usageLimitsReply !== null) {
        store.setProviderUsageLimits(usageLimitsReply as Record<string, unknown>);
      }
      const cwd = input.cwd?.trim() ?? "";
      const catalog = yield* client
        .harnessCatalog({
          ...(cwd !== "" ? { cwd } : {}),
          ...(input.fresh === true ? { fresh: true } : {}),
        })
        .pipe(Effect.catch(() => Effect.succeed(null)));
      if (catalog !== null) {
        if (cwd !== "" || catalog.cwd !== "") {
          store.setWorkspaceCatalog(cwd || catalog.cwd, catalog);
        } else if (catalog.harness_commands !== undefined) {
          store.mergeHarnessCommands(catalog.harness_commands);
        }
      } else {
        const statuses = yield* client.harnessStatuses.pipe(
          Effect.catch(() => Effect.succeed(null)),
        );
        if (statuses !== null) {
          const byHarness: Record<
            string,
            NonNullable<(typeof statuses.harnesses)[number]["commands"]>
          > = {};
          for (const status of statuses.harnesses) {
            if (status.commands !== undefined && status.commands.length > 0) {
              byHarness[status.harness_id] = status.commands;
            }
          }
          store.mergeHarnessCommands(byHarness);
          if (cwd !== "") {
            store.setWorkspaceCatalog(cwd, {
              cwd,
              harnesses: [],
              harness_commands: byHarness,
            });
          }
        }
      }
      return { providers: store.config().providers };
    }),

    // ---- threads ----
    [ORCHESTRATION_V2_WS_METHODS.subscribeShell]: (input) =>
      listening((emit) =>
        store.listenShell(emit, {
          ...(input.afterSequence === undefined ? {} : { afterSequence: input.afterSequence }),
          ...(input.eventLogId === undefined ? {} : { eventLogId: input.eventLogId }),
        }),
      ),
    [ORCHESTRATION_V2_WS_METHODS.subscribeThread]: (input) =>
      threadStream(input.threadId, input.acceptTextDeltas === true, {
        ...(input.afterSequence === undefined ? {} : { afterSequence: input.afterSequence }),
        ...(input.eventLogId === undefined ? {} : { eventLogId: input.eventLogId }),
      }),
    [ORCHESTRATION_V2_WS_METHODS.getThreadProjection]: (input) => projection(input.threadId),
    [ORCHESTRATION_V2_WS_METHODS.dispatchCommand]: (command) =>
      dispatchFalqCommand(context, command).pipe(
        Effect.tap(() =>
          Effect.sync(() => {
            if (command.type === "thread.metadata.update" && command.worktreePath !== undefined) {
              checkouts.clear();
            }
          }),
        ),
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
        Effect.tap(() =>
          Effect.sync(() => {
            if (input.workspaceStrategy.type === "worktree") checkouts.clear();
          }),
        ),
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
    [ORCHESTRATION_V2_WS_METHODS.getThreadFamily]: Effect.fnUntraced(function* ({ threadId }) {
      const { threads } = yield* client.threadFamily(threadId);
      store.setLineage(threads.map(({ lineage }) => lineage));
      return {
        snapshotSequence: store.sequence,
        threads: threads
          .filter(({ thread }) => !thread.archived)
          .map(({ thread }) => store.threadShell(store.thread(thread.id) ?? thread)),
      };
    }),
    [ORCHESTRATION_V2_WS_METHODS.forceStopThread]: Effect.fnUntraced(function* (input) {
      const running = store.activity(input.threadId)?.turnId;
      if (input.runId !== undefined && running !== undefined && running !== input.runId) {
        return yield* new OrchestrationV2ForceStopThreadError({
          threadId: input.threadId,
          reason: "superseded",
        });
      }
      const outcome = yield* client.forceStop(input.threadId).pipe(
        Effect.as("killed" as const),
        // Nothing ran any more, which is what was asked for.
        Effect.catchIf(
          (error) => error._tag === "FalqRequestError" && error.code === "rejected",
          () => Effect.succeed("released" as const),
        ),
      );
      return { outcome, sharedWithThreadIds: [] };
    }),
    [ORCHESTRATION_V2_WS_METHODS.stopWorkflow]: Effect.fnUntraced(function* (input) {
      const cancelled = yield* client
        .workflowCancel(input.subagentId, { reason: "Stopped from thread" })
        .pipe(
          Effect.as(true),
          Effect.catch(() => Effect.succeed(false)),
        );
      if (cancelled) return;
      const targetThreadId =
        store.thread(input.subagentId) !== undefined ? input.subagentId : input.threadId;
      yield* client.forceStop(targetThreadId).pipe(
        Effect.asVoid,
        Effect.catchIf(
          (error) => error._tag === "FalqRequestError" && error.code === "rejected",
          () => Effect.void,
        ),
      );
    }),
    [ORCHESTRATION_V2_WS_METHODS.getWorkflowScript]: Effect.fnUntraced(function* (input) {
      const defs = yield* client.workflowDefinitions().pipe(
        Effect.catch(() => Effect.succeed<Record<string, unknown>>({})),
      );
      const files = Array.isArray(defs.files) ? defs.files : [];
      const targetPath = input.scriptPath.trim();
      const targetBase = targetPath.split(/[\\/]/).at(-1) ?? targetPath;
      for (const entry of files) {
        if (entry === null || typeof entry !== "object") continue;
        const rec = entry as Record<string, unknown>;
        const name = typeof rec.name === "string" ? rec.name.trim() : "";
        if (
          name !== "" &&
          (name === targetPath || name === targetBase || targetPath.endsWith(`/${name}`))
        ) {
          const source =
            typeof rec.source === "string"
              ? rec.source
              : typeof rec.content === "string"
                ? rec.content
                : "";
          return {
            scriptPath: input.scriptPath,
            contents: source,
            truncated: false,
          } satisfies OrchestrationV2GetWorkflowScriptResult;
        }
      }
      const threadRow = store.thread(input.threadId);
      const projectId = threadRow !== undefined ? projectIdOf(store.projectOf(threadRow)) : null;
      if (projectId !== null) {
        const read = yield* client
          .readFile(projectId, {
            path: targetPath,
            ...(threadRow?.cwd ? { cwd: threadRow.cwd } : {}),
          })
          .pipe(Effect.catch(() => Effect.succeed(null)));
        if (read !== null && read.ok) {
          return {
            scriptPath: input.scriptPath,
            contents: read.content,
            truncated: read.truncated,
          } satisfies OrchestrationV2GetWorkflowScriptResult;
        }
      }
      return {
        scriptPath: input.scriptPath,
        contents: "",
        truncated: false,
      } satisfies OrchestrationV2GetWorkflowScriptResult;
    }),
    [ORCHESTRATION_V2_WS_METHODS.getNativeChildWork]: Effect.fnUntraced(function* ({ threadId }) {
      const family = yield* client
        .threadFamily(threadId)
        .pipe(Effect.catch(() => Effect.succeed({ threads: [] })));
      if (family.threads.length > 0) {
        store.setLineage(family.threads.map(({ lineage }) => lineage));
      }
      const seen = new Set<string>();
      const children: Array<OrchestrationV2NativeChildWork> = [];
      const addChild = (
        id: string,
        title: string,
        brief: string,
        roleHint?: string,
      ) => {
        if (id === "" || id === threadId || seen.has(id)) return;
        seen.add(id);
        const model = store.model(id);
        const steps =
          model !== undefined && model.loaded
            ? model.turns.map((turn, index) => {
                const promptText = turn.prompt?.text.trim() ?? "";
                return {
                  index,
                  type: "turn",
                  status: turn.status,
                  text: promptText === "" ? null : promptText,
                  toolCalls: [],
                };
              })
            : null;
        children.push({
          conversationId: id,
          role: roleHint?.trim() || title.trim() || "subagent",
          prompt: brief.trim() || title.trim(),
          steps,
          truncated: false,
        });
      };
      for (const entry of family.threads) {
        if (entry.lineage.parent_thread_id === threadId) {
          addChild(
            entry.thread.id,
            entry.thread.title,
            entry.thread.brief,
            entry.lineage.is_side_chat ? "side-chat" : "subagent",
          );
        }
      }
      for (const row of store.threads()) {
        const shell = store.threadShell(row);
        if (shell.lineage?.parentThreadId === threadId) {
          addChild(row.id, row.title, row.brief, shell.lineage.sideChat ? "side-chat" : "subagent");
        }
      }
      return { children } satisfies OrchestrationV2GetNativeChildWorkResult;
    }),
    [ORCHESTRATION_V2_WS_METHODS.subscribeCommandOutput]: (input) =>
      listening<OrchestrationV2CommandOutputFrame>((emit) => {
        const readFrame = (): { readonly text: string; readonly running: boolean } => {
          const model = store.model(input.threadId);
          if (model === undefined) return { text: "", running: false };
          const proj = model.projection();
          for (const item of proj.turnItems) {
            if (item.id !== input.itemId) continue;
            const rec = item as unknown as Record<string, unknown>;
            const output =
              typeof rec.output === "string"
                ? rec.output
                : typeof rec.text === "string"
                  ? rec.text
                  : typeof rec.detail === "string"
                    ? rec.detail
                    : "";
            const running =
              rec.status === "inProgress" ||
              rec.status === "running" ||
              store.activity(input.threadId) !== undefined;
            return { text: output, running };
          }
          return { text: "", running: false };
        };
        let prev = readFrame();
        emit({
          kind: "replace",
          text: prev.text,
          truncated: false,
          running: prev.running,
        });
        const stop = store.listenEvents(() => {
          const next = readFrame();
          if (next.text === prev.text && next.running === prev.running) return;
          if (next.text.startsWith(prev.text) && next.text.length > prev.text.length) {
            emit({
              kind: "append",
              text: next.text.slice(prev.text.length),
              truncated: false,
              running: next.running,
            });
          } else {
            emit({
              kind: "replace",
              text: next.text,
              truncated: false,
              running: next.running,
            });
          }
          prev = next;
        });
        return stop;
      }),
    [ORCHESTRATION_V2_WS_METHODS.subscribePromptSuggestion]: () =>
      listening<OrchestrationV2PromptSuggestion>((emit) => {
        emit(null);
        return () => {};
      }),
    [WS_METHODS.threadsMoveWorkspace]: Effect.fnUntraced(function* ({ threadId, target }) {
      let cwd: string | undefined;
      if (target.type === "scratch") {
        const { project } = yield* client.ensureScratch;
        if (project != null) store.setProject(project);
        cwd = project?.cwd;
      } else {
        cwd = target.type === "project" ? store.project(target.projectId)?.cwd : target.path;
      }
      if (cwd === undefined) return yield* falqRejection("Falq has no such project.");
      yield* moveFalqThread(context, threadId, cwd);
      checkouts.clear();
      const row = store.thread(threadId);
      const projectId = row === undefined ? null : projectIdOf(store.projectOf(row));
      if (projectId === null) return yield* falqRejection(`Falq has no thread '${threadId}'.`);
      return { projectId, cwd };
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
    [ORCHESTRATION_V2_WS_METHODS.getThreadLinkMetadata]: Effect.fnUntraced(function* ({
      threadIds,
    }) {
      const rows = yield* Effect.forEach(
        new Set(threadIds),
        (id) => {
          const known = store.thread(id);
          if (known !== undefined) return Effect.succeed(known);
          // A link can name a thread the sidebar leaves out, and stays a plain link without one.
          return client.thread(id).pipe(
            Effect.map(({ thread }) => thread ?? null),
            Effect.catchIf(
              (error) => error.status === 404,
              () => Effect.succeed(null),
            ),
          );
        },
        { concurrency: 6 },
      );
      return Object.fromEntries(
        rows.flatMap((row) =>
          row === null
            ? []
            : [
                [
                  row.id,
                  {
                    title: store.threadShell(row).title,
                    projectId: projectIdOf(store.projectOf(row)),
                  },
                ],
              ],
        ),
      );
    }),
    [ORCHESTRATION_V2_WS_METHODS.getWorktreeThreadIds]: ({ worktreePath }) =>
      Effect.sync(() => ({
        threadIds: store
          .threads()
          .filter(({ cwd }) => cwd === worktreePath || cwd.startsWith(`${worktreePath}/`))
          .map(({ id }) => ThreadId.make(id)),
      })),
    [ORCHESTRATION_V2_WS_METHODS.searchThread]: Effect.fnUntraced(function* (input) {
      return yield* searchThreadImpl(input);
    }),
    [ORCHESTRATION_V2_WS_METHODS.searchThreadStream]: (input) =>
      Stream.fromEffect(searchThreadImpl(input)),
    [ORCHESTRATION_V2_WS_METHODS.getOlderSettledThreads]: (input) =>
      Effect.sync(() => {
        const wanted = input.projectIds === undefined ? null : new Set<string>(input.projectIds);
        const beforeMs = DateTime.toEpochMillis(DateTime.makeUnsafe(input.before.settledAt));
        const beforeThreadId = input.before.threadId;
        const settled = store
          .threads()
          .filter((row) => row.settled && !row.archived)
          .map((row) => {
            const shell = store.threadShell(row);
            const settledMs = DateTime.toEpochMillis(shell.settledAt ?? shell.updatedAt);
            return { row, shell, settledMs };
          })
          .filter(({ shell, settledMs }) => {
            if (wanted !== null && !wanted.has(shell.projectId)) return false;
            if (settledMs < beforeMs) return true;
            if (beforeThreadId !== undefined && settledMs === beforeMs) {
              return shell.id > beforeThreadId;
            }
            return false;
          })
          .toSorted((left, right) => {
            if (left.settledMs !== right.settledMs) return right.settledMs - left.settledMs;
            return left.shell.id < right.shell.id ? -1 : left.shell.id > right.shell.id ? 1 : 0;
          });
        if (input.limit === 0) {
          const byProject = new Map<string, number>();
          for (const { shell } of settled) {
            byProject.set(shell.projectId, (byProject.get(shell.projectId) ?? 0) + 1);
          }
          return {
            snapshotSequence: store.sequence,
            threads: [],
            counts: [...byProject.entries()].map(([projectId, count]) => ({
              projectId: ProjectId.make(projectId),
              count,
            })),
          };
        }
        return {
          snapshotSequence: store.sequence,
          threads: settled.slice(0, input.limit).map(({ shell }) => shell),
          counts: [],
        };
      }),
    [ORCHESTRATION_V2_WS_METHODS.searchThreads]: Effect.fnUntraced(function* (input) {
      const reply = yield* client.searchThreads(input.query, input.limit ?? 20);
      const wanted = input.projectIds === undefined ? null : new Set<string>(input.projectIds);
      const query = input.query.trim();
      const tokens = query
        .toLowerCase()
        .split(/\s+/)
        .filter((token) => token.length > 0);
      const matchesTokens = (text: string): boolean => {
        const lower = text.toLowerCase();
        return tokens.length > 0 && tokens.every((token) => lower.includes(token));
      };
      const inTitle = (row: FalqThread) =>
        row.title.toLowerCase().includes(query.toLowerCase()) || matchesTokens(row.title);
      const found = reply.threads.filter(
        (row) => wanted === null || wanted.has(projectIdOf(store.projectOf(row))),
      );
      if (input.titlesOnly === true) {
        return {
          matches: [],
          snapshotSequence: store.sequence,
          threads: found.filter(inTitle).map((row) => store.threadShell(row)),
        };
      }
      if (reply.matches !== undefined && reply.matches.length > 0) {
        const enriched = reply.matches.filter(
          ({ thread }) => wanted === null || wanted.has(projectIdOf(store.projectOf(thread))),
        );
        return {
          matches: enriched.map((match) => ({
            threadId: ThreadId.make(match.thread.id),
            projectId: projectIdOf(store.projectOf(match.thread)),
            source: match.source === "assistant" ? ("assistant" as const) : ("user" as const),
            snippet:
              match.snippet !== ""
                ? match.snippet
                : snippetOf(
                    inTitle(match.thread) || match.thread.brief === ""
                      ? match.thread.title
                      : match.thread.brief,
                    query,
                  ),
            messageCreatedAt:
              match.message_created_at !== undefined && match.message_created_at > 0
                ? DateTime.formatIso(DateTime.makeUnsafe(match.message_created_at))
                : null,
          })),
        };
      }
      return {
        matches: yield* Effect.forEach(
          found,
          Effect.fnUntraced(function* (row) {
            // Falq names the threads that match, not the message, which is in the thread's own.
            const { events } = yield* client
              .thread(row.id)
              .pipe(Effect.orElseSucceed(() => ({ events: [] })));
            const said =
              events.findLast(({ text }) => matchesTokens(text)) ??
              events.findLast(({ text }) => {
                const lower = text.toLowerCase();
                return tokens.some((token) => lower.includes(token));
              });
            const text = said?.text ?? (inTitle(row) || row.brief === "" ? row.title : row.brief);
            return {
              threadId: ThreadId.make(row.id),
              projectId: projectIdOf(store.projectOf(row)),
              source:
                said === undefined || said.author === "user"
                  ? ("user" as const)
                  : ("assistant" as const),
              snippet: snippetOf(text, query),
              messageCreatedAt:
                said === undefined
                  ? null
                  : DateTime.formatIso(DateTime.makeUnsafe(said.created_at)),
            };
          }),
          { concurrency: 6 },
        ),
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
          ...defaultModelFields(mutation.defaultModelSelection),
        };
        yield* client.createProject(project).pipe(Effect.mapError(fail));
        store.setProject(project);
        if (mutation.scripts !== undefined) {
          store.changeProjectFields(id, { scripts: mutation.scripts });
          context.saveProjectFields(store.projectFields, id);
        }
        checkouts.clear();
      } else if (isFolderProjectId(id)) {
        return yield* fail(
          falqRejection("This folder is not a Falq project. Add it as one to change it."),
        );
      } else if (mutation.type === "project.delete") {
        yield* client.deleteProject(id).pipe(Effect.mapError(fail));
        store.removeProject(id);
        checkouts.clear();
      } else {
        const { title, workspaceRoot, defaultModelSelection } = mutation;
        const kept = keptProjectFields(mutation, store.now());
        const keeps = Object.keys(kept).length > 0;
        if (
          title !== undefined ||
          workspaceRoot !== undefined ||
          defaultModelSelection !== undefined
        ) {
          const { project } = yield* client
            .updateProject(id, {
              ...(title === undefined ? {} : { name: title }),
              ...(workspaceRoot === undefined ? {} : { root_path: workspaceRoot }),
              ...(defaultModelSelection === undefined
                ? {}
                : defaultModelFields(defaultModelSelection)),
            })
            .pipe(Effect.mapError(fail));
          if (project != null) store.setProject(project);
          checkouts.clear();
        } else if (!keeps && WORKED_FIELDS.some((name) => isAsked(mutation[name]))) {
          // Nothing pulls the project or watches its other folders, so neither can be turned on.
          return yield* fail(new FalqUnsupportedError({ method: "this project setting" }));
        }
        if (keeps) {
          store.changeProjectFields(id, kept);
          context.saveProjectFields(store.projectFields, id);
        }
      }
      const current = store.project(id) ?? before;
      return current === undefined
        ? yield* fail(falqRejection(`Falq has no project '${id}'.`))
        : {
            ...store.projectShell(current),
            deletedAt:
              mutation.type === "project.delete" ? new Date(store.now()).toISOString() : null,
          };
    }),
    [WS_METHODS.projectsListEntries]: Effect.fnUntraced(function* (input) {
      const { project, folder, base, relative } = yield* locatePath(
        input.cwd,
        input.directoryPath ?? "",
      );
      const [reply, ignored] = yield* Effect.all(
        [
          client.workspaceEntries(project.id, {
            path: relative,
            ...folder,
            // Without a folder the app wants the whole tree; with one, what is directly inside.
            ...(input.directoryPath === undefined ? { depth: 0 } : {}),
          }),
          ignoredPaths(input, project.id, folder),
        ],
        { concurrency: "unbounded" },
      );
      const hasInlineIgnored = reply.entries.some((entry) => entry.ignored !== undefined);
      const effectiveIgnored = hasInlineIgnored
        ? { paths: [] as ReadonlyArray<string>, truncated: false }
        : ignored;
      const listed = new Map<
        string,
        { readonly kind: "directory" | "file"; readonly ignored?: boolean }
      >(
        reply.entries.map(({ path, kind, ignored: entryIgnored }) => [
          path,
          {
            kind: kind === "dir" ? ("directory" as const) : ("file" as const),
            ...(entryIgnored !== undefined ? { ignored: entryIgnored } : {}),
          },
        ]),
      );
      for (const path of effectiveIgnored.paths) {
        const inside = relative === "" ? path : pathInside(relative, path);
        if (inside === null || inside === "") continue;
        // Of a folder that is ignored as a whole, one level shows only the folder.
        const slash = input.directoryPath === undefined ? -1 : inside.indexOf("/");
        const shown = slash === -1 ? path : path.slice(0, path.length - inside.length + slash);
        if (!listed.has(shown)) {
          listed.set(shown, { kind: slash === -1 ? "file" : "directory", ignored: true });
        }
      }
      return {
        entries: [...listed].map(([path, entry]) => ({
          path: fromBase(base, path),
          kind: entry.kind,
          ...(entry.ignored !== undefined ? { ignored: entry.ignored } : {}),
        })),
        truncated: reply.truncated || effectiveIgnored.truncated,
      };
    }),
    [WS_METHODS.projectsSearchEntries]: Effect.fnUntraced(function* (input) {
      const { project, folder, base } = yield* locate(input.cwd);
      const within = base === "" ? folder : { path: base, ...folder };
      const listed = input.query === "" || input.kind === "directory";
      const [found, ignored] = yield* Effect.all(
        [
          listed
            ? client.workspaceEntries(project.id, { ...within, depth: 0 }).pipe(
                Effect.map(({ entries, truncated }) => ({
                  truncated,
                  hasInlineIgnored: entries.some((entry) => entry.ignored !== undefined),
                  entries: entries.flatMap(({ path, kind, ignored: entryIgnored }) =>
                    path.toLowerCase().includes(input.query.toLowerCase())
                      ? [
                          {
                            path,
                            kind: kind === "dir" ? ("directory" as const) : ("file" as const),
                            ...(entryIgnored !== undefined ? { ignored: entryIgnored } : {}),
                          },
                        ]
                      : [],
                  ),
                })),
              )
            : client
                .workspaceSearch(project.id, {
                  q: input.query,
                  limit: SEARCH_ENTRY_LIMIT,
                  ...folder,
                })
                .pipe(
                  Effect.map(({ results, truncated }) => ({
                    truncated,
                    hasInlineIgnored: false,
                    entries: results.map(({ path }) => ({ path, kind: "file" as const })),
                  })),
                ),
          ignoredPaths(input, project.id, folder),
        ],
        { concurrency: "unbounded" },
      );
      const known = new Set(found.entries.map(({ path }) => path));
      const all = found.hasInlineIgnored
        ? found.entries
        : [
            ...found.entries,
            ...ignored.paths
              .filter(
                (path) => !known.has(path) && path.toLowerCase().includes(input.query.toLowerCase()),
              )
              .map((path) => ({ path, kind: "file" as const, ignored: true as const })),
          ];
      const filtered = all.flatMap((entry) =>
        !isInBase(base, entry.path) ||
        (input.kind !== undefined && entry.kind !== input.kind) ||
        (input.imageOnly === true && !/\.(?:avif|gif|ico|jpe?g|png|svg|webp)$/i.test(entry.path))
          ? []
          : [{ ...entry, path: fromBase(base, entry.path) }],
      );
      const entries =
        input.query === ""
          ? [...filtered].sort((left, right) => {
              const leftDepth = left.path.split("/").length;
              const rightDepth = right.path.split("/").length;
              return leftDepth !== rightDepth
                ? leftDepth - rightDepth
                : left.path.localeCompare(right.path);
            })
          : filtered;
      return {
        entries: entries.slice(0, input.limit),
        truncated: found.truncated || ignored.truncated || entries.length > input.limit,
      };
    }),
    [WS_METHODS.projectsSearchContents]: Effect.fnUntraced(function* (input) {
      const { project, folder, base } = yield* locate(input.cwd);
      const literal = input.useRegex ? input.query : escapeRegex(input.query);
      const pattern = input.wholeWord ? `\\b(?:${literal})\\b` : literal;
      const reply = yield* client.workspaceGrep(project.id, {
        q: input.caseSensitive ? pattern : `(?i)${pattern}`,
        limit: input.limit,
        ...folder,
      });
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
      const { relativePath } = input;
      if (relativePath === "t3.json" || relativePath === "./t3.json") {
        const place = yield* locatePath(input.cwd, relativePath).pipe(
          Effect.orElseSucceed(() => null),
        );
        if (place !== null && place.relative === "t3.json" && place.folder.cwd === undefined) {
          const cached = store.projectT3Json(place.project.id);
          if (cached.known) {
            if (cached.content !== null) {
              return {
                relativePath,
                contents: cached.content,
                byteLength: new TextEncoder().encode(cached.content).byteLength,
                truncated: false,
                exists: true,
              };
            }
            if (input.allowMissing === true) {
              return { relativePath, contents: "", byteLength: 0, truncated: false, exists: false };
            }
          }
        }
      }
      const file = yield* readText(input.cwd, relativePath).pipe(
        Effect.catchIf(
          (error) => error.status === 404 && input.allowMissing === true,
          () => Effect.succeed(null),
        ),
      );
      return file === null
        ? { relativePath, contents: "", byteLength: 0, truncated: false, exists: false }
        : { relativePath, ...file, exists: true };
    }),
    [WS_METHODS.projectsWriteFile]: Effect.fnUntraced(function* (input) {
      const { cwd, relativePath, contents, ifRevisions } = input;
      const { project, folder, relative } = yield* locatePath(cwd, relativePath);
      yield* client
        .writeFile(project.id, {
          path: relative,
          content: contents,
          ...folder,
          ...(ifRevisions === undefined ? {} : { if_revisions: ifRevisions }),
        })
        .pipe(
          Effect.catchIf(
            (error) => error.status === 409,
            () =>
              Effect.fail(
                new ProjectWriteFileError({
                  cwd,
                  relativePath,
                  failure: "changed_on_disk",
                }),
              ),
          ),
        );
      if (relative === "t3.json" && folder.cwd === undefined) {
        store.invalidateProjectT3Json(project.id);
      }
      return { relativePath };
    }),
    [WS_METHODS.filesystemBrowse]: Effect.fnUntraced(function* (input) {
      const { partialPath, cwd } = input;
      const typed = partialPath.replace(/^~(?=\/|$)/, "");
      // Falq starts at its home directory, and takes no `~` for it.
      const home = typed === partialPath ? "" : yield* homeDir();
      if (home === "" && !typed.startsWith("/") && cwd === undefined) {
        return yield* new FilesystemBrowseError({
          partialPath,
          failure: "current_project_required",
        });
      }
      // What follows the last slash is the start of a name still being typed.
      const split = typed.lastIndexOf("/") + 1;
      const parentPath = resolvePath(
        home === "" ? (cwd ?? "") : home,
        home === "" ? typed.slice(0, split) : typed.slice(0, split).replace(/^\/+/, ""),
      );
      const prefix = typed.slice(split).toLowerCase();
      const reply = yield* browseCached(parentPath).pipe(
        Effect.mapError(
          (cause) =>
            new FilesystemBrowseError({
              partialPath,
              cwd,
              failure: "read_directory_failed",
              parentPath,
              pathMissing: "status" in cause && cause.status === 404,
              cause,
            }),
        ),
      );
      return {
        parentPath: reply.path === "" ? parentPath : reply.path,
        entries: reply.entries.flatMap(({ name, path, kind }) =>
          kind === "dir" &&
          name.toLowerCase().startsWith(prefix) &&
          (prefix.startsWith(".") || !name.startsWith("."))
            ? [{ name, fullPath: path }]
            : [],
        ),
      };
    }),

    [WS_METHODS.projectsListIgnoredFiles]: Effect.fnUntraced(function* ({ cwd, query = "" }) {
      const { project, folder, base } = yield* locate(cwd);
      const { paths, truncated } = yield* client.ignoredFiles(project.id, folder);
      const wanted = query.toLowerCase();
      const found = paths
        .filter((path) => isInBase(base, path))
        .map((path) => fromBase(base, path))
        .filter((path) => path.toLowerCase().includes(wanted));
      return {
        // Falq names the files without their sizes, which would take a request for each.
        files: found.slice(0, IGNORED_FILE_LIMIT).map((path) => ({ path, byteLength: 0 })),
        truncated: truncated || found.length > IGNORED_FILE_LIMIT,
      };
    }),
    [WS_METHODS.workspaceTaskFolder]: Effect.fnUntraced(function* (input) {
      const worktreePath = typeof input.worktreePath === "string" ? input.worktreePath.trim() : "";
      if (worktreePath === "") return { taskFolder: null };
      const raw = yield* client
        .multiRepoScan({ path: worktreePath })
        .pipe(Effect.catch(() => Effect.succeed({} as Record<string, unknown>)));
      const tf = (raw.taskFolder ?? raw.task_folder) as Record<string, unknown> | null | undefined;
      if (tf === null || tf === undefined || typeof tf !== "object" || Array.isArray(tf)) {
        return { taskFolder: null };
      }
      const root = typeof tf.root === "string" ? tf.root : worktreePath;
      const projectIdRaw =
        typeof tf.projectId === "string"
          ? tf.projectId
          : typeof tf.project_id === "string"
            ? tf.project_id
            : "";
      const projectRoot =
        typeof tf.projectRoot === "string"
          ? tf.projectRoot
          : typeof tf.project_root === "string"
            ? tf.project_root
            : root;
      const anchor = typeof tf.anchor === "string" ? tf.anchor : projectRoot;
      const projectPath =
        typeof tf.projectPath === "string"
          ? tf.projectPath
          : typeof tf.project_path === "string"
            ? tf.project_path
            : worktreePath;
      const rawRepos = Array.isArray(tf.repositories) ? tf.repositories : [];
      const repositories = rawRepos.flatMap((entry) => {
        if (entry === null || typeof entry !== "object" || Array.isArray(entry)) return [];
        const r = entry as Record<string, unknown>;
        const repositoryPath =
          typeof r.repositoryPath === "string"
            ? r.repositoryPath
            : typeof r.repository_path === "string"
              ? r.repository_path
              : "";
        const wtPath =
          typeof r.worktreePath === "string"
            ? r.worktreePath
            : typeof r.worktree_path === "string"
              ? r.worktree_path
              : "";
        const name = typeof r.name === "string" ? r.name : repositoryPath.split("/").at(-1) ?? "";
        if (!repositoryPath || !wtPath || !name) return [];
        return [{ repositoryPath, worktreePath: wtPath, name }];
      });
      const taskFolder: TaskFolder = {
        root,
        projectId: ProjectId.make(projectIdRaw || "default"),
        projectRoot,
        anchor,
        projectPath,
        projectIsWorktree: Boolean(tf.projectIsWorktree ?? tf.project_is_worktree ?? false),
        repositories,
        ...(typeof tf.baseBranch === "string" && tf.baseBranch !== ""
          ? { baseBranch: tf.baseBranch as NonNullable<TaskFolder["baseBranch"]> }
          : typeof tf.base_branch === "string" && tf.base_branch !== ""
            ? { baseBranch: tf.base_branch as NonNullable<TaskFolder["baseBranch"]> }
            : {}),
      };
      return { taskFolder };
    }),
    [WS_METHODS.workspaceAddTaskFolderRepository]: Effect.fnUntraced(function* (input) {
      const threadRow = store.thread(input.threadId);
      const raw = yield* client
        .multiRepoCreateTaskFolder({
          thread_id: input.threadId,
          repository_path: input.repositoryPath,
          ...(threadRow?.cwd ? { cwd: threadRow.cwd } : {}),
        })
        .pipe(
          Effect.mapError(
            (cause) =>
              new TaskFolderError({
                operation: "add-repository",
                detail: cause.message || "Could not add repository to task folder.",
                cause,
              }),
          ),
        );
      const tf = ((raw.taskFolder ?? raw.task_folder ?? raw) as Record<string, unknown>) ?? {};
      const root = typeof tf.root === "string" && tf.root !== "" ? tf.root : threadRow?.cwd ?? input.repositoryPath;
      const project = threadRow ? store.projectOf(threadRow) : undefined;
      const projectId =
        typeof tf.projectId === "string" && tf.projectId !== ""
          ? ProjectId.make(tf.projectId)
          : typeof tf.project_id === "string" && tf.project_id !== ""
            ? ProjectId.make(tf.project_id)
            : project !== undefined
              ? projectIdOf(project)
              : ProjectId.make("default");
      const rawRepos = Array.isArray(tf.repositories) ? tf.repositories : [];
      const repositories = rawRepos.flatMap((entry) => {
        if (entry === null || typeof entry !== "object" || Array.isArray(entry)) return [];
        const r = entry as Record<string, unknown>;
        const repositoryPath = String(r.repositoryPath ?? r.repository_path ?? input.repositoryPath);
        const worktreePath = String(r.worktreePath ?? r.worktree_path ?? root);
        const name = String(r.name ?? (repositoryPath.split("/").at(-1) || "repo"));
        return [{ repositoryPath, worktreePath, name }];
      });
      return {
        root,
        projectId,
        projectRoot: String(tf.projectRoot ?? tf.project_root ?? project?.cwd ?? root),
        anchor: String(tf.anchor ?? project?.cwd ?? root),
        projectPath: String(tf.projectPath ?? tf.project_path ?? threadRow?.cwd ?? root),
        projectIsWorktree: Boolean(tf.projectIsWorktree ?? tf.project_is_worktree ?? false),
        repositories:
          repositories.length > 0
            ? repositories
            : [
                {
                  repositoryPath: input.repositoryPath,
                  worktreePath: root,
                  name: input.repositoryPath.split("/").at(-1) || "repo",
                },
              ],
      } satisfies TaskFolder;
    }),
    [WS_METHODS.workspaceListFolders]: Effect.fnUntraced(function* ({ projectId }) {
      const cwd = store.project(projectId)?.cwd ?? "";
      const raw = yield* client
        .multiRepoScan({ project_id: projectId, ...(cwd !== "" ? { path: cwd } : {}) })
        .pipe(Effect.catch(() => Effect.succeed({} as Record<string, unknown>)));
      const rawFolders = Array.isArray(raw.folders)
        ? raw.folders
        : Array.isArray(raw.repositories)
          ? raw.repositories
          : [];
      const folders: Array<WorkspaceFolder> = rawFolders.flatMap((entry) => {
        if (entry === null || typeof entry !== "object" || Array.isArray(entry)) return [];
        const r = entry as Record<string, unknown>;
        const path = typeof r.path === "string" ? r.path : "";
        if (path === "") return [];
        const name =
          typeof r.name === "string" && r.name.trim() !== ""
            ? r.name.trim()
            : path.split("/").filter(Boolean).at(-1) ?? path;
        const stateRaw = typeof r.state === "string" ? r.state : "";
        const state: WorkspaceFolder["state"] =
          stateRaw === "git" || stateRaw === "plain" || stateRaw === "missing"
            ? stateRaw
            : r.is_git_repo === true || r.isGitRepository === true
              ? "git"
              : "plain";
        return [
          {
            name,
            path,
            state,
            ...(typeof r.discovered === "boolean" ? { discovered: r.discovered } : {}),
            ...(typeof r.hasCommits === "boolean"
              ? { hasCommits: r.hasCommits }
              : typeof r.has_commits === "boolean"
                ? { hasCommits: r.has_commits }
                : {}),
          },
        ];
      });
      return { folders };
    }),
    [WS_METHODS.workspaceScanFolders]: Effect.fnUntraced(function* ({ workspaceRoot }) {
      const raw = yield* client
        .multiRepoScan({ path: workspaceRoot })
        .pipe(
          Effect.catch(() =>
            client.browse(workspaceRoot).pipe(
              Effect.map((browsed): Record<string, unknown> => ({
                workspaceRoot: browsed.path || workspaceRoot,
                isGitRepository: false,
                folders: browsed.entries
                  .filter((e) => e.kind === "dir" || e.kind === "directory")
                  .map((e) => ({
                    path: e.path,
                    name: e.name,
                    isGitRepository: e.is_git_repo,
                    source: "child",
                  })),
              })),
              Effect.catch(() => Effect.succeed({} as Record<string, unknown>)),
            ),
          ),
        );
      const rawFolders = Array.isArray(raw.folders)
        ? raw.folders
        : Array.isArray(raw.repositories)
          ? raw.repositories
          : [];
      const folders: Array<WorkspaceScannedFolder> = rawFolders.flatMap((entry) => {
        if (entry === null || typeof entry !== "object" || Array.isArray(entry)) return [];
        const r = entry as Record<string, unknown>;
        const path = typeof r.path === "string" ? r.path : "";
        if (path === "") return [];
        const name =
          typeof r.name === "string" && r.name.trim() !== ""
            ? r.name.trim()
            : path.split("/").filter(Boolean).at(-1) ?? path;
        const source: WorkspaceScannedFolder["source"] =
          r.source === "code-workspace" ? "code-workspace" : "child";
        return [
          {
            path,
            name,
            isGitRepository: Boolean(r.isGitRepository ?? r.is_git_repo ?? false),
            source,
          },
        ];
      });
      return {
        workspaceRoot:
          typeof raw.workspaceRoot === "string" && raw.workspaceRoot.trim() !== ""
            ? raw.workspaceRoot
            : typeof raw.workspace_root === "string" && raw.workspace_root.trim() !== ""
              ? raw.workspace_root
              : workspaceRoot,
        isGitRepository: Boolean(raw.isGitRepository ?? raw.is_git_repo ?? false),
        codeWorkspaceFile:
          typeof raw.codeWorkspaceFile === "string"
            ? raw.codeWorkspaceFile
            : typeof raw.code_workspace_file === "string"
              ? raw.code_workspace_file
              : null,
        folders,
      };
    }),
    [WS_METHODS.workspaceLayoutCommands]: Effect.fnUntraced(function* ({ projectId }) {
      const cwd = store.project(projectId)?.cwd;
      const raw = yield* client
        .worktreeConfigGet(cwd !== undefined ? { cwd } : undefined)
        .pipe(Effect.catch(() => Effect.succeed({} as Record<string, unknown>)));
      const rawCommands = Array.isArray(raw.commands)
        ? raw.commands
        : Array.isArray((raw.layout as Record<string, unknown> | undefined)?.commands)
          ? ((raw.layout as Record<string, unknown>).commands as ReadonlyArray<unknown>)
          : [];
      const commands: Array<WorktreeLayoutCommand> = rawCommands.flatMap((entry) => {
        if (entry === null || typeof entry !== "object" || Array.isArray(entry)) return [];
        const r = entry as Record<string, unknown>;
        const kind = r.kind === "remove" ? "remove" : r.kind === "create" ? "create" : null;
        const command = typeof r.command === "string" ? r.command : "";
        if (kind === null || command === "") return [];
        return [{ kind, command, approved: Boolean(r.approved) }];
      });
      return { commands };
    }),
    [WS_METHODS.workspaceApproveLayoutCommands]: Effect.fnUntraced(function* ({
      projectId,
      approvals,
    }) {
      const cwd = store.project(projectId)?.cwd ?? "";
      yield* client
        .approveWorktreeLayout({
          cwd,
          commands: approvals.map((a) => ({ kind: a.kind, command: a.command })),
        })
        .pipe(
          Effect.mapError(
            (cause) =>
              new TaskFolderError({
                operation: "approve",
                detail: cause.message || "Could not approve worktree layout commands.",
                cause,
              }),
          ),
        );
      return {
        commands: approvals.flatMap((a) =>
          a.command === null ? [] : [{ kind: a.kind, command: a.command, approved: true }],
        ),
      };
    }),
    [WS_METHODS.agentFeedbackAnswerRequest]: Effect.fnUntraced(function* (input) {
      yield* client
        .answerFeedback(input.threadId, {
          request_id: input.turnItemId,
          answer: input.answer,
          dismissed: input.answer === "decline",
          ...(input.includeConversation !== undefined
            ? { include_conversation: input.includeConversation }
            : {}),
        })
        .pipe(
          Effect.mapError(
            (cause) =>
              new AgentFeedbackRequestError({
                reason: "record_failed",
                cause,
              }),
          ),
        );
    }),
    [WS_METHODS.threadHandoffAdopt]: Effect.fnUntraced(function* ({ threadId }) {
      yield* client.adoptHandoff(threadId, {}).pipe(
        Effect.mapError(
          (cause) =>
            new ThreadHandoffError({
              reason: "failed",
              message: cause.message || "Could not adopt handed-off thread.",
              cause,
            }),
        ),
      );
      return {};
    }),
    [WS_METHODS.toolsList]: Effect.fnUntraced(function* () {
      const gateway = yield* client
        .mcpGateway()
        .pipe(Effect.catch(() => Effect.succeed({ enabled: true, servers: [] })));
      const isValidMcpName = (name: string): name is McpServerName =>
        /^[a-z][a-z0-9_-]*$/.test(name) && name.length <= 48 && name !== "t3-code" && name !== "t3-code-direct";
      const mcpServers: Array<AgentToolsMcpServer> = gateway.servers.flatMap((server) => {
        const name = server.name.trim().toLowerCase();
        if (!isValidMcpName(name)) return [];
        const enabled = server.unavailable === undefined;
        return [
          {
            name,
            summary: server.summary,
            definedBy: "settings" as const,
            settingsEnabled: enabled,
            enabled,
          },
        ];
      });
      const disabledSkills = new Set(store.config().settings.disabledSkills);
      const skillMap = new Map<
        string,
        { description?: string; providers: Set<import("@falq/contracts/providerInstance").ProviderInstanceId> }
      >();
      for (const provider of store.config().providers) {
        for (const skill of provider.skills) {
          const entry = skillMap.get(skill.name) ?? {
            ...(skill.description !== undefined ? { description: skill.description } : {}),
            providers: new Set(),
          };
          entry.providers.add(provider.instanceId);
          skillMap.set(skill.name, entry);
        }
      }
      const skills: Array<AgentToolsSkill> = [...skillMap.entries()].map(([name, info]) => {
        const enabled = !disabledSkills.has(name);
        return {
          name,
          ...(info.description !== undefined ? { description: info.description } : {}),
          providers: [...info.providers],
          settingsEnabled: enabled,
          enabled,
        };
      });
      return { mcpServers, skills } satisfies AgentToolsList;
    }),
    [WS_METHODS.mcpServerIcons]: () =>
      client.mcpIcons.pipe(
        Effect.map((raw) => {
          const rawIcons =
            raw.icons !== null && typeof raw.icons === "object" && !Array.isArray(raw.icons)
              ? (raw.icons as Record<string, unknown>)
              : {};
          const icons: Record<string, string> = {};
          for (const [k, v] of Object.entries(rawIcons)) {
            if (typeof v === "string") icons[k] = v;
          }
          return { icons };
        }),
        Effect.catch(() => Effect.succeed({ icons: {} })),
      ),
    [WS_METHODS.scheduledTasksListWebhookDeliveries]: Effect.fnUntraced(function* ({ id }) {
      const raw = yield* client.listWebhookDeliveries(id).pipe(
        Effect.mapError(
          (cause) => new ScheduledTaskError({ message: messageOf(cause), taskId: id, cause }),
        ),
      );
      const items = Array.isArray(raw.deliveries) ? raw.deliveries : [];
      const deliveries: Array<ScheduledTaskWebhookDeliverySummary> = items.flatMap((entry) => {
        if (entry === null || typeof entry !== "object" || Array.isArray(entry)) return [];
        const r = entry as Record<string, unknown>;
        const deliveryId = typeof r.id === "string" && r.id.trim() !== "" ? r.id.trim() : "";
        if (deliveryId === "") return [];
        const createdAt =
          typeof r.receivedAt === "string"
            ? r.receivedAt
            : typeof r.created_at === "number"
              ? new Date(r.created_at).toISOString()
              : typeof r.created_at === "string" && r.created_at !== ""
                ? r.created_at
                : new Date(store.now()).toISOString();
        const status = typeof r.status === "string" ? r.status : typeof r.outcome === "string" ? r.outcome : "accepted";
        const outcome = status === "delivered" || status === "ok" || status === "success" ? "accepted" : status;
        return [
          {
            id: ScheduledTaskWebhookDeliveryId.make(deliveryId),
            taskId: ScheduledTaskId.make(
              typeof r.webhook_id === "string" && r.webhook_id !== "" ? r.webhook_id : id,
            ),
            receivedAt: createdAt,
            method: typeof r.method === "string" && r.method !== "" ? r.method : "POST",
            contentType: typeof r.contentType === "string" ? r.contentType : "application/json",
            bodyBytes:
              typeof r.bodyBytes === "number"
                ? Math.max(0, Math.floor(r.bodyBytes))
                : typeof r.payload_preview === "string"
                  ? r.payload_preview.length
                  : 0,
            outcome,
            signatureVerified: r.signatureVerified !== false,
            missingFields: Array.isArray(r.missingFields)
              ? r.missingFields.filter((m): m is string => typeof m === "string")
              : [],
            error: typeof r.error === "string" && r.error !== "" ? r.error : null,
          },
        ];
      });
      return { deliveries };
    }),
    [WS_METHODS.scheduledTasksGetWebhookDelivery]: Effect.fnUntraced(function* ({
      id,
      deliveryId,
    }) {
      const raw = yield* client.getWebhookDelivery(deliveryId).pipe(
        Effect.mapError(
          (cause) => new ScheduledTaskError({ message: messageOf(cause), taskId: id, cause }),
        ),
      );
      const r =
        raw.delivery !== null && typeof raw.delivery === "object" && !Array.isArray(raw.delivery)
          ? (raw.delivery as Record<string, unknown>)
          : raw;
      const createdAt =
        typeof r.receivedAt === "string"
          ? r.receivedAt
          : typeof r.created_at === "number"
            ? new Date(r.created_at).toISOString()
            : typeof r.created_at === "string" && r.created_at !== ""
              ? r.created_at
              : new Date(store.now()).toISOString();
      const body =
        typeof r.body === "string"
          ? r.body
          : typeof r.payload_preview === "string"
            ? r.payload_preview
            : "";
      const status = typeof r.status === "string" ? r.status : typeof r.outcome === "string" ? r.outcome : "accepted";
      const outcome = status === "delivered" || status === "ok" || status === "success" ? "accepted" : status;
      const rawHeaders =
        r.headers !== null && typeof r.headers === "object" && !Array.isArray(r.headers)
          ? (r.headers as Record<string, unknown>)
          : {};
      const headers: Record<string, string> = {};
      for (const [k, v] of Object.entries(rawHeaders)) {
        if (typeof v === "string") headers[k] = v;
      }
      const delivery: ScheduledTaskWebhookDelivery = {
        id: ScheduledTaskWebhookDeliveryId.make(
          typeof r.id === "string" && r.id !== "" ? r.id : deliveryId,
        ),
        taskId: ScheduledTaskId.make(
          typeof r.webhook_id === "string" && r.webhook_id !== "" ? r.webhook_id : id,
        ),
        receivedAt: createdAt,
        method: typeof r.method === "string" && r.method !== "" ? r.method : "POST",
        contentType: typeof r.contentType === "string" ? r.contentType : "application/json",
        bodyBytes: typeof r.bodyBytes === "number" ? Math.max(0, Math.floor(r.bodyBytes)) : body.length,
        outcome,
        signatureVerified: r.signatureVerified !== false,
        missingFields: Array.isArray(r.missingFields)
          ? r.missingFields.filter((m): m is string => typeof m === "string")
          : [],
        error: typeof r.error === "string" && r.error !== "" ? r.error : null,
        query: typeof r.query === "string" ? r.query : "",
        headers,
        body,
        bodyTruncated: Boolean(r.bodyTruncated),
        renderedPrompt: typeof r.renderedPrompt === "string" ? r.renderedPrompt : null,
      };
      return { delivery };
    }),
    [WS_METHODS.scheduledTasksRotateWebhookToken]: Effect.fnUntraced(function* ({ id }) {
      yield* client.rotateWebhookToken(id).pipe(
        Effect.mapError(
          (cause) => new ScheduledTaskError({ message: messageOf(cause), taskId: id, cause }),
        ),
      );
      const { routines } = yield* client.routines.pipe(
        Effect.catch(() => Effect.succeed({ routines: [] })),
      );
      const row = routines.find((r) => r.id === id);
      const task = row !== undefined ? falqScheduledTask(store, row) : null;
      if (task !== null) return { task };
      const fallbackProject = store.projects()[0] ?? falqFolderProject("", store.now());
      const nowIso = new Date(store.now()).toISOString();
      return {
        task: {
          id,
          title: id,
          prompt: id,
          enabled: true,
          schedule: { type: "interval" as const, everyMs: 60_000 },
          projectId: projectIdOf(fallbackProject),
          threadId: null,
          threadMode: "continue" as const,
          sendMode: "queue" as const,
          workspaceStrategy: { type: "root" as const },
          modelSelection: { provider: "adk" as const, model: "default" } as never,
          interactionMode: "default" as const,
          runtimeMode: "full-access" as const,
          createdBy: "user" as const,
          creationSource: "web" as const,
          createdAt: nowIso,
          updatedAt: nowIso,
          nextRunAt: null,
          lastRunAt: null,
          lastRunStatus: "never" as const,
          lastRunError: null,
          runCount: 0,
          webhook: {
            path: `/api/v1/webhooks/${id}`,
            url: null,
            hasSecret: true,
          },
        },
      };
    }),
    [WS_METHODS.filesystemGetMetadata]: Effect.fnUntraced(function* ({ paths }) {
      const home = paths.some((path) => path.startsWith("~")) ? yield* homeDir() : "";
      return {
        entries: yield* Effect.forEach(
          paths,
          (path) => metadataAt(path, home).pipe(Effect.orElseSucceed(() => null)),
          { concurrency: 6 },
        ),
      };
    }),

    // ---- git ----
    [WS_METHODS.subscribeVcsBranch]: ({ cwd }) =>
      Stream.unwrap(
        Effect.gen(function* () {
          const direct = yield* Queue.unbounded<{
            readonly refName: string | null;
            readonly isRepo: boolean;
          }>();
          const reread = yield* Queue.unbounded<void>();
          const watcher = { cwd, notify: () => void Queue.offerUnsafe(reread, undefined) };
          branchWatchers.add(watcher);
          const stop = store.listenEvents((event) => {
            if (!touchesFolder(store, event, [cwd])) return;
            if (
              event.event === "vcs_status_changed" &&
              (event.data.branch !== "" || event.data.detached)
            ) {
              const refName =
                event.data.detached || event.data.branch === "HEAD"
                  ? null
                  : event.data.branch || null;
              Queue.offerUnsafe(direct, { refName, isRepo: true });
              return;
            }
            Queue.offerUnsafe(reread, undefined);
          });
          yield* Effect.addFinalizer(() =>
            Effect.sync(() => {
              branchWatchers.delete(watcher);
              stop();
            }),
          );
          const readBranch = client.gitStatus(cwd).pipe(
            Effect.map((reply) => {
              const raw = reply.branch || reply.summary?.branch || "";
              const refName =
                !reply.ok || reply.detached || raw === "" || raw === "HEAD" ? null : raw;
              return { refName, isRepo: reply.ok };
            }),
            Effect.tap(({ refName }) => Effect.sync(() => store.setBranch(cwd, refName))),
          );
          const knownBranch = store.branchFor(cwd);
          const first =
            knownBranch !== undefined
              ? { refName: knownBranch, isRepo: true }
              : yield* readBranch;
          const polled = Stream.fromQueue(reread).pipe(
            Stream.debounce(VCS_SETTLE_MS),
            Stream.mapEffect(() => readBranch.pipe(Effect.orElseSucceed(() => first))),
          );
          return Stream.concat(
            Stream.succeed(first),
            Stream.merge(Stream.fromQueue(direct), polled),
          );
        }),
      ).pipe(
        Stream.changesWith(
          (left, right) => left.refName === right.refName && left.isRepo === right.isRepo,
        ),
      ),
    [WS_METHODS.vcsRefreshBranch]: ({ cwd }) =>
      Effect.sync(() => {
        client.coalescer.invalidate("/api/v1/git/");
        for (const watcher of branchWatchers) if (watcher.cwd === cwd) watcher.notify();
      }),
    [WS_METHODS.subscribeVcsStatus]: (input) =>
      Stream.unwrap(
        Effect.gen(function* () {
          const direct = yield* Queue.unbounded<ReturnType<typeof falqVcsStatusFromRich>>();
          const news = yield* Queue.unbounded<void>();
          let folders = [input.cwd];
          // Listens before the first read, which may miss what changes meanwhile.
          const stop = store.listenEvents((event) => {
            if (!touchesFolder(store, event, folders)) return;
            if (event.event === "vcs_status_changed" && hasRichGitFields(event.data)) {
              Queue.offerUnsafe(direct, falqVcsStatusFromRich(event.data));
              return;
            }
            Queue.offerUnsafe(news, undefined);
          });
          yield* Effect.addFinalizer(() => Effect.sync(stop));
          let last = yield* readVcsStatus(input.cwd);
          const first: VcsStatusStreamEvent = { _tag: "snapshot", ...last };
          const root = last.local.workingTree.rootPath;
          if (root !== undefined) folders = [input.cwd, root];
          const sameVcsLocal = (a: typeof last.local, b: typeof last.local): boolean => {
            if (a === b) return true;
            if (
              a.isRepo !== b.isRepo ||
              a.hasPrimaryRemote !== b.hasPrimaryRemote ||
              a.isDefaultRef !== b.isDefaultRef ||
              a.refName !== b.refName ||
              a.headSha !== b.headSha ||
              a.hasWorkingTreeChanges !== b.hasWorkingTreeChanges
            ) {
              return false;
            }
            const aw = a.workingTree;
            const bw = b.workingTree;
            if (
              aw.rootPath !== bw.rootPath ||
              aw.fileCount !== bw.fileCount ||
              aw.filesDigest !== bw.filesDigest ||
              aw.insertions !== bw.insertions ||
              aw.deletions !== bw.deletions ||
              aw.files.length !== bw.files.length
            ) {
              return false;
            }
            if (aw.filesDigest === undefined) {
              for (let i = 0; i < aw.files.length; i += 1) {
                const af = aw.files[i]!;
                const bf = bw.files[i]!;
                if (af.path !== bf.path || af.insertions !== bf.insertions || af.deletions !== bf.deletions) {
                  return false;
                }
              }
            }
            const ab = a.branchChanges;
            const bb = b.branchChanges;
            if (
              (ab === undefined) !== (bb === undefined) ||
              (ab !== undefined &&
                bb !== undefined &&
                (ab.baseRef !== bb.baseRef ||
                  ab.insertions !== bb.insertions ||
                  ab.deletions !== bb.deletions))
            ) {
              return false;
            }
            const ap = a.sourceControlProvider;
            const bp = b.sourceControlProvider;
            if (
              (ap === undefined) !== (bp === undefined) ||
              (ap !== undefined &&
                bp !== undefined &&
                (ap.kind !== bp.kind || ap.name !== bp.name || ap.baseUrl !== bp.baseUrl))
            ) {
              return false;
            }
            return true;
          };
          const sameVcsRemote = (a: typeof last.remote, b: typeof last.remote): boolean => {
            if (a === b) return true;
            if (a === null || b === null) return false;
            if (
              a.hasUpstream !== b.hasUpstream ||
              a.aheadCount !== b.aheadCount ||
              a.behindCount !== b.behindCount ||
              a.aheadOfDefaultCount !== b.aheadOfDefaultCount ||
              a.refsRevision !== b.refsRevision
            ) {
              return false;
            }
            const apr = a.pr;
            const bpr = b.pr;
            if (apr === bpr) return true;
            if (apr === null || bpr === null) return false;
            return (
              apr.number === bpr.number &&
              apr.title === bpr.title &&
              apr.url === bpr.url &&
              apr.baseRef === bpr.baseRef &&
              apr.headRef === bpr.headRef &&
              apr.state === bpr.state &&
              apr.isDraft === bpr.isDraft &&
              apr.updatedAt === bpr.updatedAt
            );
          };
          const emitDiff = ({
            local,
            remote,
          }: {
            readonly local: typeof last.local;
            readonly remote: typeof last.remote;
          }) => {
            const events: Array<VcsStatusStreamEvent> = [];
            if (!sameVcsLocal(local, last.local)) {
              events.push({ _tag: "localUpdated", local });
            }
            if (remote !== null && !sameVcsRemote(remote, last.remote)) {
              events.push({ _tag: "remoteUpdated", remote });
            }
            last = { local, remote };
            return Stream.fromIterable(events);
          };
          const polled = Stream.fromQueue(news).pipe(
            Stream.debounce(VCS_SETTLE_MS),
            // Should it fail, the next change asks again.
            Stream.mapEffect(() => readVcsStatus(input.cwd).pipe(Effect.orElseSucceed(() => last))),
          );
          const changes = Stream.merge(Stream.fromQueue(direct), polled).pipe(
            Stream.flatMap(emitDiff),
          );
          return Stream.concat(Stream.succeed(first), changes);
        }),
      ),
    [WS_METHODS.vcsRefreshStatus]: (input) =>
      readVcsStatus(input.cwd).pipe(
        Effect.map(({ local, remote }) => ({
          ...local,
          ...(remote ?? { hasUpstream: false, aheadCount: 0, behindCount: 0, pr: null }),
        })),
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
      const { local, remote, hasPrimaryRemote, isAtRepositoryRoot } = yield* readFalqRefs(
        client,
        input.cwd,
      );
      store.setBranch(input.cwd, local.find(({ current }) => current)?.name ?? null);
      const names = new Set(local.map(({ name }) => name));
      const query = input.query?.toLowerCase() ?? "";
      const kind = input.refKind ?? "all";
      const found = [
        ...(kind === "remote" ? [] : local),
        ...(kind === "local"
          ? []
          : remote.filter(
              ({ name }) =>
                kind === "remote" ||
                input.includeMatchingRemoteRefs === true ||
                !names.has(splitRemoteBranch(name).branch),
            )),
      ].filter(({ name }) => name.toLowerCase().includes(query));
      const start = input.cursor ?? 0;
      const end = start + (input.limit ?? 100);
      return {
        isAtRepositoryRoot,
        isRepo: true,
        hasPrimaryRemote,
        refs: found.slice(start, end),
        nextCursor: end < found.length ? end : null,
        totalCount: found.length,
      };
    }),
    [WS_METHODS.vcsInit]: (input) => client.gitInit(input.cwd).pipe(Effect.asVoid),
    [WS_METHODS.vcsCreateRef]: (input) =>
      client
        .gitCreateBranch(input.cwd, {
          branch: input.refName,
          switch_to: input.switchRef === true,
        })
        .pipe(
          Effect.map(() => {
            if (input.switchRef === true) store.setBranch(input.cwd, input.refName);
            return { refName: input.refName };
          }),
        ),
    [WS_METHODS.vcsSwitchRef]: Effect.fnUntraced(function* ({ cwd, refName }) {
      const { local, remote } = yield* readFalqRefs(client, cwd);
      const isRemote =
        !local.some(({ name }) => name === refName) && remote.some(({ name }) => name === refName);
      if (!isRemote) {
        yield* client.gitCheckout(cwd, refName);
        store.setBranch(cwd, refName);
        return { refName };
      }
      // Checking out a remote's branch itself would leave no branch to commit to.
      const { branch } = splitRemoteBranch(refName);
      yield* local.some(({ name }) => name === branch)
        ? client.gitCheckout(cwd, branch)
        : client.gitCreateBranch(cwd, { branch, base_ref: refName, switch_to: true });
      store.setBranch(cwd, branch);
      return { refName: branch };
    }),
    [WS_METHODS.vcsPull]: Effect.fnUntraced(function* (input) {
      const before = (yield* client.gitStatus(input.cwd)).summary?.head_oid;
      yield* client.gitPull(input.cwd);
      const [{ summary }, { status: upstream }] = yield* Effect.all([
        client.gitStatus(input.cwd),
        readFalqUpstream(client, input.cwd),
      ]);
      return {
        status:
          summary?.head_oid === before ? ("skipped_up_to_date" as const) : ("pulled" as const),
        refName: summary?.branch ?? (yield* requireBranch(client, input.cwd)),
        upstreamRef: upstream?.upstream_ref || null,
      };
    }),
    [WS_METHODS.vcsCreateWorktree]: Effect.fnUntraced(function* (input) {
      const { cwd, refName, newRefName } = input;
      const branch = newRefName ?? refName;
      const path = yield* createFalqWorktree(context, cwd, {
        branch,
        create: newRefName !== undefined,
        baseRef: newRefName === undefined ? undefined : (input.baseRefName ?? refName),
      });
      checkouts.clear();
      store.setBranch(path, branch);
      return { worktree: { path, refName: branch } };
    }),
    [WS_METHODS.vcsRemoveWorktree]: (input) =>
      client.gitRemoveWorktree(input.cwd, input.path, input.force === true).pipe(
        Effect.tap(() => Effect.sync(() => checkouts.clear())),
        Effect.asVoid,
      ),
    [WS_METHODS.gitRunStackedAction]: (input) =>
      Stream.unwrap(
        Effect.gen(function* () {
          const events = yield* Queue.unbounded<GitActionProgressEvent>();
          const ended = yield* Deferred.make<void>();
          const report = (event: GitActionProgressEvent) => void Queue.offerUnsafe(events, event);
          const { actionId, cwd, action } = input;
          let phase: GitActionProgressPhase | null = null;
          let createdBranch: string | undefined;
          yield* runGitAction(
            client,
            input,
            (event) => {
              if (event.kind === "phase_started") phase = event.phase;
              report(event);
            },
            (branch) => {
              createdBranch = branch;
              store.setBranch(cwd, branch);
            },
            (pr) => {
              store.setBranchPrFromWire(cwd, pr);
            },
          ).pipe(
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
                  ...(createdBranch === undefined ? {} : { createdBranch }),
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
      const sources = yield* readFalqDiffSources(client, input);
      return { cwd: input.cwd, generatedAt: yield* DateTime.now, sources };
    }),
    [WS_METHODS.reviewGetBranchCommits]: (input) =>
      readFalqBranchCommits(client, input.cwd, input.baseRef),
    [WS_METHODS.reviewGetDiffFileContents]: Effect.fnUntraced(function* (input) {
      const { summary } = yield* client.gitStatus(input.cwd);
      const root = summary?.repo_root || input.cwd;
      return yield* readFalqDiffContents(client, input, (path) =>
        readText(input.cwd, `${root}/${path}`).pipe(Effect.map(({ contents }) => contents)),
      );
    }),

    // ---- agents ----
    [WS_METHODS.serverSearchAcpRegistry]: Effect.fnUntraced(function* (input) {
      const { agents } = yield* client.acpRegistry;
      const query = input.query.toLowerCase();
      const orNull = (text: string) => (text.trim() === "" ? null : text.trim());
      return {
        agents: agents
          .filter(({ id, name, description }) =>
            [id, name, description].some((text) => text.toLowerCase().includes(query)),
          )
          .slice(0, input.limit)
          .map((agent) => ({
            id: agent.id,
            name: agent.name.trim() || agent.id,
            version: agent.version.trim() || "latest",
            description: agent.description,
            authors: agent.authors,
            license: orNull(agent.license),
            website: orNull(agent.website),
            repository: orNull(agent.repository),
            icon: orNull(agent.icon),
            distribution: agent.distribution,
            integrity:
              agent.distribution === "binary" ? ("sha256" as const) : ("registry" as const),
          })),
      };
    }),
    [WS_METHODS.serverPrepareAcpRegistryAgent]: Effect.fnUntraced(function* ({ agentId }) {
      const agent = (yield* client.acpRegistry).agents.find(({ id }) => id === agentId);
      if (agent === undefined) return yield* falqRejection(`The registry has no '${agentId}'.`);
      yield* client.installAcpAgent(agentId);
      return {
        agentId: agent.id,
        version: agent.version.trim() || "latest",
        distribution: agent.distribution,
        prepared: true as const,
      };
    }),

    // ---- terminals ----
    [WS_METHODS.terminalOpen]: (input) =>
      Effect.sync(() => terminals.open(input, terminalSize(input))),
    [WS_METHODS.terminalAttach]: (input) =>
      listening((emit) => terminals.attach(input, terminalSize(input), emit)),
    [WS_METHODS.terminalObserve]: (input) =>
      listening((emit) => terminals.observe(input, emit)),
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
    [WS_METHODS.terminalClear]: (input) =>
      client.clearTerminal(falqTerminalId(input)).pipe(
        // One that already ended has nothing left to clear.
        Effect.catchIf(
          (error) => error.status === 404 || error.code === "rejected",
          () => Effect.void,
        ),
        Effect.andThen(Effect.sync(() => terminals.clear(input))),
      ),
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
        Effect.suspend(() => {
          const seeded = store.bootstrapTerminals();
          const initial =
            seeded.length > 0
              ? Effect.succeed({ terminals: seeded })
              : client.terminals;
          return initial.pipe(
            Effect.tap((reply) => Effect.sync(() => terminals.listed(reply.terminals))),
            Effect.map((reply) =>
              listening((emit) => {
                const stops = [
                  terminals.listenMetadata(emit),
                  store.listenEvents((event) => {
                    if (event.event !== "terminal_updated") return;
                    terminals.updated(event.data);
                    if (event.data.kind === "opened" && event.data.pid === 0 && event.data.label === "") {
                      context.run(refreshTerminals);
                    }
                  }),
                ];
                emit({
                  type: "snapshot",
                  terminals: reply.terminals.flatMap(({ id, cwd }) => {
                    const key = falqTerminalKey(id);
                    return key === null ? [] : [terminals.summary(key, cwd)];
                  }),
                });
                return () => stops.forEach((stop) => stop());
              }),
            ),
          );
        }),
      ),

    // ---- local servers ----
    [WS_METHODS.subscribeDiscoveredLocalServers]: () =>
      Stream.unwrap(
        Effect.suspend(() => {
          const current = store.localServers();
          const refresh =
            current.servers.length === 0 && current.scannedAtMs === 0
              ? client.localServers.pipe(
                  Effect.tap(({ servers, scanned_at_ms }) =>
                    Effect.sync(() => store.setLocalServers(servers, scanned_at_ms || store.now())),
                  ),
                  Effect.ignore,
                )
              : Effect.void;
          return refresh.pipe(
            Effect.as(
              listening<DiscoveredLocalServerList>((emit) =>
                store.listenLocalServers((snapshot) => emit(toLocalServerList(snapshot))),
              ),
            ),
          );
        }),
      ),
    [WS_METHODS.previewStopLocalServer]: Effect.fnUntraced(function* (input) {
      const reply = yield* client
        .stopLocalServer({ pid: input.pid, port: input.port })
        .pipe(
          Effect.mapError(
            (cause) => new PreviewStopLocalServerError({ reason: "signal-failed", cause }),
          ),
        );
      if (reply.ok) return;
      const reason =
        reply.reason === "not-found" ||
        reply.reason === "shared-group" ||
        reply.reason === "unsupported" ||
        reply.reason === "signal-failed"
          ? reply.reason
          : "signal-failed";
      return yield* new PreviewStopLocalServerError({ reason });
    }),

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
        yield* client.secret(input.threadId, secret.callId, secret.key, answer.reference.reference, {
          reference: answer.reference,
        });
        store.updateModel(input.threadId, (model) => model.answer(secret.callId, "resolved"));
        store.clearPendingRequest(input.threadId, secret.callId);
        return;
      }
      if (answer.type === "decline") {
        yield* client.secret(input.threadId, secret.callId, secret.key, "", { declined: true });
        store.updateModel(input.threadId, (model) => model.answer(secret.callId, "declined"));
        store.clearPendingRequest(input.threadId, secret.callId);
        return;
      }
      if ("values" in answer) {
        yield* client.secret(input.threadId, secret.callId, secret.key, "", {
          values: answer.values,
        });
        store.updateModel(input.threadId, (model) => model.answer(secret.callId, "resolved"));
        store.clearPendingRequest(input.threadId, secret.callId);
        return;
      }
      yield* client.secret(input.threadId, secret.callId, secret.key, answer.secret);
      store.updateModel(input.threadId, (model) =>
        model.answer(secret.callId, answer.secret === "" ? "declined" : "resolved"),
      );
      store.clearPendingRequest(input.threadId, secret.callId);
    }),

    // ---- peer links and thread handoffs ----
    [WS_METHODS.peerLinksList]: () =>
      Effect.sync(() => {
        const nowMs = store.now();
        const links = store
          .machines()
          .filter((machine) => !isLocalFalqMachine(machine.id) && machine.enabled)
          .map((machine) => {
            const online = isFalqMachineOnline(machine);
            const updatedAtMs = machine.updated_at || nowMs;
            const endpoint = machine.endpoint.trim();
            return {
              environmentId: falqMachineEnvironmentId(machine.id),
              label: machine.name.trim() || machine.id,
              urls: endpoint === "" ? [] : [endpoint],
              access: "full-access" as const,
              linkedAt: at(updatedAtMs),
              expiresAt: at(updatedAtMs + 365 * 24 * 60 * 60 * 1000),
              lastReachedAt: online ? at(updatedAtMs) : null,
              lastError: online ? null : machine.status || "offline",
              status: online ? ("reachable" as const) : ("unreachable" as const),
            };
          });
        return { links };
      }),
    [WS_METHODS.peerLinksNames]: () =>
      Effect.sync(() => ({
        links: store.machineEnvironments().map(({ environmentId, label }) => ({
          environmentId,
          label,
        })),
      })),
    [WS_METHODS.peerLinksAnswerRequest]: Effect.fnUntraced(function* (input) {
      const pending = store.model(input.threadId)?.pendingLink(input.turnItemId);
      if (pending === undefined) {
        return yield* new PeerLinkRequestError({ reason: "not_found" });
      }
      const { answer } = input;
      const payload =
        answer.type === "decline"
          ? { call_id: pending.callId, type: "decline" as const, declined: true }
          : answer.type === "use-existing"
            ? {
                call_id: pending.callId,
                type: "use-existing" as const,
                environment_id: falqMachineIdOf(answer.environmentId) ?? answer.environmentId,
              }
            : {
                call_id: pending.callId,
                type: "link" as const,
                ...(answer.environmentId !== undefined
                  ? {
                      environment_id:
                        falqMachineIdOf(answer.environmentId) ?? answer.environmentId,
                    }
                  : {}),
                ...(answer.label !== undefined ? { label: answer.label } : {}),
                urls: answer.urls,
                access: answer.access,
                pairing_code: answer.pairingCode,
              };
      const reply = yield* client.linkAnswer(input.threadId, payload).pipe(
        Effect.mapError((cause) => new PeerLinkRequestError({ reason: "record_failed", cause })),
      );
      if (answer.type === "decline" || reply.status === "declined") {
        store.updateModel(input.threadId, (model) => model.answerLink(pending.callId, "declined"));
        store.clearPendingRequest(input.threadId, pending.callId);
        return;
      }
      if (reply.status === "failed") {
        store.updateModel(input.threadId, (model) =>
          model.answerLink(pending.callId, "failed", {
            failure: reply.failure ?? (reply.error || "Could not link environment."),
          }),
        );
        store.clearPendingRequest(input.threadId, pending.callId);
        return;
      }
      const fallbackEnvId =
        answer.type === "use-existing"
          ? answer.environmentId
          : (answer.environmentId ?? pending.environmentId);
      const fallbackLabel =
        answer.type === "link"
          ? (answer.label ?? pending.label)
          : (store
              .machineEnvironments()
              .find((machine) => machine.environmentId === answer.environmentId)?.label ??
            pending.label);
      const fallbackAccess =
        answer.type === "link" ? answer.access : (pending.requestedAccess ?? "full-access");
      store.updateModel(input.threadId, (model) =>
        model.answerLink(pending.callId, "resolved", {
          ...(reply.linked_environment_id !== undefined
            ? { linkedEnvironmentId: reply.linked_environment_id }
            : fallbackEnvId !== undefined
              ? { linkedEnvironmentId: fallbackEnvId }
              : {}),
          ...(reply.linked_label !== undefined
            ? { linkedLabel: reply.linked_label }
            : fallbackLabel !== undefined
              ? { linkedLabel: fallbackLabel }
              : {}),
          ...(reply.linked_access !== undefined
            ? { linkedAccess: reply.linked_access }
            : { linkedAccess: fallbackAccess }),
        }),
      );
      store.clearPendingRequest(input.threadId, pending.callId);
    }),
    [WS_METHODS.threadHandoffOptions]: () =>
      Effect.sync(() => ({
        options: store.machineEnvironments().map((machine) => ({
          environmentId: machine.environmentId,
          label: machine.label,
          projectId: null,
          reason: machine.online ? null : "Machine is offline",
        })),
      })),
    [WS_METHODS.threadHandoffStart]: Effect.fnUntraced(function* (input) {
      const pending =
        input.turnItemId !== undefined
          ? store.model(input.threadId)?.pendingHandoff(input.turnItemId)
          : undefined;
      const machine = store
        .machineEnvironments()
        .find((candidate) => candidate.environmentId === input.environmentId);
      const label = machine?.label ?? pending?.label ?? String(input.environmentId);
      const targetPeerId = falqMachineIdOf(input.environmentId) ?? input.environmentId;
      const handoffId = `falq-handoff:${crypto.randomUUID()}`;
      if (pending === undefined) {
        const moved = yield* client
          .startThreadHandoff(input.threadId, {
            target_peer_id: targetPeerId,
            environment_id: input.environmentId,
            ...(input.projectId !== undefined ? { project_id: input.projectId } : {}),
            include_uncommitted: true,
          })
          .pipe(
            Effect.mapError(
              (cause) =>
                new ThreadHandoffError({
                  reason: "failed",
                  message: cause.message || "Could not move thread.",
                  cause,
                }),
            ),
          );
        return {
          state: "pending" as const,
          handoffId: moved.handoff_id || handoffId,
          environmentId: input.environmentId,
          label: moved.target_peer_name || label,
          ...(input.projectId === undefined ? {} : { projectId: input.projectId }),
          acceptedAt: new Date(store.now()).toISOString(),
        };
      }
      const reply = yield* client
        .handoffAnswer(input.threadId, {
          call_id: pending.callId,
          status: "accepted",
          environment_id: targetPeerId,
          label,
          ...(input.projectId !== undefined ? { project_id: input.projectId } : {}),
          handoff_id: handoffId,
        })
        .pipe(
          Effect.mapError(
            (cause) =>
              new ThreadHandoffError({
                reason: "failed",
                message: cause.message || "Could not move thread.",
                cause,
              }),
          ),
        );
      const acceptedHandoffId = reply.accepted_handoff_id ?? handoffId;
      const acceptedLabel = reply.accepted_label ?? label;
      store.updateModel(input.threadId, (model) =>
        model.answerHandoff(pending.callId, "resolved", {
          acceptedEnvironmentId: reply.accepted_environment_id ?? input.environmentId,
          acceptedLabel,
          acceptedHandoffId,
        }),
      );
      store.clearPendingRequest(input.threadId, pending.callId);
      return {
        state: "pending" as const,
        handoffId: acceptedHandoffId,
        environmentId: input.environmentId,
        label: acceptedLabel,
        ...(input.projectId === undefined ? {} : { projectId: input.projectId }),
        ...(pending.continuationPrompt === undefined
          ? {}
          : { continuationPrompt: pending.continuationPrompt }),
        acceptedAt: new Date(store.now()).toISOString(),
      };
    }),
    [WS_METHODS.subscribeAuthAccess]: () =>
      Stream.concat(
        Stream.succeed({
          version: 1 as const,
          revision: 1,
          type: "snapshot" as const,
          payload: {
            pairingLinks: [],
            clientSessions: [],
          },
        }),
        Stream.never,
      ),
    [WS_METHODS.subscribeServerLifecycle]: () =>
      Stream.concat(
        Stream.succeed({
          version: 1 as const,
          sequence: 1,
          type: "ready" as const,
          payload: {
            at: new Date(store.now()).toISOString(),
            environment: store.descriptor,
          },
        }),
        Stream.never,
      ),
    [WS_METHODS.threadHandoffCancel]: Effect.fnUntraced(function* (input) {
      const pending =
        input.turnItemId !== undefined
          ? store.model(input.threadId)?.pendingHandoff(input.turnItemId)
          : undefined;
      const isDecline = input.turnItemId !== undefined;
      yield* client
        .handoffAnswer(input.threadId, {
          call_id: pending?.callId ?? input.turnItemId ?? "",
          status: isDecline ? "declined" : "cancelled",
          ...(isDecline ? { declined: true } : {}),
          ...(input.handoffId !== undefined ? { handoff_id: input.handoffId } : {}),
        })
        .pipe(
          Effect.mapError(
            (cause) =>
              new ThreadHandoffError({
                reason: "failed",
                message: cause.message || "Could not cancel handoff.",
                cause,
              }),
          ),
        );
      if (pending !== undefined) {
        store.updateModel(input.threadId, (model) =>
          model.answerHandoff(pending.callId, isDecline ? "declined" : "cancelled"),
        );
        store.clearPendingRequest(input.threadId, pending.callId);
      }
      return {};
    }),
  };

  return new Proxy(
    { ...(handlers as Record<string, unknown>), ...orcaParityHandlers(context) },
    {
    get: (target, method) => {
      if (typeof method !== "string" || method in target) {
        return (target as Record<string, unknown>)[method as string];
      }
      const kind = wsRpcMethodKind(method);
      if (kind === undefined) return undefined;
      // Falq never has news on a subject it does not know, and refuses a request for one.
      return kind === "stream" && method.includes("ubscribe")
        ? () => Stream.never
        : kind === "stream"
          ? () => Stream.fail(new FalqUnsupportedError({ method }))
          : () => Effect.fail(new FalqUnsupportedError({ method }));
    },
  }) as unknown as WsRpcProtocolClient;
}
