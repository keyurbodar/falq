import {
  parseScopedThreadKey,
  scopedThreadKey,
  scopeThreadRef,
} from "@falq/client-runtime/environment";
import {
  connectionSummary,
  mapThreadShellStatus,
  messageSummary,
  projectSummary,
} from "@falq/client-runtime/plugins";
import type { EnvironmentThreadShell } from "@falq/client-runtime/state/models";
import { hasUnseenCompletion } from "@falq/client-runtime/state/thread-status";
import type { ThreadId } from "@falq/contracts/baseSchemas";
import type { ScopedThreadRef } from "@falq/contracts/environment";
import type { ThreadSummary } from "@falq/sdk";

import { environmentCatalog } from "../connection/catalog";
import type { DraftId } from "../composerDraftStore";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { primaryEnvironmentIdAtom } from "../state/primaryEnvironment";
import type { ThreadRouteTarget } from "../threadRoutes";

export { connectionSummary, messageSummary, projectSummary };

const DRAFT_PREFIX = "draft:";
const summaries = new WeakMap<EnvironmentThreadShell, ThreadSummary>();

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

export function resolvePublicThreadId(id: string): ThreadRouteTarget | null {
  if (id.startsWith(DRAFT_PREFIX)) {
    const draftId = id.slice(DRAFT_PREFIX.length);
    return draftId === "" ? null : { kind: "draft", draftId: draftId as DraftId };
  }
  const scoped = parseScopedThreadKey(id);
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

export function threadSummary(shell: EnvironmentThreadShell): ThreadSummary {
  const known = summaries.get(shell);
  if (known) return known;
  const parentThreadId = shell.lineage.parentThreadId;
  const summary: ThreadSummary = {
    id: publicThreadId({ environmentId: shell.environmentId, threadId: shell.id }),
    title: shell.title,
    projectId: shell.projectId,
    status: mapThreadShellStatus(shell),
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
  if (appAtomRegistry.get(primaryEnvironmentIdAtom) !== null) summaries.set(shell, summary);
  return summary;
}
