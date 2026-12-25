import type {
  MessageSummary,
  ProjectSummary,
  ThreadStatus,
  ThreadSummary,
  TopicMap,
} from "@falq/sdk";
import {
  parseScopedThreadKey,
  scopedThreadKey,
  scopeThreadRef,
} from "@t3tools/client-runtime/environment";
import type {
  EnvironmentProject,
  EnvironmentThreadShell,
} from "@t3tools/client-runtime/state/models";
import {
  hasUnseenCompletion,
  resolveThreadListStatus,
} from "@t3tools/client-runtime/state/thread-status";
import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";

import { environmentCatalog } from "../connection/catalog";
import type { DraftId } from "../composerDraftStore";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { primaryEnvironmentIdAtom } from "../state/primaryEnvironment";
import type { ThreadRouteTarget } from "../threadRoutes";
import type { ChatMessage } from "../types";

// What extensions see of the app's state: the SDK's summaries, and one string for each thread.

const DRAFT_PREFIX = "draft:";

/**
 * An extension's id for a thread: the server's own id for the server this page comes from, so it
 * is the id `backend.lua` and marks know. Threads of other environments carry theirs in front.
 */
export function publicThreadId(ref: ScopedThreadRef): string {
  return ref.environmentId === appAtomRegistry.get(primaryEnvironmentIdAtom)
    ? ref.threadId
    : scopedThreadKey(ref);
}

export function publicTargetId(target: ThreadRouteTarget | null): string | null {
  if (target === null) return null;
  return target.kind === "server"
    ? publicThreadId(target.threadRef)
    : `${DRAFT_PREFIX}${target.draftId}`;
}

/** What `publicTargetId` gave out, or null for an id that names nothing. */
export function resolvePublicThreadId(id: string): ThreadRouteTarget | null {
  if (id.startsWith(DRAFT_PREFIX)) {
    const draftId = id.slice(DRAFT_PREFIX.length);
    return draftId === "" ? null : { kind: "draft", draftId: draftId as DraftId };
  }
  const scoped = parseScopedThreadKey(id);
  // A server may put the separator in its own ids too.
  if (
    scoped &&
    appAtomRegistry.get(environmentCatalog.catalogValueAtom).entries.has(scoped.environmentId)
  ) {
    return { kind: "server", threadRef: scoped };
  }
  const environmentId = appAtomRegistry.get(primaryEnvironmentIdAtom);
  return environmentId === null || id === ""
    ? null
    : { kind: "server", threadRef: scopeThreadRef(environmentId, id as ThreadId) };
}

function threadStatus(shell: EnvironmentThreadShell): ThreadStatus {
  if (shell.runtime?.status === "queued") return "queued";
  switch (resolveThreadListStatus(shell)) {
    case "approval":
      return "waiting_approval";
    case "input":
    case "action":
    case "request":
      return "waiting_input";
    case "preparing":
    case "working":
    case "waiting":
      return "running";
    case "failed":
    case "limited":
      return "error";
    default:
      return shell.latestRun?.status === "completed" ? "completed" : "idle";
  }
}

// Rows keep their object while they do not change, and so do these.
const summaries = new WeakMap<EnvironmentThreadShell, ThreadSummary>();

export function threadSummary(shell: EnvironmentThreadShell): ThreadSummary {
  const known = summaries.get(shell);
  if (known) return known;
  const parentThreadId = shell.lineage.parentThreadId;
  const summary: ThreadSummary = {
    id: publicThreadId({ environmentId: shell.environmentId, threadId: shell.id }),
    title: shell.title,
    projectId: shell.projectId,
    status: threadStatus(shell),
    updatedAtMs: Date.parse(shell.updatedAt) || 0,
    unread: hasUnseenCompletion(shell),
    pinned: shell.pinnedAt !== null,
    archived: shell.archivedAt !== null,
    parentThreadId:
      parentThreadId === null
        ? null
        : publicThreadId({ environmentId: shell.environmentId, threadId: parentThreadId }),
    model: shell.modelSelection.model,
    branch: shell.branch,
  };
  // Ids change once, when the page learns which environment is its own.
  if (appAtomRegistry.get(primaryEnvironmentIdAtom) !== null) summaries.set(shell, summary);
  return summary;
}

export function projectSummary(project: EnvironmentProject): ProjectSummary {
  return { id: project.id, name: project.title, path: project.workspaceRoot };
}

export function messageSummary(message: ChatMessage, threadId: string): MessageSummary {
  return {
    id: message.id,
    threadId,
    role: message.role,
    text: message.text,
    createdAtMs: Date.parse(message.createdAt) || 0,
    streaming: message.streaming === true,
  };
}

export function connectionSummary(phase: string | null): TopicMap["connection"] {
  if (phase === "connected") return "online";
  return phase === "connecting" || phase === "reconnecting" ? "connecting" : "offline";
}
