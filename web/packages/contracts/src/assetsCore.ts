import * as Schema from "effect/Schema";
import { ToolActivityNativeAppReference } from "./providerRuntime.ts";
import { TrimmedNonEmptyString, ThreadId, TurnItemId, NonNegativeInt } from "./baseSchemas.ts";
import { ProjectFaviconPath } from "./project.ts";
import { EnvironmentThemeId } from "./server.ts";

export const ASSET_PATH_MAX_LENGTH = 4096;

/**
 * The wire tag of a source control host's credentialed media. It names GitHub because GitHub had
 * it first, and servers and clients of different releases must keep understanding each other.
 */
export const SOURCE_CONTROL_MEDIA_ASSET = "github-media" as const;

export const NativeAppIconReference = /* @__PURE__ */ (() =>
  Schema.Union([
    ToolActivityNativeAppReference,
    Schema.TaggedStruct("app-path", {
      path: TrimmedNonEmptyString.check(Schema.isMaxLength(ASSET_PATH_MAX_LENGTH)),
    }),
  ]))();
export type NativeAppIconReference = typeof NativeAppIconReference.Type;

export const AssetResource = /* @__PURE__ */ (() =>
  Schema.Union([
    Schema.TaggedStruct("workspace-file", {
      threadId: ThreadId,
      path: TrimmedNonEmptyString.check(Schema.isMaxLength(ASSET_PATH_MAX_LENGTH)),
    }),
    Schema.TaggedStruct("media-file", {
      threadId: ThreadId,
      path: TrimmedNonEmptyString.check(Schema.isMaxLength(ASSET_PATH_MAX_LENGTH)),
      disposition: Schema.optionalKey(Schema.Literal("attachment")),
      // Written relative to the thread's workspace, so only that host's file is meant.
      hostOnly: Schema.optionalKey(Schema.Literal(true)),
    }),
    Schema.TaggedStruct("draft-workspace-file", {
      cwd: TrimmedNonEmptyString.check(Schema.isMaxLength(ASSET_PATH_MAX_LENGTH)),
      path: TrimmedNonEmptyString.check(Schema.isMaxLength(ASSET_PATH_MAX_LENGTH)),
      disposition: Schema.optionalKey(Schema.Literal("attachment")),
    }),
    Schema.TaggedStruct("attachment", {
      attachmentId: TrimmedNonEmptyString.check(Schema.isMaxLength(256)),
      fileName: Schema.optionalKey(TrimmedNonEmptyString.check(Schema.isMaxLength(255))),
      mimeType: Schema.optionalKey(TrimmedNonEmptyString.check(Schema.isMaxLength(100))),
      /** Defaults to download; viewers may request inline after checking the type is safe. */
      disposition: Schema.optionalKey(Schema.Literals(["inline", "attachment"])),
      renderIntent: Schema.optionalKey(Schema.Literal("mcp-app")),
      mcpAppDocumentId: Schema.optionalKey(Schema.String.check(Schema.isUUID())),
    }),
    Schema.TaggedStruct("tool-output-image", {
      threadId: ThreadId,
      itemId: TurnItemId,
      index: NonNegativeInt,
    }),
    Schema.TaggedStruct("project-favicon", {
      cwd: TrimmedNonEmptyString.check(Schema.isMaxLength(ASSET_PATH_MAX_LENGTH)),
      // Cache-key hint only; the project projection supplies the authoritative path.
      path: Schema.optional(ProjectFaviconPath),
    }),
    Schema.TaggedStruct("native-app-icon", {
      app: NativeAppIconReference,
    }),
    // Media a change request body points at on its host. A private repository serves these only
    // to a request that carries a credential, which the client has none of, so the server fetches
    // them with the credential the host's driver holds for the repository at `cwd`. `repository`
    // names the change request's repository, which can differ from the checkout at `cwd`.
    Schema.TaggedStruct("environment-theme-background", {
      themeId: EnvironmentThemeId,
    }),
    Schema.TaggedStruct(SOURCE_CONTROL_MEDIA_ASSET, {
      cwd: TrimmedNonEmptyString.check(Schema.isMaxLength(ASSET_PATH_MAX_LENGTH)),
      url: TrimmedNonEmptyString.check(Schema.isMaxLength(2048)),
      repository: Schema.optionalKey(TrimmedNonEmptyString.check(Schema.isMaxLength(512))),
    }),
  ]))();
export type AssetResource = typeof AssetResource.Type;

export const AssetImageDimensions = /* @__PURE__ */ (() =>
  Schema.Struct({
    width: NonNegativeInt.check(Schema.isGreaterThanOrEqualTo(1)),
    height: NonNegativeInt.check(Schema.isGreaterThanOrEqualTo(1)),
  }))();
export type AssetImageDimensions = typeof AssetImageDimensions.Type;

export class AssetWorkspaceContextNotFoundError
  extends /* @__PURE__ */ (() =>
    Schema.TaggedError<AssetWorkspaceContextNotFoundError>()("AssetWorkspaceContextNotFoundError", {
      resource: AssetResource,
    }))()
{
  override get message(): string {
    return "Workspace context was not found.";
  }
}

export class AssetWorkspaceAssetNotFoundError
  extends /* @__PURE__ */ (() =>
    Schema.TaggedError<AssetWorkspaceAssetNotFoundError>()("AssetWorkspaceAssetNotFoundError", {
      resource: AssetResource,
      // Absolute path after home/workspace resolution; absent on older servers.
      checkedPath: Schema.optionalKey(Schema.String),
    }))()
{
  override get message(): string {
    return this.resource._tag === "media-file"
      ? "Media file was not found."
      : this.resource._tag === "tool-output-image"
        ? "Tool output image was not found."
        : "Workspace asset was not found.";
  }
}

export class AssetAttachmentNotFoundError
  extends /* @__PURE__ */ (() =>
    Schema.TaggedError<AssetAttachmentNotFoundError>()("AssetAttachmentNotFoundError", {
      resource: AssetResource,
    }))()
{
  override get message(): string {
    return "Attachment was not found.";
  }
}

export class AssetProjectFaviconNotFoundError
  extends /* @__PURE__ */ (() =>
    Schema.TaggedError<AssetProjectFaviconNotFoundError>()("AssetProjectFaviconNotFoundError", {
      resource: AssetResource,
    }))()
{
  override get message(): string {
    return "Project favicon was not found.";
  }
}
