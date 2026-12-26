import {
  TrimmedNonEmptyString,
  ProjectId,
  IsoDateTime,
  NonNegativeInt,
  PositiveInt,
} from "./baseSchemas.ts";
import * as Schema from "effect/Schema";
import { PullRequestActor, PullRequestLabel } from "./pullRequest.ts";

/**
 * Which tracker an issue lives in. Git hosts reuse their `SourceControlProviderKind` spelling
 * (`github`, `gitlab`); standalone trackers get their own (`linear`, `jira`). Branded apart from
 * the source control kind because the two sets are not the same: Bitbucket is a git host with no
 * tracker, and Linear is a tracker with no git host.
 */
export const IssueTrackerKind = /* @__PURE__ */ (() =>
  TrimmedNonEmptyString.check(Schema.isMaxLength(64), Schema.isPattern(/^[a-z][a-z0-9-]*$/)).pipe(
    Schema.brand("IssueTrackerKind"),
  ))();
export type IssueTrackerKind = typeof IssueTrackerKind.Type;

export const IssueActor = PullRequestActor;
export type IssueActor = typeof IssueActor.Type;

export const IssueLabel = PullRequestLabel;
export type IssueLabel = typeof IssueLabel.Type;

/**
 * Where an issue stands: the tracker's own name for the state ("In Review", "Closed as not
 * planned"), which is what people read and what a move is asked for by, and the category every
 * tracker has, which only filters and colours key off. Nothing moves an issue to "open" or
 * "closed": it moves to one of the states its `IssueDetail.states` lists.
 */
export const IssueStateCategory = /* @__PURE__ */ Schema.Literals(["open", "closed"]);
export type IssueStateCategory = typeof IssueStateCategory.Type;

export const IssueState = /* @__PURE__ */ (() =>
  Schema.Struct({
    category: IssueStateCategory,
    name: TrimmedNonEmptyString,
    /** How a closed state ended, where the tracker says: `completed`, or its word for not done. */
    closeReason: Schema.optional(TrimmedNonEmptyString),
  }))();
export type IssueState = typeof IssueState.Type;

/**
 * Addresses one issue: `scope` is the tracker's own container (`owner/repo`, a team key) and
 * `key` the issue's native id in it. `host` is absent for the kind's public host. `projectId`
 * names the project whose credentials serve the read, which need not own the issue.
 */
export const IssueRef = /* @__PURE__ */ (() =>
  Schema.Struct({
    projectId: ProjectId,
    tracker: IssueTrackerKind,
    host: Schema.optional(TrimmedNonEmptyString),
    scope: TrimmedNonEmptyString,
    key: TrimmedNonEmptyString,
  }))();
export type IssueRef = typeof IssueRef.Type;

/** A scope with no issue in it, for reads about the container itself: templates, candidates. */
export const IssueScopeRef = /* @__PURE__ */ (() =>
  Schema.Struct({
    projectId: ProjectId,
    tracker: IssueTrackerKind,
    host: Schema.optional(TrimmedNonEmptyString),
    scope: TrimmedNonEmptyString,
  }))();
export type IssueScopeRef = typeof IssueScopeRef.Type;

/** One row of a listing. Carries everything a list needs and nothing a detail needs. */
export const IssueSummary = /* @__PURE__ */ (() =>
  Schema.Struct({
    tracker: IssueTrackerKind,
    host: TrimmedNonEmptyString,
    scope: TrimmedNonEmptyString,
    key: TrimmedNonEmptyString,
    /** How the tracker writes the key for people: `#123` on a git host, `ENG-123` on Linear. */
    displayKey: TrimmedNonEmptyString,
    title: TrimmedNonEmptyString,
    url: TrimmedNonEmptyString,
    author: Schema.NullOr(IssueActor),
    state: IssueState,
    createdAt: IsoDateTime,
    updatedAt: IsoDateTime,
    closedAt: Schema.NullOr(IsoDateTime),
    assignees: Schema.Array(IssueActor),
    labels: Schema.Array(IssueLabel),
    commentCount: NonNegativeInt,
  }))();
export type IssueSummary = typeof IssueSummary.Type;

export const IssueListEntry = /* @__PURE__ */ (() =>
  Schema.Struct({
    ...IssueSummary.fields,
    projectId: ProjectId,
    projectTitle: TrimmedNonEmptyString,
  }))();
export type IssueListEntry = typeof IssueListEntry.Type;

/**
 * What a tracker can do at all, so a surface never offers an action that would fail. The
 * service refuses a call outside these before it reaches the driver.
 */
export const IssueCapabilities = /* @__PURE__ */ (() =>
  Schema.Struct({
    create: Schema.Boolean,
    /** Title and body can be rewritten after filing. */
    edit: Schema.Boolean,
    comment: Schema.Boolean,
    labels: Schema.Boolean,
    assignees: Schema.Boolean,
    /** Reactions can be read and written on the issue and its comments. */
    reactions: Schema.Boolean,
    /** The scope offers starting points for a new issue. */
    templates: Schema.Boolean,
    /** The tracker reports linked change requests of its own accord. */
    linkedPullRequests: Schema.Boolean,
    /** State changes arrive as events beside the comments, not only as comments. */
    events: Schema.Boolean,
    /** The tracker narrows a listing by free text itself. */
    search: Schema.Boolean,
    /** Some issues keep internal notes apart from customer replies; see `commentAudiences`. */
    internalComments: Schema.optional(Schema.Boolean),
  }))();
export type IssueCapabilities = typeof IssueCapabilities.Type;

/** Where each scope a listing already reached carries on, keyed `"<host> <scope>"`. */
export const IssueListCursors = /* @__PURE__ */ (() =>
  Schema.Record(TrimmedNonEmptyString, TrimmedNonEmptyString.check(Schema.isMaxLength(4_096))))();
export type IssueListCursors = typeof IssueListCursors.Type;

/** One tracker account the workspace has projects on, and whether it can be read right now. */
export const IssueTrackerSummary = /* @__PURE__ */ (() =>
  Schema.Struct({
    tracker: IssueTrackerKind,
    host: TrimmedNonEmptyString,
    projectCount: PositiveInt,
    capabilities: Schema.NullOr(IssueCapabilities),
    /** False when the tracker's tool or credentials are missing, with `detail` saying which. */
    configured: Schema.Boolean,
    detail: Schema.NullOr(TrimmedNonEmptyString),
  }))();
export type IssueTrackerSummary = typeof IssueTrackerSummary.Type;

export const IssueListProjectError = /* @__PURE__ */ Schema.Struct({
  projectId: ProjectId,
  projectTitle: TrimmedNonEmptyString,
  message: TrimmedNonEmptyString,
});
export type IssueListProjectError = typeof IssueListProjectError.Type;

export const IssueListResult = /* @__PURE__ */ (() =>
  Schema.Struct({
    /** The signed-in account per host that involvement compared against. Empty for `all`. */
    viewers: Schema.Record(TrimmedNonEmptyString, TrimmedNonEmptyString),
    trackers: Schema.Array(IssueTrackerSummary),
    /** Newest first by the requested `sort` (`updated` when absent), across every scope this answer covers. */
    entries: Schema.Array(IssueListEntry),
    errors: Schema.Array(IssueListProjectError),
    /** Where each scope carries on, sent straight back as `cursors`. Absent once a scope is done. */
    nextCursors: IssueListCursors,
    /**
     * Every scope the listing covers, matched or not, with one project that reads it. A Linear team
     * bound in settings is named nowhere else. Absent from servers that predate it.
     */
    scopes: Schema.optional(Schema.Array(IssueScopeRef)),
  }))();
export type IssueListResult = typeof IssueListResult.Type;

/** Who created a thread ↔ issue link. */
export const ThreadIssueLinkSource = /* @__PURE__ */ Schema.Literals(["manual", "agent"]);
export type ThreadIssueLinkSource = typeof ThreadIssueLinkSource.Type;

/**
 * Identity of an issue as a thread link sees it: tracker-level, so the same issue linked through
 * two projects compares equal. `host` is always written here, unlike `IssueRef`, because a link
 * outlives the project whose binding supplied the default.
 */
export const ThreadIssueKey = /* @__PURE__ */ Schema.Struct({
  tracker: IssueTrackerKind,
  host: TrimmedNonEmptyString,
  scope: TrimmedNonEmptyString,
  key: TrimmedNonEmptyString,
});
export type ThreadIssueKey = typeof ThreadIssueKey.Type;

/**
 * An issue linked to a thread. `projectId` is the project the issue is read through, which the
 * detail panel needs; `url` is what the agent or user handed over.
 */
export const ThreadIssueLink = /* @__PURE__ */ (() =>
  Schema.Struct({
    ...ThreadIssueKey.fields,
    projectId: ProjectId,
    url: TrimmedNonEmptyString,
    source: ThreadIssueLinkSource,
    linkedAt: IsoDateTime,
    /** As the tracker named the issue when it was linked; opening it reads the live state. */
    displayKey: TrimmedNonEmptyString,
    title: TrimmedNonEmptyString,
  }))();
export type ThreadIssueLink = typeof ThreadIssueLink.Type;
