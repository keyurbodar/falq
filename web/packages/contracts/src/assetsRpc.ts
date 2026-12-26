import * as Schema from "effect/Schema";
import {
  AssetResource,
  ASSET_PATH_MAX_LENGTH,
  AssetImageDimensions,
  AssetWorkspaceContextNotFoundError,
  AssetWorkspaceAssetNotFoundError,
  AssetAttachmentNotFoundError,
  AssetProjectFaviconNotFoundError,
} from "./assetsCore.ts";
import { TrimmedNonEmptyString, NonNegativeInt } from "./baseSchemas.ts";
import {
  PROVIDER_SEND_TURN_SUPPORTED_IMAGE_MIME_TYPES,
  PROVIDER_SEND_TURN_MAX_IMAGE_BYTES,
  PROVIDER_SEND_TURN_MAX_DIRECT_FILE_BYTES,
  PROVIDER_SEND_TURN_MAX_FILE_BYTES,
} from "./chatAttachment.ts";

export const AssetCreateUrlInput = /* @__PURE__ */ Schema.Struct({
  resource: AssetResource,
});
export type AssetCreateUrlInput = typeof AssetCreateUrlInput.Type;

export const AssetCreateUrlResult = /* @__PURE__ */ (() =>
  Schema.Struct({
    // The signed token carries the workspace root and path, base64-encoded.
    relativeUrl: TrimmedNonEmptyString.check(
      Schema.isMaxLength(16_384),
      Schema.isPattern(
        /^\/api\/assets\/(?!\.{1,2}\/)[\w.-]+\/(?!(?:\.|%2[eE]){1,2}$)[^/\\?#\s]+$/u,
      ),
    ),
    expiresAt: Schema.Number,
    sourcePath: Schema.optional(
      TrimmedNonEmptyString.check(Schema.isMaxLength(ASSET_PATH_MAX_LENGTH)),
    ),
    imageDimensions: Schema.optional(AssetImageDimensions),
    /** Changes only when the file's contents or identity change, unlike `relativeUrl`, which is re-signed on every mint. */
    fileRevision: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(256))),
    mcpAppDocumentProof: Schema.optionalKey(TrimmedNonEmptyString),
  }))();
export type AssetCreateUrlResult = typeof AssetCreateUrlResult.Type;

export const ATTACHMENT_UPLOAD_URL_TTL_MS = 10 * 60_000;

const ImageAttachmentCreateUploadUrlInput = /* @__PURE__ */ (() =>
  Schema.Struct({
    type: Schema.optionalKey(Schema.Literal("image")),
    name: TrimmedNonEmptyString.check(Schema.isMaxLength(255)),
    mimeType: Schema.Literals(PROVIDER_SEND_TURN_SUPPORTED_IMAGE_MIME_TYPES),
    sizeBytes: NonNegativeInt.check(
      Schema.isGreaterThanOrEqualTo(1),
      Schema.isLessThanOrEqualTo(PROVIDER_SEND_TURN_MAX_IMAGE_BYTES),
    ),
  }))();

const fileAttachmentCreateUploadUrlInput = (maxBytes: number) =>
  Schema.Struct({
    type: Schema.Literal("file"),
    name: TrimmedNonEmptyString.check(Schema.isMaxLength(255)),
    mimeType: TrimmedNonEmptyString.check(Schema.isMaxLength(100)),
    sizeBytes: NonNegativeInt.check(
      Schema.isGreaterThanOrEqualTo(1),
      Schema.isLessThanOrEqualTo(maxBytes),
    ),
  });

/** The server refuses a file past the usual cap unless the upload arrives on a direct route. */
export const AttachmentCreateUploadUrlInput = /* @__PURE__ */ (() =>
  Schema.Union([
    ImageAttachmentCreateUploadUrlInput,
    fileAttachmentCreateUploadUrlInput(PROVIDER_SEND_TURN_MAX_DIRECT_FILE_BYTES),
  ]))();
/** Uploads an agent tool prepares stay within the usual cap. */
export const AgentAttachmentCreateUploadUrlInput = /* @__PURE__ */ (() =>
  Schema.Union([
    ImageAttachmentCreateUploadUrlInput,
    fileAttachmentCreateUploadUrlInput(PROVIDER_SEND_TURN_MAX_FILE_BYTES),
  ]))();
export type AttachmentCreateUploadUrlInput = typeof AttachmentCreateUploadUrlInput.Type;

export const AttachmentCreateUploadUrlResult = /* @__PURE__ */ (() =>
  Schema.Struct({
    attachmentId: TrimmedNonEmptyString.check(Schema.isMaxLength(256)),
    relativeUrl: TrimmedNonEmptyString.check(
      Schema.isMaxLength(4096),
      Schema.isPattern(/^\/api\/attachments\/upload\/(?!\.{1,2}$)[\w.-]+$/u),
    ),
    expiresAt: Schema.Number,
  }))();
export type AttachmentCreateUploadUrlResult = typeof AttachmentCreateUploadUrlResult.Type;

export const AttachmentDeleteInput = /* @__PURE__ */ (() =>
  Schema.Struct({
    attachmentId: TrimmedNonEmptyString.check(Schema.isMaxLength(256)),
  }))();
export type AttachmentDeleteInput = typeof AttachmentDeleteInput.Type;

export class AttachmentUploadSigningKeyError
  extends /* @__PURE__ */ (() =>
    Schema.TaggedError<AttachmentUploadSigningKeyError>()("AttachmentUploadSigningKeyError", {
      cause: Schema.Defect(),
    }))()
{
  override get message(): string {
    return "Failed to load the attachment upload signing key.";
  }
}

export class AssetWorkspaceContextResolutionError
  extends /* @__PURE__ */ (() =>
    Schema.TaggedError<AssetWorkspaceContextResolutionError>()(
      "AssetWorkspaceContextResolutionError",
      {
        resource: AssetResource,
        cause: Schema.Defect(),
      },
    ))()
{
  override get message(): string {
    return "Failed to resolve workspace context.";
  }
}

export class AssetWorkspaceRootNormalizationError
  extends /* @__PURE__ */ (() =>
    Schema.TaggedError<AssetWorkspaceRootNormalizationError>()(
      "AssetWorkspaceRootNormalizationError",
      {
        resource: AssetResource,
        cause: Schema.Defect(),
      },
    ))()
{
  override get message(): string {
    return "Failed to normalize the workspace root.";
  }
}

export class AssetWorkspacePathValidationError
  extends /* @__PURE__ */ (() =>
    Schema.TaggedError<AssetWorkspacePathValidationError>()("AssetWorkspacePathValidationError", {
      resource: AssetResource,
      cause: Schema.Defect(),
    }))()
{
  override get message(): string {
    return "Workspace file path must be relative to the project root.";
  }
}

export class AssetPreviewTypeValidationError
  extends /* @__PURE__ */ (() =>
    Schema.TaggedError<AssetPreviewTypeValidationError>()("AssetPreviewTypeValidationError", {
      resource: AssetResource,
    }))()
{
  override get message(): string {
    return this.resource._tag === "media-file" || this.resource._tag === "draft-workspace-file"
      ? "Only images, videos, audio, HTML, and PDF files can be previewed."
      : "Only browser documents and images can be previewed.";
  }
}

export class AssetWorkspaceAssetInspectionError
  extends /* @__PURE__ */ (() =>
    Schema.TaggedError<AssetWorkspaceAssetInspectionError>()("AssetWorkspaceAssetInspectionError", {
      resource: AssetResource,
      cause: Schema.Defect(),
    }))()
{
  override get message(): string {
    return this.resource._tag === "media-file"
      ? "Failed to inspect the media file."
      : "Failed to inspect the workspace asset.";
  }
}

export class AssetWorkspaceResolutionError
  extends /* @__PURE__ */ (() =>
    Schema.TaggedError<AssetWorkspaceResolutionError>()("AssetWorkspaceResolutionError", {
      resource: AssetResource,
      cause: Schema.Defect(),
    }))()
{
  override get message(): string {
    return "Failed to resolve workspace.";
  }
}

export class AssetProjectFaviconResolutionError
  extends /* @__PURE__ */ (() =>
    Schema.TaggedError<AssetProjectFaviconResolutionError>()("AssetProjectFaviconResolutionError", {
      resource: AssetResource,
      cause: Schema.Defect(),
    }))()
{
  override get message(): string {
    return "Failed to resolve project favicon.";
  }
}

export class AssetProjectFaviconInspectionError
  extends /* @__PURE__ */ (() =>
    Schema.TaggedError<AssetProjectFaviconInspectionError>()("AssetProjectFaviconInspectionError", {
      resource: AssetResource,
      cause: Schema.Defect(),
    }))()
{
  override get message(): string {
    return "Failed to inspect the project favicon.";
  }
}

export class AssetSigningKeyLoadError
  extends /* @__PURE__ */ (() =>
    Schema.TaggedError<AssetSigningKeyLoadError>()("AssetSigningKeyLoadError", {
      resource: AssetResource,
      cause: Schema.Defect(),
    }))()
{
  override get message(): string {
    return "Failed to load the asset signing key.";
  }
}

// The tag predates the rename and stays: clients on either side of an update decode it.
export class AssetSourceControlMediaUrlValidationError
  extends /* @__PURE__ */ (() =>
    Schema.TaggedError<AssetSourceControlMediaUrlValidationError>()(
      "AssetGitHubMediaUrlValidationError",
      {},
    ))()
{
  override get message(): string {
    return "Only media a source control host keeps behind a credential can be fetched with one.";
  }
}

export const AssetAccessError = /* @__PURE__ */ Schema.Union([
  AssetWorkspaceContextNotFoundError,
  AssetWorkspaceContextResolutionError,
  AssetWorkspaceRootNormalizationError,
  AssetWorkspacePathValidationError,
  AssetPreviewTypeValidationError,
  AssetWorkspaceAssetInspectionError,
  AssetWorkspaceAssetNotFoundError,
  AssetWorkspaceResolutionError,
  AssetAttachmentNotFoundError,
  AssetProjectFaviconResolutionError,
  AssetProjectFaviconInspectionError,
  AssetProjectFaviconNotFoundError,
  AssetSourceControlMediaUrlValidationError,
  AssetSigningKeyLoadError,
]);
export type AssetAccessError = typeof AssetAccessError.Type;
