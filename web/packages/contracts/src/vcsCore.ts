import * as Schema from "effect/Schema";

export const VcsDriverKind = /* @__PURE__ */ Schema.Literals(["git", "jj", "unknown"]);
export type VcsDriverKind = typeof VcsDriverKind.Type;

export interface VcsProcessErrorContext {
  readonly operation: string;
  readonly command: string;
  readonly cwd: string;
  readonly argumentCount?: number;
}

export interface VcsProcessSpawnFailure {
  readonly cause: unknown;
}

export interface VcsProcessTimeoutFailure {
  readonly timeoutMs: number;
}

export interface VcsProcessExitFailure {
  readonly exitCode: number;
  readonly stderr: string;
  readonly stderrTruncated: boolean;
}

export class VcsUnsupportedOperationError
  extends /* @__PURE__ */ (() =>
    Schema.TaggedError<VcsUnsupportedOperationError>()("VcsUnsupportedOperationError", {
      operation: Schema.String,
      kind: VcsDriverKind,
      detail: Schema.String,
    }))()
{
  override get message(): string {
    return `VCS operation is unsupported for ${this.kind} in ${this.operation}: ${this.detail}`;
  }
}
