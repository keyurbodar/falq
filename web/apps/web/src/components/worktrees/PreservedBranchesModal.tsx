import {
  type FalqClient,
  makeFalqClient,
  type PreservedBranchEntry,
} from "@falq/client-runtime/falq";
import type { EnvironmentId } from "@falq/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import { GitBranchIcon, RefreshCwIcon, ShieldCheckIcon, Trash2Icon, XIcon } from "lucide-react";
import { useCallback, useEffect, useState } from "react";

import { resolveFalqEnvironmentTarget } from "~/state/falqClient";

export interface PreservedBranchesModalProps {
  readonly open: boolean;
  readonly onClose: () => void;
  readonly projectId?: string;
  readonly cwd?: string;
  readonly environmentId?: EnvironmentId | null;
  readonly client?: FalqClient;
  readonly onResolved?: (branch: string, action: "keep" | "force_delete") => void;
}

export function PreservedBranchesModal({
  open,
  onClose,
  projectId,
  cwd,
  environmentId,
  client: injectedClient,
  onResolved,
}: PreservedBranchesModalProps) {
  const [branches, setBranches] = useState<ReadonlyArray<PreservedBranchEntry>>([]);
  const [loading, setLoading] = useState(false);
  const [busyBranch, setBusyBranch] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const getClient = useCallback(async (): Promise<FalqClient | null> => {
    if (injectedClient) return injectedClient;
    const target = await resolveFalqEnvironmentTarget(environmentId);
    return target ? makeFalqClient(target) : null;
  }, [environmentId, injectedClient]);

  const loadBranches = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const client = await getClient();
      if (!client) return;
      const res = await Effect.runPromise(
        client.worktreePreservedBranchesList({
          ...(projectId ? { project_id: projectId } : {}),
          ...(cwd ? { cwd } : {}),
        }),
      );
      setBranches(Array.isArray(res.branches) ? (res.branches as PreservedBranchEntry[]) : []);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to load preserved branches.");
    } finally {
      setLoading(false);
    }
  }, [getClient, projectId, cwd]);

  useEffect(() => {
    if (open) void loadBranches();
  }, [open, loadBranches]);

  const handleResolve = async (entry: PreservedBranchEntry, action: "keep" | "force_delete") => {
    setBusyBranch(entry.branch);
    setError(null);
    try {
      const client = await getClient();
      if (!client) return;
      await Effect.runPromise(
        client.worktreePreservedBranchResolve({
          id: entry.id,
          branch: entry.branch,
          ...(cwd ? { cwd } : {}),
          action,
        }),
      );
      setBranches((prev) => prev.filter((b) => b.branch !== entry.branch));
      onResolved?.(entry.branch, action);
    } catch (err) {
      setError(err instanceof Error ? err.message : `Failed to ${action} branch ${entry.branch}.`);
    } finally {
      setBusyBranch(null);
    }
  };

  if (!open) return null;

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-end bg-black/50"
      role="dialog"
      aria-modal="true"
      aria-label="Preserved Unmerged Branches"
    >
      <div className="flex h-full w-full max-w-md flex-col border-l border-border bg-card shadow-xl">
        <div className="flex items-center justify-between border-b border-border px-4 py-3">
          <div className="flex items-center gap-2">
            <GitBranchIcon className="h-4 w-4 text-amber-400" />
            <div>
              <h2 className="text-sm font-semibold text-foreground">Preserved Branches</h2>
              <p className="text-[11px] text-muted-foreground">
                Unmerged branches kept safely after worktree cleanup.
              </p>
            </div>
          </div>
          <div className="flex items-center gap-1">
            <button
              type="button"
              onClick={() => void loadBranches()}
              disabled={loading}
              className="rounded p-1.5 text-muted-foreground hover:bg-muted hover:text-foreground"
              title="Refresh"
            >
              <RefreshCwIcon className={`h-3.5 w-3.5 ${loading ? "animate-spin" : ""}`} />
            </button>
            <button
              type="button"
              onClick={onClose}
              className="rounded p-1.5 text-muted-foreground hover:bg-muted hover:text-foreground"
              aria-label="Close"
            >
              <XIcon className="h-4 w-4" />
            </button>
          </div>
        </div>

        <div className="flex-1 overflow-y-auto p-4">
          {error && (
            <div className="mb-3 rounded border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-destructive">
              {error}
            </div>
          )}

          {branches.length === 0 ? (
            <div className="rounded-lg border border-dashed border-border p-8 text-center text-xs text-muted-foreground">
              {loading ? "Checking preserved branches..." : "No preserved unmerged branches."}
            </div>
          ) : (
            <div className="flex flex-col gap-2.5">
              {branches.map((entry) => (
                <div
                  key={entry.id || entry.branch}
                  className="rounded-lg border border-border bg-background p-3"
                >
                  <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0">
                      <div className="truncate font-mono text-xs font-semibold text-foreground">
                        {entry.branch}
                      </div>
                      <div className="mt-0.5 flex flex-wrap items-center gap-2 text-[11px] text-muted-foreground">
                        {entry.commit_sha && (
                          <span className="font-mono">{entry.commit_sha.slice(0, 7)}</span>
                        )}
                        {entry.unmerged_commits !== undefined && (
                          <span>{entry.unmerged_commits} unmerged commit(s)</span>
                        )}
                        {entry.reason && <span>· {entry.reason}</span>}
                      </div>
                    </div>
                  </div>
                  <div className="mt-2.5 flex items-center justify-end gap-2">
                    <button
                      type="button"
                      disabled={busyBranch === entry.branch}
                      onClick={() => void handleResolve(entry, "keep")}
                      className="inline-flex items-center gap-1 rounded border border-border bg-card px-2.5 py-1 text-[11px] font-medium text-foreground hover:bg-muted disabled:opacity-50"
                    >
                      <ShieldCheckIcon className="h-3 w-3 text-emerald-400" />
                      Keep Branch
                    </button>
                    <button
                      type="button"
                      disabled={busyBranch === entry.branch}
                      onClick={() => void handleResolve(entry, "force_delete")}
                      className="inline-flex items-center gap-1 rounded border border-destructive/40 bg-destructive/10 px-2.5 py-1 text-[11px] font-medium text-destructive hover:bg-destructive/20 disabled:opacity-50"
                    >
                      <Trash2Icon className="h-3 w-3" />
                      Force Delete
                    </button>
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
