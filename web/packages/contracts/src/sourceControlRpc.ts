import * as Schema from "effect/Schema";
import { SourceControlProviderKind, SourceControlFailureReason } from "./sourceControlCore.ts";
import { TrimmedNonEmptyString, PositiveInt, GitRefName, NonBlankString } from "./baseSchemas.ts";
import { VcsDriverKind } from "./vcs.ts";

export const SourceControlProviderInfo = /* @__PURE__ */ Schema.Struct({
  kind: SourceControlProviderKind,
  name: TrimmedNonEmptyString,
  baseUrl: Schema.String,
});
export type SourceControlProviderInfo = typeof SourceControlProviderInfo.Type;

export const ChangeRequestState = /* @__PURE__ */ Schema.Literals(["open", "closed", "merged"]);
export type ChangeRequestState = typeof ChangeRequestState.Type;

export const ChangeRequest = /* @__PURE__ */ (() =>
  Schema.Struct({
    provider: SourceControlProviderKind,
    number: PositiveInt,
    title: TrimmedNonEmptyString,
    url: Schema.String,
    baseRefName: GitRefName,
    headRefName: GitRefName,
    headSha: Schema.optional(TrimmedNonEmptyString),
    state: ChangeRequestState,
    isDraft: Schema.optional(Schema.Boolean),
    closedAt: Schema.optional(Schema.NullOr(Schema.String)),
    mergedAt: Schema.optional(Schema.NullOr(Schema.String)),
    updatedAt: Schema.Option(Schema.DateTimeUtc),
    isCrossRepository: Schema.optional(Schema.Boolean),
    headRepositoryNameWithOwner: Schema.optional(Schema.NullOr(TrimmedNonEmptyString)),
    headRepositoryOwnerLogin: Schema.optional(Schema.NullOr(TrimmedNonEmptyString)),
  }))();
export type ChangeRequest = typeof ChangeRequest.Type;

export const SourceControlRepositoryCloneUrls = /* @__PURE__ */ Schema.Struct({
  nameWithOwner: TrimmedNonEmptyString,
  url: TrimmedNonEmptyString,
  sshUrl: TrimmedNonEmptyString,
});
export type SourceControlRepositoryCloneUrls = typeof SourceControlRepositoryCloneUrls.Type;

export const SourceControlRepositoryVisibility = /* @__PURE__ */ Schema.Literals([
  "private",
  "public",
]);
export type SourceControlRepositoryVisibility = typeof SourceControlRepositoryVisibility.Type;

export const SourceControlCloneProtocol = /* @__PURE__ */ Schema.Literals(["auto", "ssh", "https"]);
export type SourceControlCloneProtocol = typeof SourceControlCloneProtocol.Type;

export const SourceControlRepositoryInfo = /* @__PURE__ */ Schema.Struct({
  provider: SourceControlProviderKind,
  nameWithOwner: TrimmedNonEmptyString,
  url: TrimmedNonEmptyString,
  sshUrl: TrimmedNonEmptyString,
});
export type SourceControlRepositoryInfo = typeof SourceControlRepositoryInfo.Type;

export const SourceControlRepositoryLookupInput = /* @__PURE__ */ (() =>
  Schema.Struct({
    provider: SourceControlProviderKind,
    repository: TrimmedNonEmptyString,
    cwd: Schema.optional(NonBlankString),
  }))();
export type SourceControlRepositoryLookupInput = typeof SourceControlRepositoryLookupInput.Type;

export const SourceControlCloneRepositoryInput = /* @__PURE__ */ (() =>
  Schema.Struct({
    provider: Schema.optional(SourceControlProviderKind),
    repository: Schema.optional(TrimmedNonEmptyString),
    remoteUrl: Schema.optional(TrimmedNonEmptyString),
    destinationPath: TrimmedNonEmptyString,
    protocol: Schema.optional(SourceControlCloneProtocol),
  }))();
export type SourceControlCloneRepositoryInput = typeof SourceControlCloneRepositoryInput.Type;

export const SourceControlCloneRepositoryResult = /* @__PURE__ */ (() =>
  Schema.Struct({
    cwd: TrimmedNonEmptyString,
    remoteUrl: TrimmedNonEmptyString,
    repository: Schema.NullOr(SourceControlRepositoryInfo),
  }))();
export type SourceControlCloneRepositoryResult = typeof SourceControlCloneRepositoryResult.Type;

export const SourceControlPublishRepositoryInput = /* @__PURE__ */ (() =>
  Schema.Struct({
    cwd: NonBlankString,
    provider: SourceControlProviderKind,
    repository: TrimmedNonEmptyString,
    visibility: SourceControlRepositoryVisibility,
    expectedHost: Schema.optionalKey(TrimmedNonEmptyString),
    remoteName: Schema.optional(TrimmedNonEmptyString),
    protocol: Schema.optional(SourceControlCloneProtocol),
  }))();
export type SourceControlPublishRepositoryInput = typeof SourceControlPublishRepositoryInput.Type;

export const SourceControlPublishHostInput = /* @__PURE__ */ Schema.Struct({
  cwd: NonBlankString,
  provider: SourceControlProviderKind,
});
export type SourceControlPublishHostInput = typeof SourceControlPublishHostInput.Type;

export const SourceControlPublishHostResult = /* @__PURE__ */ (() =>
  Schema.Struct({
    host: Schema.NullOr(TrimmedNonEmptyString),
  }))();
export type SourceControlPublishHostResult = typeof SourceControlPublishHostResult.Type;

export const SourceControlPublishStatus = /* @__PURE__ */ Schema.Literals([
  "pushed",
  "remote_added",
]);
export type SourceControlPublishStatus = typeof SourceControlPublishStatus.Type;

export const SourceControlPublishRepositoryResult = /* @__PURE__ */ Schema.Struct({
  repository: SourceControlRepositoryInfo,
  remoteName: GitRefName,
  remoteUrl: TrimmedNonEmptyString,
  branch: GitRefName,
  status: SourceControlPublishStatus,
});
export type SourceControlPublishRepositoryResult = typeof SourceControlPublishRepositoryResult.Type;

export const SourceControlDiscoveryStatus = /* @__PURE__ */ Schema.Literals([
  "available",
  "missing",
]);
export type SourceControlDiscoveryStatus = typeof SourceControlDiscoveryStatus.Type;

export const SourceControlProviderAuthStatus = /* @__PURE__ */ Schema.Literals([
  "authenticated",
  "unauthenticated",
  "unknown",
]);
export type SourceControlProviderAuthStatus = typeof SourceControlProviderAuthStatus.Type;

export const SourceControlProviderAuth = /* @__PURE__ */ (() =>
  Schema.Struct({
    status: SourceControlProviderAuthStatus,
    account: Schema.Option(TrimmedNonEmptyString),
    host: Schema.Option(TrimmedNonEmptyString),
    detail: Schema.Option(TrimmedNonEmptyString),
    accounts: Schema.optionalKey(
      Schema.Array(
        Schema.Struct({
          host: TrimmedNonEmptyString,
          account: TrimmedNonEmptyString,
          active: Schema.Boolean,
          authenticated: Schema.Boolean,
          error: Schema.optionalKey(TrimmedNonEmptyString),
          /** Set when the login comes from a token variable such as `GH_TOKEN`, which wins over Settings. */
          environmentVariable: Schema.optionalKey(TrimmedNonEmptyString),
        }),
      ),
    ),
  }))();
export type SourceControlProviderAuth = typeof SourceControlProviderAuth.Type;

const SourceControlDiscoverySharedFields = /* @__PURE__ */ (() =>
  ({
    label: TrimmedNonEmptyString,
    executable: Schema.optional(TrimmedNonEmptyString),
    status: SourceControlDiscoveryStatus,
    version: Schema.Option(TrimmedNonEmptyString),
    installHint: TrimmedNonEmptyString,
    detail: Schema.Option(TrimmedNonEmptyString),
  }) as const)();

export const VcsDiscoveryItem = /* @__PURE__ */ (() =>
  Schema.Struct({
    kind: VcsDriverKind,
    implemented: Schema.Boolean,
    ...SourceControlDiscoverySharedFields,
  }))();
export type VcsDiscoveryItem = typeof VcsDiscoveryItem.Type;

export const SourceControlProviderDiscoveryItem = /* @__PURE__ */ (() =>
  Schema.Struct({
    kind: SourceControlProviderKind,
    ...SourceControlDiscoverySharedFields,
    auth: SourceControlProviderAuth,
    /** The server is configured to sign in through the host's app; clients offer it only then. */
    appSignIn: Schema.optionalKey(Schema.Boolean),
  }))();
export type SourceControlProviderDiscoveryItem = typeof SourceControlProviderDiscoveryItem.Type;

export const SourceControlDiscoveryResult = /* @__PURE__ */ (() =>
  Schema.Struct({
    versionControlSystems: Schema.Array(VcsDiscoveryItem),
    sourceControlProviders: Schema.Array(SourceControlProviderDiscoveryItem),
  }))();
export type SourceControlDiscoveryResult = typeof SourceControlDiscoveryResult.Type;

export class SourceControlProviderError
  extends /* @__PURE__ */ (() =>
    Schema.TaggedError<SourceControlProviderError>()("SourceControlProviderError", {
      provider: SourceControlProviderKind,
      operation: Schema.String,
      cwd: Schema.String,
      command: Schema.optional(Schema.String),
      repository: Schema.optional(Schema.String),
      reference: Schema.optional(Schema.String),
      reason: Schema.optional(SourceControlFailureReason),
      detail: Schema.String,
      cause: Schema.optional(Schema.Defect()),
    }))()
{
  override get message(): string {
    return `Source control provider ${this.provider} failed in ${this.operation}: ${this.detail}`;
  }
}

export const SourceControlSignInInput = /* @__PURE__ */ Schema.Struct({
  provider: SourceControlProviderKind,
  host: TrimmedNonEmptyString,
});
export type SourceControlSignInInput = typeof SourceControlSignInInput.Type;

/** A device-flow code the user enters at `verificationUri` in any browser. */
export const SourceControlSignInPrompt = /* @__PURE__ */ Schema.Struct({
  userCode: TrimmedNonEmptyString,
  verificationUri: TrimmedNonEmptyString,
  expiresAt: Schema.Number,
});
export type SourceControlSignInPrompt = typeof SourceControlSignInPrompt.Type;

export const SourceControlSignInResult = /* @__PURE__ */ Schema.Struct({
  account: TrimmedNonEmptyString,
});
export type SourceControlSignInResult = typeof SourceControlSignInResult.Type;

export const SourceControlSignInFailure = /* @__PURE__ */ Schema.Literals([
  "unsupported",
  "not-started",
  "cancelled",
  "denied",
  "expired",
  "failed",
]);
export type SourceControlSignInFailure = typeof SourceControlSignInFailure.Type;

export const SourceControlAppAccessInput = /* @__PURE__ */ Schema.Struct({
  provider: SourceControlProviderKind,
  host: TrimmedNonEmptyString,
  repository: TrimmedNonEmptyString,
});
export type SourceControlAppAccessInput = typeof SourceControlAppAccessInput.Type;

/** Whether the server's forge app sign-in reaches a repository; `signed-out` when not in use. */
export const SourceControlAppAccess = /* @__PURE__ */ (() =>
  Schema.Struct({
    status: Schema.Literals(["covered", "not-covered", "signed-out"]),
  }))();
export type SourceControlAppAccess = typeof SourceControlAppAccess.Type;

export const SourceControlStarredInput = /* @__PURE__ */ Schema.Struct({
  provider: SourceControlProviderKind,
  host: TrimmedNonEmptyString,
  repository: TrimmedNonEmptyString,
});
export type SourceControlStarredInput = typeof SourceControlStarredInput.Type;

export class SourceControlSignInError
  extends /* @__PURE__ */ (() =>
    Schema.TaggedError<SourceControlSignInError>()("SourceControlSignInError", {
      provider: SourceControlProviderKind,
      host: Schema.String,
      reason: SourceControlSignInFailure,
      detail: Schema.String,
      cause: Schema.optional(Schema.Defect()),
    }))()
{
  override get message(): string {
    return this.detail;
  }
}

export class SourceControlRepositoryError
  extends /* @__PURE__ */ (() =>
    Schema.TaggedError<SourceControlRepositoryError>()("SourceControlRepositoryError", {
      provider: SourceControlProviderKind,
      operation: Schema.String,
      detail: Schema.String,
      cause: Schema.optional(Schema.Defect()),
    }))()
{
  override get message(): string {
    return `Source control repository operation ${this.operation} failed for ${this.provider}: ${this.detail}`;
  }
}
