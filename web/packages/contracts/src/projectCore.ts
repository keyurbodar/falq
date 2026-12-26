import * as Schema from "effect/Schema";
import {
  TrimmedNonEmptyString,
  NonBlankString,
  ForwardCompatibleUnion,
  type UnknownUnionMember,
  isUnknownUnionMember,
  ProjectId,
  IsoDateTime,
  CommandId,
  ThreadId,
  NonNegativeInt,
  PositiveInt,
} from "./baseSchemas.ts";
import * as Struct from "effect/Struct";
import * as SchemaTransformation from "effect/SchemaTransformation";
import { RepositoryIdentity, ThreadEnvMode } from "./environment.ts";
import { ModelSelection } from "./modelSelection.ts";

export const PROJECT_SEARCH_CONTENTS_QUERY_MAX_LENGTH = 256;

export const ProjectScriptIcon = /* @__PURE__ */ Schema.Literals([
  "play",
  "test",
  "lint",
  "configure",
  "build",
  "debug",
]);
export type ProjectScriptIcon = typeof ProjectScriptIcon.Type;

export const ProjectScript = /* @__PURE__ */ (() =>
  Schema.Struct({
    id: TrimmedNonEmptyString,
    name: TrimmedNonEmptyString,
    command: TrimmedNonEmptyString,
    icon: ProjectScriptIcon,
    runOnWorktreeCreate: Schema.Boolean,
    runOnSettle: Schema.optional(Schema.Boolean),
    stopOnSettle: Schema.optional(Schema.Boolean),
    async: Schema.optional(Schema.Boolean),
    previewUrl: Schema.optional(TrimmedNonEmptyString),
    autoOpenPreview: Schema.optional(Schema.Boolean),
  }))();
export type ProjectScript = typeof ProjectScript.Type;

export const PROJECT_TRACKED_FOLDERS_MAX = 128;

/**
 * A folder the project works in besides its home folder. Paths are absolute and only mean
 * something on the project's own environment. Git folders get their own history and review.
 */
export const ProjectTrackedFolder = /* @__PURE__ */ (() =>
  Schema.Struct({
    path: NonBlankString,
    name: TrimmedNonEmptyString.check(Schema.isMaxLength(128)),
    /**
     * The server found this repository inside the project folder and keeps the entry in step with
     * the disk. Absent on a folder someone added.
     */
    discovered: Schema.optional(Schema.Boolean),
  }))();
export type ProjectTrackedFolder = typeof ProjectTrackedFolder.Type;

/** The folders a caller adds to a project. Which repositories sit inside it is the server's to say. */
export const ProjectAddedFolders = /* @__PURE__ */ (() =>
  Schema.Array(ProjectTrackedFolder.mapFields(Struct.omit(["discovered"]))).check(
    Schema.isMaxLength(PROJECT_TRACKED_FOLDERS_MAX),
  ))();

export const ProjectTrackedFolders = /* @__PURE__ */ (() =>
  Schema.Array(ProjectTrackedFolder).check(Schema.isMaxLength(PROJECT_TRACKED_FOLDERS_MAX)))();

export const ProjectIconColor = /* @__PURE__ */ Schema.Literals([
  "gray",
  "red",
  "orange",
  "amber",
  "yellow",
  "lime",
  "green",
  "emerald",
  "teal",
  "cyan",
  "sky",
  "blue",
  "indigo",
  "violet",
  "purple",
  "fuchsia",
  "pink",
  "rose",
]);
export type ProjectIconColor = typeof ProjectIconColor.Type;

const ProjectLucideIconName = /* @__PURE__ */ (() =>
  TrimmedNonEmptyString.check(
    Schema.isMaxLength(64),
    Schema.isPattern(/^[a-z0-9]+(?:-[a-z0-9]+)*$/),
  ))();

const ProjectEmoji = /* @__PURE__ */ (() => TrimmedNonEmptyString.check(Schema.isMaxLength(32)))();

// Grapheme-count validation belongs to the server command boundary, not snapshot decoding.
export const ProjectMonogramText = /* @__PURE__ */ (() =>
  TrimmedNonEmptyString.check(
    Schema.isMaxLength(32),
    Schema.isPattern(/^[\p{L}\p{N}][\p{L}\p{N}\p{M}\u200c\u200d]*$/u),
  ))();

const ProjectLucideIcon = /* @__PURE__ */ (() =>
  Schema.Struct({
    kind: Schema.Literal("lucide"),
    name: ProjectLucideIconName,
    color: ProjectIconColor,
  }))();
const ProjectEmojiIcon = /* @__PURE__ */ (() =>
  Schema.Struct({
    kind: Schema.Literal("emoji"),
    emoji: ProjectEmoji,
  }))();
const ProjectMonogramIcon = /* @__PURE__ */ (() =>
  Schema.Struct({
    kind: Schema.Literal("monogram"),
    text: ProjectMonogramText,
    color: ProjectIconColor,
  }))();
export const ProjectFaviconPath = /* @__PURE__ */ (() =>
  NonBlankString.check(
    Schema.isMaxLength(1024),
    Schema.isPattern(/\.(?:avif|gif|icns|ico|jpe?g|png|svg|webp)$/i),
  ))();
export type ProjectFaviconPath = typeof ProjectFaviconPath.Type;

export const ProjectIconOverride = /* @__PURE__ */ Schema.Union([
  ProjectLucideIcon,
  ProjectEmojiIcon,
  ProjectMonogramIcon,
]);
export type ProjectIconOverride = typeof ProjectIconOverride.Type;

const ProjectLucideIconWithLegacyMonogram = /* @__PURE__ */ (() =>
  Schema.Struct({
    ...ProjectLucideIcon.fields,
    monogramText: Schema.optional(ProjectMonogramText),
    monogram: Schema.optional(ProjectMonogramText),
  }))();
export const projectIconMembers = [
  ProjectLucideIconWithLegacyMonogram,
  ProjectEmojiIcon,
  ProjectMonogramIcon,
] as const;
export type ProjectIconMember = (typeof projectIconMembers)[number]["Type"];

export const fromLegacyMonogram = (icon: ProjectIconMember): ProjectIconOverride => {
  if (icon.kind !== "lucide") return icon;
  const text = icon.monogramText ?? icon.monogram;
  return text === undefined
    ? { kind: "lucide", name: icon.name, color: icon.color }
    : { kind: "monogram", text, color: icon.color };
};

export const ReceivedProjectIcon = /* @__PURE__ */ (() =>
  ForwardCompatibleUnion(projectIconMembers, "kind").pipe(
    Schema.decodeTo(
      Schema.NullOr(Schema.toType(ProjectIconOverride)),
      SchemaTransformation.transform<
        ProjectIconOverride | null,
        ProjectIconMember | UnknownUnionMember<"kind">
      >({
        decode: (icon) => (isUnknownUnionMember(icon) ? null : fromLegacyMonogram(icon)),
        encode: (icon) => icon as ProjectIconMember,
      }),
    ),
  ))();

export const Project = /* @__PURE__ */ (() =>
  Schema.Struct({
    id: ProjectId,
    title: TrimmedNonEmptyString,
    workspaceRoot: TrimmedNonEmptyString,
    repositoryIdentity: Schema.optional(Schema.NullOr(RepositoryIdentity)),
    faviconPath: Schema.optional(Schema.NullOr(NonBlankString)),
    projectIcon: Schema.optional(Schema.NullOr(ReceivedProjectIcon)),
    defaultModelSelection: Schema.NullOr(ModelSelection),
    defaultThreadEnvMode: Schema.optional(Schema.NullOr(ThreadEnvMode)),
    // Opt-in because background sync performs network I/O and may move the checkout.
    autoPull: Schema.optional(Schema.Boolean),
    scripts: Schema.Array(ProjectScript),
    // Absent from older servers; that means a single-folder project.
    trackedFolders: Schema.optional(ProjectTrackedFolders),
    pinnedAt: Schema.optional(Schema.NullOr(IsoDateTime)),
    archivedAt: Schema.optional(Schema.NullOr(IsoDateTime)),
    createdAt: IsoDateTime,
    updatedAt: IsoDateTime,
    deletedAt: Schema.NullOr(IsoDateTime),
  }))();
export type Project = typeof Project.Type;

export const ProjectSnapshot = /* @__PURE__ */ (() =>
  Schema.Struct({
    projects: Schema.Array(Project),
    updatedAt: IsoDateTime,
  }))();
export type ProjectSnapshot = typeof ProjectSnapshot.Type;

export const ProjectCreatePayload = /* @__PURE__ */ (() =>
  Schema.Struct({
    title: TrimmedNonEmptyString,
    workspaceRoot: TrimmedNonEmptyString,
    createWorkspaceRootIfMissing: Schema.optional(Schema.Boolean),
    defaultModelSelection: Schema.optional(Schema.NullOr(ModelSelection)),
    scripts: Schema.optional(Schema.Array(ProjectScript)),
    trackedFolders: Schema.optional(ProjectAddedFolders),
  }))();
export type ProjectCreatePayload = typeof ProjectCreatePayload.Type;

export const ProjectUpdatePayload = /* @__PURE__ */ (() =>
  Schema.Struct({
    title: Schema.optional(TrimmedNonEmptyString),
    workspaceRoot: Schema.optional(TrimmedNonEmptyString),
    defaultModelSelection: Schema.optional(Schema.NullOr(ModelSelection)),
    autoPull: Schema.optional(Schema.Boolean),
    projectIcon: Schema.optional(Schema.NullOr(ProjectIconOverride)),
    faviconPath: Schema.optional(Schema.NullOr(NonBlankString)),
    defaultThreadEnvMode: Schema.optional(Schema.NullOr(ThreadEnvMode)),
    scripts: Schema.optional(Schema.Array(ProjectScript)),
    trackedFolders: Schema.optional(
      ProjectAddedFolders.annotate({
        description: "Extra folders by absolute path. Replaces the whole list.",
      }),
    ),
    pinned: Schema.optional(Schema.Boolean),
    archived: Schema.optional(
      Schema.Boolean.annotate({
        description: "Threads and files are kept.",
      }),
    ),
  }))();
export type ProjectUpdatePayload = typeof ProjectUpdatePayload.Type;

export const ProjectMutation = /* @__PURE__ */ (() =>
  Schema.Union([
    Schema.Struct({
      type: Schema.Literal("project.create"),
      commandId: CommandId,
      projectId: ProjectId,
      ...ProjectCreatePayload.fields,
    }),
    Schema.Struct({
      type: Schema.Literal("project.update"),
      commandId: CommandId,
      projectId: ProjectId,
      ...ProjectUpdatePayload.fields,
      // Applied to the list as the server has it, so two clients' edits do not undo each other.
      trackFolders: Schema.optional(ProjectAddedFolders),
      untrackFolders: Schema.optional(Schema.Array(NonBlankString)),
    }),
    Schema.Struct({
      type: Schema.Literal("project.delete"),
      commandId: CommandId,
      projectId: ProjectId,
      force: Schema.optional(Schema.Boolean),
      // The threads a confirm counted: a forced delete refuses when the project gained one since.
      expectedThreadIds: Schema.optional(Schema.Array(ThreadId)),
      // The shell sequence those threads were read at: a thread changed after it was not confirmed.
      snapshotSequence: Schema.optional(NonNegativeInt),
    }),
  ]))();
export type ProjectMutation = typeof ProjectMutation.Type;

export class ProjectMutationError
  extends /* @__PURE__ */ (() =>
    Schema.TaggedError<ProjectMutationError>()("ProjectMutationError", {
      commandId: CommandId,
      message: Schema.String,
      cause: Schema.optional(Schema.Defect()),
    }))() {}

export const ProjectEntriesFailure = /* @__PURE__ */ Schema.Literals([
  "workspace_root_not_found",
  "workspace_root_create_failed",
  "workspace_root_stat_failed",
  "workspace_root_not_directory",
  "search_index_create_failed",
  "search_index_scan_timed_out",
  "search_index_search_failed",
  "directory_list_failed",
]);
export type ProjectEntriesFailure = typeof ProjectEntriesFailure.Type;

export type ProjectEntriesFailureContext = {
  readonly failure: ProjectEntriesFailure;
  readonly normalizedCwd?: string;
  readonly timeout?: string;
  readonly detail?: string;
  readonly cause?: unknown;
};

export function decodedProjectErrorMessage(props: object): string | undefined {
  if (!("message" in props)) return undefined;
  return typeof props.message === "string" ? props.message : undefined;
}

export class ProjectSearchContentsError
  extends /* @__PURE__ */ (() =>
    Schema.TaggedError<ProjectSearchContentsError>()("ProjectSearchContentsError", {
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
        `Failed to search workspace contents in '${props.cwd}'.`,
    } as any);
  }
}

export const ProjectFileFailure = /* @__PURE__ */ Schema.Literals([
  "workspace_path_outside_root",
  "resolved_path_outside_root",
  "path_not_file",
  "binary_file",
  // Only for a write that names `ifRevisions`.
  "changed_on_disk",
  "operation_failed",
]);
export type ProjectFileFailure = typeof ProjectFileFailure.Type;

export const ProjectFileOperation = /* @__PURE__ */ Schema.Literals([
  "realpath-workspace-root",
  "realpath-target",
  "open",
  "stat",
  "read",
  "close",
  "make-directory",
  "write-file",
]);
export type ProjectFileOperation = typeof ProjectFileOperation.Type;

type ProjectFileFailureContext = {
  readonly cwd: string;
  readonly relativePath: string;
  readonly failure: ProjectFileFailure;
  readonly resolvedPath?: string;
  readonly resolvedWorkspaceRoot?: string;
  readonly operation?: ProjectFileOperation;
  readonly operationPath?: string;
  readonly cause?: unknown;
};

export class ProjectReadFileError
  extends /* @__PURE__ */ (() =>
    Schema.TaggedError<ProjectReadFileError>()("ProjectReadFileError", {
      cwd: Schema.optional(TrimmedNonEmptyString),
      relativePath: Schema.optional(Schema.NonEmptyString),
      failure: Schema.optional(ProjectFileFailure),
      resolvedPath: Schema.optional(Schema.NonEmptyString),
      resolvedWorkspaceRoot: Schema.optional(TrimmedNonEmptyString),
      operation: Schema.optional(ProjectFileOperation),
      operationPath: Schema.optional(Schema.NonEmptyString),
      message: TrimmedNonEmptyString,
      cause: Schema.optional(Schema.Defect()),
    }))()
{
  // oxlint-disable-next-line effecttsgo/overridden-schema-constructor -- derives `message` from the other fields so callers do not pass it
  constructor(props: ProjectFileFailureContext) {
    super({
      ...props,
      message:
        decodedProjectErrorMessage(props) ??
        `Failed to read workspace file '${props.relativePath}' in '${props.cwd}'.`,
    } as any);
  }
}

export class ProjectWriteFileError
  extends /* @__PURE__ */ (() =>
    Schema.TaggedError<ProjectWriteFileError>()("ProjectWriteFileError", {
      cwd: Schema.optional(TrimmedNonEmptyString),
      relativePath: Schema.optional(Schema.NonEmptyString),
      failure: Schema.optional(ProjectFileFailure),
      resolvedPath: Schema.optional(Schema.NonEmptyString),
      resolvedWorkspaceRoot: Schema.optional(TrimmedNonEmptyString),
      operation: Schema.optional(ProjectFileOperation),
      operationPath: Schema.optional(Schema.NonEmptyString),
      message: TrimmedNonEmptyString,
      cause: Schema.optional(Schema.Defect()),
    }))()
{
  // oxlint-disable-next-line effecttsgo/overridden-schema-constructor -- derives `message` from the other fields so callers do not pass it
  constructor(props: ProjectFileFailureContext) {
    super({
      ...props,
      message:
        decodedProjectErrorMessage(props) ??
        `Failed to write workspace file '${props.relativePath}' in '${props.cwd}'.`,
    } as any);
  }
}
