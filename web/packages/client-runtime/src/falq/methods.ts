/** The app's RPC methods, answered from Falq's HTTP API and sockets. */
import { AgentFeedbackRequestError } from "@falq/contracts/agentFeedback";
import { type AgentToolsList, type AgentToolsMcpServer, type AgentToolsSkill, McpServerName } from "@falq/contracts/agentTools";
import {
  AssetProjectFaviconNotFoundError, AssetWorkspaceAssetNotFoundError, AssetWorkspaceContextNotFoundError, type AssetResource,
} from "@falq/contracts/assets";
import { CommandId, ProjectId, type RunId, ScheduledTaskId, ThreadId } from "@falq/contracts/baseSchemas";
import type { ModelSelection } from "@falq/contracts/modelSelection";
import type { GitActionProgressEvent, GitActionProgressPhase, GitRunStackedActionInput, GitRunStackedActionResult, VcsStatusStreamEvent } from "@falq/contracts/git";
import {
  ORCHESTRATION_V2_WS_METHODS, type OrchestrationV2CommandOutputFrame, OrchestrationV2DispatchCommandError,
  OrchestrationV2ForceStopThreadError, type OrchestrationV2GetNativeChildWorkResult, OrchestrationV2GetThreadProjectionError,
  type OrchestrationV2GetWorkflowScriptResult, type OrchestrationV2NativeChildWork, type OrchestrationV2PromptSuggestion,
  OrchestrationV2SearchThreadError, type OrchestrationV2SearchThreadInput, type OrchestrationV2SearchThreadResult,
  OrchestrationV2ThreadLaunchError, type OrchestrationV2ThreadStreamItem, type OrchestrationV2TurnItem,
} from "@falq/contracts/orchestrationV2";
import { FilesystemBrowseError } from "@falq/contracts/filesystem";
import { PeerLinkRequestError, ThreadHandoffError } from "@falq/contracts/peerLink";
import { type DiscoveredLocalServer, type DiscoveredLocalServerList, PreviewStopLocalServerError } from "@falq/contracts/preview";
import { type ProjectMutation, ProjectMutationError, ProjectWriteFileError } from "@falq/contracts/project";
import { WS_METHODS, wsRpcMethodKind } from "@falq/contracts/rpc";
import { ScheduledTaskError, type ScheduledTaskWebhookDelivery, ScheduledTaskWebhookDeliveryId, type ScheduledTaskWebhookDeliverySummary } from "@falq/contracts/scheduledTask";
import { TerminalNotRunningError } from "@falq/contracts/terminal";
import { type TaskFolder, TaskFolderError, type WorkspaceFolder, type WorkspaceScannedFolder, type WorktreeLayoutCommand } from "@falq/contracts/workspaceFolders";
import { resolveAutoFeatureBranchName } from "@falq/shared/git";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import type { WsRpcProtocolClient } from "../rpc/protocol.ts";
import { cacheFalqInlineSyntax, FALQ_BLOB_UPLOAD_PATH, falqBlobPath, type FalqClient, falqWorkspaceRawPath } from "./client.ts";
import { agentHandlers } from "./agents.ts";
import { cloneHandlers } from "./clones.ts";
import { asObj, arr, str, strArr, strOr } from "./coerce.ts";
import { createFalqWorktree, dispatchFalqCommand, type FalqCommandContext, launchFalqThread, moveFalqThread } from "./commands.ts";
import { diagnosticsHandlers } from "./diagnostics.ts";
import { falqRejection, FalqUnsupportedError } from "./errors.ts";
import {
  falqVcsStatusFromRich, hasRichGitFields, readFalqBranchCommits, readFalqDiffContents, readFalqDiffSources,
  readFalqRefs, readFalqUpstream, readFalqVcsStatus, splitRemoteBranch,
} from "./git.ts";
import { githubIssueHandlers } from "./githubIssues.ts";
import { falqMachineEnvironmentId, falqMachineIdOf, isFalqMachineOnline, isLocalFalqMachine } from "./machines.ts";
import { at, falqFolderProject, falqModelFields, findFalqProject, isFolderProjectId } from "./mapping.ts";
import { orcaParityHandlers } from "./orcaParity.ts";
import { previewAndDeviceHandlers } from "./previewAndDevices.ts";
import { providerAuthHandlers } from "./providerAuth.ts";
import { pullRequestHandlers } from "./pullRequests.ts";
import { falqScheduledTask, routineHandlers } from "./routines.ts";
import { type Handlers, listening, messageOf } from "./rpc.ts";
import { serverAndPeerHandlers } from "./serverAndPeers.ts";
import { serviceHandlers } from "./services.ts";
import type { FalqProjectFields, FalqProjectFieldsById, FalqSettings } from "./settings.ts";
import { type FalqLocalServerSnapshot, type FalqStore, projectIdOf } from "./store.ts";
import { falqTerminalId, falqTerminalKey, type FalqTerminals } from "./terminals.ts";
import type { FalqBrowse, FalqEvent, FalqGitStatus, FalqLocalServer, FalqProject, FalqThread } from "./wire.ts";
import { workflowHandlers } from "./workflows.ts";
import { worktreeSetupHandlers } from "./worktreeSetup.ts";

export interface FalqMethodContext extends FalqCommandContext {
  readonly client: FalqClient;
  readonly store: FalqStore;
  readonly terminals: FalqTerminals;
  readonly openThread: (threadId: string) => Effect.Effect<boolean, Error>;
  readonly assetUrl: (path: string) => Effect.Effect<string, Error>;
  readonly run: (effect: Effect.Effect<unknown>) => unknown;
  readonly onEvent: (listener: (event: FalqEvent) => void) => void;
  readonly saveSettings: (settings: FalqSettings) => void;
  readonly saveProjectFields: (fields: FalqProjectFieldsById, changedProjectId?: string) => void;
}

const ASSET_URL_TTL_MS = 60 * 60_000;
const UPLOAD_URL_TTL_MS = 10 * 60_000;
const PENDING_UPLOAD_PREFIX = "pending-";
const SEARCH_ENTRY_LIMIT = 200;
const PARTIAL_FILE_BYTES = 1024 * 1024;
const VCS_SETTLE_MS = 300;
const SNIPPET_CHARS = 240;
const IGNORED_FILE_LIMIT = 2_000;
const MAX_SEARCH_NAVIGATION_ENTRIES = 17;

const escapeRegex = (text: string) => text.replace(/[\\^$.*+?()[\]{}|]/g, "\\$&");

function resolvePath(base: string, path: string): string {
  const parts: Array<string> = [];
  for (const part of (path.startsWith("/") ? path : `${base}/${path}`).split("/")) {
    if (part === "" || part === ".") continue;
    if (part === "..") parts.pop();
    else parts.push(part);
  }
  return `/${parts.join("/")}`;
}

function pathInside(root: string, path: string): string | null {
  const top = root.replace(/\/+$/, "");
  if (path === top || path === `${top}/`) return "";
  return path.startsWith(`${top}/`) ? path.slice(top.length + 1) : null;
}

function touchesFolder(store: FalqStore, event: FalqEvent, folders: ReadonlyArray<string>): boolean {
  const path = event.event === "vcs_status_changed" ? event.data.cwd
    : event.event === "workspace_changed" ? event.data.path
    : event.event === "turn_settled" ? (store.thread(event.data.thread_id)?.cwd ?? "") : "";
  return path !== "" && folders.some((f) => pathInside(f, path) !== null || pathInside(path, f) !== null);
}

function snippetOf(text: string, query: string): string {
  const lower = text.toLowerCase();
  const normalized = query.trim().toLowerCase();
  let atIdx = lower.indexOf(normalized);
  let matchLen = normalized.length;
  if (atIdx < 0) {
    for (const token of normalized.split(/\s+/).filter(Boolean)) {
      const idx = lower.indexOf(token);
      if (idx >= 0) { atIdx = idx; matchLen = token.length; break; }
    }
  }
  const start = Math.max(0, atIdx - Math.floor((SNIPPET_CHARS - matchLen) / 2));
  return text.slice(start, start + SNIPPET_CHARS).replace(/\s+/g, " ").trim();
}

function generateDeterministicCommitMessage(filePaths: ReadonlyArray<string>): string {
  const names = filePaths.map((p) => p.split("/").pop() ?? p).filter(Boolean);
  if (names.length === 0) return "chore: update workspace";
  return names.length <= 2 ? `chore: update ${names.join(", ")}` : `chore: update ${names.slice(0, 2).join(", ")} (+${names.length - 2} more)`;
}

function searchableEntryOf(item: OrchestrationV2TurnItem): { readonly entryId: string; readonly runId: RunId | null; readonly text: string } | null {
  switch (item.type) {
    case "user_message": case "assistant_message": return { entryId: item.messageId, runId: item.runId, text: item.text };
    case "proposed_plan": return { entryId: item.id, runId: item.runId, text: item.markdown };
    case "reasoning": return { entryId: item.id, runId: item.runId, text: item.text };
    case "notification": return { entryId: item.id, runId: item.runId, text: item.summary };
    case "command_execution": return { entryId: item.id, runId: item.runId, text: [item.input, item.description ?? "", item.output ?? ""].filter(Boolean).join("\n") };
    case "dynamic_tool": {
      const s = (v: unknown) => typeof v === "string" ? v : v ? JSON.stringify(v) : "";
      return { entryId: item.id, runId: item.runId, text: [item.toolName ?? "", s(item.input), s(item.output)].filter(Boolean).join("\n") };
    }
    case "file_change": return { entryId: item.id, runId: item.runId, text: [item.fileName, item.diffStr ?? "", ...(item.changes?.map((c) => c.path) ?? [])].filter(Boolean).join("\n") };
    case "user_input_request": return { entryId: item.id, runId: item.runId, text: item.questions.flatMap((q) => [q.header, q.question]).join("\n") };
    default: return null;
  }
}

function countSubstringOccurrences(haystack: string, needleLower: string): number {
  if (!needleLower || !haystack) return 0;
  const lower = haystack.toLowerCase();
  let count = 0, pos = 0;
  while (pos <= lower.length - needleLower.length) {
    const found = lower.indexOf(needleLower, pos);
    if (found < 0) break;
    count += 1;
    pos = found + needleLower.length;
  }
  return count;
}

interface SearchMatchEntry { readonly entryId: string; readonly runId: RunId | null; readonly startIndex: number; readonly count: number; }

function buildSearchThreadResult(
  entries: ReadonlyArray<SearchMatchEntry>, totalMatches: number, input: OrchestrationV2SearchThreadInput, snapshotSequence: number,
): OrchestrationV2SearchThreadResult {
  if (totalMatches === 0) return { complete: true, snapshotSequence, totalMatches: 0, activeIndex: 0, match: null, navigation: [] };
  let baseIndex = 0;
  if (input.start !== undefined) {
    const found = entries.find((e) => e.entryId === input.start!.entryId);
    if (found !== undefined) baseIndex = found.startIndex + Math.min(input.start.occurrence, found.count - 1);
  } else if (input.index !== undefined) baseIndex = Math.min(Math.max(0, input.index), totalMatches - 1);
  const activeIndex = (((baseIndex + (input.offset ?? 0)) % totalMatches) + totalMatches) % totalMatches;
  const activePos = entries.findIndex((e) => activeIndex >= e.startIndex && activeIndex < e.startIndex + e.count);
  const active = entries[activePos >= 0 ? activePos : 0]!;
  const navStart = Math.max(0, Math.min(Math.max(0, entries.length - MAX_SEARCH_NAVIGATION_ENTRIES), Math.max(0, activePos) - Math.floor(MAX_SEARCH_NAVIGATION_ENTRIES / 2)));
  return {
    complete: true, snapshotSequence, totalMatches, activeIndex,
    match: { entryId: active.entryId, runId: active.runId, occurrence: activeIndex - active.startIndex },
    navigation: entries.slice(navStart, navStart + MAX_SEARCH_NAVIGATION_ENTRIES),
  };
}

function searchTurnItems(items: ReadonlyArray<OrchestrationV2TurnItem>, input: OrchestrationV2SearchThreadInput, snapshotSequence: number): OrchestrationV2SearchThreadResult {
  const needleLower = input.query.trim().toLowerCase();
  const entries: Array<SearchMatchEntry> = [];
  let totalMatches = 0;
  for (const item of items) {
    const entry = searchableEntryOf(item);
    if (entry === null) continue;
    const count = countSubstringOccurrences(entry.text, needleLower);
    if (count > 0) { entries.push({ entryId: entry.entryId, runId: entry.runId, startIndex: totalMatches, count }); totalMatches += count; }
  }
  return buildSearchThreadResult(entries, totalMatches, input, snapshotSequence);
}

const SEARCH_KIND_MAP: Readonly<Record<string, string>> = {
  user: "user_message", user_message: "user_message", assistant: "assistant_message", assistant_message: "assistant_message",
  thinking: "reasoning", reasoning: "reasoning", plan: "proposed_plan", proposed_plan: "proposed_plan",
  tool_call: "dynamic_tool", tool_result: "dynamic_tool", dynamic_tool: "dynamic_tool",
  command: "command_execution", command_execution: "command_execution", file_change: "file_change",
};

const defaultModelFields = (sel: ModelSelection | null | undefined) => {
  const { model, harness } = sel == null ? { model: "", harness: "" } : falqModelFields(sel);
  return { default_model: model, default_harness: harness };
};

function keptProjectFields(change: Extract<ProjectMutation, { type: "project.update" }>, nowMs: number): FalqProjectFields {
  const now = new Date(nowMs).toISOString();
  return {
    ...(change.projectIcon === undefined ? {} : { projectIcon: change.projectIcon }),
    ...(change.faviconPath === undefined ? {} : { faviconPath: change.faviconPath }),
    ...(change.defaultThreadEnvMode === undefined ? {} : { defaultThreadEnvMode: change.defaultThreadEnvMode }),
    ...(change.scripts === undefined ? {} : { scripts: change.scripts }),
    ...(change.pinned === undefined ? {} : { pinnedAt: change.pinned ? now : null }),
    ...(change.archived === undefined ? {} : { archivedAt: change.archived ? now : null }),
  };
}

const WORKED_FIELDS = ["autoPull", "trackedFolders", "trackFolders", "untrackFolders"] as const;
const isAsked = (v: boolean | ReadonlyArray<unknown> | undefined) => (typeof v === "object" ? v.length > 0 : v === true);
const wantsIgnored = (input: object) => "includeIgnored" in input && input.includeIgnored === true;

const mapWebhookBase = (r: Record<string, unknown>, taskId: string, fallbackId: string, nowMs: number, bodyLenFallback: number): ScheduledTaskWebhookDeliverySummary => {
  const createdAt = typeof r.receivedAt === "string" ? r.receivedAt
    : typeof r.created_at === "number" ? new Date(r.created_at).toISOString()
    : typeof r.created_at === "string" && r.created_at !== "" ? r.created_at : new Date(nowMs).toISOString();
  const status = str(r, "status") || str(r, "outcome") || "accepted";
  return {
    id: ScheduledTaskWebhookDeliveryId.make(str(r, "id").trim() || fallbackId),
    taskId: ScheduledTaskId.make(str(r, "webhook_id") || taskId),
    receivedAt: createdAt, method: str(r, "method") || "POST", contentType: str(r, "contentType") || "application/json",
    bodyBytes: typeof r.bodyBytes === "number" ? Math.max(0, Math.floor(r.bodyBytes)) : bodyLenFallback,
    outcome: status === "delivered" || status === "ok" || status === "success" ? "accepted" : status,
    signatureVerified: r.signatureVerified !== false, missingFields: strArr(r, "missingFields"),
    error: str(r, "error") || null,
  };
};

// ---- git ----

const currentBranch = Effect.fnUntraced(function* (branches: ReadonlyArray<{ readonly name: string; readonly current: boolean }>) {
  return branches.find((b) => b.current)?.name ?? (yield* falqRejection("No branch is checked out."));
});
const requireBranch = (client: FalqClient, cwd: string) => client.gitBranches(cwd).pipe(Effect.flatMap(({ branches }) => currentBranch(branches)));

const runGitAction = Effect.fnUntraced(function* (
  client: FalqClient, input: GitRunStackedActionInput,
  report: (e: GitActionProgressEvent) => void, onBranch: (b: string) => void, onPr?: (pr: { readonly number: number; readonly url: string }) => void,
) {
  const { actionId, cwd, action } = input;
  const base = { actionId, cwd, action };
  const createsPr = action === "create_pr" || action === "commit_push_pr";
  const commits = action === "commit" || action === "commit_push" || action === "commit_push_pr";
  const pushes = action === "push" || action === "commit_push" || action === "commit_push_pr" || action === "create_pr";
  const { branches } = yield* client.gitBranches(cwd);
  let branch = yield* currentBranch(branches);
  if (input.expectedBranch !== undefined && input.expectedBranch !== branch) {
    return yield* falqRejection(`'${branch}' is checked out, not '${input.expectedBranch}'.`);
  }
  const branchesOff = input.featureBranch === true;
  if (branchesOff && !commits) return yield* falqRejection("Only a commit can go to a new feature branch.");

  let resolvedCommitMessage = input.commitMessage?.trim() ?? "";
  let cachedStatus: FalqGitStatus | null = null;
  if (commits && resolvedCommitMessage === "") {
    if (input.filePaths !== undefined && input.filePaths.length > 0) resolvedCommitMessage = generateDeterministicCommitMessage(input.filePaths);
    else { cachedStatus = yield* client.gitStatus(cwd); resolvedCommitMessage = generateDeterministicCommitMessage(cachedStatus.files.map(({ path }) => path)); }
  }
  report({ ...base, kind: "action_started", phases: [...(branchesOff ? (["branch"] as const) : []), ...(commits ? (["commit"] as const) : []), ...(pushes ? (["push"] as const) : []), ...(createsPr ? (["pr"] as const) : [])] });

  let made: GitRunStackedActionResult["branch"] = { status: "skipped_not_requested" };
  if (branchesOff) {
    report({ ...base, kind: "phase_started", phase: "branch", label: "Preparing branch..." });
    cachedStatus ??= yield* client.gitStatus(cwd);
    if (cachedStatus.summary?.changed_files === 0) return yield* falqRejection("There are no changes to commit to a new branch.");
    branch = resolveAutoFeatureBranchName(branches.map(({ name }) => name), resolvedCommitMessage.split("\n")[0]);
    yield* client.gitCreateBranch(cwd, { branch, switch_to: true });
    made = { status: "created", name: branch };
    onBranch(branch);
  }
  let commit: GitRunStackedActionResult["commit"] = { status: "skipped_not_requested" };
  if (commits) {
    report({ ...base, kind: "phase_started", phase: "commit", label: "Committing...", ...(made.name === undefined ? {} : { createdBranch: made.name }) });
    const status = cachedStatus ?? (yield* client.gitStatus(cwd));
    if (status.summary?.changed_files === 0) commit = { status: "skipped_no_changes" };
    else {
      if (input.filePaths === undefined) yield* client.gitStage(cwd, "all");
      const { error: hash } = yield* client.gitCommit(cwd, resolvedCommitMessage, input.filePaths ?? []);
      const subject = resolvedCommitMessage.split("\n")[0]?.trim() ?? "";
      commit = { status: "created", ...(hash.trim() === "" ? {} : { commitSha: hash.trim() }), ...(subject === "" ? {} : { subject }) };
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
    const created = yield* client.gitPrCreate({ cwd, title: commit.subject || branch });
    pr = {
      status: "created",
      ...(created.url !== "" ? { url: created.url } : {}), ...(created.number > 0 ? { number: created.number } : {}),
      ...(created.base_ref !== "" ? { baseBranch: created.base_ref } : {}), ...(created.head_ref !== "" ? { headBranch: created.head_ref } : {}),
      ...(created.title !== "" ? { title: created.title } : {}),
    };
    if (created.number > 0 && created.url !== "") onPr?.({ number: created.number, url: created.url });
  }
  const done = [...(commit.status === "created" ? ["Committed"] : []), ...(push.status === "pushed" ? ["Pushed"] : []), ...(pr.status === "created" ? ["Created PR for"] : [])].join(" and ");
  return {
    action, branch: made, commit, push, pr,
    toast: {
      title: done === "" ? "Nothing to commit" : `${done} ${branch}`,
      ...(pr.title !== undefined ? { description: pr.title } : commit.subject !== undefined ? { description: commit.subject } : {}),
      cta: pr.status === "created" && pr.url !== undefined ? { kind: "open_pr", label: "Open PR", url: pr.url } : { kind: "none" },
    },
  } satisfies GitRunStackedActionResult;
});

// ---- the table ----

export function makeFalqMethods(context: FalqMethodContext): WsRpcProtocolClient {
  const { client, store, terminals, openThread } = context;

  const searchThreadImpl = Effect.fnUntraced(function* (input: OrchestrationV2SearchThreadInput) {
    let model = store.model(input.threadId);
    if (model === undefined || !model.loaded) {
      yield* openThread(input.threadId).pipe(Effect.mapError((cause) => new OrchestrationV2SearchThreadError({ cause })));
      model = store.model(input.threadId);
    }
    const trimmed = input.query.trim();
    if (trimmed === "") return buildSearchThreadResult([], 0, input, store.sequence);
    const serverReply = yield* client.searchThreadEvents(input.threadId, trimmed, 200).pipe(Effect.catch(() => Effect.succeed(null)));
    if (serverReply !== null) {
      const needleLower = trimmed.toLowerCase();
      type LoadedRec = { readonly entryId: string; readonly text: string; readonly runId: RunId | null };
      const byId = new Map<string, LoadedRec>(), byTurnKind = new Map<string, LoadedRec>(), byTurn = new Map<string, LoadedRec>();
      if (model?.loaded) {
        for (const item of model.projection().turnItems) {
          const entry = searchableEntryOf(item);
          if (entry === null) continue;
          byId.set(entry.entryId, entry);
          if (entry.runId !== null) {
            if (!byTurnKind.has(`${entry.runId}:${item.type}`)) byTurnKind.set(`${entry.runId}:${item.type}`, entry);
            if (!byTurn.has(entry.runId)) byTurn.set(entry.runId, entry);
          }
        }
      }
      const entries: Array<SearchMatchEntry> = [];
      let totalMatches = 0;
      for (const hit of serverReply.matches) {
        const directId = hit.item_id || hit.event_id;
        const normKind = SEARCH_KIND_MAP[hit.kind || hit.role || ""] ?? (hit.kind || hit.role || "");
        const loaded = (directId ? byId.get(directId) : undefined) ?? (hit.event_id ? byId.get(hit.event_id) : undefined)
          ?? (hit.turn_id && normKind ? byTurnKind.get(`${hit.turn_id}:${normKind}`) : undefined) ?? (hit.turn_id ? byTurn.get(hit.turn_id) : undefined);
        const entryId = loaded?.entryId ?? directId;
        if (entryId === "") continue;
        const serverCount = hit.occurrence_count && hit.occurrence_count > 0 ? hit.occurrence_count : hit.offsets?.length ? hit.offsets.length : null;
        const count = serverCount ?? Math.max(1, countSubstringOccurrences(loaded?.text ?? hit.snippet, needleLower));
        entries.push({ entryId, runId: loaded?.runId ?? (hit.turn_id !== undefined ? (hit.turn_id as RunId) : null), startIndex: totalMatches, count });
        totalMatches += count;
      }
      return buildSearchThreadResult(entries, totalMatches, input, store.sequence);
    }
    if (model?.loaded) return searchTurnItems(model.projection().turnItems, input, store.sequence);
    const detail = yield* client.thread(input.threadId).pipe(Effect.mapError((cause) => new OrchestrationV2SearchThreadError({ cause })));
    const needleLower = trimmed.toLowerCase();
    const entries: Array<SearchMatchEntry> = [];
    let totalMatches = 0;
    for (const ev of detail.events) {
      const count = countSubstringOccurrences(ev.text, needleLower);
      if (count > 0) { entries.push({ entryId: ev.id, runId: null, startIndex: totalMatches, count }); totalMatches += count; }
    }
    return buildSearchThreadResult(entries, totalMatches, input, store.sequence);
  });

  const checkouts = new Map<string, { readonly project: FalqProject; readonly cwd: string }>();
  const locate = Effect.fnUntraced(function* (cwd: string) {
    const found = findFalqProject(store.projects(), cwd);
    if (found !== null && found.path !== null) return { project: found.project, root: found.project.cwd, base: found.path, folder: {} };
    let checkout = checkouts.get(cwd);
    if (checkout !== undefined) {
      const cur = store.project(checkout.project.id);
      if (cur === undefined || cur.cwd !== checkout.project.cwd) { checkouts.delete(cwd); checkout = undefined; }
    }
    if (checkout === undefined) {
      const trees = yield* client.gitWorktrees(cwd).pipe(Effect.map(({ worktrees }) => worktrees.map(({ path }) => path)), Effect.orElseSucceed((): ReadonlyArray<string> => []));
      const holder = trees.filter((p) => pathInside(p, cwd) !== null).toSorted((a, b) => b.length - a.length)[0];
      const project = found?.project ?? store.projects().find((c) => trees.includes(c.cwd));
      checkout = { project: project ?? falqFolderProject(cwd, store.now()), cwd: holder ?? cwd };
      if (project !== undefined && holder !== undefined) checkouts.set(cwd, checkout);
    }
    return { project: checkout.project, root: checkout.cwd, base: pathInside(checkout.cwd, cwd) ?? "", folder: { cwd: checkout.cwd } };
  });

  const locatePath = Effect.fnUntraced(function* (cwd: string, path: string) {
    const place = yield* locate(cwd);
    const relative = pathInside(place.root, resolvePath(`${place.root}/${place.base}`, path));
    if (relative === null) return yield* falqRejection(`'${path}' is outside the project's folder.`);
    return { ...place, relative };
  });

  const fromBase = (base: string, path: string) => (base !== "" && path.startsWith(`${base}/`) ? path.slice(base.length + 1) : path);
  const isInBase = (base: string, path: string) => base === "" || path.startsWith(`${base}/`);

  const ignoredCache = new Map<string, { readonly paths: ReadonlyArray<string>; readonly truncated: boolean; readonly atMs: number }>();
  store.listenEvents((e) => { if (e.event === "workspace_changed" || e.event === "vcs_status_changed") ignoredCache.clear(); });
  const ignoredPaths = (input: object, projectId: string, folder: { readonly cwd?: string }) =>
    wantsIgnored(input) ? Effect.suspend(() => {
      const key = `${projectId}\0${folder.cwd ?? ""}`;
      const cached = ignoredCache.get(key);
      if (cached !== undefined && store.now() - cached.atMs < 10_000) return Effect.succeed({ paths: cached.paths, truncated: cached.truncated });
      return client.ignoredFiles(projectId, folder).pipe(
        Effect.tap((r) => Effect.sync(() => ignoredCache.set(key, { paths: r.paths, truncated: r.truncated, atMs: store.now() }))),
        Effect.catchIf((e) => e._tag === "FalqUnsupportedError", () => Effect.succeed({ paths: [], truncated: false })),
      );
    }) : Effect.succeed({ paths: [], truncated: false });

  const readText = Effect.fnUntraced(function* (cwd: string, path: string) {
    const { project, folder, relative } = yield* locatePath(cwd, path);
    const file = yield* client.readFile(project.id, { path: relative, ...folder, syntax: true });
    if (file.is_binary) return yield* falqRejection("This file is not text.");
    if (file.ok) {
      cacheFalqInlineSyntax(project.id, relative, file.content, file.syntax);
      return { contents: file.content, byteLength: file.size_bytes, truncated: file.truncated };
    }
    if (file.size_bytes === 0) return yield* falqRejection(file.error || "Falq could not read this file.");
    return { contents: yield* client.textStart(falqWorkspaceRawPath(project.id, { path: relative, ...folder }), PARTIAL_FILE_BYTES), byteLength: file.size_bytes, truncated: true };
  });

  const projection = Effect.fnUntraced(function* (threadId: string) {
    const found = yield* openThread(threadId);
    const model = store.model(threadId);
    if (!found || model === undefined) return yield* new OrchestrationV2GetThreadProjectionError({ threadId: ThreadId.make(threadId), message: `Falq has no thread '${threadId}'.` });
    return model.projection();
  });

  const turnPatch = Effect.fnUntraced(function* (threadId: string, fromTurnCount: number, toTurnCount: number) {
    yield* openThread(threadId);
    const turns = store.model(threadId)?.turns ?? [];
    const last = turns.findLast((t) => t.completedAtMs !== null)?.ordinal ?? 0;
    const turn = turns.find((c) => c.ordinal === toTurnCount);
    if (turn !== undefined && fromTurnCount === toTurnCount - 1) return (yield* client.turnDiff(turn.id)).patch;
    if (fromTurnCount === 0 && toTurnCount >= last) return (yield* client.threadDiff(threadId)).patch;
    return yield* falqRejection("Falq compares one turn or the whole thread, not a range of turns.");
  });

  const refreshModels = client.refreshModels.pipe(Effect.tap(({ models }) => Effect.sync(() => store.setModels(models))));

  const assetPath = Effect.fnUntraced(function* (resource: AssetResource) {
    switch (resource._tag) {
      case "attachment": return falqBlobPath(resource.attachmentId);
      case "workspace-file": case "media-file": case "draft-workspace-file": {
        const cwd = resource._tag === "draft-workspace-file" ? resource.cwd : store.thread(resource.threadId)?.cwd;
        if (cwd === undefined) return yield* new AssetWorkspaceContextNotFoundError({ resource });
        const { project, folder, relative } = yield* locatePath(cwd, resource.path);
        const path = falqWorkspaceRawPath(project.id, { path: relative, ...folder });
        return (yield* client.reachable(path)) ? path : yield* new AssetWorkspaceAssetNotFoundError({ resource });
      }
      case "project-favicon": return yield* new AssetProjectFaviconNotFoundError({ resource });
      default: return yield* new FalqUnsupportedError({ method: `the '${resource._tag}' asset` });
    }
  });

  const terminalSize = (input: { readonly threadId: string; readonly cwd?: string | undefined; readonly rows?: number | undefined; readonly cols?: number | undefined }) => {
    const thread = store.thread(input.threadId);
    const machineId = thread?.machine_id && thread.machine_id !== "local" ? thread.machine_id : undefined;
    return {
      cwd: input.cwd ?? thread?.cwd ?? "",
      ...(input.rows === undefined ? {} : { rows: input.rows }),
      ...(input.cols === undefined ? {} : { cols: input.cols }),
      ...(machineId === undefined ? {} : { machineId }),
    };
  };
  const notRunning = (input: { readonly threadId: string; readonly terminalId: string }) => new TerminalNotRunningError(input);
  const refreshTerminals = client.terminals.pipe(Effect.map((r) => terminals.listed(r.terminals)), Effect.ignore);

  const threadStream = (threadId: string, textDeltas: boolean, resume?: { readonly afterSequence?: number; readonly eventLogId?: string }) =>
    Stream.unwrap(Effect.suspend(() => {
      const model = store.model(threadId);
      const canResume = model?.loaded === true && resume?.eventLogId !== undefined && resume.eventLogId === store.epoch && store.epoch !== "" && resume.afterSequence !== undefined && resume.afterSequence >= store.sequence;
      if (canResume) {
        return openThread(threadId).pipe(Effect.map(() => listening<OrchestrationV2ThreadStreamItem>((emit) => {
          let emittedSync = false;
          const stop = (store.model(threadId) ?? model).listen({ emit: (item) => { if (item.kind !== "snapshot" || emittedSync) emit(item); }, textDeltas });
          emittedSync = true;
          emit({ kind: "synchronized", eventLogId: store.epoch });
          return stop;
        })));
      }
      return projection(threadId).pipe(Effect.map(() => listening<OrchestrationV2ThreadStreamItem>((emit) => {
        const stop = store.model(threadId)?.listen({ emit, textDeltas });
        emit({ kind: "synchronized", eventLogId: store.epoch });
        return stop ?? (() => {});
      })));
    }));

  const readVcsStatus = (cwd: string) =>
    readFalqVcsStatus(client, cwd).pipe(Effect.tap(({ local, remote }) => Effect.sync(() => {
      store.setBranch(cwd, local.refName);
      if (local.workingTree.rootPath !== undefined) store.setBranch(local.workingTree.rootPath, local.refName);
      if (remote?.pr !== undefined) store.setBranchPrFromWire(cwd, remote.pr);
    })));

  const branchWatchers = new Set<{ readonly cwd: string; readonly notify: () => void }>();
  const browseCache = new Map<string, { readonly reply: FalqBrowse; readonly atMs: number }>();
  const browseInFlight = new Map<string, Deferred.Deferred<FalqBrowse, Error>>();
  let cachedHomeDir: string | null = null;

  const browseCached = (parent?: string): Effect.Effect<FalqBrowse, Error> => Effect.suspend(() => {
    const key = parent ?? "";
    const cached = browseCache.get(key);
    if (cached !== undefined && store.now() - cached.atMs < 5_000) return Effect.succeed(cached.reply);
    const existing = browseInFlight.get(key);
    if (existing !== undefined) return Deferred.await(existing);
    const deferred = Deferred.makeUnsafe<FalqBrowse, Error>();
    browseInFlight.set(key, deferred);
    return client.browse(parent).pipe(
      Effect.tap((reply) => Effect.sync(() => {
        browseCache.set(key, { reply, atMs: store.now() });
        if (parent === undefined && reply.path !== "") cachedHomeDir = reply.path;
        browseInFlight.delete(key); Deferred.doneUnsafe(deferred, Effect.succeed(reply));
      })),
      Effect.tapError((error) => Effect.sync(() => { browseInFlight.delete(key); Deferred.doneUnsafe(deferred, Effect.fail(error)); })),
    );
  });

  const homeDir = (): Effect.Effect<string, Error> => cachedHomeDir !== null ? Effect.succeed(cachedHomeDir) : browseCached().pipe(Effect.map(({ path }) => path));

  const metadataAt = Effect.fnUntraced(function* (path: string, home: string) {
    const target = resolvePath("/", path.replace(/^~(?=\/|$)/, home));
    const parent = target.slice(0, target.lastIndexOf("/")) || "/";
    const found = findFalqProject(store.projects(), target);
    if (found !== null) {
      const place = yield* locatePath(found.path === "" ? target : parent, target);
      const entry = yield* client.pathMetadata(place.project.id, { path: place.relative, ...place.folder });
      if (!entry.exists) return null;
      return entry.is_dir ? { kind: "directory" as const } : entry.is_file ? { kind: "file" as const, byteLength: entry.size_bytes } : { kind: "other" as const };
    }
    if (target === "/") return { kind: "directory" as const };
    const entry = (yield* browseCached(parent)).entries.find((c) => c.path === target);
    return entry === undefined ? null : { kind: entry.kind === "dir" ? ("directory" as const) : ("file" as const) };
  });

  const mapLocalServer = (s: FalqLocalServer): DiscoveredLocalServer | null => {
    if (s.port <= 0 || s.port >= 65536) return null;
    const host = s.host.trim() || "127.0.0.1";
    const tk = s.terminal_id !== "" ? falqTerminalKey(s.terminal_id) : null;
    return {
      host, port: s.port, url: s.url.trim() || `http://${host}:${s.port}`,
      processName: s.process_name.trim() || null, pid: s.pid > 0 ? s.pid : null,
      terminal: tk !== null ? { threadId: ThreadId.make(tk.threadId), terminalId: tk.terminalId }
        : s.terminal_id !== "" && s.thread_id !== "" ? { threadId: ThreadId.make(s.thread_id), terminalId: s.terminal_id } : null,
      agent: s.source === "agent" && s.thread_id !== "" ? { threadId: ThreadId.make(s.thread_id) } : null,
    };
  };

  const toLocalServerList = (snap: FalqLocalServerSnapshot): DiscoveredLocalServerList => ({
    servers: snap.servers.flatMap((s) => { const m = mapLocalServer(s); return m === null ? [] : [m]; }),
    scannedAt: new Date(snap.scannedAtMs || store.now()).toISOString(),
  });

  const handlers: Handlers = {
    ...serviceHandlers(context), ...routineHandlers(context), ...agentHandlers(context), ...cloneHandlers(context),
    ...worktreeSetupHandlers(context), ...pullRequestHandlers(context), ...diagnosticsHandlers(context),
    ...githubIssueHandlers(context), ...workflowHandlers(context), ...providerAuthHandlers(context),
    ...previewAndDeviceHandlers(context), ...serverAndPeerHandlers(context),

    // ---- server ----
    [WS_METHODS.serverGetConfig]: () => Effect.sync(() => store.config()),
    [WS_METHODS.subscribeServerConfig]: () => listening((emit) => store.listenConfig(emit)),
    [WS_METHODS.serverRefreshProviders]: Effect.fnUntraced(function* (input) {
      if (input.refreshModels === true || input.fresh === true) yield* Effect.asVoid(refreshModels);
      const usage = yield* (input.usageLimitsCommand === true || input.fresh === true ? client.refreshProviderUsageLimits() : client.providerUsageLimits())
        .pipe(Effect.catch(() => Effect.succeed(null)));
      if (usage !== null) store.setProviderUsageLimits(usage as Record<string, unknown>);
      const cwd = input.cwd?.trim() ?? "";
      const catalog = yield* client.harnessCatalog({ ...(cwd !== "" ? { cwd } : {}), ...(input.fresh === true ? { fresh: true } : {}) }).pipe(Effect.catch(() => Effect.succeed(null)));
      if (catalog !== null) {
        if (cwd !== "" || catalog.cwd !== "") store.setWorkspaceCatalog(cwd || catalog.cwd, catalog);
        else if (catalog.harness_commands !== undefined) store.mergeHarnessCommands(catalog.harness_commands);
      } else {
        const statuses = yield* client.harnessStatuses.pipe(Effect.catch(() => Effect.succeed(null)));
        if (statuses !== null) {
          const byHarness: Record<string, NonNullable<(typeof statuses.harnesses)[number]["commands"]>> = {};
          for (const s of statuses.harnesses) if (s.commands && s.commands.length > 0) byHarness[s.harness_id] = s.commands;
          store.mergeHarnessCommands(byHarness);
          if (cwd !== "") store.setWorkspaceCatalog(cwd, { cwd, harnesses: [], harness_commands: byHarness });
        }
      }
      return { providers: store.config().providers };
    }),

    // ---- threads ----
    [ORCHESTRATION_V2_WS_METHODS.subscribeShell]: (input) =>
      listening((emit) => store.listenShell(emit, {
        ...(input.afterSequence === undefined ? {} : { afterSequence: input.afterSequence }),
        ...(input.eventLogId === undefined ? {} : { eventLogId: input.eventLogId }),
      })),
    [ORCHESTRATION_V2_WS_METHODS.subscribeThread]: (input) =>
      threadStream(input.threadId, input.acceptTextDeltas === true, {
        ...(input.afterSequence === undefined ? {} : { afterSequence: input.afterSequence }),
        ...(input.eventLogId === undefined ? {} : { eventLogId: input.eventLogId }),
      }),
    [ORCHESTRATION_V2_WS_METHODS.getThreadProjection]: (input) => projection(input.threadId),
    [ORCHESTRATION_V2_WS_METHODS.dispatchCommand]: (command) =>
      dispatchFalqCommand(context, command).pipe(
        Effect.tap(() => Effect.sync(() => { if (command.type === "thread.metadata.update" && command.worktreePath !== undefined) checkouts.clear(); })),
        Effect.map(() => ({ sequence: store.nextSequence() })),
        Effect.mapError((error) => new OrchestrationV2DispatchCommandError({ commandId: command.commandId, commandType: command.type, message: error.message, cause: error })),
      ),
    [ORCHESTRATION_V2_WS_METHODS.launchThread]: (input) =>
      launchFalqThread(context, input).pipe(
        Effect.tap(() => Effect.sync(() => { if (input.workspaceStrategy.type === "worktree") checkouts.clear(); })),
        Effect.flatMap(({ threadId, resumed }) => projection(threadId).pipe(Effect.map((p) => ({ threadId: ThreadId.make(threadId), projection: p, resumed, sequence: store.nextSequence() })))),
        Effect.mapError((error) => new OrchestrationV2ThreadLaunchError({ commandId: input.commandId, projectId: input.projectId, message: messageOf(error), cause: error })),
      ),
    [ORCHESTRATION_V2_WS_METHODS.getArchivedShellSnapshot]: () => Effect.sync(() => {
      const archived = store.threads().filter((r) => r.archived);
      return { schemaVersion: 1, snapshotSequence: store.sequence, projects: store.projectShells(archived), threads: archived.map((r) => store.threadShell(r)) };
    }),
    [ORCHESTRATION_V2_WS_METHODS.getThreadFamily]: Effect.fnUntraced(function* ({ threadId }) {
      const { threads } = yield* client.threadFamily(threadId);
      store.setLineage(threads.map(({ lineage }) => lineage));
      return { snapshotSequence: store.sequence, threads: threads.filter(({ thread }) => !thread.archived).map(({ thread }) => store.threadShell(store.thread(thread.id) ?? thread)) };
    }),
    [ORCHESTRATION_V2_WS_METHODS.forceStopThread]: Effect.fnUntraced(function* (input) {
      const running = store.activity(input.threadId)?.turnId;
      if (input.runId !== undefined && running !== undefined && running !== input.runId) {
        return yield* new OrchestrationV2ForceStopThreadError({ threadId: input.threadId, reason: "superseded" });
      }
      const outcome = yield* client.forceStop(input.threadId).pipe(
        Effect.as("killed" as const),
        Effect.catchIf((e) => e._tag === "FalqRequestError" && e.code === "rejected", () => Effect.succeed("released" as const)),
      );
      return { outcome, sharedWithThreadIds: [] };
    }),
    [ORCHESTRATION_V2_WS_METHODS.stopWorkflow]: Effect.fnUntraced(function* (input) {
      if (yield* client.workflowCancel(input.subagentId, { reason: "Stopped from thread" }).pipe(Effect.as(true), Effect.catch(() => Effect.succeed(false)))) return;
      yield* client.forceStop(store.thread(input.subagentId) !== undefined ? input.subagentId : input.threadId).pipe(
        Effect.asVoid, Effect.catchIf((e) => e._tag === "FalqRequestError" && e.code === "rejected", () => Effect.void),
      );
    }),
    [ORCHESTRATION_V2_WS_METHODS.getWorkflowScript]: Effect.fnUntraced(function* (input) {
      const defs = yield* client.workflowDefinitions().pipe(Effect.catch(() => Effect.succeed<Record<string, unknown>>({})));
      const targetPath = input.scriptPath.trim();
      const targetBase = targetPath.split(/[\\/]/).at(-1) ?? targetPath;
      for (const entry of arr(defs, "files")) {
        const rec = asObj(entry);
        const name = str(rec, "name").trim();
        if (name !== "" && (name === targetPath || name === targetBase || targetPath.endsWith(`/${name}`))) {
          return { scriptPath: input.scriptPath, contents: strOr(rec, "source", "content"), truncated: false } satisfies OrchestrationV2GetWorkflowScriptResult;
        }
      }
      const threadRow = store.thread(input.threadId);
      if (threadRow !== undefined) {
        const read = yield* client.readFile(projectIdOf(store.projectOf(threadRow)), { path: targetPath, ...(threadRow.cwd ? { cwd: threadRow.cwd } : {}) }).pipe(Effect.catch(() => Effect.succeed(null)));
        if (read !== null && read.ok) return { scriptPath: input.scriptPath, contents: read.content, truncated: read.truncated } satisfies OrchestrationV2GetWorkflowScriptResult;
      }
      return { scriptPath: input.scriptPath, contents: "", truncated: false } satisfies OrchestrationV2GetWorkflowScriptResult;
    }),
    [ORCHESTRATION_V2_WS_METHODS.getNativeChildWork]: Effect.fnUntraced(function* ({ threadId }) {
      const family = yield* client.threadFamily(threadId).pipe(Effect.catch(() => Effect.succeed({ threads: [] })));
      if (family.threads.length > 0) store.setLineage(family.threads.map(({ lineage }) => lineage));
      const seen = new Set<string>();
      const children: Array<OrchestrationV2NativeChildWork> = [];
      const addChild = (id: string, title: string, brief: string, roleHint?: string) => {
        if (!id || id === threadId || seen.has(id)) return;
        seen.add(id);
        const model = store.model(id);
        children.push({
          conversationId: id, role: roleHint?.trim() || title.trim() || "subagent", prompt: brief.trim() || title.trim(),
          steps: model?.loaded ? model.turns.map((t, index) => ({ index, type: "turn", status: t.status, text: t.prompt?.text.trim() || null, toolCalls: [] })) : null,
          truncated: false,
        });
      };
      for (const e of family.threads) if (e.lineage.parent_thread_id === threadId) addChild(e.thread.id, e.thread.title, e.thread.brief, e.lineage.is_side_chat ? "side-chat" : "subagent");
      for (const r of store.threads()) {
        const shell = store.threadShell(r);
        if (shell.lineage?.parentThreadId === threadId) addChild(r.id, r.title, r.brief, shell.lineage.sideChat ? "side-chat" : "subagent");
      }
      return { children } satisfies OrchestrationV2GetNativeChildWorkResult;
    }),
    [ORCHESTRATION_V2_WS_METHODS.subscribeCommandOutput]: (input) => listening<OrchestrationV2CommandOutputFrame>((emit) => {
      const readFrame = () => {
        const item = store.model(input.threadId)?.projection().turnItems.find((i) => i.id === input.itemId);
        if (!item) return { text: "", running: false };
        const rec = item as unknown as Record<string, unknown>;
        const text = typeof rec.output === "string" ? rec.output : typeof rec.text === "string" ? rec.text : typeof rec.detail === "string" ? rec.detail : "";
        return { text, running: rec.status === "inProgress" || rec.status === "running" || store.activity(input.threadId) !== undefined };
      };
      let prev = readFrame();
      emit({ kind: "replace", text: prev.text, truncated: false, running: prev.running });
      return store.listenEvents(() => {
        const next = readFrame();
        if (next.text === prev.text && next.running === prev.running) return;
        const append = next.text.startsWith(prev.text) && next.text.length > prev.text.length;
        emit({ kind: append ? "append" : "replace", text: append ? next.text.slice(prev.text.length) : next.text, truncated: false, running: next.running });
        prev = next;
      });
    }),
    [ORCHESTRATION_V2_WS_METHODS.subscribePromptSuggestion]: () => listening<OrchestrationV2PromptSuggestion>((emit) => { emit(null); return () => {}; }),
    [WS_METHODS.threadsMoveWorkspace]: Effect.fnUntraced(function* ({ threadId, target }) {
      let cwd: string | undefined;
      if (target.type === "scratch") {
        const { project } = yield* client.ensureScratch;
        if (project != null) store.setProject(project);
        cwd = project?.cwd;
      } else cwd = target.type === "project" ? store.project(target.projectId)?.cwd : target.path;
      if (cwd === undefined) return yield* falqRejection("Falq has no such project.");
      yield* moveFalqThread(context, threadId, cwd);
      checkouts.clear();
      const row = store.thread(threadId);
      if (row === undefined) return yield* falqRejection(`Falq has no thread '${threadId}'.`);
      return { projectId: projectIdOf(store.projectOf(row)), cwd };
    }),
    [ORCHESTRATION_V2_WS_METHODS.getThreadTitles]: ({ threadIds }) => Effect.sync(() =>
      Object.fromEntries(threadIds.flatMap((id) => { const r = store.thread(id); return r === undefined ? [] : [[id, store.threadShell(r).title]]; })),
    ),
    [ORCHESTRATION_V2_WS_METHODS.getThreadLinkMetadata]: Effect.fnUntraced(function* ({ threadIds }) {
      const rows = yield* Effect.forEach(new Set(threadIds), (id) => {
        const known = store.thread(id);
        return known !== undefined ? Effect.succeed(known) : client.thread(id).pipe(Effect.map(({ thread }) => thread ?? null), Effect.catchIf((e) => e.status === 404, () => Effect.succeed(null)));
      }, { concurrency: 6 });
      return Object.fromEntries(rows.flatMap((r) => r === null ? [] : [[r.id, { title: store.threadShell(r).title, projectId: projectIdOf(store.projectOf(r)) }]]));
    }),
    [ORCHESTRATION_V2_WS_METHODS.getWorktreeThreadIds]: ({ worktreePath }) => Effect.sync(() => ({
      threadIds: store.threads().filter(({ cwd }) => cwd === worktreePath || cwd.startsWith(`${worktreePath}/`)).map(({ id }) => ThreadId.make(id)),
    })),
    [ORCHESTRATION_V2_WS_METHODS.searchThread]: (input) => searchThreadImpl(input),
    [ORCHESTRATION_V2_WS_METHODS.searchThreadStream]: (input) => Stream.fromEffect(searchThreadImpl(input)),
    [ORCHESTRATION_V2_WS_METHODS.getOlderSettledThreads]: (input) => Effect.sync(() => {
      const wanted = input.projectIds === undefined ? null : new Set<string>(input.projectIds);
      const beforeMs = DateTime.toEpochMillis(DateTime.makeUnsafe(input.before.settledAt));
      const settled = store.threads().filter((r) => r.settled && !r.archived)
        .map((r) => { const shell = store.threadShell(r); return { shell, settledMs: DateTime.toEpochMillis(shell.settledAt ?? shell.updatedAt) }; })
        .filter(({ shell, settledMs }) => (wanted === null || wanted.has(shell.projectId)) && (settledMs < beforeMs || (input.before.threadId !== undefined && settledMs === beforeMs && shell.id > input.before.threadId)))
        .toSorted((a, b) => a.settledMs !== b.settledMs ? b.settledMs - a.settledMs : a.shell.id < b.shell.id ? -1 : a.shell.id > b.shell.id ? 1 : 0);
      if (input.limit === 0) {
        const byProject = new Map<string, number>();
        for (const { shell } of settled) byProject.set(shell.projectId, (byProject.get(shell.projectId) ?? 0) + 1);
        return { snapshotSequence: store.sequence, threads: [], counts: [...byProject.entries()].map(([pid, count]) => ({ projectId: ProjectId.make(pid), count })) };
      }
      return { snapshotSequence: store.sequence, threads: settled.slice(0, input.limit).map(({ shell }) => shell), counts: [] };
    }),
    [ORCHESTRATION_V2_WS_METHODS.searchThreads]: Effect.fnUntraced(function* (input) {
      const reply = yield* client.searchThreads(input.query, input.limit ?? 20);
      const wanted = input.projectIds === undefined ? null : new Set<string>(input.projectIds);
      const query = input.query.trim();
      const tokens = query.toLowerCase().split(/\s+/).filter(Boolean);
      const matchesTokens = (text: string) => { const l = text.toLowerCase(); return tokens.length > 0 && tokens.every((t) => l.includes(t)); };
      const inTitle = (r: FalqThread) => r.title.toLowerCase().includes(query.toLowerCase()) || matchesTokens(r.title);
      const found = reply.threads.filter((r) => wanted === null || wanted.has(projectIdOf(store.projectOf(r))));
      if (input.titlesOnly === true) return { matches: [], snapshotSequence: store.sequence, threads: found.filter(inTitle).map((r) => store.threadShell(r)) };
      if (reply.matches !== undefined && reply.matches.length > 0) {
        return {
          matches: reply.matches.filter(({ thread }) => wanted === null || wanted.has(projectIdOf(store.projectOf(thread)))).map((m) => ({
            threadId: ThreadId.make(m.thread.id), projectId: projectIdOf(store.projectOf(m.thread)),
            source: m.source === "assistant" ? ("assistant" as const) : ("user" as const),
            snippet: m.snippet !== "" ? m.snippet : snippetOf(inTitle(m.thread) || m.thread.brief === "" ? m.thread.title : m.thread.brief, query),
            messageCreatedAt: m.message_created_at && m.message_created_at > 0 ? DateTime.formatIso(DateTime.makeUnsafe(m.message_created_at)) : null,
          })),
        };
      }
      return {
        matches: yield* Effect.forEach(found, Effect.fnUntraced(function* (row) {
          const { events } = yield* client.thread(row.id).pipe(Effect.orElseSucceed(() => ({ events: [] })));
          const said = events.findLast(({ text }) => matchesTokens(text)) ?? events.findLast(({ text }) => { const l = text.toLowerCase(); return tokens.some((t) => l.includes(t)); });
          return {
            threadId: ThreadId.make(row.id), projectId: projectIdOf(store.projectOf(row)),
            source: said === undefined || said.author === "user" ? ("user" as const) : ("assistant" as const),
            snippet: snippetOf(said?.text ?? (inTitle(row) || row.brief === "" ? row.title : row.brief), query),
            messageCreatedAt: said === undefined ? null : DateTime.formatIso(DateTime.makeUnsafe(said.created_at)),
          };
        }), { concurrency: 6 }),
      };
    }),
    [ORCHESTRATION_V2_WS_METHODS.getTurnItem]: Effect.fnUntraced(function* (input) {
      return { item: (yield* projection(input.threadId)).turnItems.find((c) => c.id === input.itemId) ?? null };
    }),
    [ORCHESTRATION_V2_WS_METHODS.getTurnDiff]: (input) => turnPatch(input.threadId, input.fromTurnCount, input.toTurnCount).pipe(Effect.map((diff) => ({ ...input, diff }))),
    [ORCHESTRATION_V2_WS_METHODS.getFullThreadDiff]: (input) => turnPatch(input.threadId, 0, input.toTurnCount).pipe(Effect.map((diff) => ({ threadId: input.threadId, fromTurnCount: 0, toTurnCount: input.toTurnCount, diff }))),

    // ---- projects and files ----
    [WS_METHODS.projectsMutate]: Effect.fnUntraced(function* (mutation) {
      const fail = (error: Error) => new ProjectMutationError({ commandId: CommandId.make(mutation.commandId), message: error.message, cause: error });
      const id: string = mutation.projectId;
      const before = store.project(id);
      if (mutation.type === "project.create") {
        const nowMs = store.now();
        const project: FalqProject = { id, name: mutation.title, cwd: mutation.workspaceRoot, machine_id: "local", setup_script: "", created_at: nowMs, updated_at: nowMs, ...defaultModelFields(mutation.defaultModelSelection) };
        yield* client.createProject(project).pipe(Effect.mapError(fail));
        store.setProject(project);
        if (mutation.scripts !== undefined) { store.changeProjectFields(id, { scripts: mutation.scripts }); context.saveProjectFields(store.projectFields, id); }
        checkouts.clear();
      } else if (isFolderProjectId(id)) {
        return yield* fail(falqRejection("This folder is not a Falq project. Add it as one to change it."));
      } else if (mutation.type === "project.delete") {
        yield* client.deleteProject(id).pipe(Effect.mapError(fail));
        store.removeProject(id);
        checkouts.clear();
      } else {
        const { title, workspaceRoot, defaultModelSelection } = mutation;
        const kept = keptProjectFields(mutation, store.now());
        const keeps = Object.keys(kept).length > 0;
        if (title !== undefined || workspaceRoot !== undefined || defaultModelSelection !== undefined) {
          const { project } = yield* client.updateProject(id, {
            ...(title === undefined ? {} : { name: title }),
            ...(workspaceRoot === undefined ? {} : { root_path: workspaceRoot }),
            ...(defaultModelSelection === undefined ? {} : defaultModelFields(defaultModelSelection)),
          }).pipe(Effect.mapError(fail));
          if (project != null) store.setProject(project);
          checkouts.clear();
        } else if (!keeps && WORKED_FIELDS.some((name) => isAsked(mutation[name]))) {
          return yield* fail(new FalqUnsupportedError({ method: "this project setting" }));
        }
        if (keeps) { store.changeProjectFields(id, kept); context.saveProjectFields(store.projectFields, id); }
      }
      const current = store.project(id) ?? before;
      return current === undefined ? yield* fail(falqRejection(`Falq has no project '${id}'.`))
        : { ...store.projectShell(current), deletedAt: mutation.type === "project.delete" ? new Date(store.now()).toISOString() : null };
    }),
    [WS_METHODS.projectsListEntries]: Effect.fnUntraced(function* (input) {
      const { project, folder, base, relative } = yield* locatePath(input.cwd, input.directoryPath ?? "");
      const [reply, ignored] = yield* Effect.all([
        client.workspaceEntries(project.id, { path: relative, ...folder, ...(input.directoryPath === undefined ? { depth: 0 } : {}) }),
        ignoredPaths(input, project.id, folder),
      ], { concurrency: "unbounded" });
      const effectiveIgnored = reply.entries.some((e) => e.ignored !== undefined) ? { paths: [] as ReadonlyArray<string>, truncated: false } : ignored;
      const listed = new Map<string, { readonly kind: "directory" | "file"; readonly ignored?: boolean }>(
        reply.entries.map(({ path, kind, ignored: ig }) => [path, { kind: kind === "dir" ? "directory" : "file", ...(ig !== undefined ? { ignored: ig } : {}) }]),
      );
      for (const path of effectiveIgnored.paths) {
        const inside = relative === "" ? path : pathInside(relative, path);
        if (!inside) continue;
        const slash = input.directoryPath === undefined ? -1 : inside.indexOf("/");
        const shown = slash === -1 ? path : path.slice(0, path.length - inside.length + slash);
        if (!listed.has(shown)) listed.set(shown, { kind: slash === -1 ? "file" : "directory", ignored: true });
      }
      return {
        entries: [...listed].map(([path, e]) => ({ path: fromBase(base, path), kind: e.kind, ...(e.ignored !== undefined ? { ignored: e.ignored } : {}) })),
        truncated: reply.truncated || effectiveIgnored.truncated,
      };
    }),
    [WS_METHODS.projectsSearchEntries]: Effect.fnUntraced(function* (input) {
      const { project, folder, base } = yield* locate(input.cwd);
      const within = base === "" ? folder : { path: base, ...folder };
      const qLower = input.query.toLowerCase();
      const [found, ignored] = yield* Effect.all([
        input.query === "" || input.kind === "directory"
          ? client.workspaceEntries(project.id, { ...within, depth: 0 }).pipe(Effect.map(({ entries, truncated }) => ({
              truncated, hasInlineIgnored: entries.some((e) => e.ignored !== undefined),
              entries: entries.flatMap(({ path, kind, ignored: ig }) => path.toLowerCase().includes(qLower)
                ? [{ path, kind: kind === "dir" ? ("directory" as const) : ("file" as const), ...(ig !== undefined ? { ignored: ig } : {}) }] : []),
            })))
          : client.workspaceSearch(project.id, { q: input.query, limit: SEARCH_ENTRY_LIMIT, ...folder }).pipe(Effect.map(({ results, truncated }) => ({
              truncated, hasInlineIgnored: false, entries: results.map(({ path }) => ({ path, kind: "file" as const })),
            }))),
        ignoredPaths(input, project.id, folder),
      ], { concurrency: "unbounded" });
      const known = new Set(found.entries.map(({ path }) => path));
      const all = found.hasInlineIgnored ? found.entries : [
        ...found.entries,
        ...ignored.paths.filter((p) => !known.has(p) && p.toLowerCase().includes(qLower)).map((path) => ({ path, kind: "file" as const, ignored: true as const })),
      ];
      const filtered = all.flatMap((e) =>
        !isInBase(base, e.path) || (input.kind !== undefined && e.kind !== input.kind) || (input.imageOnly === true && !/\.(?:avif|gif|ico|jpe?g|png|svg|webp)$/i.test(e.path))
          ? [] : [{ ...e, path: fromBase(base, e.path) }],
      );
      const entries = input.query === "" ? [...filtered].sort((a, b) => a.path.split("/").length - b.path.split("/").length || a.path.localeCompare(b.path)) : filtered;
      return { entries: entries.slice(0, input.limit), truncated: found.truncated || ignored.truncated || entries.length > input.limit };
    }),
    [WS_METHODS.projectsSearchContents]: Effect.fnUntraced(function* (input) {
      const { project, folder, base } = yield* locate(input.cwd);
      const literal = input.useRegex ? input.query : escapeRegex(input.query);
      const pattern = input.wholeWord ? `\\b(?:${literal})\\b` : literal;
      const reply = yield* client.workspaceGrep(project.id, { q: input.caseSensitive ? pattern : `(?i)${pattern}`, limit: input.limit, ...folder });
      let ranges: RegExp | null = null;
      try { ranges = new RegExp(pattern, input.caseSensitive ? "gu" : "giu"); } catch { /* PCRE-only pattern */ }
      return {
        matches: reply.matches.flatMap((m) => isInBase(base, m.path) ? [{
          path: fromBase(base, m.path), lineNumber: m.line, lineContent: m.snippet,
          matchRanges: ranges === null ? [] : [...m.snippet.matchAll(ranges)].flatMap(({ 0: text, index }) => text === "" ? [] : [{ start: index, end: index + text.length }]),
        }] : []),
        truncated: reply.truncated,
      };
    }),
    [WS_METHODS.projectsReadFile]: Effect.fnUntraced(function* (input) {
      const { relativePath } = input;
      if (relativePath === "t3.json" || relativePath === "./t3.json") {
        const place = yield* locatePath(input.cwd, relativePath).pipe(Effect.orElseSucceed(() => null));
        if (place !== null && place.relative === "t3.json" && place.folder.cwd === undefined) {
          const cached = store.projectT3Json(place.project.id);
          if (cached.known) {
            if (cached.content !== null) return { relativePath, contents: cached.content, byteLength: new TextEncoder().encode(cached.content).byteLength, truncated: false, exists: true };
            if (input.allowMissing === true) return { relativePath, contents: "", byteLength: 0, truncated: false, exists: false };
          }
        }
      }
      const file = yield* readText(input.cwd, relativePath).pipe(Effect.catchIf((e) => e.status === 404 && input.allowMissing === true, () => Effect.succeed(null)));
      return file === null ? { relativePath, contents: "", byteLength: 0, truncated: false, exists: false } : { relativePath, ...file, exists: true };
    }),
    [WS_METHODS.projectsWriteFile]: Effect.fnUntraced(function* ({ cwd, relativePath, contents, ifRevisions }) {
      const { project, folder, relative } = yield* locatePath(cwd, relativePath);
      yield* client.writeFile(project.id, { path: relative, content: contents, ...folder, ...(ifRevisions === undefined ? {} : { if_revisions: ifRevisions }) })
        .pipe(Effect.catchIf((e) => e.status === 409, () => Effect.fail(new ProjectWriteFileError({ cwd, relativePath, failure: "changed_on_disk" }))));
      if (relative === "t3.json" && folder.cwd === undefined) store.invalidateProjectT3Json(project.id);
      return { relativePath };
    }),
    [WS_METHODS.filesystemBrowse]: Effect.fnUntraced(function* ({ partialPath, cwd }) {
      const typed = partialPath.replace(/^~(?=\/|$)/, "");
      const home = typed === partialPath ? "" : yield* homeDir();
      if (home === "" && !typed.startsWith("/") && cwd === undefined) return yield* new FilesystemBrowseError({ partialPath, failure: "current_project_required" });
      const split = typed.lastIndexOf("/") + 1;
      const parentPath = resolvePath(home === "" ? (cwd ?? "") : home, home === "" ? typed.slice(0, split) : typed.slice(0, split).replace(/^\/+/, ""));
      const prefix = typed.slice(split).toLowerCase();
      const reply = yield* browseCached(parentPath).pipe(
        Effect.mapError((cause) => new FilesystemBrowseError({ partialPath, cwd, failure: "read_directory_failed", parentPath, pathMissing: "status" in cause && cause.status === 404, cause })),
      );
      return {
        parentPath: reply.path || parentPath,
        entries: reply.entries.flatMap(({ name, path, kind }) =>
          kind === "dir" && name.toLowerCase().startsWith(prefix) && (prefix.startsWith(".") || !name.startsWith(".")) ? [{ name, fullPath: path }] : [],
        ),
      };
    }),
    [WS_METHODS.projectsListIgnoredFiles]: Effect.fnUntraced(function* ({ cwd, query = "" }) {
      const { project, folder, base } = yield* locate(cwd);
      const { paths, truncated } = yield* client.ignoredFiles(project.id, folder);
      const wanted = query.toLowerCase();
      const found = paths.filter((p) => isInBase(base, p)).map((p) => fromBase(base, p)).filter((p) => p.toLowerCase().includes(wanted));
      return { files: found.slice(0, IGNORED_FILE_LIMIT).map((path) => ({ path, byteLength: 0 })), truncated: truncated || found.length > IGNORED_FILE_LIMIT };
    }),
    [WS_METHODS.workspaceTaskFolder]: Effect.fnUntraced(function* (input) {
      const worktreePath = typeof input.worktreePath === "string" ? input.worktreePath.trim() : "";
      if (worktreePath === "") return { taskFolder: null };
      const raw = yield* client.multiRepoScan({ path: worktreePath }).pipe(Effect.catch(() => Effect.succeed<Record<string, unknown>>({})));
      const tfRaw = raw.taskFolder ?? raw.task_folder;
      if (!tfRaw || typeof tfRaw !== "object" || Array.isArray(tfRaw)) return { taskFolder: null };
      const tf = tfRaw as Record<string, unknown>;
      const root = str(tf, "root") || worktreePath;
      const projectRoot = strOr(tf, "projectRoot", "project_root") || root;
      const baseBranch = strOr(tf, "baseBranch", "base_branch");
      const repositories = arr(tf, "repositories").flatMap((entry) => {
        const r = asObj(entry);
        const repositoryPath = strOr(r, "repositoryPath", "repository_path");
        const wtPath = strOr(r, "worktreePath", "worktree_path");
        const name = str(r, "name") || (repositoryPath.split("/").at(-1) ?? "");
        return repositoryPath && wtPath && name ? [{ repositoryPath, worktreePath: wtPath, name }] : [];
      });
      return {
        taskFolder: {
          root, projectId: ProjectId.make(strOr(tf, "projectId", "project_id") || "default"), projectRoot,
          anchor: str(tf, "anchor") || projectRoot, projectPath: strOr(tf, "projectPath", "project_path") || worktreePath,
          projectIsWorktree: Boolean(tf.projectIsWorktree ?? tf.project_is_worktree ?? false), repositories,
          ...(baseBranch ? { baseBranch: baseBranch as NonNullable<TaskFolder["baseBranch"]> } : {}),
        } satisfies TaskFolder,
      };
    }),
    [WS_METHODS.workspaceAddTaskFolderRepository]: Effect.fnUntraced(function* (input) {
      const threadRow = store.thread(input.threadId);
      const raw = yield* client.multiRepoCreateTaskFolder({ thread_id: input.threadId, repository_path: input.repositoryPath, ...(threadRow?.cwd ? { cwd: threadRow.cwd } : {}) })
        .pipe(Effect.mapError((cause) => new TaskFolderError({ operation: "add-repository", detail: cause.message || "Could not add repository to task folder.", cause })));
      const tf = asObj(raw.taskFolder ?? raw.task_folder ?? raw);
      const root = str(tf, "root") || threadRow?.cwd || input.repositoryPath;
      const project = threadRow ? store.projectOf(threadRow) : undefined;
      const repositories = arr(tf, "repositories").flatMap((entry) => {
        const r = asObj(entry);
        const repositoryPath = strOr(r, "repositoryPath", "repository_path") || input.repositoryPath;
        return [{ repositoryPath, worktreePath: strOr(r, "worktreePath", "worktree_path") || root, name: str(r, "name") || (repositoryPath.split("/").at(-1) || "repo") }];
      });
      return {
        root, projectId: ProjectId.make(strOr(tf, "projectId", "project_id") || (project ? projectIdOf(project) : "default")),
        projectRoot: strOr(tf, "projectRoot", "project_root") || project?.cwd || root,
        anchor: str(tf, "anchor") || project?.cwd || root,
        projectPath: strOr(tf, "projectPath", "project_path") || threadRow?.cwd || root,
        projectIsWorktree: Boolean(tf.projectIsWorktree ?? tf.project_is_worktree ?? false),
        repositories: repositories.length > 0 ? repositories : [{ repositoryPath: input.repositoryPath, worktreePath: root, name: input.repositoryPath.split("/").at(-1) || "repo" }],
      } satisfies TaskFolder;
    }),
    [WS_METHODS.workspaceListFolders]: Effect.fnUntraced(function* ({ projectId }) {
      const cwd = store.project(projectId)?.cwd ?? "";
      const raw = yield* client.multiRepoScan({ project_id: projectId, ...(cwd ? { path: cwd } : {}) }).pipe(Effect.catch(() => Effect.succeed<Record<string, unknown>>({})));
      const list = Array.isArray(raw.folders) ? raw.folders : arr(raw, "repositories");
      const folders: Array<WorkspaceFolder> = list.flatMap((entry) => {
        const r = asObj(entry);
        const path = str(r, "path");
        if (!path) return [];
        const s = str(r, "state");
        const state: WorkspaceFolder["state"] = s === "git" || s === "plain" || s === "missing" ? s : r.is_git_repo === true || r.isGitRepository === true ? "git" : "plain";
        const hasCommits = typeof r.hasCommits === "boolean" ? r.hasCommits : typeof r.has_commits === "boolean" ? r.has_commits : undefined;
        return [{ name: str(r, "name").trim() || (path.split("/").filter(Boolean).at(-1) ?? path), path, state, ...(typeof r.discovered === "boolean" ? { discovered: r.discovered } : {}), ...(hasCommits !== undefined ? { hasCommits } : {}) }];
      });
      return { folders };
    }),
    [WS_METHODS.workspaceScanFolders]: Effect.fnUntraced(function* ({ workspaceRoot }) {
      const raw = yield* client.multiRepoScan({ path: workspaceRoot }).pipe(Effect.catch(() => client.browse(workspaceRoot).pipe(
        Effect.map((b): Record<string, unknown> => ({
          workspaceRoot: b.path || workspaceRoot, isGitRepository: false,
          folders: b.entries.filter((e) => e.kind === "dir" || e.kind === "directory").map((e) => ({ path: e.path, name: e.name, isGitRepository: e.is_git_repo, source: "child" })),
        })),
        Effect.catch(() => Effect.succeed<Record<string, unknown>>({})),
      )));
      const list = Array.isArray(raw.folders) ? raw.folders : arr(raw, "repositories");
      const folders: Array<WorkspaceScannedFolder> = list.flatMap((entry) => {
        const r = asObj(entry);
        const path = str(r, "path");
        if (!path) return [];
        return [{ path, name: str(r, "name").trim() || (path.split("/").filter(Boolean).at(-1) ?? path), isGitRepository: Boolean(r.isGitRepository ?? r.is_git_repo ?? false), source: r.source === "code-workspace" ? "code-workspace" : "child" }];
      });
      return {
        workspaceRoot: strOr(raw, "workspaceRoot", "workspace_root").trim() || workspaceRoot,
        isGitRepository: Boolean(raw.isGitRepository ?? raw.is_git_repo ?? false),
        codeWorkspaceFile: typeof raw.codeWorkspaceFile === "string" ? raw.codeWorkspaceFile : typeof raw.code_workspace_file === "string" ? raw.code_workspace_file : null,
        folders,
      };
    }),
    [WS_METHODS.workspaceLayoutCommands]: Effect.fnUntraced(function* ({ projectId }) {
      const cwd = store.project(projectId)?.cwd;
      const raw = yield* client.worktreeConfigGet(cwd !== undefined ? { cwd } : undefined).pipe(Effect.catch(() => Effect.succeed<Record<string, unknown>>({})));
      const rawCommands = Array.isArray(raw.commands) ? raw.commands : arr(asObj(raw.layout), "commands");
      return {
        commands: rawCommands.flatMap((entry): ReadonlyArray<WorktreeLayoutCommand> => {
          const r = asObj(entry);
          const kind = r.kind === "remove" ? "remove" : r.kind === "create" ? "create" : null;
          const command = str(r, "command");
          return kind && command ? [{ kind, command, approved: Boolean(r.approved) }] : [];
        }),
      };
    }),
    [WS_METHODS.workspaceApproveLayoutCommands]: Effect.fnUntraced(function* ({ projectId, approvals }) {
      yield* client.approveWorktreeLayout({ cwd: store.project(projectId)?.cwd ?? "", commands: approvals.map((a) => ({ kind: a.kind, command: a.command })) })
        .pipe(Effect.mapError((cause) => new TaskFolderError({ operation: "approve", detail: cause.message || "Could not approve worktree layout commands.", cause })));
      return { commands: approvals.flatMap((a) => a.command === null ? [] : [{ kind: a.kind, command: a.command, approved: true }]) };
    }),
    [WS_METHODS.agentFeedbackAnswerRequest]: Effect.fnUntraced(function* (input) {
      yield* client.answerFeedback(input.threadId, {
        request_id: input.turnItemId, answer: input.answer, dismissed: input.answer === "decline",
        ...(input.includeConversation !== undefined ? { include_conversation: input.includeConversation } : {}),
      }).pipe(Effect.mapError((cause) => new AgentFeedbackRequestError({ reason: "record_failed", cause })));
    }),
    [WS_METHODS.threadHandoffAdopt]: Effect.fnUntraced(function* ({ threadId }) {
      yield* client.adoptHandoff(threadId, {}).pipe(Effect.mapError((cause) => new ThreadHandoffError({ reason: "failed", message: cause.message || "Could not adopt handed-off thread.", cause })));
      return {};
    }),
    [WS_METHODS.toolsList]: Effect.fnUntraced(function* () {
      const gateway = yield* client.mcpGateway().pipe(Effect.catch(() => Effect.succeed({ enabled: true, servers: [] })));
      const isValidMcpName = (name: string): name is McpServerName => /^[a-z][a-z0-9_-]*$/.test(name) && name.length <= 48 && name !== "t3-code" && name !== "t3-code-direct";
      const mcpServers: Array<AgentToolsMcpServer> = gateway.servers.flatMap((s) => {
        const name = s.name.trim().toLowerCase();
        if (!isValidMcpName(name)) return [];
        const enabled = s.unavailable === undefined;
        return [{ name, summary: s.summary, definedBy: "settings" as const, settingsEnabled: enabled, enabled }];
      });
      const disabledSkills = new Set(store.config().settings.disabledSkills);
      const skillMap = new Map<string, { description?: string; providers: Set<import("@falq/contracts/providerInstance").ProviderInstanceId> }>();
      for (const provider of store.config().providers) {
        for (const skill of provider.skills) {
          const entry = skillMap.get(skill.name) ?? { ...(skill.description !== undefined ? { description: skill.description } : {}), providers: new Set() };
          entry.providers.add(provider.instanceId);
          skillMap.set(skill.name, entry);
        }
      }
      const skills: Array<AgentToolsSkill> = [...skillMap.entries()].map(([name, info]) => {
        const enabled = !disabledSkills.has(name);
        return { name, ...(info.description !== undefined ? { description: info.description } : {}), providers: [...info.providers], settingsEnabled: enabled, enabled };
      });
      return { mcpServers, skills } satisfies AgentToolsList;
    }),
    [WS_METHODS.mcpServerIcons]: () => client.mcpIcons.pipe(
      Effect.map((raw) => {
        const icons: Record<string, string> = {};
        for (const [k, v] of Object.entries(asObj(raw.icons))) if (typeof v === "string") icons[k] = v;
        return { icons };
      }),
      Effect.catch(() => Effect.succeed({ icons: {} })),
    ),
    [WS_METHODS.scheduledTasksListWebhookDeliveries]: Effect.fnUntraced(function* ({ id }) {
      const raw = yield* client.listWebhookDeliveries(id).pipe(Effect.mapError((cause) => new ScheduledTaskError({ message: messageOf(cause), taskId: id, cause })));
      return {
        deliveries: arr(raw, "deliveries").flatMap((entry) => {
          const r = asObj(entry);
          const deliveryId = str(r, "id").trim();
          return deliveryId ? [mapWebhookBase(r, id, deliveryId, store.now(), str(r, "payload_preview").length)] : [];
        }),
      };
    }),
    [WS_METHODS.scheduledTasksGetWebhookDelivery]: Effect.fnUntraced(function* ({ id, deliveryId }) {
      const raw = yield* client.getWebhookDelivery(deliveryId).pipe(Effect.mapError((cause) => new ScheduledTaskError({ message: messageOf(cause), taskId: id, cause })));
      const r = raw.delivery && typeof raw.delivery === "object" && !Array.isArray(raw.delivery) ? (raw.delivery as Record<string, unknown>) : raw;
      const body = strOr(r, "body", "payload_preview");
      const headers: Record<string, string> = {};
      for (const [k, v] of Object.entries(asObj(r.headers))) if (typeof v === "string") headers[k] = v;
      return {
        delivery: {
          ...mapWebhookBase(r, id, deliveryId, store.now(), body.length),
          query: str(r, "query"), headers, body, bodyTruncated: Boolean(r.bodyTruncated),
          renderedPrompt: typeof r.renderedPrompt === "string" ? r.renderedPrompt : null,
        } satisfies ScheduledTaskWebhookDelivery,
      };
    }),
    [WS_METHODS.scheduledTasksRotateWebhookToken]: Effect.fnUntraced(function* ({ id }) {
      yield* client.rotateWebhookToken(id).pipe(Effect.mapError((cause) => new ScheduledTaskError({ message: messageOf(cause), taskId: id, cause })));
      const row = (yield* client.routines.pipe(Effect.catch(() => Effect.succeed({ routines: [] })))).routines.find((r) => r.id === id);
      const task = row !== undefined ? falqScheduledTask(store, row) : null;
      if (task !== null) return { task };
      const nowIso = new Date(store.now()).toISOString();
      return {
        task: {
          id, title: id, prompt: id, enabled: true, schedule: { type: "interval" as const, everyMs: 60_000 },
          projectId: projectIdOf(store.projects()[0] ?? falqFolderProject("", store.now())),
          threadId: null, threadMode: "continue" as const, sendMode: "queue" as const, workspaceStrategy: { type: "root" as const },
          modelSelection: { provider: "adk" as const, model: "default" } as never,
          interactionMode: "default" as const, runtimeMode: "full-access" as const, createdBy: "user" as const, creationSource: "web" as const,
          createdAt: nowIso, updatedAt: nowIso, nextRunAt: null, lastRunAt: null, lastRunStatus: "never" as const, lastRunError: null, runCount: 0,
          webhook: { path: `/api/v1/webhooks/${id}`, url: null, hasSecret: true },
        },
      };
    }),
    [WS_METHODS.filesystemGetMetadata]: Effect.fnUntraced(function* ({ paths }) {
      const home = paths.some((p) => p.startsWith("~")) ? yield* homeDir() : "";
      return { entries: yield* Effect.forEach(paths, (p) => metadataAt(p, home).pipe(Effect.orElseSucceed(() => null)), { concurrency: 6 }) };
    }),

    // ---- git ----
    [WS_METHODS.subscribeVcsBranch]: ({ cwd }) => Stream.unwrap(Effect.gen(function* () {
      const direct = yield* Queue.unbounded<{ readonly refName: string | null; readonly isRepo: boolean }>();
      const reread = yield* Queue.unbounded<void>();
      const watcher = { cwd, notify: () => void Queue.offerUnsafe(reread, undefined) };
      branchWatchers.add(watcher);
      const stop = store.listenEvents((event) => {
        if (!touchesFolder(store, event, [cwd])) return;
        if (event.event === "vcs_status_changed" && (event.data.branch !== "" || event.data.detached)) {
          Queue.offerUnsafe(direct, { refName: event.data.detached || event.data.branch === "HEAD" ? null : event.data.branch || null, isRepo: true });
          return;
        }
        Queue.offerUnsafe(reread, undefined);
      });
      yield* Effect.addFinalizer(() => Effect.sync(() => { branchWatchers.delete(watcher); stop(); }));
      const readBranch = client.gitStatus(cwd).pipe(
        Effect.map((r) => { const raw = r.branch || r.summary?.branch || ""; return { refName: !r.ok || r.detached || !raw || raw === "HEAD" ? null : raw, isRepo: r.ok }; }),
        Effect.tap(({ refName }) => Effect.sync(() => store.setBranch(cwd, refName))),
      );
      const knownBranch = store.branchFor(cwd);
      const first = knownBranch !== undefined ? { refName: knownBranch, isRepo: true } : yield* readBranch;
      const polled = Stream.fromQueue(reread).pipe(Stream.debounce(VCS_SETTLE_MS), Stream.mapEffect(() => readBranch.pipe(Effect.orElseSucceed(() => first))));
      return Stream.concat(Stream.succeed(first), Stream.merge(Stream.fromQueue(direct), polled));
    })).pipe(Stream.changesWith((a, b) => a.refName === b.refName && a.isRepo === b.isRepo)),
    [WS_METHODS.vcsRefreshBranch]: ({ cwd }) => Effect.sync(() => {
      client.coalescer.invalidate("/api/v1/git/");
      for (const w of branchWatchers) if (w.cwd === cwd) w.notify();
    }),
    [WS_METHODS.subscribeVcsStatus]: (input) => Stream.unwrap(Effect.gen(function* () {
      const direct = yield* Queue.unbounded<ReturnType<typeof falqVcsStatusFromRich>>();
      const news = yield* Queue.unbounded<void>();
      let folders = [input.cwd];
      const stop = store.listenEvents((event) => {
        if (!touchesFolder(store, event, folders)) return;
        if (event.event === "vcs_status_changed" && hasRichGitFields(event.data)) Queue.offerUnsafe(direct, falqVcsStatusFromRich(event.data));
        else Queue.offerUnsafe(news, undefined);
      });
      yield* Effect.addFinalizer(() => Effect.sync(stop));
      let last = yield* readVcsStatus(input.cwd);
      const first: VcsStatusStreamEvent = { _tag: "snapshot", ...last };
      if (last.local.workingTree.rootPath !== undefined) folders = [input.cwd, last.local.workingTree.rootPath];
      const emitDiff = ({ local, remote }: { readonly local: typeof last.local; readonly remote: typeof last.remote }) => {
        const events: Array<VcsStatusStreamEvent> = [];
        if (JSON.stringify(local) !== JSON.stringify(last.local)) events.push({ _tag: "localUpdated", local });
        if (remote !== null && JSON.stringify(remote) !== JSON.stringify(last.remote)) events.push({ _tag: "remoteUpdated", remote });
        last = { local, remote };
        return Stream.fromIterable(events);
      };
      const polled = Stream.fromQueue(news).pipe(Stream.debounce(VCS_SETTLE_MS), Stream.mapEffect(() => readVcsStatus(input.cwd).pipe(Effect.orElseSucceed(() => last))));
      return Stream.concat(Stream.succeed(first), Stream.merge(Stream.fromQueue(direct), polled).pipe(Stream.flatMap(emitDiff)));
    })),
    [WS_METHODS.vcsRefreshStatus]: (input) => readVcsStatus(input.cwd).pipe(Effect.map(({ local, remote }) => ({ ...local, ...(remote ?? { hasUpstream: false, aheadCount: 0, behindCount: 0, pr: null }) }))),
    [WS_METHODS.vcsListRefs]: Effect.fnUntraced(function* (input) {
      if (!(yield* client.gitStatus(input.cwd)).ok) return { refs: [], isRepo: false, hasPrimaryRemote: false, nextCursor: null, totalCount: 0 };
      const { local, remote, hasPrimaryRemote, isAtRepositoryRoot } = yield* readFalqRefs(client, input.cwd);
      store.setBranch(input.cwd, local.find(({ current }) => current)?.name ?? null);
      const names = new Set(local.map(({ name }) => name));
      const query = input.query?.toLowerCase() ?? "";
      const kind = input.refKind ?? "all";
      const found = [
        ...(kind === "remote" ? [] : local),
        ...(kind === "local" ? [] : remote.filter(({ name }) => kind === "remote" || input.includeMatchingRemoteRefs === true || !names.has(splitRemoteBranch(name).branch))),
      ].filter(({ name }) => name.toLowerCase().includes(query));
      const start = input.cursor ?? 0, end = start + (input.limit ?? 100);
      return { isAtRepositoryRoot, isRepo: true, hasPrimaryRemote, refs: found.slice(start, end), nextCursor: end < found.length ? end : null, totalCount: found.length };
    }),
    [WS_METHODS.vcsInit]: (input) => client.gitInit(input.cwd).pipe(Effect.asVoid),
    [WS_METHODS.vcsCreateRef]: (input) => client.gitCreateBranch(input.cwd, { branch: input.refName, switch_to: input.switchRef === true }).pipe(
      Effect.map(() => { if (input.switchRef === true) store.setBranch(input.cwd, input.refName); return { refName: input.refName }; }),
    ),
    [WS_METHODS.vcsSwitchRef]: Effect.fnUntraced(function* ({ cwd, refName }) {
      const { local, remote } = yield* readFalqRefs(client, cwd);
      const isRemote = !local.some(({ name }) => name === refName) && remote.some(({ name }) => name === refName);
      if (!isRemote) { yield* client.gitCheckout(cwd, refName); store.setBranch(cwd, refName); return { refName }; }
      const { branch } = splitRemoteBranch(refName);
      yield* local.some(({ name }) => name === branch) ? client.gitCheckout(cwd, branch) : client.gitCreateBranch(cwd, { branch, base_ref: refName, switch_to: true });
      store.setBranch(cwd, branch);
      return { refName: branch };
    }),
    [WS_METHODS.vcsPull]: Effect.fnUntraced(function* (input) {
      const before = (yield* client.gitStatus(input.cwd)).summary?.head_oid;
      yield* client.gitPull(input.cwd);
      const [{ summary }, { status: upstream }] = yield* Effect.all([client.gitStatus(input.cwd), readFalqUpstream(client, input.cwd)]);
      return {
        status: summary?.head_oid === before ? ("skipped_up_to_date" as const) : ("pulled" as const),
        refName: summary?.branch ?? (yield* requireBranch(client, input.cwd)),
        upstreamRef: upstream?.upstream_ref || null,
      };
    }),
    [WS_METHODS.vcsCreateWorktree]: Effect.fnUntraced(function* (input) {
      const branch = input.newRefName ?? input.refName;
      const path = yield* createFalqWorktree(context, input.cwd, { branch, create: input.newRefName !== undefined, baseRef: input.newRefName === undefined ? undefined : (input.baseRefName ?? input.refName) });
      checkouts.clear(); store.setBranch(path, branch);
      return { worktree: { path, refName: branch } };
    }),
    [WS_METHODS.vcsRemoveWorktree]: (input) => client.gitRemoveWorktree(input.cwd, input.path, input.force === true).pipe(Effect.tap(() => Effect.sync(() => checkouts.clear())), Effect.asVoid),
    [WS_METHODS.gitRunStackedAction]: (input) => Stream.unwrap(Effect.gen(function* () {
      const events = yield* Queue.unbounded<GitActionProgressEvent>();
      const report = (e: GitActionProgressEvent) => void Queue.offerUnsafe(events, e);
      const { actionId, cwd, action } = input;
      let phase: GitActionProgressPhase | null = null, createdBranch: string | undefined;
      yield* runGitAction(client, input, (e) => { if (e.kind === "phase_started") phase = e.phase; report(e); }, (b) => { createdBranch = b; store.setBranch(cwd, b); }, (pr) => store.setBranchPrFromWire(cwd, pr)).pipe(
        Effect.match({
          onSuccess: (result) => report({ actionId, cwd, action, kind: "action_finished", result }),
          onFailure: (error) => report({ actionId, cwd, action, kind: "action_failed", phase, message: error.message.trim() || "Git failed.", ...(createdBranch === undefined ? {} : { createdBranch }) }),
        }),
        Effect.forkScoped,
      );
      return Stream.fromQueue(events).pipe(Stream.takeUntil(({ kind }) => kind === "action_finished" || kind === "action_failed"));
    })),
    [WS_METHODS.reviewGetDiffPreview]: Effect.fnUntraced(function* (input) { return { cwd: input.cwd, generatedAt: yield* DateTime.now, sources: yield* readFalqDiffSources(client, input) }; }),
    [WS_METHODS.reviewGetBranchCommits]: (input) => readFalqBranchCommits(client, input.cwd, input.baseRef),
    [WS_METHODS.reviewGetDiffFileContents]: Effect.fnUntraced(function* (input) {
      const root = (yield* client.gitStatus(input.cwd)).summary?.repo_root || input.cwd;
      return yield* readFalqDiffContents(client, input, (p) => readText(input.cwd, `${root}/${p}`).pipe(Effect.map(({ contents }) => contents)));
    }),

    // ---- agents ----
    [WS_METHODS.serverSearchAcpRegistry]: Effect.fnUntraced(function* (input) {
      const { agents } = yield* client.acpRegistry;
      const query = input.query.toLowerCase();
      const orNull = (t: string) => t.trim() || null;
      return {
        agents: agents.filter(({ id, name, description }) => [id, name, description].some((t) => t.toLowerCase().includes(query))).slice(0, input.limit).map((a) => ({
          id: a.id, name: a.name.trim() || a.id, version: a.version.trim() || "latest", description: a.description,
          authors: a.authors, license: orNull(a.license), website: orNull(a.website), repository: orNull(a.repository), icon: orNull(a.icon),
          distribution: a.distribution, integrity: a.distribution === "binary" ? ("sha256" as const) : ("registry" as const),
        })),
      };
    }),
    [WS_METHODS.serverPrepareAcpRegistryAgent]: Effect.fnUntraced(function* ({ agentId }) {
      const agent = (yield* client.acpRegistry).agents.find(({ id }) => id === agentId);
      if (agent === undefined) return yield* falqRejection(`The registry has no '${agentId}'.`);
      yield* client.installAcpAgent(agentId);
      return { agentId: agent.id, version: agent.version.trim() || "latest", distribution: agent.distribution, prepared: true as const };
    }),

    // ---- terminals ----
    [WS_METHODS.terminalOpen]: (input) => Effect.sync(() => terminals.open(input, terminalSize(input))),
    [WS_METHODS.terminalAttach]: (input) => listening((emit) => terminals.attach(input, terminalSize(input), emit)),
    [WS_METHODS.terminalObserve]: (input) => listening((emit) => terminals.observe(input, emit)),
    [WS_METHODS.terminalWrite]: (input) => Effect.suspend(() => {
      if (!terminals.has(input)) terminals.open(input, terminalSize(input));
      return terminals.write(input, input.data, input.binary === true) ? Effect.void : Effect.fail(notRunning(input));
    }),
    [WS_METHODS.terminalResize]: (input) => Effect.suspend(() => terminals.resize(input, input.rows, input.cols) ? Effect.void : Effect.fail(notRunning(input))),
    [WS_METHODS.terminalClear]: (input) => client.clearTerminal(falqTerminalId(input)).pipe(
      Effect.catchIf((e) => e.status === 404 || e.code === "rejected", () => Effect.void),
      Effect.andThen(Effect.sync(() => terminals.clear(input))),
    ),
    [WS_METHODS.terminalClose]: (input) => Effect.forEach(
      input.terminalId === undefined ? terminals.ofThread(input.threadId) : [{ threadId: input.threadId, terminalId: input.terminalId }],
      (key) => client.closeTerminal(falqTerminalId(key)).pipe(
        Effect.catchIf((e) => e.status === 404 || e.code === "rejected", () => Effect.void),
        Effect.andThen(Effect.sync(() => terminals.closed(key))),
      ),
      { discard: true },
    ),
    [WS_METHODS.subscribeTerminalMetadata]: () => Stream.unwrap(Effect.suspend(() => {
      const seeded = store.bootstrapTerminals();
      return (seeded.length > 0 ? Effect.succeed({ terminals: seeded }) : client.terminals).pipe(
        Effect.tap((r) => Effect.sync(() => terminals.listed(r.terminals))),
        Effect.map((r) => listening((emit) => {
          const stops = [
            terminals.listenMetadata(emit),
            store.listenEvents((e) => {
              if (e.event !== "terminal_updated") return;
              terminals.updated(e.data);
              if (e.data.kind === "opened" && e.data.pid === 0 && e.data.label === "") context.run(refreshTerminals);
            }),
          ];
          emit({ type: "snapshot", terminals: r.terminals.flatMap(({ id, cwd }) => { const k = falqTerminalKey(id); return k === null ? [] : [terminals.summary(k, cwd)]; }) });
          return () => stops.forEach((s) => s());
        })),
      );
    })),

    // ---- local servers ----
    [WS_METHODS.subscribeDiscoveredLocalServers]: () => Stream.unwrap(Effect.suspend(() => {
      const cur = store.localServers();
      const refresh = cur.servers.length === 0 && cur.scannedAtMs === 0
        ? client.localServers.pipe(Effect.tap(({ servers, scanned_at_ms }) => Effect.sync(() => store.setLocalServers(servers, scanned_at_ms || store.now()))), Effect.ignore)
        : Effect.void;
      return refresh.pipe(Effect.as(listening<DiscoveredLocalServerList>((emit) => store.listenLocalServers((s) => emit(toLocalServerList(s))))));
    })),
    [WS_METHODS.previewStopLocalServer]: Effect.fnUntraced(function* ({ pid, port }) {
      const reply = yield* client.stopLocalServer({ pid, port }).pipe(Effect.mapError((cause) => new PreviewStopLocalServerError({ reason: "signal-failed", cause })));
      if (reply.ok) return;
      const r = reply.reason;
      return yield* new PreviewStopLocalServerError({ reason: r === "not-found" || r === "shared-group" || r === "unsupported" || r === "signal-failed" ? r : "signal-failed" });
    }),

    // ---- attachments and requests ----
    [WS_METHODS.attachmentsCreateUploadUrl]: () => Effect.sync(() => ({ attachmentId: `${PENDING_UPLOAD_PREFIX}${crypto.randomUUID()}`, relativeUrl: FALQ_BLOB_UPLOAD_PATH, expiresAt: store.now() + UPLOAD_URL_TTL_MS })),
    [WS_METHODS.attachmentsDelete]: ({ attachmentId }) => attachmentId.startsWith(PENDING_UPLOAD_PREFIX) ? Effect.void : client.deleteBlob(attachmentId).pipe(Effect.asVoid),
    [WS_METHODS.assetsCreateUrl]: Effect.fnUntraced(function* ({ resource }) {
      return { relativeUrl: yield* context.assetUrl(yield* assetPath(resource)), expiresAt: store.now() + ASSET_URL_TTL_MS };
    }),
    [WS_METHODS.secretsAnswerRequest]: Effect.fnUntraced(function* ({ threadId, turnItemId, answer }) {
      const secret = store.model(threadId)?.pendingSecret(turnItemId);
      if (secret === undefined) return yield* falqRejection("The agent no longer waits for this secret.");
      const state: "resolved" | "declined" =
        answer.type === "reference" ? (yield* client.secret(threadId, secret.callId, secret.key, answer.reference.reference, { reference: answer.reference }), "resolved")
        : answer.type === "decline" ? (yield* client.secret(threadId, secret.callId, secret.key, "", { declined: true }), "declined")
        : "values" in answer ? (yield* client.secret(threadId, secret.callId, secret.key, "", { values: answer.values }), "resolved")
        : (yield* client.secret(threadId, secret.callId, secret.key, answer.secret), answer.secret === "" ? "declined" : "resolved");
      store.updateModel(threadId, (m) => m.answer(secret.callId, state));
      store.clearPendingRequest(threadId, secret.callId);
    }),

    // ---- peer links and thread handoffs ----
    [WS_METHODS.peerLinksList]: () => Effect.sync(() => {
      const nowMs = store.now();
      return {
        links: store.machines().filter((m) => !isLocalFalqMachine(m.id) && m.enabled).map((m) => {
          const online = isFalqMachineOnline(m), updatedAtMs = m.updated_at || nowMs, endpoint = m.endpoint.trim();
          return {
            environmentId: falqMachineEnvironmentId(m.id), label: m.name.trim() || m.id, urls: endpoint ? [endpoint] : [],
            access: "full-access" as const, linkedAt: at(updatedAtMs), expiresAt: at(updatedAtMs + 365 * 24 * 60 * 60 * 1000),
            lastReachedAt: online ? at(updatedAtMs) : null, lastError: online ? null : m.status || "offline",
            status: online ? ("reachable" as const) : ("unreachable" as const),
          };
        }),
      };
    }),
    [WS_METHODS.peerLinksNames]: () => Effect.sync(() => ({ links: store.machineEnvironments().map(({ environmentId, label }) => ({ environmentId, label })) })),
    [WS_METHODS.peerLinksAnswerRequest]: Effect.fnUntraced(function* ({ threadId, turnItemId, answer }) {
      const pending = store.model(threadId)?.pendingLink(turnItemId);
      if (pending === undefined) return yield* new PeerLinkRequestError({ reason: "not_found" });
      const payload = answer.type === "decline" ? { call_id: pending.callId, type: "decline" as const, declined: true }
        : answer.type === "use-existing" ? { call_id: pending.callId, type: "use-existing" as const, environment_id: falqMachineIdOf(answer.environmentId) ?? answer.environmentId }
        : {
            call_id: pending.callId, type: "link" as const,
            ...(answer.environmentId !== undefined ? { environment_id: falqMachineIdOf(answer.environmentId) ?? answer.environmentId } : {}),
            ...(answer.label !== undefined ? { label: answer.label } : {}),
            urls: answer.urls, access: answer.access, pairing_code: answer.pairingCode,
          };
      const reply = yield* client.linkAnswer(threadId, payload).pipe(Effect.mapError((cause) => new PeerLinkRequestError({ reason: "record_failed", cause })));
      if (answer.type === "decline" || reply.status === "declined") {
        store.updateModel(threadId, (m) => m.answerLink(pending.callId, "declined"));
      } else if (reply.status === "failed") {
        store.updateModel(threadId, (m) => m.answerLink(pending.callId, "failed", { failure: reply.failure ?? (reply.error || "Could not link environment.") }));
      } else {
        const fbEnv = answer.type === "use-existing" ? answer.environmentId : (answer.environmentId ?? pending.environmentId);
        const fbLabel = answer.type === "link" ? (answer.label ?? pending.label) : (store.machineEnvironments().find((m) => m.environmentId === answer.environmentId)?.label ?? pending.label);
        const fbAccess = answer.type === "link" ? answer.access : (pending.requestedAccess ?? "full-access");
        store.updateModel(threadId, (m) => m.answerLink(pending.callId, "resolved", {
          ...(reply.linked_environment_id !== undefined ? { linkedEnvironmentId: reply.linked_environment_id } : fbEnv !== undefined ? { linkedEnvironmentId: fbEnv } : {}),
          ...(reply.linked_label !== undefined ? { linkedLabel: reply.linked_label } : fbLabel !== undefined ? { linkedLabel: fbLabel } : {}),
          linkedAccess: reply.linked_access ?? fbAccess,
        }));
      }
      store.clearPendingRequest(threadId, pending.callId);
    }),
    [WS_METHODS.threadHandoffOptions]: () => Effect.sync(() => ({
      options: store.machineEnvironments().map((m) => ({ environmentId: m.environmentId, label: m.label, projectId: null, reason: m.online ? null : "Machine is offline" })),
    })),
    [WS_METHODS.threadHandoffStart]: Effect.fnUntraced(function* (input) {
      const pending = input.turnItemId !== undefined ? store.model(input.threadId)?.pendingHandoff(input.turnItemId) : undefined;
      const label = store.machineEnvironments().find((c) => c.environmentId === input.environmentId)?.label ?? pending?.label ?? String(input.environmentId);
      const targetPeerId = falqMachineIdOf(input.environmentId) ?? input.environmentId;
      const handoffId = `falq-handoff:${crypto.randomUUID()}`;
      const mapErr = (cause: Error) => new ThreadHandoffError({ reason: "failed", message: cause.message || "Could not move thread.", cause });
      if (pending === undefined) {
        const moved = yield* client.startThreadHandoff(input.threadId, {
          target_peer_id: targetPeerId, environment_id: input.environmentId,
          ...(input.projectId !== undefined ? { project_id: input.projectId } : {}), include_uncommitted: true,
        }).pipe(Effect.mapError(mapErr));
        return {
          state: "pending" as const, handoffId: moved.handoff_id || handoffId, environmentId: input.environmentId,
          label: moved.target_peer_name || label, ...(input.projectId === undefined ? {} : { projectId: input.projectId }),
          acceptedAt: new Date(store.now()).toISOString(),
        };
      }
      const reply = yield* client.handoffAnswer(input.threadId, {
        call_id: pending.callId, status: "accepted", environment_id: targetPeerId, label,
        ...(input.projectId !== undefined ? { project_id: input.projectId } : {}), handoff_id: handoffId,
      }).pipe(Effect.mapError(mapErr));
      const acceptedHandoffId = reply.accepted_handoff_id ?? handoffId, acceptedLabel = reply.accepted_label ?? label;
      store.updateModel(input.threadId, (m) => m.answerHandoff(pending.callId, "resolved", {
        acceptedEnvironmentId: reply.accepted_environment_id ?? input.environmentId, acceptedLabel, acceptedHandoffId,
      }));
      store.clearPendingRequest(input.threadId, pending.callId);
      return {
        state: "pending" as const, handoffId: acceptedHandoffId, environmentId: input.environmentId, label: acceptedLabel,
        ...(input.projectId === undefined ? {} : { projectId: input.projectId }),
        ...(pending.continuationPrompt === undefined ? {} : { continuationPrompt: pending.continuationPrompt }),
        acceptedAt: new Date(store.now()).toISOString(),
      };
    }),
    [WS_METHODS.subscribeAuthAccess]: () => Stream.concat(Stream.succeed({ version: 1 as const, revision: 1, type: "snapshot" as const, payload: { pairingLinks: [], clientSessions: [] } }), Stream.never),
    [WS_METHODS.subscribeServerLifecycle]: () => Stream.concat(Stream.succeed({ version: 1 as const, sequence: 1, type: "ready" as const, payload: { at: new Date(store.now()).toISOString(), environment: store.descriptor } }), Stream.never),
    [WS_METHODS.threadHandoffCancel]: Effect.fnUntraced(function* (input) {
      const pending = input.turnItemId !== undefined ? store.model(input.threadId)?.pendingHandoff(input.turnItemId) : undefined;
      const isDecline = input.turnItemId !== undefined;
      yield* client.handoffAnswer(input.threadId, {
        call_id: pending?.callId ?? input.turnItemId ?? "", status: isDecline ? "declined" : "cancelled",
        ...(isDecline ? { declined: true } : {}), ...(input.handoffId !== undefined ? { handoff_id: input.handoffId } : {}),
      }).pipe(Effect.mapError((cause) => new ThreadHandoffError({ reason: "failed", message: cause.message || "Could not cancel handoff.", cause })));
      if (pending !== undefined) {
        store.updateModel(input.threadId, (m) => m.answerHandoff(pending.callId, isDecline ? "declined" : "cancelled"));
        store.clearPendingRequest(input.threadId, pending.callId);
      }
      return {};
    }),
  };

  return new Proxy({ ...(handlers as Record<string, unknown>), ...orcaParityHandlers(context) }, {
    get: (target, method) => {
      if (typeof method !== "string" || method in target) return (target as Record<string, unknown>)[method as string];
      const kind = wsRpcMethodKind(method);
      if (kind === undefined) return undefined;
      return kind === "stream" && method.includes("ubscribe") ? () => Stream.never
        : kind === "stream" ? () => Stream.fail(new FalqUnsupportedError({ method }))
        : () => Effect.fail(new FalqUnsupportedError({ method }));
    },
  }) as unknown as WsRpcProtocolClient;
}
