import * as Schema from "effect/Schema";

import {
  GitRefName,
  IsoDateTime,
  NonNegativeInt,
  ThreadId,
  TrimmedNonEmptyString,
} from "./baseSchemas.ts";

/** Producers clamp free text to these before publishing so encoding never fails. */
export const WORKTREE_SETUP_DETAIL_MAX_LENGTH = 200;
export const WORKTREE_SETUP_TAIL_LINE_MAX_LENGTH = 400;
export const WORKTREE_SETUP_ERROR_MAX_LENGTH = 1000;

export const WorktreeSetupStageId = /* @__PURE__ */ Schema.Literals([
  "check-project",
  "fetch",
  "checkout",
  "submodules",
  "setup-script",
  "agent",
]);
export type WorktreeSetupStageId = typeof WorktreeSetupStageId.Type;

export const WorktreeSetupStageStatus = /* @__PURE__ */ Schema.Literals([
  "pending",
  "running",
  "done",
  "skipped",
  "warning",
  "failed",
]);
export type WorktreeSetupStageStatus = typeof WorktreeSetupStageStatus.Type;

export const WorktreeSetupStage = /* @__PURE__ */ (() =>
  Schema.Struct({
    id: WorktreeSetupStageId,
    status: WorktreeSetupStageStatus,
    startedAt: Schema.NullOr(IsoDateTime),
    endedAt: Schema.NullOr(IsoDateTime),
    percent: Schema.NullOr(Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 100 }))),
    detail: Schema.NullOr(
      Schema.String.check(Schema.isMaxLength(WORKTREE_SETUP_DETAIL_MAX_LENGTH)),
    ),
    tail: Schema.Array(
      Schema.String.check(Schema.isMaxLength(WORKTREE_SETUP_TAIL_LINE_MAX_LENGTH)),
    ),
  }))();
export type WorktreeSetupStage = typeof WorktreeSetupStage.Type;

export const WorktreeSetupPhase = /* @__PURE__ */ Schema.Literals([
  "running",
  "done",
  "failed",
  "cancelled",
]);
export type WorktreeSetupPhase = typeof WorktreeSetupPhase.Type;

export const WorktreeSetupSnapshot = /* @__PURE__ */ (() =>
  Schema.Struct({
    threadId: ThreadId,
    phase: WorktreeSetupPhase,
    startedAt: IsoDateTime,
    endedAt: Schema.NullOr(IsoDateTime),
    branch: Schema.NullOr(GitRefName),
    baseRef: Schema.NullOr(GitRefName),
    worktreePath: Schema.NullOr(TrimmedNonEmptyString),
    setupScript: Schema.NullOr(
      Schema.Struct({
        name: TrimmedNonEmptyString,
        command: TrimmedNonEmptyString,
        terminalId: TrimmedNonEmptyString,
      }),
    ),
    stages: Schema.Array(WorktreeSetupStage),
    error: Schema.NullOr(Schema.String.check(Schema.isMaxLength(WORKTREE_SETUP_ERROR_MAX_LENGTH))),
    sequence: NonNegativeInt,
    // Orders snapshots only within one attempt; sequences can restart across attempts.
    attemptId: Schema.optionalKey(TrimmedNonEmptyString),
  }))();
export type WorktreeSetupSnapshot = typeof WorktreeSetupSnapshot.Type;

export const WorktreeSetupSubscribeInput = /* @__PURE__ */ (() =>
  Schema.Struct({
    threadId: ThreadId,
    // Older subscribers reject the entire snapshot if it contains an unknown stage.
    includeProjectCheck: Schema.optionalKey(Schema.Boolean),
  }))();
export type WorktreeSetupSubscribeInput = typeof WorktreeSetupSubscribeInput.Type;

export const WorktreeSetupStreamEvent = /* @__PURE__ */ Schema.NullOr(WorktreeSetupSnapshot);
export type WorktreeSetupStreamEvent = typeof WorktreeSetupStreamEvent.Type;

export const WorktreeSetupCancelInput = /* @__PURE__ */ Schema.Struct({
  threadId: ThreadId,
});
export type WorktreeSetupCancelInput = typeof WorktreeSetupCancelInput.Type;

export const WorktreeSetupCancelResult = /* @__PURE__ */ Schema.Struct({
  cancelled: Schema.Boolean,
});
export type WorktreeSetupCancelResult = typeof WorktreeSetupCancelResult.Type;

export const WORKTREE_SETUP_STAGE_ORDER: ReadonlyArray<WorktreeSetupStageId> = [
  "fetch",
  "checkout",
  "submodules",
  "setup-script",
  "agent",
];

export function pendingWorktreeSetupStage(id: WorktreeSetupStageId): WorktreeSetupStage {
  return {
    id,
    status: "pending",
    startedAt: null,
    endedAt: null,
    percent: null,
    detail: null,
    tail: [],
  };
}

export function worktreeSetupStageLabel(id: WorktreeSetupStageId): string {
  switch (id) {
    case "check-project":
      return "Check project and base branch";
    case "fetch":
      return "Fetch base branch";
    case "checkout":
      return "Check out files";
    case "submodules":
      return "Init submodules";
    case "setup-script":
      return "Run setup script";
    case "agent":
      return "Start agent";
  }
}
