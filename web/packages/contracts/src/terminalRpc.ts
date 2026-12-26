import * as Schema from "effect/Schema";
import {
  TerminalSessionInput,
  TerminalColsSchema,
  TerminalRowsSchema,
  TerminalEnvSchema,
  TERMINAL_WRITE_MAX_LENGTH,
  TerminalThreadInput,
  TerminalIdSchema,
  SEQUENCE_OSC,
  TrimmedNonEmptyStringSchema,
  TerminalNotRunningError,
} from "./terminalCore.ts";
import { NonBlankString } from "./baseSchemas.ts";
import { ProviderInstanceId } from "./providerInstance.ts";

export const DEFAULT_TERMINAL_ID = "term-1";

export const TerminalOpenInput = /* @__PURE__ */ (() =>
  Schema.Struct({
    ...TerminalSessionInput.fields,
    cwd: NonBlankString,
    worktreePath: Schema.optional(Schema.NullOr(NonBlankString)),
    cols: Schema.optional(TerminalColsSchema),
    rows: Schema.optional(TerminalRowsSchema),
    env: Schema.optional(TerminalEnvSchema),
    providerInstanceId: Schema.optional(ProviderInstanceId),
    stopOnSettle: Schema.optional(Schema.Boolean),
  }))();
export type TerminalOpenInput = typeof TerminalOpenInput.Type;

export const TERMINAL_BRACKETED_PASTE_START = "\x1b[200~";
export const TERMINAL_BRACKETED_PASTE_END = "\x1b[201~";

export const TerminalWriteInput = /* @__PURE__ */ (() =>
  Schema.Struct({
    ...TerminalSessionInput.fields,
    data: Schema.String.check(Schema.isMaxLength(TERMINAL_WRITE_MAX_LENGTH)),
    // Older servers ignore the phase and still receive the bracket markers in data.
    bracketedPaste: Schema.optionalKey(Schema.Literals(["start", "continue", "end", "abort"])),
    plainWrite: Schema.optionalKey(Schema.Literals(["start", "continue", "end", "abort"])),
    // `data` holds one byte per UTF-16 code unit; older servers write it as UTF-8 text.
    binary: Schema.optionalKey(Schema.Boolean),
    // A renderer's answer to a terminal query (DA, DSR, DECRQM). Every attached renderer
    // answers, so the server passes on one viewer's replies; older servers ignore it.
    reply: Schema.optionalKey(Schema.Boolean),
    // Reject the write if the process that owns the paste has gone.
    expectedPid: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThan(0))),
  }).check(
    Schema.makeFilter(({ data, plainWrite }) => (plainWrite === "abort") === (data.length === 0)),
  ))();
export type TerminalWriteInput = typeof TerminalWriteInput.Encoded;

export const TerminalResizeInput = /* @__PURE__ */ (() =>
  Schema.Struct({
    ...TerminalSessionInput.fields,
    cols: TerminalColsSchema,
    rows: TerminalRowsSchema,
  }))();
export type TerminalResizeInput = typeof TerminalResizeInput.Encoded;

export const TerminalClearInput = TerminalSessionInput;
export type TerminalClearInput = typeof TerminalClearInput.Encoded;

export const TerminalCloseInput = /* @__PURE__ */ (() =>
  Schema.Struct({
    ...TerminalThreadInput.fields,
    terminalId: Schema.optional(TerminalIdSchema),
    deleteHistory: Schema.optional(Schema.Boolean),
  }))();
export type TerminalCloseInput = typeof TerminalCloseInput.Type;

export const TerminalSessionStatus = /* @__PURE__ */ Schema.Literals([
  "starting",
  "running",
  "exited",
  "error",
]);
export type TerminalSessionStatus = typeof TerminalSessionStatus.Type;

export const TerminalSessionSnapshot = /* @__PURE__ */ (() =>
  Schema.Struct({
    threadId: Schema.String.check(Schema.isNonEmpty()),
    terminalId: Schema.String.check(Schema.isNonEmpty()),
    cwd: Schema.String.check(Schema.isNonEmpty()),
    worktreePath: Schema.NullOr(NonBlankString),
    status: TerminalSessionStatus,
    pid: Schema.NullOr(Schema.Int.check(Schema.isGreaterThan(0))),
    supportsConditionalWrites: Schema.optional(Schema.Boolean),
    history: Schema.String,
    // Parser state of an unfinished prefix omitted after the replayable history.
    historySequenceState: Schema.optional(
      Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: (0xdbff << 3) | SEQUENCE_OSC })),
    ),
    exitCode: Schema.NullOr(Schema.Int),
    exitSignal: Schema.NullOr(Schema.Int),
    label: Schema.String.check(Schema.isMaxLength(128)),
    updatedAt: Schema.String,
    sequence: Schema.optional(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
    // Rotates on restart or clear so stale incremental attach cursors fall back to a full snapshot.
    sessionGeneration: Schema.optional(TrimmedNonEmptyStringSchema.check(Schema.isMaxLength(128))),
    // True when `history` holds only output after the caller's `afterSequence`.
    incremental: Schema.optional(Schema.Boolean),
    // The PTY grid every renderer of this terminal should draw; absent from older servers.
    cols: Schema.optional(TerminalColsSchema),
    rows: Schema.optional(TerminalRowsSchema),
    // Why the shell failed to start, kept so later attachments can show it.
    error: Schema.optional(Schema.String.check(Schema.isNonEmpty())),
  }))();
export type TerminalSessionSnapshot = typeof TerminalSessionSnapshot.Type;

export const TerminalSummary = /* @__PURE__ */ (() =>
  Schema.Struct({
    threadId: Schema.String.check(Schema.isNonEmpty()),
    terminalId: Schema.String.check(Schema.isNonEmpty()),
    cwd: Schema.String.check(Schema.isNonEmpty()),
    worktreePath: Schema.NullOr(NonBlankString),
    status: TerminalSessionStatus,
    pid: Schema.NullOr(Schema.Int.check(Schema.isGreaterThan(0))),
    exitCode: Schema.NullOr(Schema.Int),
    exitSignal: Schema.NullOr(Schema.Int),
    hasRunningSubprocess: Schema.Boolean,
    label: Schema.String.check(Schema.isMaxLength(128)),
    updatedAt: Schema.String,
  }))();
export type TerminalSummary = typeof TerminalSummary.Type;

const TerminalMetadataSnapshotEvent = /* @__PURE__ */ (() =>
  Schema.Struct({
    type: Schema.Literal("snapshot"),
    terminals: Schema.Array(TerminalSummary),
    managerId: Schema.optional(Schema.String),
  }))();

const TerminalMetadataUpsertEvent = /* @__PURE__ */ (() =>
  Schema.Struct({
    type: Schema.Literal("upsert"),
    terminal: TerminalSummary,
  }))();

const TerminalMetadataRemoveEvent = /* @__PURE__ */ (() =>
  Schema.Struct({
    type: Schema.Literal("remove"),
    threadId: Schema.String.check(Schema.isNonEmpty()),
    terminalId: Schema.String.check(Schema.isNonEmpty()),
  }))();

export const TerminalMetadataStreamEvent = /* @__PURE__ */ Schema.Union([
  TerminalMetadataSnapshotEvent,
  TerminalMetadataUpsertEvent,
  TerminalMetadataRemoveEvent,
]);
export type TerminalMetadataStreamEvent = typeof TerminalMetadataStreamEvent.Type;

const TerminalEventBaseSchema = /* @__PURE__ */ (() =>
  Schema.Struct({
    threadId: Schema.String.check(Schema.isNonEmpty()),
    terminalId: Schema.String.check(Schema.isNonEmpty()),
    sequence: Schema.optional(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
  }))();

const TerminalStartedEvent = /* @__PURE__ */ (() =>
  Schema.Struct({
    ...TerminalEventBaseSchema.fields,
    type: Schema.Literal("started"),
    snapshot: TerminalSessionSnapshot,
  }))();

const TerminalOutputEvent = /* @__PURE__ */ (() =>
  Schema.Struct({
    ...TerminalEventBaseSchema.fields,
    type: Schema.Literal("output"),
    data: Schema.String,
  }))();

const TerminalExitedEvent = /* @__PURE__ */ (() =>
  Schema.Struct({
    ...TerminalEventBaseSchema.fields,
    type: Schema.Literal("exited"),
    exitCode: Schema.NullOr(Schema.Int),
    exitSignal: Schema.NullOr(Schema.Int),
  }))();

const TerminalClosedEvent = /* @__PURE__ */ (() =>
  Schema.Struct({
    ...TerminalEventBaseSchema.fields,
    type: Schema.Literal("closed"),
  }))();

const TerminalErrorEvent = /* @__PURE__ */ (() =>
  Schema.Struct({
    ...TerminalEventBaseSchema.fields,
    type: Schema.Literal("error"),
    message: Schema.String.check(Schema.isNonEmpty()),
  }))();

const TerminalClearedEvent = /* @__PURE__ */ (() =>
  Schema.Struct({
    ...TerminalEventBaseSchema.fields,
    type: Schema.Literal("cleared"),
    pendingControlSequence: Schema.optionalKey(Schema.String),
  }))();

const TerminalRestartedEvent = /* @__PURE__ */ (() =>
  Schema.Struct({
    ...TerminalEventBaseSchema.fields,
    type: Schema.Literal("restarted"),
    snapshot: TerminalSessionSnapshot,
  }))();

const TerminalActivityEvent = /* @__PURE__ */ (() =>
  Schema.Struct({
    ...TerminalEventBaseSchema.fields,
    type: Schema.Literal("activity"),
    hasRunningSubprocess: Schema.Boolean,
    label: Schema.String.check(Schema.isMaxLength(128)),
    // Shared PTY grid changes ride on activity because older clients reject unknown event types.
    cols: Schema.optional(TerminalColsSchema),
    rows: Schema.optional(TerminalRowsSchema),
  }))();

export const TerminalEvent = /* @__PURE__ */ Schema.Union([
  TerminalStartedEvent,
  TerminalOutputEvent,
  TerminalExitedEvent,
  TerminalClosedEvent,
  TerminalErrorEvent,
  TerminalClearedEvent,
  TerminalRestartedEvent,
  TerminalActivityEvent,
]);
export type TerminalEvent = typeof TerminalEvent.Type;

const TerminalAttachSnapshotEvent = /* @__PURE__ */ (() =>
  Schema.Struct({
    type: Schema.Literal("snapshot"),
    snapshot: TerminalSessionSnapshot,
  }))();

export const TerminalAttachStreamEvent = /* @__PURE__ */ Schema.Union([
  TerminalAttachSnapshotEvent,
  TerminalOutputEvent,
  TerminalExitedEvent,
  TerminalClosedEvent,
  TerminalErrorEvent,
  TerminalClearedEvent,
  TerminalRestartedEvent,
  TerminalActivityEvent,
]);
export type TerminalAttachStreamEvent = typeof TerminalAttachStreamEvent.Type;

export class TerminalCwdNotFoundError
  extends /* @__PURE__ */ (() =>
    Schema.TaggedError<TerminalCwdNotFoundError>()("TerminalCwdNotFoundError", {
      cwd: Schema.String,
    }))()
{
  override get message() {
    return `Terminal folder does not exist: ${this.cwd}. Restore the folder at this path before retrying.`;
  }
}

export class TerminalCwdNotDirectoryError
  extends /* @__PURE__ */ (() =>
    Schema.TaggedError<TerminalCwdNotDirectoryError>()("TerminalCwdNotDirectoryError", {
      cwd: Schema.String,
    }))()
{
  override get message() {
    return `Terminal cwd is not a directory: ${this.cwd}`;
  }
}

export class TerminalCwdStatError
  extends /* @__PURE__ */ (() =>
    Schema.TaggedError<TerminalCwdStatError>()("TerminalCwdStatError", {
      cwd: Schema.String,
      cause: Schema.Defect(),
    }))()
{
  override get message() {
    return `Failed to access terminal cwd: ${this.cwd}`;
  }
}

export const TerminalCwdError = /* @__PURE__ */ Schema.Union([
  TerminalCwdNotFoundError,
  TerminalCwdNotDirectoryError,
  TerminalCwdStatError,
]);
export type TerminalCwdError = typeof TerminalCwdError.Type;

export class TerminalHistoryError
  extends /* @__PURE__ */ (() =>
    Schema.TaggedError<TerminalHistoryError>()("TerminalHistoryError", {
      operation: Schema.Literals(["read", "truncate", "migrate"]),
      threadId: Schema.String,
      terminalId: Schema.String,
      cause: Schema.optional(Schema.Defect()),
    }))()
{
  override get message() {
    return `Failed to ${this.operation} terminal history for thread: ${this.threadId}, terminal: ${this.terminalId}`;
  }
}

export class TerminalSessionLookupError
  extends /* @__PURE__ */ (() =>
    Schema.TaggedError<TerminalSessionLookupError>()("TerminalSessionLookupError", {
      threadId: Schema.String,
      terminalId: Schema.String,
    }))()
{
  override get message() {
    return `Unknown terminal thread: ${this.threadId}, terminal: ${this.terminalId}`;
  }
}

export class TerminalProviderInstanceNotFoundError
  extends /* @__PURE__ */ (() =>
    Schema.TaggedError<TerminalProviderInstanceNotFoundError>()(
      "TerminalProviderInstanceNotFoundError",
      {
        providerInstanceId: ProviderInstanceId,
      },
    ))()
{
  override get message() {
    return `Provider instance is not available: ${this.providerInstanceId}`;
  }
}

export class TerminalProviderEnvironmentError
  extends /* @__PURE__ */ (() =>
    Schema.TaggedError<TerminalProviderEnvironmentError>()("TerminalProviderEnvironmentError", {
      providerInstanceId: ProviderInstanceId,
      cause: Schema.Defect(),
    }))()
{
  override get message() {
    return `Could not prepare the terminal environment for provider instance: ${this.providerInstanceId}`;
  }
}

export class TerminalWriteError
  extends /* @__PURE__ */ (() =>
    Schema.TaggedError<TerminalWriteError>()("TerminalWriteError", {
      threadId: Schema.String,
      terminalId: Schema.String,
      terminalPid: Schema.Number,
      cause: Schema.Defect(),
    }))()
{
  override get message() {
    return `Failed to write to terminal for thread: ${this.threadId}, terminal: ${this.terminalId}, PID: ${this.terminalPid}`;
  }
}

export class TerminalResizeError
  extends /* @__PURE__ */ (() =>
    Schema.TaggedError<TerminalResizeError>()("TerminalResizeError", {
      threadId: Schema.String,
      terminalId: Schema.String,
      terminalPid: Schema.Number,
      cols: TerminalColsSchema,
      rows: TerminalRowsSchema,
      cause: Schema.Defect(),
    }))()
{
  override get message() {
    return `Failed to resize terminal for thread: ${this.threadId}, terminal: ${this.terminalId}, PID: ${this.terminalPid} to ${this.cols}x${this.rows}`;
  }
}

export class TerminalProcessChangedError
  extends /* @__PURE__ */ (() =>
    Schema.TaggedError<TerminalProcessChangedError>()("TerminalProcessChangedError", {}))() {}

export const TerminalError = /* @__PURE__ */ Schema.Union([
  TerminalCwdError,
  TerminalHistoryError,
  TerminalSessionLookupError,
  TerminalProviderInstanceNotFoundError,
  TerminalProviderEnvironmentError,
  TerminalNotRunningError,
  TerminalProcessChangedError,
  TerminalWriteError,
  TerminalResizeError,
]);
export type TerminalError = typeof TerminalError.Type;
