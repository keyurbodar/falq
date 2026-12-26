import * as Schema from "effect/Schema";
import {
  GitStackedAction,
  TrimmedNonEmptyStringSchema,
  GitPullRequestReference,
  GitFilePath,
  GitCommandError,
  GitActionProgressPhase,
} from "./gitCore.ts";
import {
  GitRefName,
  NonBlankString,
  PositiveInt,
  NonNegativeInt,
  TrimmedNonEmptyString,
  ForwardCompatibleOptional,
} from "./baseSchemas.ts";
import { VcsDriverKind } from "./vcs.ts";
import { SourceControlProviderInfo, SourceControlProviderError } from "./sourceControl.ts";
import * as Effect from "effect/Effect";

const GIT_LIST_BRANCHES_MAX_LIMIT = 200;
export const GitActionProgressKind = /* @__PURE__ */ Schema.Literals([
  "action_started",
  "phase_started",
  "hook_started",
  "hook_output",
  "hook_finished",
  "action_finished",
  "action_failed",
]);
export type GitActionProgressKind = typeof GitActionProgressKind.Type;
export const GitActionProgressStream = /* @__PURE__ */ Schema.Literals(["stdout", "stderr"]);
export type GitActionProgressStream = typeof GitActionProgressStream.Type;
const GitCommitStepStatus = /* @__PURE__ */ Schema.Literals([
  "created",
  "skipped_no_changes",
  "skipped_not_requested",
]);
const GitPushStepStatus = /* @__PURE__ */ Schema.Literals([
  "pushed",
  "skipped_not_requested",
  "skipped_up_to_date",
]);
const GitBranchStepStatus = /* @__PURE__ */ Schema.Literals(["created", "skipped_not_requested"]);
const GitPrStepStatus = /* @__PURE__ */ Schema.Literals([
  "created",
  "opened_existing",
  "skipped_not_requested",
]);
const VcsStatusChangeRequestState = /* @__PURE__ */ Schema.Literals(["open", "closed", "merged"]);
const GitPullRequestState = /* @__PURE__ */ Schema.Literals(["open", "closed", "merged"]);
export const GitRunStackedActionToastRunAction = /* @__PURE__ */ Schema.Struct({
  kind: GitStackedAction,
});
export type GitRunStackedActionToastRunAction = typeof GitRunStackedActionToastRunAction.Type;
const GitRunStackedActionToastCta = /* @__PURE__ */ (() =>
  Schema.Union([
    Schema.Struct({
      kind: Schema.Literal("none"),
    }),
    Schema.Struct({
      kind: Schema.Literal("open_pr"),
      label: TrimmedNonEmptyStringSchema,
      url: Schema.String,
    }),
    Schema.Struct({
      kind: Schema.Literal("run_action"),
      label: TrimmedNonEmptyStringSchema,
      action: GitRunStackedActionToastRunAction,
    }),
  ]))();
export type GitRunStackedActionToastCta = typeof GitRunStackedActionToastCta.Type;
const GitRunStackedActionToast = /* @__PURE__ */ (() =>
  Schema.Struct({
    title: TrimmedNonEmptyStringSchema,
    description: Schema.optional(TrimmedNonEmptyStringSchema),
    cta: GitRunStackedActionToastCta,
  }))();
export type GitRunStackedActionToast = typeof GitRunStackedActionToast.Type;

export const VcsRef = /* @__PURE__ */ (() =>
  Schema.Struct({
    name: GitRefName,
    isRemote: Schema.optional(Schema.Boolean),
    remoteName: Schema.optional(GitRefName),
    // Full Git ref, for example refs/remotes/origin/feature.
    upstreamRef: Schema.optional(GitRefName),
    current: Schema.Boolean,
    isDefault: Schema.Boolean,
    worktreePath: NonBlankString.pipe(Schema.NullOr),
  }))();
export type VcsRef = typeof VcsRef.Type;

const VcsWorktree = /* @__PURE__ */ Schema.Struct({
  path: NonBlankString,
  refName: GitRefName,
});
const GitResolvedPullRequest = /* @__PURE__ */ Schema.Struct({
  number: PositiveInt,
  title: TrimmedNonEmptyStringSchema,
  url: Schema.String,
  baseBranch: GitRefName,
  headBranch: GitRefName,
  state: GitPullRequestState,
});
export type GitResolvedPullRequest = typeof GitResolvedPullRequest.Type;

export const VcsStatusInput = /* @__PURE__ */ Schema.Struct({
  cwd: NonBlankString,
});
export type VcsStatusInput = typeof VcsStatusInput.Type;

export const VcsBranchStatus = /* @__PURE__ */ (() =>
  Schema.Struct({
    refName: Schema.NullOr(Schema.String),
    /** Absent from older servers, where a removed checkout looks like a detached HEAD. */
    isRepo: Schema.optional(Schema.Boolean),
  }))();
export type VcsBranchStatus = typeof VcsBranchStatus.Type;

export const VcsStatusSubscriptionInput = /* @__PURE__ */ (() =>
  Schema.Struct({
    ...VcsStatusInput.fields,
    /** Passive observers receive cached remote status without retaining its refresh loop. */
    includeRemote: Schema.optional(Schema.Boolean),
    /** Omit `workingTree.files` from stream payloads; summary counts and digest remain. */
    omitWorkingTreeFiles: Schema.optional(Schema.Boolean),
  }))();
export type VcsStatusSubscriptionInput = typeof VcsStatusSubscriptionInput.Type;

export const VcsPullInput = /* @__PURE__ */ Schema.Struct({
  cwd: NonBlankString,
});
export type VcsPullInput = typeof VcsPullInput.Type;

export const VcsListRefsInput = /* @__PURE__ */ (() =>
  Schema.Struct({
    cwd: NonBlankString,
    query: Schema.optional(GitRefName.check(Schema.isMaxLength(4_096))),
    cursor: Schema.optional(NonNegativeInt),
    includeMatchingRemoteRefs: Schema.optional(Schema.Boolean),
    refKind: Schema.optional(Schema.Literals(["all", "local", "remote"])),
    refresh: Schema.optional(Schema.Boolean),
    limit: Schema.optional(
      PositiveInt.check(Schema.isLessThanOrEqualTo(GIT_LIST_BRANCHES_MAX_LIMIT)),
    ),
  }))();
export type VcsListRefsInput = typeof VcsListRefsInput.Type;

export const VcsCreateWorktreeInput = /* @__PURE__ */ (() =>
  Schema.Struct({
    cwd: NonBlankString,
    refName: GitRefName,
    newRefName: Schema.optional(GitRefName),
    baseRefName: Schema.optional(GitRefName),
    path: Schema.NullOr(NonBlankString),
  }))();
export type VcsCreateWorktreeInput = typeof VcsCreateWorktreeInput.Type;

export const GitPullRequestRefInput = /* @__PURE__ */ Schema.Struct({
  cwd: NonBlankString,
  reference: GitPullRequestReference,
});
export type GitPullRequestRefInput = typeof GitPullRequestRefInput.Type;

export const VcsRemoveWorktreeInput = /* @__PURE__ */ (() =>
  Schema.Struct({
    cwd: NonBlankString,
    path: NonBlankString,
    force: Schema.optional(Schema.Boolean),
  }))();
export type VcsRemoveWorktreeInput = typeof VcsRemoveWorktreeInput.Type;

export const VcsCreateRefInput = /* @__PURE__ */ (() =>
  Schema.Struct({
    cwd: NonBlankString,
    refName: GitRefName,
    switchRef: Schema.optional(Schema.Boolean),
  }))();
export type VcsCreateRefInput = typeof VcsCreateRefInput.Type;

export const VcsCreateRefResult = /* @__PURE__ */ Schema.Struct({
  refName: GitRefName,
});
export type VcsCreateRefResult = typeof VcsCreateRefResult.Type;

export const VcsSwitchRefInput = /* @__PURE__ */ Schema.Struct({
  cwd: NonBlankString,
  refName: GitRefName,
});
export type VcsSwitchRefInput = typeof VcsSwitchRefInput.Type;

export const VcsInitInput = /* @__PURE__ */ (() =>
  Schema.Struct({
    cwd: NonBlankString,
    kind: Schema.optional(VcsDriverKind),
  }))();
export type VcsInitInput = typeof VcsInitInput.Type;

const VcsStatusChangeRequest = /* @__PURE__ */ (() =>
  Schema.Struct({
    number: PositiveInt,
    title: TrimmedNonEmptyStringSchema,
    url: Schema.String,
    baseRef: GitRefName,
    headRef: GitRefName,
    state: VcsStatusChangeRequestState,
    isDraft: Schema.optional(Schema.Boolean),
    updatedAt: Schema.optional(Schema.NullOr(Schema.String)),
  }))();

const VcsStatusLocalShape = /* @__PURE__ */ (() => ({
  isRepo: Schema.Boolean,
  sourceControlProvider: Schema.optional(SourceControlProviderInfo),
  hasPrimaryRemote: Schema.Boolean,
  isDefaultRef: Schema.Boolean,
  refName: Schema.NullOr(GitRefName),
  headSha: Schema.optional(TrimmedNonEmptyString),
  hasWorkingTreeChanges: Schema.Boolean,
  workingTree: Schema.Struct({
    // Absolute worktree root on the environment that every files[].path is
    // relative to. Absent when the server could not resolve it.
    rootPath: Schema.optional(GitFilePath),
    files: Schema.Array(
      Schema.Struct({
        path: GitFilePath,
        insertions: NonNegativeInt,
        deletions: NonNegativeInt,
      }),
    ),
    filesOmitted: Schema.optional(Schema.Boolean),
    fileCount: Schema.optional(NonNegativeInt),
    filesDigest: Schema.optional(TrimmedNonEmptyString),
    insertions: NonNegativeInt,
    deletions: NonNegativeInt,
  }),
  branchChanges: Schema.optional(
    Schema.Struct({
      baseRef: Schema.NullOr(GitRefName),
      insertions: NonNegativeInt,
      deletions: NonNegativeInt,
    }),
  ),
}))();

const VcsStatusRemoteShape = /* @__PURE__ */ (() => ({
  hasUpstream: Schema.Boolean,
  aheadCount: NonNegativeInt,
  behindCount: NonNegativeInt,
  aheadOfDefaultCount: Schema.optional(NonNegativeInt),
  pr: Schema.NullOr(VcsStatusChangeRequest),
  // Changes when the server sees the repository's refs move, including by a background fetch.
  refsRevision: Schema.optional(NonNegativeInt),
}))();

export const VcsStatusLocalResult = /* @__PURE__ */ Schema.Struct(VcsStatusLocalShape);
export type VcsStatusLocalResult = typeof VcsStatusLocalResult.Type;

export const VcsStatusRemoteResult = /* @__PURE__ */ Schema.Struct(VcsStatusRemoteShape);
export type VcsStatusRemoteResult = typeof VcsStatusRemoteResult.Type;

export const VcsStatusResult = /* @__PURE__ */ (() =>
  Schema.Struct({
    ...VcsStatusLocalShape,
    ...VcsStatusRemoteShape,
  }))();
export type VcsStatusResult = typeof VcsStatusResult.Type;

export const VcsRefreshStatusResult = /* @__PURE__ */ (() =>
  Schema.Struct({
    ...VcsStatusResult.fields,
    // Digest of the repository's refs after the refresh; absent when they could not be read.
    refsDigest: Schema.optional(TrimmedNonEmptyString),
  }))();
export type VcsRefreshStatusResult = typeof VcsRefreshStatusResult.Type;

const VcsRefreshStatusOmittedResult = /* @__PURE__ */ (() =>
  Schema.Struct({
    omitted: Schema.Literal(true),
    refsDigest: Schema.optional(TrimmedNonEmptyString),
  }))();

export const VcsRefreshStatusResponse = /* @__PURE__ */ Schema.Union([
  VcsRefreshStatusResult,
  VcsRefreshStatusOmittedResult,
]);
export type VcsRefreshStatusResponse = typeof VcsRefreshStatusResponse.Type;

export const VcsStatusStreamEvent = /* @__PURE__ */ (() =>
  Schema.Union([
    Schema.TaggedStruct("snapshot", {
      local: VcsStatusLocalResult,
      remote: Schema.NullOr(VcsStatusRemoteResult),
    }),
    Schema.TaggedStruct("localUpdated", {
      local: VcsStatusLocalResult,
    }),
    Schema.TaggedStruct("remoteUpdated", {
      remote: Schema.NullOr(VcsStatusRemoteResult),
    }),
  ]))();
export type VcsStatusStreamEvent = typeof VcsStatusStreamEvent.Type;

export const VcsListRefsResult = /* @__PURE__ */ (() =>
  Schema.Struct({
    isAtRepositoryRoot: Schema.optional(Schema.Boolean),
    refs: Schema.Array(VcsRef),
    isRepo: Schema.Boolean,
    hasPrimaryRemote: Schema.Boolean,
    nextCursor: NonNegativeInt.pipe(Schema.NullOr),
    totalCount: NonNegativeInt,
  }))();
export type VcsListRefsResult = typeof VcsListRefsResult.Type;

export const VcsCreateWorktreeResult = /* @__PURE__ */ Schema.Struct({
  worktree: VcsWorktree,
});
export type VcsCreateWorktreeResult = typeof VcsCreateWorktreeResult.Type;

export const GitResolvePullRequestResult = /* @__PURE__ */ Schema.Struct({
  pullRequest: GitResolvedPullRequest,
});
export type GitResolvePullRequestResult = typeof GitResolvePullRequestResult.Type;

export const GitPreparePullRequestThreadResult = /* @__PURE__ */ (() =>
  Schema.Struct({
    pullRequest: GitResolvedPullRequest,
    branch: GitRefName,
    worktreePath: NonBlankString.pipe(Schema.NullOr),
    /** False when local commits or edits prevented a reused worktree from reaching the PR head. */
    isOnPullRequestHead: Schema.Boolean.pipe(Schema.withDecodingDefaultKey(Effect.succeed(true))),
  }))();
export type GitPreparePullRequestThreadResult = typeof GitPreparePullRequestThreadResult.Type;

export const VcsSwitchRefResult = /* @__PURE__ */ (() =>
  Schema.Struct({
    refName: Schema.NullOr(GitRefName),
  }))();
export type VcsSwitchRefResult = typeof VcsSwitchRefResult.Type;

export const GitRunStackedActionResult = /* @__PURE__ */ (() =>
  Schema.Struct({
    action: GitStackedAction,
    branch: Schema.Struct({
      status: GitBranchStepStatus,
      name: Schema.optional(GitRefName),
    }),
    commit: Schema.Struct({
      status: GitCommitStepStatus,
      commitSha: Schema.optional(TrimmedNonEmptyStringSchema),
      subject: Schema.optional(TrimmedNonEmptyStringSchema),
    }),
    push: Schema.Struct({
      status: GitPushStepStatus,
      branch: Schema.optional(GitRefName),
      upstreamBranch: Schema.optional(GitRefName),
      setUpstream: Schema.optional(Schema.Boolean),
    }),
    pr: Schema.Struct({
      status: GitPrStepStatus,
      url: Schema.optional(Schema.String),
      number: Schema.optional(PositiveInt),
      baseBranch: Schema.optional(GitRefName),
      headBranch: Schema.optional(GitRefName),
      title: Schema.optional(TrimmedNonEmptyStringSchema),
    }),
    toast: GitRunStackedActionToast,
  }))();
export type GitRunStackedActionResult = typeof GitRunStackedActionResult.Type;

export const VcsPullResult = /* @__PURE__ */ (() =>
  Schema.Struct({
    status: Schema.Literals(["pulled", "skipped_up_to_date"]),
    refName: GitRefName,
    upstreamRef: GitRefName.pipe(Schema.NullOr),
  }))();
export type VcsPullResult = typeof VcsPullResult.Type;

export class TextGenerationError
  extends /* @__PURE__ */ (() =>
    Schema.TaggedError<TextGenerationError>()("TextGenerationError", {
      operation: Schema.String,
      detail: Schema.String,
      cause: Schema.optional(Schema.Defect()),
    }))()
{
  override get message(): string {
    return `Text generation failed in ${this.operation}: ${this.detail}`;
  }
}

/** Why GitManager, not the host, refused to open a pull request. Reported in analytics. */
export const GitManagerFailureReason = /* @__PURE__ */ Schema.Literals([
  "branch-missing",
  "branch-not-checked-out",
  "worktree-stale",
  "head-moved",
  "detached-head",
  "head-is-base",
  "not-pushed",
  "unpushed-commits",
  "push-failed",
  "upstream-not-recorded",
  "push-hooks-unreadable",
  "private-unsupported",
  "body-not-written",
]);
export type GitManagerFailureReason = typeof GitManagerFailureReason.Type;

export class GitManagerError
  extends /* @__PURE__ */ (() =>
    Schema.TaggedError<GitManagerError>()("GitManagerError", {
      operation: Schema.String,
      cwd: Schema.String,
      reason: ForwardCompatibleOptional(GitManagerFailureReason),
      detail: Schema.String,
      cause: Schema.optional(Schema.Defect()),
    }))()
{
  override get message(): string {
    return `Git manager failed in ${this.operation}: ${this.detail}`;
  }
}

export class GitPullRequestMaterializationError
  extends /* @__PURE__ */ (() =>
    Schema.TaggedError<GitPullRequestMaterializationError>()("GitPullRequestMaterializationError", {
      cwd: NonBlankString,
      pullRequestNumber: PositiveInt,
      headRepository: Schema.NullOr(TrimmedNonEmptyStringSchema),
      headBranch: GitRefName,
      localBranch: GitRefName,
      cause: Schema.Defect(),
    }))()
{
  override get message(): string {
    return `Failed to materialize pull request #${this.pullRequestNumber} branch ${this.headBranch} as ${this.localBranch}.`;
  }
}

export const GitManagerServiceError = /* @__PURE__ */ Schema.Union([
  GitManagerError,
  GitPullRequestMaterializationError,
  GitCommandError,
  SourceControlProviderError,
  TextGenerationError,
]);
export type GitManagerServiceError = typeof GitManagerServiceError.Type;

const GitActionProgressBase = /* @__PURE__ */ Schema.Struct({
  actionId: TrimmedNonEmptyStringSchema,
  cwd: NonBlankString,
  action: GitStackedAction,
});

const GitActionStartedEvent = /* @__PURE__ */ (() =>
  Schema.Struct({
    ...GitActionProgressBase.fields,
    kind: Schema.Literal("action_started"),
    phases: Schema.Array(GitActionProgressPhase),
  }))();
const GitActionPhaseStartedEvent = /* @__PURE__ */ (() =>
  Schema.Struct({
    ...GitActionProgressBase.fields,
    kind: Schema.Literal("phase_started"),
    phase: GitActionProgressPhase,
    label: TrimmedNonEmptyStringSchema,
    createdBranch: Schema.optional(GitRefName),
  }))();
const GitActionHookStartedEvent = /* @__PURE__ */ (() =>
  Schema.Struct({
    ...GitActionProgressBase.fields,
    kind: Schema.Literal("hook_started"),
    hookName: TrimmedNonEmptyStringSchema,
  }))();
const GitActionHookOutputEvent = /* @__PURE__ */ (() =>
  Schema.Struct({
    ...GitActionProgressBase.fields,
    kind: Schema.Literal("hook_output"),
    hookName: Schema.NullOr(TrimmedNonEmptyStringSchema),
    stream: GitActionProgressStream,
    text: TrimmedNonEmptyStringSchema,
  }))();
const GitActionHookFinishedEvent = /* @__PURE__ */ (() =>
  Schema.Struct({
    ...GitActionProgressBase.fields,
    kind: Schema.Literal("hook_finished"),
    hookName: TrimmedNonEmptyStringSchema,
    exitCode: Schema.NullOr(Schema.Int),
    durationMs: Schema.NullOr(NonNegativeInt),
  }))();
const GitActionFinishedEvent = /* @__PURE__ */ (() =>
  Schema.Struct({
    ...GitActionProgressBase.fields,
    kind: Schema.Literal("action_finished"),
    result: GitRunStackedActionResult,
  }))();
const GitActionFailedEvent = /* @__PURE__ */ (() =>
  Schema.Struct({
    ...GitActionProgressBase.fields,
    kind: Schema.Literal("action_failed"),
    phase: Schema.NullOr(GitActionProgressPhase),
    message: TrimmedNonEmptyStringSchema,
    createdBranch: Schema.optional(GitRefName),
  }))();

export const GitActionProgressEvent = /* @__PURE__ */ Schema.Union([
  GitActionStartedEvent,
  GitActionPhaseStartedEvent,
  GitActionHookStartedEvent,
  GitActionHookOutputEvent,
  GitActionHookFinishedEvent,
  GitActionFinishedEvent,
  GitActionFailedEvent,
]);
export type GitActionProgressEvent = typeof GitActionProgressEvent.Type;
