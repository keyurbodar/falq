import {
  TrimmedNonEmptyString,
  NonBlankString,
  GitRefName,
  ThreadId,
  ProjectId,
  ForwardCompatibleOptional,
} from "./baseSchemas.ts";
import * as Schema from "effect/Schema";

export const TrimmedNonEmptyStringSchema = TrimmedNonEmptyString;
export const GitFilePath = /* @__PURE__ */ (() => Schema.String.check(Schema.isNonEmpty()))();

export const GitStackedAction = /* @__PURE__ */ Schema.Literals([
  "commit",
  "push",
  "create_pr",
  "commit_push",
  "commit_push_pr",
]);
export type GitStackedAction = typeof GitStackedAction.Type;
export const GitActionProgressPhase = /* @__PURE__ */ Schema.Literals([
  "branch",
  "commit",
  "push",
  "pr",
]);
export type GitActionProgressPhase = typeof GitActionProgressPhase.Type;
export const GitPullRequestReference = TrimmedNonEmptyStringSchema;
const GitPreparePullRequestThreadMode = /* @__PURE__ */ Schema.Literals(["local", "worktree"]);

export const GitRunStackedActionInput = /* @__PURE__ */ (() =>
  Schema.Struct({
    actionId: TrimmedNonEmptyStringSchema,
    cwd: NonBlankString,
    action: GitStackedAction,
    commitMessage: Schema.optional(TrimmedNonEmptyStringSchema.check(Schema.isMaxLength(10_000))),
    featureBranch: Schema.optional(Schema.Boolean),
    /** The branch the user confirmed; the action fails if the checkout has moved off it. */
    expectedBranch: Schema.optional(GitRefName),
    filePaths: Schema.optional(Schema.Array(GitFilePath).check(Schema.isMinLength(1))),
    threadId: Schema.optional(ThreadId),
    projectId: Schema.optional(ProjectId),
  }))();
export type GitRunStackedActionInput = typeof GitRunStackedActionInput.Type;

export const GitPreparePullRequestThreadInput = /* @__PURE__ */ (() =>
  Schema.Struct({
    cwd: NonBlankString,
    reference: GitPullRequestReference,
    mode: GitPreparePullRequestThreadMode,
    threadId: Schema.optional(ThreadId),
  }))();
export type GitPreparePullRequestThreadInput = typeof GitPreparePullRequestThreadInput.Type;

// Git stderr can echo credentials from argv and remote URLs. Only a fixed
// reason reaches the error and its diagnostic suffix; newer, unknown reasons
// decode as absent through GitCommandError.
export const GitCommandFailureReason = /* @__PURE__ */ Schema.Literals([
  "authentication_failed",
  "branch_already_exists",
  "branch_checked_out_in_worktree",
  "config_locked",
  "host_key_unverified",
  "not_a_repository",
  "path_already_exists",
  "push_hook_failed",
  "push_rejected_by_remote",
  "push_rejected_non_fast_forward",
  "ref_name_conflict",
  "ref_not_found",
  "remote_unreachable",
  "tag_would_be_clobbered",
]);
export type GitCommandFailureReason = typeof GitCommandFailureReason.Type;

export class GitCommandError
  extends /* @__PURE__ */ (() =>
    Schema.TaggedError<GitCommandError>()("GitCommandError", {
      operation: Schema.String,
      command: Schema.String,
      cwd: Schema.String,
      argumentCount: Schema.optional(Schema.Number),
      exitCode: Schema.optional(Schema.Number),
      stdoutLength: Schema.optional(Schema.Number),
      stderrLength: Schema.optional(Schema.Number),
      outputLength: Schema.optional(Schema.Number),
      reason: ForwardCompatibleOptional(GitCommandFailureReason),
      detail: Schema.String,
      cause: Schema.optional(Schema.Defect()),
    }))()
{
  override get message(): string {
    const reason = this.reason === undefined ? "" : ` (${this.reason})`;
    return `Git command failed in ${this.operation} (${this.cwd}): ${this.detail}${reason}`;
  }
}
