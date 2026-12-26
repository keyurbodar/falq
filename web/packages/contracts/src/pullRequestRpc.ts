import * as Schema from "effect/Schema";
import {
  TrimmedNonEmptyString,
  ProjectId,
  PositiveInt,
  GitRefName,
  NonNegativeInt,
} from "./baseSchemas.ts";
import {
  PullRequestActor,
  PullRequestLabel,
  PULL_REQUEST_LIST_PROJECT_LIMIT,
  PullRequestListCursors,
  PullRequestRef,
  PullRequestState,
  PullRequestDiffStat,
  PullRequestReferenceSigil,
  PullRequestActivity,
  type PullRequestConversationThread,
  PullRequestDetail,
  FilePath,
  PullRequestAction,
  PullRequestMergeMethod,
  PullRequestUpdateMethod,
  CommentBody,
  PullRequestReviewVerdict,
  PullRequestReviewCommentDraft,
  PullRequestThreadComment,
  PullRequestReactionContent,
} from "./pullRequestCore.ts";
import { SourceControlProviderKind } from "./sourceControl.ts";
import * as Effect from "effect/Effect";

export const PullRequestInvolvement = /* @__PURE__ */ Schema.Literals([
  "all",
  "reviewing",
  "authored",
]);
export type PullRequestInvolvement = typeof PullRequestInvolvement.Type;

export const PullRequestListState = /* @__PURE__ */ Schema.Literals([
  "all",
  "open",
  "closed",
  "merged",
]);
export type PullRequestListState = typeof PullRequestListState.Type;

const PullRequestQualifierValue = /* @__PURE__ */ (() =>
  TrimmedNonEmptyString.check(Schema.isMaxLength(200)))();
const PullRequestQualifierValues = /* @__PURE__ */ (() =>
  Schema.Array(PullRequestQualifierValue).check(Schema.isMaxLength(10)))();

export const PullRequestListFilters = /* @__PURE__ */ (() =>
  Schema.Struct({
    draft: Schema.optional(Schema.Literals(["only", "hide"])),
    review: Schema.optional(
      Schema.Literals(["approved", "changes-requested", "review-required", "none"]),
    ),
    checks: Schema.optional(Schema.Literals(["passing", "failing"])),
    /** GitHub label qualifiers: every group must match; any name within a group suffices. */
    labels: Schema.optional(Schema.Array(PullRequestQualifierValues).check(Schema.isMaxLength(10))),
    excludedLabels: Schema.optional(PullRequestQualifierValues),
    author: Schema.optional(PullRequestQualifierValue),
  }))();
export type PullRequestListFilters = typeof PullRequestListFilters.Type;

export const PullRequestReviewerKind = /* @__PURE__ */ Schema.Literals(["user", "team"]);
export type PullRequestReviewerKind = typeof PullRequestReviewerKind.Type;

export const PullRequestReviewerCandidate = /* @__PURE__ */ (() =>
  Schema.Struct({
    ...PullRequestActor.fields,
    id: TrimmedNonEmptyString,
    kind: PullRequestReviewerKind,
    isRequested: Schema.Boolean,
  }))();
export type PullRequestReviewerCandidate = typeof PullRequestReviewerCandidate.Type;

export const PullRequestReviewerCandidateList = /* @__PURE__ */ (() =>
  Schema.Struct({
    candidates: Schema.Array(PullRequestReviewerCandidate),
    truncated: Schema.Boolean,
  }))();
export type PullRequestReviewerCandidateList = typeof PullRequestReviewerCandidateList.Type;

export const PullRequestLabelCandidate = /* @__PURE__ */ (() =>
  Schema.Struct({
    ...PullRequestLabel.fields,
    description: Schema.NullOr(Schema.String),
    isApplied: Schema.Boolean,
  }))();
export type PullRequestLabelCandidate = typeof PullRequestLabelCandidate.Type;

export const PullRequestLabelCandidateList = /* @__PURE__ */ (() =>
  Schema.Struct({
    candidates: Schema.Array(PullRequestLabelCandidate),
    truncated: Schema.Boolean,
  }))();
export type PullRequestLabelCandidateList = typeof PullRequestLabelCandidateList.Type;

export const PullRequestListInput = /* @__PURE__ */ (() =>
  Schema.Struct({
    state: PullRequestListState,
    involvement: Schema.optional(PullRequestInvolvement),
    filters: Schema.optional(PullRequestListFilters),
    projectId: Schema.optional(ProjectId),
    projectIds: Schema.optional(
      Schema.Array(ProjectId).check(Schema.isMaxLength(PULL_REQUEST_LIST_PROJECT_LIMIT)),
    ),
    host: Schema.optional(TrimmedNonEmptyString),
    limit: Schema.optional(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 500 }))),
    cursors: Schema.optional(PullRequestListCursors),
    query: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(200))),
  }))();
export type PullRequestListInput = typeof PullRequestListInput.Type;

export const PullRequestArtifactsInput = /* @__PURE__ */ (() =>
  Schema.Struct({
    ...PullRequestRef.fields,
    page: PositiveInt,
    headSha: Schema.optional(TrimmedNonEmptyString),
    html: Schema.optional(Schema.Struct({ number: PositiveInt, updatedAt: Schema.String })),
  }))();
export type PullRequestArtifactsInput = typeof PullRequestArtifactsInput.Type;

export const PullRequestArtifacts = /* @__PURE__ */ (() =>
  Schema.Struct({
    items: Schema.Array(
      Schema.Struct({
        number: PositiveInt,
        name: Schema.String,
        author: Schema.NullOr(Schema.String),
        commitSha: Schema.NullOr(Schema.String),
        markdown: Schema.NullOr(Schema.String),
        htmlUpdatedAt: Schema.optional(Schema.String),
      }),
    ),
    hasNextPage: Schema.Boolean,
    html: Schema.optional(Schema.String),
  }))();
export type PullRequestArtifacts = typeof PullRequestArtifacts.Type;

/** `query` asks the host for matches past the first page of candidates. */
export const PullRequestReviewerCandidatesInput = /* @__PURE__ */ (() =>
  Schema.Struct({
    ...PullRequestRef.fields,
    query: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(100))),
  }))();
export type PullRequestReviewerCandidatesInput = typeof PullRequestReviewerCandidatesInput.Type;

export const PullRequestRoutingIdentityInput = /* @__PURE__ */ (() =>
  Schema.Struct({
    host: TrimmedNonEmptyString,
    /**
     * The `owner/name` the routed request is about, for a host that signs in per repository owner.
     * Absent asks for the host's own account; a server that predates it ignores it, answers for
     * that account, and so is only chosen when the two accounts match.
     */
    repository: Schema.optional(TrimmedNonEmptyString),
  }))();
export type PullRequestRoutingIdentityInput = typeof PullRequestRoutingIdentityInput.Type;

export const PullRequestRoutingIdentityResult = /* @__PURE__ */ Schema.Struct({
  accountId: TrimmedNonEmptyString,
  host: TrimmedNonEmptyString,
  provider: SourceControlProviderKind,
  viewer: TrimmedNonEmptyString,
});
export type PullRequestRoutingIdentityResult = typeof PullRequestRoutingIdentityResult.Type;

export const PullRequestRoutingResult = /* @__PURE__ */ Schema.Struct({
  accountId: TrimmedNonEmptyString,
  host: TrimmedNonEmptyString,
  provider: SourceControlProviderKind,
  viewer: TrimmedNonEmptyString,
  projectTitle: TrimmedNonEmptyString,
  workspaceRoot: TrimmedNonEmptyString,
});
export type PullRequestRoutingResult = typeof PullRequestRoutingResult.Type;

export const PullRequestStack = /* @__PURE__ */ (() =>
  Schema.Struct({
    id: TrimmedNonEmptyString,
    number: PositiveInt,
    url: TrimmedNonEmptyString,
    base: GitRefName,
    layers: Schema.Array(
      Schema.Struct({
        number: PositiveInt,
        title: Schema.optional(Schema.String),
        isDraft: Schema.optional(Schema.Boolean),
        headSha: Schema.optional(TrimmedNonEmptyString),
        headBranch: GitRefName,
        state: PullRequestState,
      }),
    ),
  }))();
export type PullRequestStack = typeof PullRequestStack.Type;

export const PullRequestListStatsResult = /* @__PURE__ */ (() =>
  Schema.Struct({
    stats: Schema.Array(PullRequestDiffStat),
  }))();
export type PullRequestListStatsResult = typeof PullRequestListStatsResult.Type;

export const PullRequestFilterOptionKind = /* @__PURE__ */ Schema.Literals([
  "labels",
  "authors",
  "references",
]);
export type PullRequestFilterOptionKind = typeof PullRequestFilterOptionKind.Type;

/** Scoped like `PullRequestListInput`, so the options come from the repositories it lists. */
export const PullRequestFilterOptionsInput = /* @__PURE__ */ (() =>
  Schema.Struct({
    kind: PullRequestFilterOptionKind,
    projectId: Schema.optional(ProjectId),
    projectIds: Schema.optional(Schema.Array(ProjectId).check(Schema.isMaxLength(100))),
    host: Schema.optional(TrimmedNonEmptyString),
    query: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(100))),
    /** For `references`, the sigil typed, so a host can search only what it links. */
    sigil: Schema.optional(PullRequestReferenceSigil),
  }))();
export type PullRequestFilterOptionsInput = typeof PullRequestFilterOptionsInput.Type;

/** An issue or change request a composer can reference, with the text the host links. */
export const PullRequestReferenceCandidate = /* @__PURE__ */ (() =>
  Schema.Struct({
    reference: TrimmedNonEmptyString,
    kind: Schema.Literals(["issue", "change-request"]),
    number: PositiveInt,
    title: Schema.String,
    state: Schema.Literals(["open", "closed", "merged"]),
  }))();
export type PullRequestReferenceCandidate = typeof PullRequestReferenceCandidate.Type;

export const PullRequestFilterOptions = /* @__PURE__ */ (() =>
  Schema.Struct({
    labels: Schema.Array(PullRequestLabel),
    authors: Schema.Array(PullRequestActor),
    // Servers from before reference completion send no key.
    references: Schema.Array(PullRequestReferenceCandidate).pipe(
      Schema.withDecodingDefault(Effect.succeed([])),
    ),
    truncated: Schema.Boolean,
  }))();
export type PullRequestFilterOptions = typeof PullRequestFilterOptions.Type;

export const PullRequestReportStateInput = /* @__PURE__ */ (() =>
  Schema.Struct({
    reference: PullRequestRef,
    state: PullRequestState,
    isDraft: Schema.optional(Schema.Boolean),
  }))();
export type PullRequestReportStateInput = typeof PullRequestReportStateInput.Type;

export const pullRequestConversationThreads = (
  activity: Pick<PullRequestActivity, "reviewThreads" | "overviewThreads">,
): ReadonlyArray<PullRequestConversationThread> =>
  activity.overviewThreads === undefined || activity.overviewThreads.length === 0
    ? activity.reviewThreads
    : [...activity.reviewThreads, ...activity.overviewThreads];

export const PullRequestDetailView = /* @__PURE__ */ (() =>
  Schema.Struct({
    ...PullRequestDetail.fields,
    ...PullRequestActivity.fields,
    author: Schema.NullOr(PullRequestActor),
    reviewers: Schema.Array(PullRequestActor),
  }))();
export type PullRequestDetailView = typeof PullRequestDetailView.Type;

export const PullRequestDiffFileContentsInput = /* @__PURE__ */ (() =>
  Schema.Struct({
    ...PullRequestRef.fields,
    commit: Schema.optional(TrimmedNonEmptyString),
    changeType: Schema.Literals(["change", "rename-pure", "rename-changed", "new", "deleted"]),
    oldPath: Schema.NonEmptyString,
    newPath: Schema.NonEmptyString,
  }))();
export type PullRequestDiffFileContentsInput = typeof PullRequestDiffFileContentsInput.Type;

export const PullRequestDiffFileContentsResult = /* @__PURE__ */ Schema.Struct({
  oldContents: Schema.String,
  newContents: Schema.String,
});
export type PullRequestDiffFileContentsResult = typeof PullRequestDiffFileContentsResult.Type;

const MAX_FILES_VIEWED_PRESSES = 500;

export const PullRequestSetFilesViewedInput = /* @__PURE__ */ (() =>
  Schema.Struct({
    ...PullRequestRef.fields,
    files: Schema.Array(
      Schema.Struct({
        path: FilePath,
        viewed: Schema.Boolean,
        /** The file's version in the diff the reader was shown; without it the head's is recorded. */
        revision: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(256))),
      }),
    ).check(Schema.isMaxLength(MAX_FILES_VIEWED_PRESSES)),
  }))();
export type PullRequestSetFilesViewedInput = typeof PullRequestSetFilesViewedInput.Type;

export const PullRequestStackHead = /* @__PURE__ */ Schema.Struct({
  number: PositiveInt,
  headSha: TrimmedNonEmptyString,
});
export type PullRequestStackHead = typeof PullRequestStackHead.Type;

export const PullRequestActionInput = /* @__PURE__ */ (() =>
  Schema.Struct({
    /** Native stack scope; only send to environments advertising pullRequestStackActions. */
    stackNumber: Schema.optional(PositiveInt),
    expectedStackHeads: Schema.optional(Schema.Array(PullRequestStackHead)),
    /** Merges refuse when the head commit is no longer this one. */
    expectedHeadSha: Schema.optional(TrimmedNonEmptyString),
    ...PullRequestRef.fields,
    action: PullRequestAction,
    mergeMethod: Schema.optional(PullRequestMergeMethod),
    updateMethod: Schema.optional(PullRequestUpdateMethod),
    /** Opt-in, because older clients decode the action's success as void and reject a summary. */
    replyWithSummary: Schema.optional(Schema.Literal(true)),
  }))();
export type PullRequestActionInput = typeof PullRequestActionInput.Type;

export const PullRequestCommentInput = /* @__PURE__ */ (() =>
  Schema.Struct({
    ...PullRequestRef.fields,
    body: CommentBody,
  }))();
export type PullRequestCommentInput = typeof PullRequestCommentInput.Type;

export const PullRequestUpdateInput = /* @__PURE__ */ (() =>
  Schema.Struct({
    ...PullRequestRef.fields,
    title: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(1024))),
    body: Schema.optional(Schema.String.check(Schema.isMaxLength(65_536))),
    maintainerCanModify: Schema.optional(Schema.Boolean),
  }))();
export type PullRequestUpdateInput = typeof PullRequestUpdateInput.Type;

/** Comment kind selects the endpoint; GitHub uses separate mutations for conversation and line comments. */
export const PullRequestCommentUpdateInput = /* @__PURE__ */ (() =>
  Schema.Struct({
    ...PullRequestRef.fields,
    commentId: TrimmedNonEmptyString,
    kind: Schema.Literals(["issue-comment", "review-comment"]),
    body: CommentBody,
  }))();
export type PullRequestCommentUpdateInput = typeof PullRequestCommentUpdateInput.Type;

export const PullRequestSubmitReviewInput = /* @__PURE__ */ (() =>
  Schema.Struct({
    ...PullRequestRef.fields,
    /** Reviews refuse when the head commit is no longer this one. */
    expectedHeadSha: Schema.optional(TrimmedNonEmptyString),
    verdict: PullRequestReviewVerdict,
    body: Schema.String.check(Schema.isMaxLength(65_536)),
    comments: Schema.Array(PullRequestReviewCommentDraft),
  }))();
export type PullRequestSubmitReviewInput = typeof PullRequestSubmitReviewInput.Type;

export const PullRequestThreadCommentsInput = /* @__PURE__ */ (() =>
  Schema.Struct({
    ...PullRequestRef.fields,
    threadId: TrimmedNonEmptyString,
    cursor: TrimmedNonEmptyString,
  }))();
export type PullRequestThreadCommentsInput = typeof PullRequestThreadCommentsInput.Type;

export const PullRequestThreadCommentsResult = /* @__PURE__ */ (() =>
  Schema.Struct({
    comments: Schema.Array(PullRequestThreadComment),
    nextCursor: Schema.NullOr(TrimmedNonEmptyString),
    // Comments the host hid that this page left out; the thread's `commentCount` still counts them.
    hiddenCount: Schema.optional(NonNegativeInt),
  }))();
export type PullRequestThreadCommentsResult = typeof PullRequestThreadCommentsResult.Type;

export const PullRequestThreadReplyInput = /* @__PURE__ */ (() =>
  Schema.Struct({
    ...PullRequestRef.fields,
    threadId: TrimmedNonEmptyString,
    body: CommentBody,
  }))();
export type PullRequestThreadReplyInput = typeof PullRequestThreadReplyInput.Type;

export const PullRequestThreadResolutionInput = /* @__PURE__ */ (() =>
  Schema.Struct({
    ...PullRequestRef.fields,
    threadId: TrimmedNonEmptyString,
    resolved: Schema.Boolean,
  }))();
export type PullRequestThreadResolutionInput = typeof PullRequestThreadResolutionInput.Type;

export const PullRequestReactionInput = /* @__PURE__ */ (() =>
  Schema.Struct({
    ...PullRequestRef.fields,
    subjectId: Schema.optional(TrimmedNonEmptyString),
    content: PullRequestReactionContent,
    reacted: Schema.Boolean,
  }))();
export type PullRequestReactionInput = typeof PullRequestReactionInput.Type;

/** The most labels or reviewers one write may change. */
export const PULL_REQUEST_CHANGE_BATCH_LIMIT = 25;

export const PullRequestReviewerRequestInput = /* @__PURE__ */ (() =>
  Schema.Struct({
    ...PullRequestRef.fields,
    reviewers: Schema.Array(
      Schema.Struct({ id: TrimmedNonEmptyString, kind: PullRequestReviewerKind }),
    ).check(Schema.isMinLength(1), Schema.isMaxLength(PULL_REQUEST_CHANGE_BATCH_LIMIT)),
    requested: Schema.Boolean,
  }))();
export type PullRequestReviewerRequestInput = typeof PullRequestReviewerRequestInput.Type;

export const PullRequestLabelChangeInput = /* @__PURE__ */ (() =>
  Schema.Struct({
    ...PullRequestRef.fields,
    labels: Schema.Array(TrimmedNonEmptyString).check(
      Schema.isMinLength(1),
      Schema.isMaxLength(PULL_REQUEST_CHANGE_BATCH_LIMIT),
    ),
    applied: Schema.Boolean,
  }))();
export type PullRequestLabelChangeInput = typeof PullRequestLabelChangeInput.Type;

export const PullRequestRefreshReason = /* @__PURE__ */ Schema.Literals([
  "turn",
  "turn-pushed",
  "mutation",
  "checks-rerun",
  "invalidate",
]);
export type PullRequestRefreshReason = typeof PullRequestRefreshReason.Type;

export const PullRequestRefreshRepository = /* @__PURE__ */ Schema.Struct({
  host: TrimmedNonEmptyString,
  repository: TrimmedNonEmptyString,
});
export type PullRequestRefreshRepository = typeof PullRequestRefreshRepository.Type;

export const PullRequestRefreshScope = /* @__PURE__ */ (() =>
  Schema.Struct({
    projectId: Schema.optional(ProjectId),
    /** Every workspace project sharing the refreshed repository (including `projectId`). Absent when unknown. */
    projectIds: Schema.optional(Schema.Array(ProjectId)),
    /** Repositories covered by this refresh, so cross-project references and sibling checkouts match by repo identity. */
    repositories: Schema.optional(Schema.Array(PullRequestRefreshRepository)),
    reference: Schema.optional(PullRequestRef),
  }))();
export type PullRequestRefreshScope = typeof PullRequestRefreshScope.Type;

export const PullRequestRefreshEvent = /* @__PURE__ */ (() =>
  Schema.Struct({
    revision: NonNegativeInt,
    /** Unique per server `PullRequestService` instance so clients detect restarts across reconnects. */
    streamId: Schema.optional(TrimmedNonEmptyString),
    scope: Schema.optional(PullRequestRefreshScope),
    reason: Schema.optional(PullRequestRefreshReason),
  }))();
export type PullRequestRefreshEvent = typeof PullRequestRefreshEvent.Type;

/** Legacy subscribers decode bare revision integers; scoped subscribers decode full refresh events. */
export const PullRequestRefreshSignal = /* @__PURE__ */ Schema.Union([
  NonNegativeInt,
  PullRequestRefreshEvent,
]);
export type PullRequestRefreshSignal = typeof PullRequestRefreshSignal.Type;

export const PullRequestSubscribeRefreshesInput = /* @__PURE__ */ (() =>
  Schema.Struct({
    scoped: Schema.optional(Schema.Boolean),
  }))();
export type PullRequestSubscribeRefreshesInput = typeof PullRequestSubscribeRefreshesInput.Type;

/**
 * `author:me` names whoever is signed in to the host being read, GitHub's `@me` spelled either
 * way. A host's own search would answer it, but the page and the server both re-check an author
 * against the row's login, so the name is resolved before either comparison rather than being
 * matched as the literal login "me".
 */
export function resolvePullRequestAuthorFilter(
  author: string,
  viewer: string | null | undefined,
): string {
  const trimmed = author.trim();
  if (!/^@?me$/i.test(trimmed)) return trimmed;
  return viewer === null || viewer === undefined || viewer.trim().length === 0 ? trimmed : viewer;
}
