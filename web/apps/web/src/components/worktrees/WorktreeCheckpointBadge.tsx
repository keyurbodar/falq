import {
  type FalqClient,
  makeFalqClient,
  type WorktreeCheckpoint,
  type WorktreeCheckpointStatus,
} from "@falq/client-runtime/falq";
import type { EnvironmentId } from "@falq/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import { CheckIcon, ChevronDownIcon } from "lucide-react";
import { useCallback, useState } from "react";

import { resolveFalqEnvironmentTarget } from "~/state/falqClient";

export interface WorktreeCheckpointBadgeProps {
  readonly worktreePath: string;
  readonly projectId?: string;
  readonly branch?: string;
  readonly initialStatus?: WorktreeCheckpointStatus;
  readonly initialSummary?: string;
  readonly environmentId?: EnvironmentId | null;
  readonly client?: FalqClient;
  readonly onSaved?: (checkpoint: WorktreeCheckpoint) => void;
  readonly className?: string;
}

const STATUS_META: Record<
  WorktreeCheckpointStatus,
  { readonly label: string; readonly dot: string; readonly pill: string }
> = {
  todo: {
    label: "Todo",
    dot: "bg-slate-400",
    pill: "border-slate-500/30 bg-slate-500/10 text-slate-300",
  },
  "in-progress": {
    label: "In Progress",
    dot: "bg-sky-400",
    pill: "border-sky-500/30 bg-sky-500/10 text-sky-300",
  },
  "in-review": {
    label: "In Review",
    dot: "bg-amber-400",
    pill: "border-amber-500/30 bg-amber-500/10 text-amber-300",
  },
  completed: {
    label: "Completed",
    dot: "bg-emerald-400",
    pill: "border-emerald-500/30 bg-emerald-500/10 text-emerald-300",
  },
};

export function WorktreeCheckpointBadge({
  worktreePath,
  projectId,
  branch,
  initialStatus = "todo",
  initialSummary = "",
  environmentId,
  client: injectedClient,
  onSaved,
  className = "",
}: WorktreeCheckpointBadgeProps) {
  const [status, setStatus] = useState<WorktreeCheckpointStatus>(initialStatus);
  const [summary, setSummary] = useState(initialSummary);
  const [open, setOpen] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const handleSave = useCallback(async () => {
    setSaving(true);
    setError(null);
    try {
      const client =
        injectedClient ??
        (await (async () => {
          const target = await resolveFalqEnvironmentTarget(environmentId);
          return target ? makeFalqClient(target) : null;
        })());
      if (!client) {
        setError("No active Falq connection.");
        return;
      }
      await Effect.runPromise(
        client.worktreeCheckpointUpsert({
          ...(projectId ? { project_id: projectId } : {}),
          worktree_path: worktreePath,
          ...(branch ? { branch } : {}),
          status,
          summary: summary.trim(),
        }),
      );
      onSaved?.({
        id: worktreePath,
        ...(projectId !== undefined ? { project_id: projectId } : {}),
        worktree_path: worktreePath,
        ...(branch !== undefined ? { branch } : {}),
        status,
        summary: summary.trim(),
      });
      setOpen(false);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to save checkpoint.");
    } finally {
      setSaving(false);
    }
  }, [injectedClient, environmentId, projectId, worktreePath, branch, status, summary, onSaved]);

  const meta = STATUS_META[status];

  return (
    <div className={`relative inline-block ${className}`}>
      <button
        type="button"
        onClick={() => setOpen((o) => !o)}
        className={`inline-flex items-center gap-1.5 rounded-full border px-2 py-0.5 text-[11px] font-medium transition-opacity hover:opacity-90 ${meta.pill}`}
        title={summary || "Edit worktree checkpoint"}
      >
        <span className={`h-1.5 w-1.5 rounded-full ${meta.dot}`} />
        <span>{meta.label}</span>
        {summary && <span className="max-w-[140px] truncate opacity-80">· {summary}</span>}
        <ChevronDownIcon className="h-3 w-3 opacity-70" />
      </button>

      {open && (
        <div className="absolute left-0 top-full z-40 mt-1 w-72 rounded-lg border border-border bg-popover p-3 shadow-lg">
          <div className="mb-2 text-xs font-semibold text-foreground">Worktree Checkpoint</div>
          <div className="mb-2 grid grid-cols-2 gap-1">
            {(["todo", "in-progress", "in-review", "completed"] as const).map((st) => (
              <button
                key={st}
                type="button"
                onClick={() => setStatus(st)}
                className={`flex items-center gap-1.5 rounded border px-2 py-1 text-[11px] ${
                  status === st
                    ? "border-primary bg-primary/15 text-foreground"
                    : "border-border bg-background text-muted-foreground hover:text-foreground"
                }`}
              >
                <span className={`h-1.5 w-1.5 rounded-full ${STATUS_META[st].dot}`} />
                <span>{STATUS_META[st].label}</span>
              </button>
            ))}
          </div>
          <input
            type="text"
            value={summary}
            onChange={(e) => setSummary(e.target.value)}
            placeholder="1-line checkpoint summary..."
            className="mb-2 w-full rounded border border-border bg-background px-2 py-1 text-xs text-foreground outline-none focus:border-primary"
            onKeyDown={(e) => {
              if (e.key === "Enter") void handleSave();
            }}
          />
          {error && <div className="mb-2 text-[11px] text-destructive">{error}</div>}
          <div className="flex justify-end gap-1.5">
            <button
              type="button"
              onClick={() => setOpen(false)}
              className="rounded px-2 py-1 text-[11px] text-muted-foreground hover:text-foreground"
            >
              Cancel
            </button>
            <button
              type="button"
              onClick={() => void handleSave()}
              disabled={saving}
              className="inline-flex items-center gap-1 rounded bg-primary px-2.5 py-1 text-[11px] font-medium text-primary-foreground hover:opacity-90 disabled:opacity-50"
            >
              <CheckIcon className="h-3 w-3" />
              {saving ? "Saving..." : "Save"}
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
