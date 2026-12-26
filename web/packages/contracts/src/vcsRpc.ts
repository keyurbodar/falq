import * as Schema from "effect/Schema";
import {
  VcsDriverKind,
  type VcsProcessErrorContext,
  type VcsProcessSpawnFailure,
  type VcsProcessExitFailure,
  type VcsProcessTimeoutFailure,
  VcsUnsupportedOperationError,
} from "./vcsCore.ts";
import { TrimmedNonEmptyString, NonNegativeInt } from "./baseSchemas.ts";

export const VcsFreshnessSource = /* @__PURE__ */ Schema.Literals([
  "live-local",
  "cached-local",
  "cached-remote",
  "explicit-remote",
]);
export type VcsFreshnessSource = typeof VcsFreshnessSource.Type;

export const VcsFreshness = /* @__PURE__ */ (() =>
  Schema.Struct({
    source: VcsFreshnessSource,
    observedAt: Schema.DateTimeUtc,
    expiresAt: Schema.Option(Schema.DateTimeUtc),
  }))();
export type VcsFreshness = typeof VcsFreshness.Type;

export const VcsDriverCapabilities = /* @__PURE__ */ (() =>
  Schema.Struct({
    kind: VcsDriverKind,
    supportsWorktrees: Schema.Boolean,
    supportsBookmarks: Schema.Boolean,
    supportsAtomicSnapshot: Schema.Boolean,
    supportsPushDefaultRemote: Schema.Boolean,
    ignoreClassifier: Schema.Literals(["native", "git-compatible-fallback"]),
  }))();
export type VcsDriverCapabilities = typeof VcsDriverCapabilities.Type;

export const VcsRepositoryIdentity = /* @__PURE__ */ (() =>
  Schema.Struct({
    kind: VcsDriverKind,
    rootPath: TrimmedNonEmptyString,
    metadataPath: Schema.NullOr(TrimmedNonEmptyString),
    freshness: VcsFreshness,
  }))();
export type VcsRepositoryIdentity = typeof VcsRepositoryIdentity.Type;

export const VcsListWorkspaceFilesResult = /* @__PURE__ */ (() =>
  Schema.Struct({
    paths: Schema.Array(TrimmedNonEmptyString),
    truncated: Schema.Boolean,
    freshness: VcsFreshness,
  }))();
export type VcsListWorkspaceFilesResult = typeof VcsListWorkspaceFilesResult.Type;

export const VcsRemote = /* @__PURE__ */ (() =>
  Schema.Struct({
    name: TrimmedNonEmptyString,
    url: TrimmedNonEmptyString,
    pushUrl: Schema.Option(TrimmedNonEmptyString),
    isPrimary: Schema.Boolean,
  }))();
export type VcsRemote = typeof VcsRemote.Type;

export const VcsListRemotesResult = /* @__PURE__ */ (() =>
  Schema.Struct({
    remotes: Schema.Array(VcsRemote),
    freshness: VcsFreshness,
  }))();
export type VcsListRemotesResult = typeof VcsListRemotesResult.Type;

export const VcsProcessExitFailureKind = /* @__PURE__ */ Schema.Literals([
  "authentication",
  "not-found",
  "rate-limited",
  "command-failed",
]);
export type VcsProcessExitFailureKind = typeof VcsProcessExitFailureKind.Type;

export class VcsProcessSpawnError
  extends /* @__PURE__ */ (() =>
    Schema.TaggedError<VcsProcessSpawnError>()("VcsProcessSpawnError", {
      operation: Schema.String,
      command: Schema.String,
      cwd: Schema.String,
      argumentCount: Schema.optional(NonNegativeInt),
      cause: Schema.Defect(),
    }))()
{
  override get message(): string {
    return `VCS process failed to spawn in ${this.operation}: ${this.command} (${this.cwd})`;
  }

  static fromProcessSpawnError(context: VcsProcessErrorContext, error: VcsProcessSpawnFailure) {
    return new VcsProcessSpawnError({
      ...context,
      cause: error.cause,
    });
  }
}

export class VcsProcessExitError
  extends /* @__PURE__ */ (() =>
    Schema.TaggedError<VcsProcessExitError>()("VcsProcessExitError", {
      operation: Schema.String,
      command: Schema.String,
      cwd: Schema.String,
      argumentCount: Schema.optional(NonNegativeInt),
      exitCode: Schema.Number,
      detail: Schema.String,
      failureKind: Schema.optional(VcsProcessExitFailureKind),
      retryable: Schema.optional(Schema.Boolean),
      stderrLength: Schema.optional(NonNegativeInt),
      stderrTruncated: Schema.optional(Schema.Boolean),
    }))()
{
  override get message(): string {
    return `VCS process failed in ${this.operation}: ${this.command} (${this.cwd}) exited with ${this.exitCode} - ${this.detail}`;
  }

  static fromProcessExit(
    context: VcsProcessErrorContext,
    error: VcsProcessExitFailure,
    failureKind: VcsProcessExitFailureKind,
    options?: { readonly retryable?: boolean; readonly notFoundDetail?: string },
  ) {
    const detail =
      failureKind === "authentication"
        ? "Authentication failed."
        : failureKind === "rate-limited"
          ? "API rate limit exceeded."
          : failureKind === "not-found"
            ? (options?.notFoundDetail ?? "VCS resource not found.")
            : "Process exited with a non-zero status.";

    return new VcsProcessExitError({
      ...context,
      exitCode: error.exitCode,
      detail,
      failureKind,
      ...(options?.retryable === true ? { retryable: true } : {}),
      stderrLength: error.stderr.length,
      stderrTruncated: error.stderrTruncated,
    });
  }
}

export class VcsProcessTimeoutError
  extends /* @__PURE__ */ (() =>
    Schema.TaggedError<VcsProcessTimeoutError>()("VcsProcessTimeoutError", {
      operation: Schema.String,
      command: Schema.String,
      cwd: Schema.String,
      argumentCount: Schema.optional(NonNegativeInt),
      timeoutMs: Schema.Number,
    }))()
{
  override get message(): string {
    return `VCS process timed out in ${this.operation}: ${this.command} (${this.cwd}) after ${this.timeoutMs}ms`;
  }

  static fromProcessTimeoutError(context: VcsProcessErrorContext, error: VcsProcessTimeoutFailure) {
    return new VcsProcessTimeoutError({
      ...context,
      timeoutMs: error.timeoutMs,
    });
  }
}

const VcsProcessBoundaryErrorFields = /* @__PURE__ */ (() => ({
  operation: Schema.String,
  command: Schema.String,
  cwd: Schema.String,
  argumentCount: Schema.optional(NonNegativeInt),
}))();

export class VcsProcessStdinWriteError
  extends /* @__PURE__ */ (() =>
    Schema.TaggedError<VcsProcessStdinWriteError>()("VcsProcessStdinWriteError", {
      ...VcsProcessBoundaryErrorFields,
      stdinBytes: NonNegativeInt,
      cause: Schema.Defect(),
    }))()
{
  override get message(): string {
    return `VCS process failed to write ${this.stdinBytes} bytes to stdin in ${this.operation}: ${this.command} (${this.cwd})`;
  }
}

export class VcsProcessOutputReadError
  extends /* @__PURE__ */ (() =>
    Schema.TaggedError<VcsProcessOutputReadError>()("VcsProcessOutputReadError", {
      ...VcsProcessBoundaryErrorFields,
      stream: Schema.Literals(["stdout", "stderr", "exitCode"]),
      cause: Schema.Defect(),
    }))()
{
  override get message(): string {
    return `VCS process failed to read ${this.stream} in ${this.operation}: ${this.command} (${this.cwd})`;
  }
}

export class VcsProcessOutputLimitError
  extends /* @__PURE__ */ (() =>
    Schema.TaggedError<VcsProcessOutputLimitError>()("VcsProcessOutputLimitError", {
      ...VcsProcessBoundaryErrorFields,
      stream: Schema.Literals(["stdout", "stderr"]),
      maxBytes: NonNegativeInt,
      observedBytes: NonNegativeInt,
    }))()
{
  override get message(): string {
    return `VCS process ${this.stream} produced ${this.observedBytes} bytes in ${this.operation}: ${this.command} (${this.cwd}), exceeding the ${this.maxBytes} byte limit`;
  }
}

export class VcsProcessMissingExitCodeError
  extends /* @__PURE__ */ (() =>
    Schema.TaggedError<VcsProcessMissingExitCodeError>()(
      "VcsProcessMissingExitCodeError",
      VcsProcessBoundaryErrorFields,
    ))()
{
  override get message(): string {
    return `VCS process completed without an exit code in ${this.operation}: ${this.command} (${this.cwd})`;
  }
}

export class VcsRepositoryDetectionError
  extends /* @__PURE__ */ (() =>
    Schema.TaggedError<VcsRepositoryDetectionError>()("VcsRepositoryDetectionError", {
      operation: Schema.String,
      cwd: Schema.String,
      detail: Schema.String,
      cause: Schema.optional(Schema.Defect()),
    }))()
{
  override get message(): string {
    return `VCS repository detection failed in ${this.operation}: ${this.cwd} - ${this.detail}`;
  }
}

export class VcsCheckpointStorageError
  extends /* @__PURE__ */ (() =>
    Schema.TaggedError<VcsCheckpointStorageError>()("VcsCheckpointStorageError", {
      operation: Schema.String,
      cwd: Schema.String,
      stage: Schema.Literals(["isolate", "publish"]),
      cause: Schema.Defect(),
    }))()
{
  override get message(): string {
    return `Could not ${this.stage} checkpoint objects.`;
  }
}

export const VcsError = /* @__PURE__ */ Schema.Union([
  VcsCheckpointStorageError,
  VcsProcessSpawnError,
  VcsProcessExitError,
  VcsProcessTimeoutError,
  VcsProcessStdinWriteError,
  VcsProcessOutputReadError,
  VcsProcessOutputLimitError,
  VcsProcessMissingExitCodeError,
  VcsRepositoryDetectionError,
  VcsUnsupportedOperationError,
]);
export type VcsError = typeof VcsError.Type;
