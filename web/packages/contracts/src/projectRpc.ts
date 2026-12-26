import * as Schema from "effect/Schema";
import {
  projectIconMembers,
  ProjectIconOverride,
  type ProjectIconMember,
  fromLegacyMonogram,
  PROJECT_SEARCH_CONTENTS_QUERY_MAX_LENGTH,
  ProjectEntriesFailure,
  type ProjectEntriesFailureContext,
  decodedProjectErrorMessage,
} from "./projectCore.ts";
import * as SchemaTransformation from "effect/SchemaTransformation";
import {
  TrimmedNonEmptyString,
  TrimmedString,
  PositiveInt,
  NonNegativeInt,
  NonBlankString,
  ProjectId,
  ThreadId,
} from "./baseSchemas.ts";

const PROJECT_SEARCH_ENTRIES_MAX_LIMIT = 200;
const PROJECT_SEARCH_CONTENTS_MAX_LIMIT = 500;
const PROJECT_FILE_PATH_MAX_LENGTH = 4096;

export const StoredProjectIcon = /* @__PURE__ */ (() =>
  Schema.Union(projectIconMembers).pipe(
    Schema.decodeTo(
      Schema.toType(ProjectIconOverride),
      SchemaTransformation.transform<ProjectIconOverride, ProjectIconMember>({
        decode: fromLegacyMonogram,
        encode: (icon) => icon,
      }),
    ),
  ))();

export const ProjectEntryKind = /* @__PURE__ */ Schema.Literals(["file", "directory"]);
export type ProjectEntryKind = typeof ProjectEntryKind.Type;

export const ProjectSearchEntriesInput = /* @__PURE__ */ (() =>
  Schema.Struct({
    cwd: TrimmedNonEmptyString,
    query: TrimmedString.check(Schema.isMaxLength(256)),
    limit: PositiveInt.check(Schema.isLessThanOrEqualTo(PROJECT_SEARCH_ENTRIES_MAX_LIMIT)),
    kind: Schema.optional(ProjectEntryKind),
    imageOnly: Schema.optional(Schema.Boolean),
  }))();
export type ProjectSearchEntriesInput = typeof ProjectSearchEntriesInput.Type;

// Paths keep the spaces a file name has, as in the file read and write results.
export const ProjectEntry = /* @__PURE__ */ (() =>
  Schema.Struct({
    path: Schema.NonEmptyString,
    kind: ProjectEntryKind,
    ignored: Schema.optional(Schema.Boolean),
  }))();
export type ProjectEntry = typeof ProjectEntry.Type;

export const ProjectSearchEntriesResult = /* @__PURE__ */ (() =>
  Schema.Struct({
    entries: Schema.Array(ProjectEntry),
    truncated: Schema.Boolean,
  }))();
export type ProjectSearchEntriesResult = typeof ProjectSearchEntriesResult.Type;

export const ProjectSearchContentsInput = /* @__PURE__ */ (() =>
  Schema.Struct({
    cwd: TrimmedNonEmptyString,
    // Preserve whitespace because it is significant in content queries.
    query: Schema.String.check(
      Schema.isNonEmpty(),
      Schema.isMaxLength(PROJECT_SEARCH_CONTENTS_QUERY_MAX_LENGTH),
    ),
    limit: PositiveInt.check(Schema.isLessThanOrEqualTo(PROJECT_SEARCH_CONTENTS_MAX_LIMIT)),
    caseSensitive: Schema.Boolean,
    wholeWord: Schema.Boolean,
    useRegex: Schema.Boolean,
  }))();
export type ProjectSearchContentsInput = typeof ProjectSearchContentsInput.Type;

export const ProjectContentMatchRange = /* @__PURE__ */ Schema.Struct({
  start: NonNegativeInt,
  end: NonNegativeInt,
});
export type ProjectContentMatchRange = typeof ProjectContentMatchRange.Type;

export const ProjectContentMatch = /* @__PURE__ */ (() =>
  Schema.Struct({
    path: Schema.NonEmptyString,
    lineNumber: PositiveInt,
    lineContent: Schema.String,
    matchRanges: Schema.Array(ProjectContentMatchRange),
  }))();
export type ProjectContentMatch = typeof ProjectContentMatch.Type;

export const ProjectSearchContentsResult = /* @__PURE__ */ (() =>
  Schema.Struct({
    matches: Schema.Array(ProjectContentMatch),
    truncated: Schema.Boolean,
    regexFallbackError: Schema.optional(Schema.String),
  }))();
export type ProjectSearchContentsResult = typeof ProjectSearchContentsResult.Type;

export const ProjectListEntriesInput = /* @__PURE__ */ (() =>
  Schema.Struct({
    cwd: NonBlankString,
    directoryPath: Schema.optional(Schema.String),
  }))();
export type ProjectListEntriesInput = typeof ProjectListEntriesInput.Type;

export const ProjectListEntriesResult = /* @__PURE__ */ (() =>
  Schema.Struct({
    entries: Schema.Array(ProjectEntry),
    truncated: Schema.Boolean,
  }))();
export type ProjectListEntriesResult = typeof ProjectListEntriesResult.Type;

// Untracked files git ignores. Wholly ignored folders such as `node_modules`
// are left out, so the list stays small enough to pick from.
export const ProjectListIgnoredFilesInput = /* @__PURE__ */ (() =>
  Schema.Struct({
    cwd: TrimmedNonEmptyString,
    /** Case-insensitive path substring, applied before the listing cap. */
    query: Schema.optionalKey(TrimmedString.check(Schema.isMaxLength(256))),
  }))();
export type ProjectListIgnoredFilesInput = typeof ProjectListIgnoredFilesInput.Type;

export const ProjectIgnoredFile = /* @__PURE__ */ Schema.Struct({
  path: Schema.NonEmptyString,
  byteLength: NonNegativeInt,
});
export type ProjectIgnoredFile = typeof ProjectIgnoredFile.Type;

export const ProjectListIgnoredFilesResult = /* @__PURE__ */ (() =>
  Schema.Struct({
    files: Schema.Array(ProjectIgnoredFile),
    truncated: Schema.Boolean,
  }))();
export type ProjectListIgnoredFilesResult = typeof ProjectListIgnoredFilesResult.Type;

export class ProjectSearchEntriesError
  extends /* @__PURE__ */ (() =>
    Schema.TaggedError<ProjectSearchEntriesError>()("ProjectSearchEntriesError", {
      cwd: Schema.optional(TrimmedNonEmptyString),
      queryLength: Schema.optional(NonNegativeInt),
      limit: Schema.optional(PositiveInt),
      failure: Schema.optional(ProjectEntriesFailure),
      normalizedCwd: Schema.optional(TrimmedNonEmptyString),
      timeout: Schema.optional(TrimmedNonEmptyString),
      detail: Schema.optional(TrimmedNonEmptyString),
      message: TrimmedNonEmptyString,
      cause: Schema.optional(Schema.Defect()),
    }))()
{
  // oxlint-disable-next-line effecttsgo/overridden-schema-constructor -- derives `message` from the other fields so callers do not pass it
  constructor(
    props: ProjectEntriesFailureContext & {
      readonly cwd: string;
      readonly queryLength: number;
      readonly limit: number;
    },
  ) {
    super({
      ...props,
      message:
        decodedProjectErrorMessage(props) ??
        `Failed to search workspace entries in '${props.cwd}'.`,
    } as any);
  }
}

export class ProjectListEntriesError
  extends /* @__PURE__ */ (() =>
    Schema.TaggedError<ProjectListEntriesError>()("ProjectListEntriesError", {
      cwd: Schema.optional(NonBlankString),
      failure: Schema.optional(ProjectEntriesFailure),
      normalizedCwd: Schema.optional(NonBlankString),
      timeout: Schema.optional(TrimmedNonEmptyString),
      detail: Schema.optional(TrimmedNonEmptyString),
      message: TrimmedNonEmptyString,
      cause: Schema.optional(Schema.Defect()),
    }))()
{
  // oxlint-disable-next-line effecttsgo/overridden-schema-constructor -- derives `message` from the other fields so callers do not pass it
  constructor(props: ProjectEntriesFailureContext & { readonly cwd: string }) {
    super({
      ...props,
      message:
        decodedProjectErrorMessage(props) ?? `Failed to list workspace entries in '${props.cwd}'.`,
    } as any);
  }
}

export const ProjectReadFileInput = /* @__PURE__ */ (() =>
  Schema.Struct({
    cwd: TrimmedNonEmptyString,
    // Workspace-relative or absolute host path; only workspace-relative paths are writable.
    relativePath: Schema.NonEmptyString.check(Schema.isMaxLength(PROJECT_FILE_PATH_MAX_LENGTH)),
    // Optional files can be absent without failing the read.
    allowMissing: Schema.optional(Schema.Boolean),
  }))();
export type ProjectReadFileInput = typeof ProjectReadFileInput.Type;

export const ProjectReadFileResult = /* @__PURE__ */ (() =>
  Schema.Struct({
    relativePath: Schema.NonEmptyString,
    contents: Schema.String,
    byteLength: NonNegativeInt,
    truncated: Schema.Boolean,
    // Omitted by older servers; false only for an absent optional file.
    exists: Schema.optional(Schema.Boolean),
    // True when a link takes a workspace path outside the root, where writes are refused.
    readOnly: Schema.optional(Schema.Boolean),
  }))();
export type ProjectReadFileResult = typeof ProjectReadFileResult.Type;

export const ProjectWriteFileInput = /* @__PURE__ */ (() =>
  Schema.Struct({
    cwd: TrimmedNonEmptyString,
    relativePath: Schema.NonEmptyString.check(Schema.isMaxLength(PROJECT_FILE_PATH_MAX_LENGTH)),
    contents: Schema.String,
    // `fileContentRevision` of each text this write may replace. A file with any other text than these
    // and `contents`, or a deleted one, stays as it is and the write fails with `changed_on_disk`.
    // Omitted, it replaces what is there.
    ifRevisions: Schema.optional(Schema.Array(Schema.String)),
  }))();
export type ProjectWriteFileInput = typeof ProjectWriteFileInput.Type;

export const ProjectWriteFileResult = /* @__PURE__ */ Schema.Struct({
  relativePath: Schema.NonEmptyString,
});
export type ProjectWriteFileResult = typeof ProjectWriteFileResult.Type;

export const ProjectEnsureScratchResult = /* @__PURE__ */ Schema.Struct({
  projectId: ProjectId,
});
export type ProjectEnsureScratchResult = typeof ProjectEnsureScratchResult.Type;

export const ProjectCreateNewInput = /* @__PURE__ */ (() =>
  Schema.Struct({
    name: TrimmedNonEmptyString.check(Schema.isMaxLength(200)),
  }))();
export type ProjectCreateNewInput = typeof ProjectCreateNewInput.Type;

export const ProjectCreateNewResult = /* @__PURE__ */ (() =>
  Schema.Struct({
    projectId: ProjectId,
    workspaceRoot: TrimmedNonEmptyString,
    /** The project and its files exist either way. */
    commitError: Schema.optionalKey(TrimmedNonEmptyString),
  }))();
export type ProjectCreateNewResult = typeof ProjectCreateNewResult.Type;

export const ProjectCreateFromThreadInput = /* @__PURE__ */ Schema.Struct({
  threadId: ThreadId,
});
export type ProjectCreateFromThreadInput = typeof ProjectCreateFromThreadInput.Type;

export const ProjectCreateFromThreadResult = /* @__PURE__ */ Schema.Struct({
  projectId: ProjectId,
});
export type ProjectCreateFromThreadResult = typeof ProjectCreateFromThreadResult.Type;
