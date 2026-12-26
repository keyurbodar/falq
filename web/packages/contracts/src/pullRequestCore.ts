import * as Schema from "effect/Schema";
import {
  TrimmedNonEmptyString,
  PositiveInt,
  IsoDateTime,
  NonNegativeInt,
  ForwardCompatibleArray,
  GitRefName,
  ProjectId,
  ThreadId,
} from "./baseSchemas.ts";
import { SourceControlProviderKind, SourceControlFailureReason } from "./sourceControl.ts";
import * as Effect from "effect/Effect";
import * as HttpServerRespondable from "effect/http/HttpServerRespondable";
import * as HttpServerResponse from "effect/http/HttpServerResponse";

export const PullRequestState = /* @__PURE__ */ Schema.Literals(["open", "closed", "merged"]);
export type PullRequestState = typeof PullRequestState.Type;

export const PullRequestReviewDecision = /* @__PURE__ */ Schema.Literals([
  "approved",
  "changes-requested",
  "review-required",
]);
export type PullRequestReviewDecision = typeof PullRequestReviewDecision.Type;

export const PullRequestChecksState = /* @__PURE__ */ Schema.Literals([
  "passing",
  "failing",
  "pending",
]);
export type PullRequestChecksState = typeof PullRequestChecksState.Type;

export const PullRequestMergeability = /* @__PURE__ */ Schema.Literals([
  "mergeable",
  "conflicting",
  "unknown",
]);
export type PullRequestMergeability = typeof PullRequestMergeability.Type;

/** `fast-forward` refuses unless the head contains the base, where `rebase` rewrites the branch onto it. */
export const PullRequestMergeMethod = /* @__PURE__ */ Schema.Literals([
  "merge",
  "squash",
  "rebase",
  "fast-forward",
]);
export type PullRequestMergeMethod = typeof PullRequestMergeMethod.Type;

export const PullRequestAction = /* @__PURE__ */ Schema.Literals([
  "merge",
  "ready",
  "draft",
  "close",
  "reopen",
  "delete-branch",
  "update-branch",
  "enable-auto-merge",
  "disable-auto-merge",
  "revert",
  "approve-workflows",
]);
export type PullRequestAction = typeof PullRequestAction.Type;

export const PullRequestUpdateMethod = /* @__PURE__ */ Schema.Literals(["merge", "rebase"]);
export type PullRequestUpdateMethod = typeof PullRequestUpdateMethod.Type;

export const PullRequestBaseComparison = /* @__PURE__ */ Schema.Literals([
  "up-to-date",
  "behind",
  "unknown",
]);
export type PullRequestBaseComparison = typeof PullRequestBaseComparison.Type;

export const PullRequestActor = /* @__PURE__ */ (() =>
  Schema.Struct({
    isBot: Schema.optional(Schema.Boolean),
    login: TrimmedNonEmptyString,
    name: Schema.NullOr(Schema.String),
    avatarUrl: Schema.NullOr(Schema.String),
  }))();
export type PullRequestActor = typeof PullRequestActor.Type;

export const PullRequestLabel = /* @__PURE__ */ (() =>
  Schema.Struct({
    name: TrimmedNonEmptyString,
    color: Schema.NullOr(Schema.String),
    description: Schema.optional(Schema.NullOr(Schema.String)),
  }))();
export type PullRequestLabel = typeof PullRequestLabel.Type;

export const PullRequestCheckStatus = /* @__PURE__ */ Schema.Literals([
  "pending",
  "action-required",
  "success",
  "failure",
  "skipped",
  "neutral",
  "cancelled",
]);
export type PullRequestCheckStatus = typeof PullRequestCheckStatus.Type;

export const PullRequestCheck = /* @__PURE__ */ (() =>
  Schema.Struct({
    name: TrimmedNonEmptyString,
    status: PullRequestCheckStatus,
    description: Schema.NullOr(Schema.String),
    url: Schema.NullOr(Schema.String),
    required: Schema.optional(Schema.Boolean),
    /**
     * Not a check: it stands for ones the host could not list, such as workflow runs awaiting
     * approval when that read fails, so nothing waits on it or counts it as passing.
     */
    placeholder: Schema.optional(Schema.Boolean),
  }))();
export type PullRequestCheck = typeof PullRequestCheck.Type;

export const PullRequestReactionContent = /* @__PURE__ */ Schema.Literals([
  "thumbs-up",
  "thumbs-down",
  "laugh",
  "hooray",
  "confused",
  "heart",
  "rocket",
  "eyes",
]);
export type PullRequestReactionContent = typeof PullRequestReactionContent.Type;

export const PullRequestReaction = /* @__PURE__ */ (() =>
  Schema.Struct({
    content: PullRequestReactionContent,
    count: PositiveInt,
    /** Excludes the viewer's login when viewerHasReacted; count still includes them. */
    actors: Schema.Array(TrimmedNonEmptyString),
    viewerHasReacted: Schema.Boolean,
  }))();
export type PullRequestReaction = typeof PullRequestReaction.Type;

export const PullRequestCommentKind = /* @__PURE__ */ Schema.Literals([
  "issue-comment",
  "review-comment",
  "review",
]);
export type PullRequestCommentKind = typeof PullRequestCommentKind.Type;

export const PullRequestComment = /* @__PURE__ */ (() =>
  Schema.Struct({
    id: TrimmedNonEmptyString,
    kind: PullRequestCommentKind,
    author: Schema.NullOr(PullRequestActor),
    body: Schema.String,
    createdAt: IsoDateTime,
    editedAt: Schema.optional(Schema.NullOr(IsoDateTime)),
    url: Schema.NullOr(Schema.String),
    path: Schema.NullOr(Schema.String),
    reviewState: Schema.NullOr(Schema.String),
    /** Whether this approval is confirmed as current. Unconfirmed notes are history only. */
    approvalConfirmed: Schema.optional(Schema.Boolean),
    reactions: Schema.optional(Schema.Array(PullRequestReaction)),
    canEdit: Schema.optional(Schema.Boolean),
  }))();
export type PullRequestComment = typeof PullRequestComment.Type;

export const PullRequestDiffSide = /* @__PURE__ */ Schema.Literals(["left", "right"]);
export type PullRequestDiffSide = typeof PullRequestDiffSide.Type;

export const PullRequestReviewVerdict = /* @__PURE__ */ Schema.Literals([
  "comment",
  "approve",
  "request-changes",
]);
export type PullRequestReviewVerdict = typeof PullRequestReviewVerdict.Type;

export const PullRequestThreadComment = /* @__PURE__ */ (() =>
  Schema.Struct({
    id: TrimmedNonEmptyString,
    author: Schema.NullOr(PullRequestActor),
    body: Schema.String,
    createdAt: IsoDateTime,
    editedAt: Schema.optional(Schema.NullOr(IsoDateTime)),
    url: Schema.NullOr(Schema.String),
    /** The review that posted the comment, so a link to a review with no text finds its comments. */
    reviewUrl: Schema.optional(Schema.NullOr(Schema.String)),
    reactions: Schema.optional(Schema.Array(PullRequestReaction)),
    canEdit: Schema.optional(Schema.Boolean),
  }))();
export type PullRequestThreadComment = typeof PullRequestThreadComment.Type;

export const PullRequestReviewThread = /* @__PURE__ */ (() =>
  Schema.Struct({
    id: TrimmedNonEmptyString,
    path: Schema.NonEmptyString,
    line: Schema.NullOr(PositiveInt),
    side: PullRequestDiffSide,
    isResolved: Schema.Boolean,
    isOutdated: Schema.Boolean,
    comments: Schema.Array(PullRequestThreadComment),
    commentCount: Schema.optional(NonNegativeInt),
    nextCommentsCursor: Schema.optional(TrimmedNonEmptyString),
    /** Can only narrow repository-wide resolve permission. Absent when unreported. */
    canResolve: Schema.optional(Schema.Boolean),
  }))();
export type PullRequestReviewThread = typeof PullRequestReviewThread.Type;

/** A thread on the change request as a whole, such as a GitLab overview thread. */
export const PullRequestOverviewThread = /* @__PURE__ */ (() =>
  Schema.Struct({
    ...PullRequestReviewThread.fields,
    path: Schema.Null,
    line: Schema.Null,
  }))();
export type PullRequestOverviewThread = typeof PullRequestOverviewThread.Type;

export type PullRequestConversationThread = PullRequestReviewThread | PullRequestOverviewThread;

export const PullRequestCommit = /* @__PURE__ */ (() =>
  Schema.Struct({
    oid: TrimmedNonEmptyString,
    messageHeadline: Schema.String,
    committedDate: IsoDateTime,
    additions: Schema.optional(NonNegativeInt),
    deletions: Schema.optional(NonNegativeInt),
    changedFiles: Schema.optional(NonNegativeInt),
    authors: Schema.optional(Schema.Array(PullRequestActor)),
  }))();
export type PullRequestCommit = typeof PullRequestCommit.Type;

export const PullRequestReviewCapabilities = /* @__PURE__ */ (() =>
  Schema.Struct({
    inlineComment: Schema.Boolean,
    /**
     * An inline comment can cover a range of lines rather than its last one. Absent, as from a
     * server that predates it, means one line.
     */
    rangeComment: Schema.optional(Schema.Boolean),
    reply: Schema.Boolean,
    resolve: Schema.Boolean,
    verdicts: ForwardCompatibleArray(PullRequestReviewVerdict),
  }))();
export type PullRequestReviewCapabilities = typeof PullRequestReviewCapabilities.Type;

export const PullRequestEditCapabilities = /* @__PURE__ */ (() =>
  Schema.Struct({
    changeRequest: Schema.Boolean,
    comment: Schema.Boolean,
    maintainerEdits: Schema.optional(Schema.Boolean),
  }))();
export type PullRequestEditCapabilities = typeof PullRequestEditCapabilities.Type;

export const PullRequestReviewerCapabilities = /* @__PURE__ */ (() =>
  Schema.Struct({
    request: Schema.Boolean,
    listCandidates: Schema.Boolean,
    /**
     * Reviewer candidates take a `query` the host matches past the first page. Absent, as from a
     * server that predates it, means the client narrows the loaded page itself.
     */
    searchCandidates: Schema.optional(Schema.Boolean),
  }))();
export type PullRequestReviewerCapabilities = typeof PullRequestReviewerCapabilities.Type;

export const PullRequestViewedFilesStore = /* @__PURE__ */ Schema.Literals(["host", "environment"]);
export type PullRequestViewedFilesStore = typeof PullRequestViewedFilesStore.Type;

/** `#` references issues (and GitHub pull requests); `!` references GitLab merge requests. */
export const PullRequestReferenceSigil = /* @__PURE__ */ Schema.Literals(["#", "!"]);
export type PullRequestReferenceSigil = typeof PullRequestReferenceSigil.Type;

export const PullRequestCapabilities = /* @__PURE__ */ (() =>
  Schema.Struct({
    diff: Schema.Boolean,
    comment: Schema.Boolean,
    actions: ForwardCompatibleArray(PullRequestAction),
    mergeMethods: ForwardCompatibleArray(PullRequestMergeMethod),
    deleteBranch: Schema.optional(Schema.Boolean),
    /**
     * Absent where it cannot at all, which is every host that has not said otherwise — so a
     * provider that says nothing offers nothing.
     */
    updateMethods: Schema.optional(ForwardCompatibleArray(PullRequestUpdateMethod)),
    search: Schema.Boolean,
    reactions: Schema.optional(Schema.Boolean),
    viewedFiles: Schema.optional(PullRequestViewedFilesStore),
    review: PullRequestReviewCapabilities,
    reviewers: PullRequestReviewerCapabilities,
    edit: Schema.optional(PullRequestEditCapabilities),
    artifacts: Schema.optional(Schema.Boolean),
    stacks: Schema.optional(Schema.Boolean),
    stackActions: Schema.optional(Schema.Boolean),
    /** Stack actions also arm and cancel auto-merge for a layer and the open layers below it. */
    stackAutoMerge: Schema.optional(Schema.Boolean),
    labels: Schema.optional(Schema.Boolean),
    /** The host searches the repository's users, so composers can complete `@login`. */
    mentions: Schema.optional(Schema.Boolean),
    /** The sigils whose issue and change request references composers can complete. */
    referenceSigils: Schema.optional(ForwardCompatibleArray(PullRequestReferenceSigil)),
    /**
     * Every head gets at least one check, so a head that has gone a while without any means none
     * reported rather than that the repository runs none. Absent means an empty list says nothing.
     */
    checksAlwaysReport: Schema.optional(Schema.Boolean),
    /** The diff can read one file the paged diff withheld as too large (`PullRequestDiffInput.path`). */
    withheldFileDiff: Schema.optional(Schema.Boolean),
  }))();
export type PullRequestCapabilities = typeof PullRequestCapabilities.Type;

/** Unreported host permissions are granted. */
export const PullRequestViewerPermissions = /* @__PURE__ */ (() =>
  Schema.Struct({
    stackRebase: Schema.optional(Schema.Boolean),
    actions: ForwardCompatibleArray(PullRequestAction),
    comment: Schema.Boolean,
    resolve: Schema.Boolean,
    verdicts: ForwardCompatibleArray(PullRequestReviewVerdict),
    requestReviewers: Schema.Boolean,
    updateMethods: Schema.optional(ForwardCompatibleArray(PullRequestUpdateMethod)),
    labels: Schema.optional(Schema.Boolean),
    editChangeRequest: Schema.optional(Schema.Boolean),
    maintainerEdits: Schema.optional(Schema.Boolean),
    /** The host records the viewer's approval without counting it toward required reviews. Absent means unknown. */
    approvalAdvisory: Schema.optional(Schema.Boolean),
  }))();
export type PullRequestViewerPermissions = typeof PullRequestViewerPermissions.Type;

export const PullRequestMergeCapabilities = /* @__PURE__ */ (() =>
  Schema.Struct({
    merge: Schema.Boolean,
    squash: Schema.Boolean,
    rebase: Schema.Boolean,
    /** Optional so servers that predate it still decode; absent means not allowed. */
    "fast-forward": Schema.optional(Schema.Boolean),
  }))();
export type PullRequestMergeCapabilities = typeof PullRequestMergeCapabilities.Type;

export const PullRequestStackMembership = /* @__PURE__ */ Schema.Struct({
  number: PositiveInt,
  position: PositiveInt,
  size: PositiveInt,
  base: GitRefName,
});
export type PullRequestStackMembership = typeof PullRequestStackMembership.Type;

/** Who can read a pull request on a host that can hide one in a public repository. */
export const PullRequestVisibility = /* @__PURE__ */ Schema.Literals(["public", "private"]);
export type PullRequestVisibility = typeof PullRequestVisibility.Type;

export const PullRequestListEntry = /* @__PURE__ */ (() =>
  Schema.Struct({
    stack: Schema.optional(PullRequestStackMembership),
    /**
     * The login this row was read as, which is what "authored" compares its author with. Absent
     * from a server that predates it, where `viewers` names the host's one account. Two rows on one
     * host can differ: GitHub reads each repository owner as the account Settings choose for it.
     */
    viewer: Schema.optional(TrimmedNonEmptyString),
    provider: SourceControlProviderKind,
    host: TrimmedNonEmptyString,
    projectId: ProjectId,
    projectTitle: TrimmedNonEmptyString,
    repository: TrimmedNonEmptyString,
    number: PositiveInt,
    title: TrimmedNonEmptyString,
    url: TrimmedNonEmptyString,
    author: Schema.NullOr(PullRequestActor),
    headBranch: GitRefName,
    baseBranch: GitRefName,
    state: PullRequestState,
    isDraft: Schema.Boolean,
    mergeability: PullRequestMergeability,
    rebaseRequired: Schema.optional(Schema.Boolean),
    /** Zero until fetched through `PullRequestListStatsInput`; GitHub listings omit counts. */
    additions: NonNegativeInt,
    deletions: NonNegativeInt,
    createdAt: IsoDateTime,
    updatedAt: IsoDateTime,
    observedAt: Schema.optional(Schema.Finite),
    viewerReviewRequested: Schema.Boolean,
    labels: Schema.Array(PullRequestLabel),
    reviewDecision: Schema.optional(PullRequestReviewDecision),
    checksState: Schema.optional(PullRequestChecksState),
    /** Absent where the host has no private pull requests or names no visibility. */
    visibility: Schema.optional(PullRequestVisibility),
  }))();
export type PullRequestListEntry = typeof PullRequestListEntry.Type;

export const PullRequestListCursors = /* @__PURE__ */ (() =>
  Schema.Record(TrimmedNonEmptyString, TrimmedNonEmptyString.check(Schema.isMaxLength(4096))))();
export type PullRequestListCursors = typeof PullRequestListCursors.Type;

export const PULL_REQUEST_LIST_PROJECT_LIMIT = 100;

export const PullRequestProviderSummary = /* @__PURE__ */ (() =>
  Schema.Struct({
    host: TrimmedNonEmptyString,
    kind: SourceControlProviderKind,
    searchesOnHost: Schema.Boolean,
    actions: Schema.optional(ForwardCompatibleArray(PullRequestAction)),
    projectCount: PositiveInt,
    /** SSH checkouts can resolve to an HTTP authority different from their stored identity. */
    projectIds: Schema.optional(Schema.Array(ProjectId)),
    configured: Schema.Boolean,
    detail: Schema.NullOr(TrimmedNonEmptyString),
  }))();
export type PullRequestProviderSummary = typeof PullRequestProviderSummary.Type;

export const PullRequestListProjectError = /* @__PURE__ */ (() =>
  Schema.Struct({
    projectId: ProjectId,
    projectTitle: TrimmedNonEmptyString,
    message: TrimmedNonEmptyString,
    reason: Schema.optional(SourceControlFailureReason),
  }))();
export type PullRequestListProjectError = typeof PullRequestListProjectError.Type;

export const PullRequestListResult = /* @__PURE__ */ (() =>
  Schema.Struct({
    /**
     * The signed-in account per host, for rows without a `viewer` of their own; a host read as
     * several accounts names the first. Unreadable hosts are absent; JSON codecs reject optional
     * record values.
     */
    viewers: Schema.Record(TrimmedNonEmptyString, TrimmedNonEmptyString),
    providers: Schema.Array(PullRequestProviderSummary),
    /** Re-sort after appending: one repository's older slice may outrank another's existing rows. */
    entries: Schema.Array(PullRequestListEntry),
    errors: Schema.Array(PullRequestListProjectError),
    truncated: Schema.Boolean,
    nextCursors: PullRequestListCursors,
  }))();
export type PullRequestListResult = typeof PullRequestListResult.Type;

export const PullRequestRef = /* @__PURE__ */ (() =>
  Schema.Struct({
    projectId: ProjectId,
    host: Schema.optional(TrimmedNonEmptyString),
    expectedAccountId: Schema.optional(TrimmedNonEmptyString),
    allowStale: Schema.optional(Schema.Boolean),
    repository: TrimmedNonEmptyString,
    number: PositiveInt,
  }))();
export type PullRequestRef = typeof PullRequestRef.Type;

export const PullRequestLinkedThreadsResult = /* @__PURE__ */ (() =>
  Schema.Struct({
    threads: Schema.Array(
      Schema.Struct({
        id: ThreadId,
        projectId: ProjectId,
        title: Schema.String,
        archivedAt: Schema.NullOr(IsoDateTime),
        settled: Schema.optionalKey(Schema.Boolean),
      }),
    ),
  }))();
export type PullRequestLinkedThreadsResult = typeof PullRequestLinkedThreadsResult.Type;

export const PullRequestPreview = /* @__PURE__ */ (() =>
  Schema.Struct({
    projectId: ProjectId,
    repository: TrimmedNonEmptyString,
    number: PositiveInt,
    title: TrimmedNonEmptyString,
    url: TrimmedNonEmptyString,
    author: Schema.NullOr(PullRequestActor),
    state: PullRequestState,
    isDraft: Schema.Boolean,
    createdAt: IsoDateTime,
    updatedAt: Schema.optional(IsoDateTime),
    observedAt: Schema.optional(Schema.Finite),
  }))();
export type PullRequestPreview = typeof PullRequestPreview.Type;

export const PullRequestMergeQueueEntry = /* @__PURE__ */ (() =>
  Schema.Struct({
    state: Schema.Literals(["queued", "awaiting-checks", "mergeable", "unmergeable", "locked"]),
    position: NonNegativeInt,
  }))();
export type PullRequestMergeQueueEntry = typeof PullRequestMergeQueueEntry.Type;

export const PullRequestSummary = /* @__PURE__ */ (() =>
  Schema.Struct({
    provider: SourceControlProviderKind,
    projectId: ProjectId,
    repository: TrimmedNonEmptyString,
    number: PositiveInt,
    title: TrimmedNonEmptyString,
    url: TrimmedNonEmptyString,
    state: PullRequestState,
    isDraft: Schema.optional(Schema.Boolean),
    headBranch: GitRefName,
    baseBranch: GitRefName,
    closedAt: Schema.optional(Schema.NullOr(Schema.String)),
    mergedAt: Schema.optional(Schema.NullOr(Schema.String)),
    updatedAt: IsoDateTime,
    observedAt: Schema.optional(Schema.Finite),
    author: Schema.optional(Schema.NullOr(PullRequestActor)),
    additions: Schema.optional(NonNegativeInt),
    deletions: Schema.optional(NonNegativeInt),
    changedFiles: Schema.optional(NonNegativeInt),
    reviewDecision: Schema.optional(Schema.NullOr(PullRequestReviewDecision)),
    checksState: Schema.optional(Schema.NullOr(PullRequestChecksState)),
    mergeability: Schema.optional(PullRequestMergeability),
    rebaseRequired: Schema.optional(Schema.Boolean),
    /** Null when the host says the pull request is in no stack; absent when the read did not ask. */
    stack: Schema.optional(Schema.NullOr(PullRequestStackMembership)),
    headSha: Schema.optional(TrimmedNonEmptyString),
    /** Absent means the read did not report auto-merge state, not that it is off. */
    autoMergeEnabled: Schema.optional(Schema.Boolean),
    autoMergeMethod: Schema.optional(PullRequestMergeMethod),
    mergeQueue: Schema.optional(PullRequestMergeQueueEntry),
  }))();
export type PullRequestSummary = typeof PullRequestSummary.Type;

export const PullRequestDiffStat = /* @__PURE__ */ (() =>
  Schema.Struct({
    projectId: ProjectId,
    /** Tells apart same-named repositories one project tracks on several hosts. Absent from older servers. */
    host: Schema.optional(TrimmedNonEmptyString),
    repository: TrimmedNonEmptyString,
    number: PositiveInt,
    additions: NonNegativeInt,
    deletions: NonNegativeInt,
  }))();
export type PullRequestDiffStat = typeof PullRequestDiffStat.Type;

export const PullRequestListStatsInput = /* @__PURE__ */ (() =>
  Schema.Struct({
    refs: Schema.Array(PullRequestRef).check(Schema.isMaxLength(500)),
  }))();
export type PullRequestListStatsInput = typeof PullRequestListStatsInput.Type;

/**
 * A separate request rather than a flag on the reads, so an explicit "refresh" one person
 * presses is the only thing that spends host requests — every ordinary read shares.
 */
export const PullRequestInvalidateInput = /* @__PURE__ */ (() =>
  Schema.Struct({
    reference: Schema.optional(PullRequestRef),
    filesViewedOnly: Schema.optional(Schema.Boolean),
  }))();
export type PullRequestInvalidateInput = typeof PullRequestInvalidateInput.Type;

/** The host's merge queue letting go of a pull request without merging it, newest first. */
export const PullRequestMergeQueueRemoval = /* @__PURE__ */ (() =>
  Schema.Struct({
    id: TrimmedNonEmptyString,
    removedAt: IsoDateTime,
    reason: Schema.NullOr(Schema.String),
  }))();
export type PullRequestMergeQueueRemoval = typeof PullRequestMergeQueueRemoval.Type;

export const PullRequestDetail = /* @__PURE__ */ (() =>
  Schema.Struct({
    provider: SourceControlProviderKind,
    capabilities: PullRequestCapabilities,
    viewerPermissions: PullRequestViewerPermissions,
    projectId: ProjectId,
    projectTitle: TrimmedNonEmptyString,
    workspaceRoot: TrimmedNonEmptyString,
    repository: TrimmedNonEmptyString,
    number: PositiveInt,
    title: TrimmedNonEmptyString,
    body: Schema.String,
    url: TrimmedNonEmptyString,
    author: Schema.NullOr(PullRequestActor),
    state: PullRequestState,
    isDraft: Schema.Boolean,
    mergeability: PullRequestMergeability,
    rebaseRequired: Schema.optional(Schema.Boolean),
    additions: NonNegativeInt,
    deletions: NonNegativeInt,
    changedFiles: NonNegativeInt,
    headBranch: GitRefName,
    headRepositoryNameWithOwner: Schema.optional(Schema.NullOr(TrimmedNonEmptyString)),
    headSha: Schema.optional(TrimmedNonEmptyString),
    baseBranch: GitRefName,
    createdAt: IsoDateTime,
    updatedAt: IsoDateTime,
    observedAt: Schema.optional(Schema.Finite),
    mergedAt: Schema.NullOr(IsoDateTime),
    mergeCommitSha: Schema.optional(TrimmedNonEmptyString),
    mergedBy: Schema.optional(PullRequestActor),
    closedAt: Schema.NullOr(IsoDateTime),
    reviewers: Schema.Array(PullRequestActor),
    labels: Schema.Array(PullRequestLabel),
    checks: Schema.Array(PullRequestCheck),
    mergeCapabilities: PullRequestMergeCapabilities,
    viewer: Schema.optional(TrimmedNonEmptyString),
    baseComparison: Schema.optional(PullRequestBaseComparison),
    behindBy: Schema.optional(NonNegativeInt),
    /** Absent means the host does not report auto-merge state, not that it is off. */
    autoMergeEnabled: Schema.optional(Schema.Boolean),
    autoMergeMethod: Schema.optional(PullRequestMergeMethod),
    /** Set while the pull request waits in the host's merge queue; it also counts as auto-merge. */
    mergeQueue: Schema.optional(PullRequestMergeQueueEntry),
    workflowApprovalsRequired: Schema.optional(NonNegativeInt),
    /** The host's own verdict on its review requirements; null when none apply, absent when not reported. */
    reviewDecision: Schema.optional(Schema.NullOr(PullRequestReviewDecision)),
    /** Absent where the host has no merge queue or does not report one. */
    mergeQueueRemoval: Schema.optional(PullRequestMergeQueueRemoval),
    maintainerCanModify: Schema.optional(Schema.Boolean),
    /** Absent where the host has no private pull requests or names no visibility. */
    visibility: Schema.optional(PullRequestVisibility),
  }))();
export type PullRequestDetail = typeof PullRequestDetail.Type;

export const PullRequestChecks = /* @__PURE__ */ (() =>
  Schema.Struct({
    observedAt: Schema.optional(Schema.Finite),
    state: PullRequestState,
    checks: Schema.Array(PullRequestCheck),
    workflowApprovalsRequired: Schema.optional(NonNegativeInt),
  }))();
export type PullRequestChecks = typeof PullRequestChecks.Type;

export const PullRequestActivity = /* @__PURE__ */ (() =>
  Schema.Struct({
    /** Current approvers when the host confirms them independently of incomplete review history. */
    currentApprovers: Schema.optional(Schema.Array(PullRequestActor)),
    author: Schema.optional(Schema.NullOr(PullRequestActor)),
    reviewers: Schema.optional(Schema.Array(PullRequestActor)),
    comments: Schema.Array(PullRequestComment),
    commentCount: NonNegativeInt,
    commentsTruncated: Schema.Boolean,
    reviewThreadsTruncated: Schema.optional(Schema.Boolean),
    reviewThreads: Schema.Array(PullRequestReviewThread),
    // Apart from reviewThreads so clients that require a thread path still decode the activity.
    overviewThreads: Schema.optional(Schema.Array(PullRequestOverviewThread)),
    commits: Schema.Array(PullRequestCommit),
    reactions: Schema.optional(Schema.Array(PullRequestReaction)),
  }))();
export type PullRequestActivity = typeof PullRequestActivity.Type;

/** GitHub refuses diffs past 300 files, so callers must page large changes. */
export const PullRequestDiffInput = /* @__PURE__ */ (() =>
  Schema.Struct({
    ...PullRequestRef.fields,
    cursor: Schema.optional(TrimmedNonEmptyString),
    commit: Schema.optional(TrimmedNonEmptyString),
    /** Reads one file the paged diff withheld as too large; ignores `cursor`. */
    path: Schema.optional(Schema.NonEmptyString),
  }))();
export type PullRequestDiffInput = typeof PullRequestDiffInput.Type;

export const PullRequestOmittedFileStat = /* @__PURE__ */ Schema.Struct({
  path: Schema.NonEmptyString,
  additions: Schema.Number,
  deletions: Schema.Number,
});
export type PullRequestOmittedFileStat = typeof PullRequestOmittedFileStat.Type;

export const PullRequestDiffResult = /* @__PURE__ */ (() =>
  Schema.Struct({
    patch: Schema.String,
    /** Content omitted within this slice; nextCursor separately indicates more slices. */
    truncated: Schema.Boolean,
    nextCursor: Schema.NullOr(TrimmedNonEmptyString),
    omittedFileStats: Schema.optional(Schema.Array(PullRequestOmittedFileStat)),
    /** On the first page: files this diff withholds can be read one at a time with `path`. */
    withheldFilesReadable: Schema.optional(Schema.Boolean),
  }))();
export type PullRequestDiffResult = typeof PullRequestDiffResult.Type;

const MAX_FILE_PATH_LENGTH = 4096;
// Preserve filename whitespace so viewed marks match host paths.
export const FilePath = /* @__PURE__ */ (() =>
  Schema.String.check(Schema.isNonEmpty(), Schema.isMaxLength(MAX_FILE_PATH_LENGTH)))();

export const PullRequestFileViewedState = /* @__PURE__ */ Schema.Literals([
  "unviewed",
  "viewed",
  "dismissed",
]);
export type PullRequestFileViewedState = typeof PullRequestFileViewedState.Type;

export const PullRequestFileViewed = /* @__PURE__ */ Schema.Struct({
  path: FilePath,
  state: PullRequestFileViewedState,
});
export type PullRequestFileViewed = typeof PullRequestFileViewed.Type;

export const PullRequestFilesViewedResult = /* @__PURE__ */ (() =>
  Schema.Struct({
    /** Only the files the host reported a state for. A file missing from this list is unviewed. */
    files: Schema.Array(PullRequestFileViewed),
    truncated: Schema.Boolean,
  }))();
export type PullRequestFilesViewedResult = typeof PullRequestFilesViewedResult.Type;

const PullRequestLineCount = /* @__PURE__ */ Schema.Struct({
  additions: NonNegativeInt,
  deletions: NonNegativeInt,
});

/**
 * A change's line counts split by what the changed files are, judged from their paths. Null when
 * the host gives no per-file counts, or has more files than one read covers: a split of part of
 * the change would not add up to the totals shown beside it.
 */
export const PullRequestChangeBreakdown = /* @__PURE__ */ (() =>
  Schema.NullOr(
    Schema.Struct({
      code: PullRequestLineCount,
      tests: PullRequestLineCount,
      mocks: PullRequestLineCount,
      generated: PullRequestLineCount,
      // Servers from before the docs split send no key; their docs lines sit in `code`.
      docs: PullRequestLineCount.pipe(
        Schema.withDecodingDefault(Effect.succeed({ additions: 0, deletions: 0 })),
      ),
    }),
  ))();
export type PullRequestChangeBreakdown = typeof PullRequestChangeBreakdown.Type;

// Preserve whitespace because it affects Markdown formatting.
export const CommentBody = /* @__PURE__ */ (() =>
  Schema.String.check(Schema.isNonEmpty()).check(Schema.isMaxLength(65_536)))();

export const PullRequestReviewPosition = /* @__PURE__ */ (() =>
  Schema.Union([
    Schema.Struct({
      kind: Schema.Literal("added"),
      newLine: PositiveInt,
    }),
    Schema.Struct({
      kind: Schema.Literal("deleted"),
      oldLine: PositiveInt,
    }),
    Schema.Struct({
      kind: Schema.Literal("context"),
      oldLine: PositiveInt,
      newLine: PositiveInt,
      side: PullRequestDiffSide,
    }),
  ]))();
export type PullRequestReviewPosition = typeof PullRequestReviewPosition.Type;

export const PullRequestReviewCommentDraft = /* @__PURE__ */ (() =>
  Schema.Struct({
    path: TrimmedNonEmptyString,
    /** GitLab needs both names for renamed-file comments; hosts using one path ignore this. */
    oldPath: Schema.optional(TrimmedNonEmptyString),
    position: PullRequestReviewPosition,
    /**
     * The first line of a comment on a range, which ends at `position`. Sent only to a host whose
     * capabilities include `review.rangeComment`.
     */
    startPosition: Schema.optional(PullRequestReviewPosition),
    body: CommentBody,
  }))();
export type PullRequestReviewCommentDraft = typeof PullRequestReviewCommentDraft.Type;

/**
 * The names keep their `cli-` prefix for wire compatibility; for a host read with a credential
 * rather than a tool they mean "no credential" and "a refused credential".
 */
export const PullRequestUnavailableReason = /* @__PURE__ */ Schema.Literals([
  "cli-missing",
  "cli-unauthenticated",
  "provider-unsupported",
  "repository-without-project",
]);
export type PullRequestUnavailableReason = typeof PullRequestUnavailableReason.Type;

export class PullRequestUnavailableError
  extends /* @__PURE__ */ (() =>
    Schema.TaggedError<PullRequestUnavailableError>()(
      "PullRequestUnavailableError",
      {
        reason: PullRequestUnavailableReason,
        provider: Schema.optional(SourceControlProviderKind),
        listResult: Schema.optional(PullRequestListResult),
        /**
         * What the host needs on the server, in its own words. Absent from older servers, which
         * shipped no such field, and for a host that names nothing.
         */
        requirement: Schema.optional(TrimmedNonEmptyString),
        /** The repository no project has, for `repository-without-project`. */
        repository: Schema.optional(TrimmedNonEmptyString),
        /**
         * For `repository-without-project` on a host read through any checkout on it: the host no
         * project is on.
         */
        host: Schema.optional(TrimmedNonEmptyString),
        cause: Schema.optional(Schema.Defect()),
      },
      { httpApiStatus: 503 },
    ))()
{
  [HttpServerRespondable.symbol]() {
    return HttpServerResponse.schemaJson(PullRequestUnavailableError)(this, { status: 503 });
  }

  override get message(): string {
    switch (this.reason) {
      case "cli-missing":
        return this.requirement ?? "The tool this host is read through is not installed or set up.";
      case "cli-unauthenticated":
        return this.requirement ?? "This host has no working credentials.";
      case "provider-unsupported":
        return "Change requests cannot be browsed for this project's host yet.";
      case "repository-without-project":
        if (this.host !== undefined) {
          return `No project in T3 Code is on ${this.host}. Add any ${this.host} project to read its change requests.`;
        }
        return `${this.repository ?? "This repository"} is not a project in T3 Code. Add it as a project to read its change requests.`;
    }
  }
}

export class PullRequestOperationError
  extends /* @__PURE__ */ (() =>
    Schema.TaggedError<PullRequestOperationError>()(
      "PullRequestOperationError",
      {
        operation: Schema.String,
        detail: TrimmedNonEmptyString,
        reason: Schema.optional(Schema.Literal("not-found")),
        listResult: Schema.optional(PullRequestListResult),
        cause: Schema.optional(Schema.Defect()),
      },
      // Not 502: Cloudflare, in front of T3 Connect, swaps an origin 502 for its own page.
      { httpApiStatus: 503 },
    ))()
{
  [HttpServerRespondable.symbol]() {
    return HttpServerResponse.schemaJson(PullRequestOperationError)(this, { status: 503 });
  }

  override get message(): string {
    return `Pull request operation ${this.operation} failed: ${this.detail}`;
  }
}
