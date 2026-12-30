import { CheckCircle2Icon, CircleIcon, PauseIcon, PlayIcon, SquareIcon, TargetIcon } from "lucide-react";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";

export type GoalPursuitStatus = "active" | "paused" | "completed" | "failed";

export interface GoalPursuitCriterion {
  readonly id?: string;
  readonly label: string;
  readonly done: boolean;
}

export interface GoalPursuitState {
  readonly title: string;
  readonly status: GoalPursuitStatus;
  readonly iteration?: number;
  readonly maxIterations?: number;
  readonly criteria?: readonly GoalPursuitCriterion[];
  readonly lastCheck?: string;
  readonly tokensUsed?: number;
  readonly tokenBudget?: number | null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function normalizeStatus(raw: unknown): GoalPursuitStatus {
  if (typeof raw !== "string") return "active";
  switch (raw.toLowerCase()) {
    case "paused":
      return "paused";
    case "completed":
    case "done":
    case "succeeded":
      return "completed";
    case "failed":
    case "error":
    case "stopped":
      return "failed";
    default:
      return "active";
  }
}

function normalizeCriteria(raw: unknown): GoalPursuitCriterion[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const items: GoalPursuitCriterion[] = [];
  for (const entry of raw) {
    if (typeof entry === "string" && entry.trim()) {
      items.push({ label: entry.trim(), done: false });
    } else if (isRecord(entry)) {
      const label =
        typeof entry.label === "string"
          ? entry.label
          : typeof entry.title === "string"
            ? entry.title
            : typeof entry.text === "string"
              ? entry.text
              : "";
      if (!label.trim()) continue;
      items.push({
        ...(typeof entry.id === "string" ? { id: entry.id } : {}),
        label: label.trim(),
        done: entry.done === true || entry.completed === true || entry.passed === true,
      });
    }
  }
  return items.length > 0 ? items : undefined;
}

/**
 * Normalizes a live `goal_update`, `goal_state`, or `OrchestrationV2ProviderGoal`
 * payload into a `GoalPursuitState` suitable for rendering in `GoalPursuitCard`.
 */
export function normalizeGoalPursuitState(raw: unknown): GoalPursuitState | null {
  if (!isRecord(raw)) return null;
  const payload = isRecord(raw.goal) ? raw.goal : raw;
  const title =
    typeof payload.title === "string" && payload.title.trim()
      ? payload.title.trim()
      : typeof payload.objective === "string" && payload.objective.trim()
        ? payload.objective.trim()
        : "";
  if (!title) return null;

  const iteration =
    typeof payload.iteration === "number"
      ? payload.iteration
      : typeof payload.checks === "number"
        ? payload.checks
        : undefined;
  const maxIterations =
    typeof payload.maxIterations === "number"
      ? payload.maxIterations
      : typeof payload.max_iterations === "number"
        ? payload.max_iterations
        : undefined;
  const lastCheck =
    typeof payload.lastCheck === "string"
      ? payload.lastCheck
      : typeof payload.last_check === "string"
        ? payload.last_check
        : undefined;
  const tokensUsed =
    typeof payload.tokensUsed === "number"
      ? payload.tokensUsed
      : typeof payload.tokens_used === "number"
        ? payload.tokens_used
        : undefined;
  const tokenBudget =
    payload.tokenBudget === null || payload.token_budget === null
      ? null
      : typeof payload.tokenBudget === "number"
        ? payload.tokenBudget
        : typeof payload.token_budget === "number"
          ? payload.token_budget
          : undefined;
  const criteria = normalizeCriteria(payload.criteria ?? payload.checklist);

  return {
    title,
    status: normalizeStatus(payload.status),
    ...(iteration !== undefined ? { iteration } : {}),
    ...(maxIterations !== undefined ? { maxIterations } : {}),
    ...(criteria ? { criteria } : {}),
    ...(lastCheck ? { lastCheck } : {}),
    ...(tokensUsed !== undefined ? { tokensUsed } : {}),
    ...(tokenBudget !== undefined ? { tokenBudget } : {}),
  };
}

function statusBadgeVariant(
  status: GoalPursuitStatus,
): "default" | "secondary" | "success" | "error" | "warning" {
  switch (status) {
    case "active":
      return "default";
    case "paused":
      return "warning";
    case "completed":
      return "success";
    case "failed":
      return "error";
  }
}

export interface GoalPursuitCardProps {
  readonly goal: GoalPursuitState | Record<string, unknown> | null | undefined;
  readonly busy?: boolean;
  readonly onPause?: () => void | Promise<void>;
  readonly onResume?: () => void | Promise<void>;
  readonly onStop?: () => void | Promise<void>;
}

export function GoalPursuitCard({
  goal,
  busy = false,
  onPause,
  onResume,
  onStop,
}: GoalPursuitCardProps) {
  const state = normalizeGoalPursuitState(goal);
  if (!state) return null;

  const isActive = state.status === "active";
  const isPaused = state.status === "paused";
  const isTerminal = state.status === "completed" || state.status === "failed";

  const progressPct =
    state.iteration !== undefined &&
    state.maxIterations !== undefined &&
    state.maxIterations > 0
      ? Math.min(100, Math.round((state.iteration / state.maxIterations) * 100))
      : null;

  const completedCriteria = state.criteria?.filter((c) => c.done).length ?? 0;
  const totalCriteria = state.criteria?.length ?? 0;

  return (
    <div
      data-goal-pursuit-card=""
      data-goal-status={state.status}
      className="rounded-xl border border-border/80 bg-card/80 px-3.5 py-3 text-xs"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2">
          <TargetIcon className="size-4 shrink-0 text-primary" aria-hidden="true" />
          <span className="truncate font-medium text-foreground">{state.title}</span>
          <Badge variant={statusBadgeVariant(state.status)} size="sm" data-goal-status-badge="">
            {state.status}
          </Badge>
        </div>

        {!isTerminal ? (
          <div className="flex shrink-0 items-center gap-1.5">
            {isPaused ? (
              <Button
                size="xs"
                variant="outline"
                disabled={busy}
                onClick={() => void onResume?.()}
              >
                <PlayIcon className="size-3" aria-hidden="true" />
                Resume
              </Button>
            ) : isActive ? (
              <Button
                size="xs"
                variant="outline"
                disabled={busy}
                onClick={() => void onPause?.()}
              >
                <PauseIcon className="size-3" aria-hidden="true" />
                Pause
              </Button>
            ) : null}
            <Button
              size="xs"
              variant="ghost"
              disabled={busy}
              onClick={() => void onStop?.()}
            >
              <SquareIcon className="size-3" aria-hidden="true" />
              Stop
            </Button>
          </div>
        ) : null}
      </div>

      {state.iteration !== undefined || state.tokensUsed !== undefined ? (
        <div className="mt-2 flex flex-col gap-1.5">
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-muted-foreground">
            {state.iteration !== undefined ? (
              <span data-goal-iteration="">
                {state.maxIterations !== undefined
                  ? `Iteration ${state.iteration} / ${state.maxIterations}`
                  : `Iteration ${state.iteration}`}
              </span>
            ) : null}
            {totalCriteria > 0 ? (
              <span data-goal-criteria-summary="">
                {completedCriteria} / {totalCriteria} criteria met
              </span>
            ) : null}
            {state.tokensUsed !== undefined ? (
              <span>
                {state.tokenBudget && state.tokenBudget > 0
                  ? `${state.tokensUsed.toLocaleString()} / ${state.tokenBudget.toLocaleString()} tokens`
                  : `${state.tokensUsed.toLocaleString()} tokens`}
              </span>
            ) : null}
          </div>
          {progressPct !== null ? (
            <div className="h-1.5 w-full overflow-hidden rounded-full bg-muted">
              <div
                className="h-full rounded-full bg-primary transition-[width]"
                style={{ width: `${progressPct}%` }}
                data-goal-progress-bar=""
              />
            </div>
          ) : null}
        </div>
      ) : null}

      {state.criteria && state.criteria.length > 0 ? (
        <ul className="mt-2.5 flex flex-col gap-1" data-goal-criteria-list="">
          {state.criteria.map((criterion, index) => (
            <li
              key={criterion.id ?? `${criterion.label}-${index}`}
              className="flex items-start gap-1.5 text-muted-foreground"
            >
              {criterion.done ? (
                <CheckCircle2Icon
                  className="mt-0.5 size-3.5 shrink-0 text-success"
                  aria-hidden="true"
                />
              ) : (
                <CircleIcon className="mt-0.5 size-3.5 shrink-0 opacity-60" aria-hidden="true" />
              )}
              <span className={criterion.done ? "line-through opacity-75" : "text-foreground"}>
                {criterion.label}
              </span>
            </li>
          ))}
        </ul>
      ) : null}

      {state.lastCheck ? (
        <p className="mt-2 text-muted-foreground" data-goal-last-check="">
          Last check: {state.lastCheck}
        </p>
      ) : null}
    </div>
  );
}
