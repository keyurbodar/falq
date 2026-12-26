import * as Schema from "effect/Schema";

import { SnapShotSource } from "./chatAttachment.ts";

import { AssistantCitation } from "./assistantCitations.ts";
import {
  EnvironmentId,
  ForwardCompatibleArray,
  GuestMessageId,
  GuestShareId,
  NonNegativeInt,
  PositiveInt,
  ThreadId,
  TrimmedNonEmptyString,
  TurnItemId,
} from "./baseSchemas.ts";
import { GUEST_MESSAGE_MAX_LENGTH, GUEST_NAME_MAX_LENGTH } from "./guestShare.ts";

/** Image and file records reference `ChatAttachment` ids, never bytes. */

export const COMPOSER_CONTEXT_KINDS = [
  "image",
  "file",
  "terminal",
  "element",
  "preview-annotation",
  "review-comment",
  "mention",
  "skill",
  "thread",
  "environment",
  "response",
] as const;
export type KnownComposerContextKind = (typeof COMPOSER_CONTEXT_KINDS)[number];

const CONTEXT_ID_MAX_CHARS = 128;
const CONTEXT_ID_PATTERN = /^[a-z0-9_-]+$/i;
const CONTEXT_KIND_PATTERN = /^[a-z][a-z0-9-]{0,39}$/;
const KNOWN_KIND_PATTERN = /* @__PURE__ */ (() =>
  new RegExp(`^(?!(?:${COMPOSER_CONTEXT_KINDS.join("|")})$)`))();

export const COMPOSER_CONTEXT_LABEL_MAX_CHARS = 200;
export const COMPOSER_CONTEXT_TERMINAL_TEXT_MAX_CHARS = 64_000;
const COMPOSER_CONTEXT_ELEMENT_HTML_MAX_CHARS = 8_000;
export const COMPOSER_CONTEXT_ELEMENT_STYLES_MAX_CHARS = 8_000;
export const COMPOSER_CONTEXT_REVIEW_TEXT_MAX_CHARS = 16_000;
export const COMPOSER_CONTEXT_REVIEW_DIFF_MAX_CHARS = 32_000;
export const COMPOSER_CONTEXT_PREVIEW_COMMENT_MAX_CHARS = 8_000;
export const COMPOSER_CONTEXT_PAGE_URL_MAX_CHARS = 2_048;
export const COMPOSER_CONTEXT_PAGE_TITLE_MAX_CHARS = 2_048;
export const COMPOSER_CONTEXT_SHORT_STRING_MAX_CHARS = 2_048;
export const COMPOSER_CONTEXT_TAG_NAME_MAX_CHARS = 255;
export const COMPOSER_CONTEXT_PREVIEW_ELEMENTS_MAX = 50;
export const COMPOSER_CONTEXT_PREVIEW_STYLE_CHANGES_MAX = 200;

export const ComposerContextId = /* @__PURE__ */ (() =>
  TrimmedNonEmptyString.check(
    Schema.isMaxLength(CONTEXT_ID_MAX_CHARS),
    Schema.isPattern(CONTEXT_ID_PATTERN),
  ).pipe(Schema.brand("ComposerContextId")))();
export type ComposerContextId = typeof ComposerContextId.Type;

export const ComposerContextReferenceId = /* @__PURE__ */ (() =>
  TrimmedNonEmptyString.check(
    Schema.isMaxLength(CONTEXT_ID_MAX_CHARS),
    Schema.isPattern(CONTEXT_ID_PATTERN),
  ).pipe(Schema.brand("ComposerContextReferenceId")))();
export type ComposerContextReferenceId = typeof ComposerContextReferenceId.Type;

export const ComposerContextKind = /* @__PURE__ */ (() =>
  TrimmedNonEmptyString.check(Schema.isPattern(CONTEXT_KIND_PATTERN)))();
export type ComposerContextKind = typeof ComposerContextKind.Type;

// Duplicates the private ChatAttachmentId rules to avoid an orchestration.ts import cycle.
const ContextAttachmentId = /* @__PURE__ */ (() =>
  TrimmedNonEmptyString.check(
    Schema.isMaxLength(CONTEXT_ID_MAX_CHARS),
    Schema.isPattern(CONTEXT_ID_PATTERN),
  ))();
const ContextLabel = /* @__PURE__ */ (() =>
  Schema.String.check(Schema.isMaxLength(COMPOSER_CONTEXT_LABEL_MAX_CHARS)))();
const BoundedString = (max: number) => Schema.String.check(Schema.isMaxLength(max));
const ShortString = /* @__PURE__ */ BoundedString(COMPOSER_CONTEXT_SHORT_STRING_MAX_CHARS);
const NullableShortString = /* @__PURE__ */ Schema.NullOr(ShortString);
const PageUrl = /* @__PURE__ */ BoundedString(COMPOSER_CONTEXT_PAGE_URL_MAX_CHARS);
const PageTitle = /* @__PURE__ */ (() =>
  Schema.NullOr(BoundedString(COMPOSER_CONTEXT_PAGE_TITLE_MAX_CHARS)))();

export const PullRequestContextMetadata = /* @__PURE__ */ (() =>
  Schema.Struct({
    number: PositiveInt,
    title: ShortString,
    url: ShortString,
    headBranch: ShortString,
    baseBranch: ShortString,
    state: Schema.Literals(["open", "closed", "merged"]),
    isDraft: Schema.Boolean,
  }))();
export type PullRequestContextMetadata = typeof PullRequestContextMetadata.Type;

const recordBase = /* @__PURE__ */ (() =>
  ({
    version: Schema.Literal(1),
    contextId: ComposerContextId,
    label: ContextLabel,
  }) as const)();

const attachmentBinding = /* @__PURE__ */ (() =>
  ({
    attachmentId: ContextAttachmentId,
    name: TrimmedNonEmptyString.check(Schema.isMaxLength(255)),
    mimeType: TrimmedNonEmptyString.check(Schema.isMaxLength(100)),
    sizeBytes: NonNegativeInt,
  }) as const)();

export const ImageContextRecord = /* @__PURE__ */ (() =>
  Schema.Struct({
    ...recordBase,
    kind: Schema.Literal("image"),
    ...attachmentBinding,
    source: Schema.optional(SnapShotSource),
  }))();
export type ImageContextRecord = typeof ImageContextRecord.Type;

export const FileContextRecord = /* @__PURE__ */ (() =>
  Schema.Struct({
    ...recordBase,
    kind: Schema.Literal("file"),
    ...attachmentBinding,
  }))();
export type FileContextRecord = typeof FileContextRecord.Type;

export const TerminalContextRecord = /* @__PURE__ */ (() =>
  Schema.Struct({
    ...recordBase,
    kind: Schema.Literal("terminal"),
    terminalId: TrimmedNonEmptyString.check(Schema.isMaxLength(255)),
    terminalLabel: TrimmedNonEmptyString.check(Schema.isMaxLength(255)),
    lineStart: NonNegativeInt,
    lineEnd: NonNegativeInt,
    text: BoundedString(COMPOSER_CONTEXT_TERMINAL_TEXT_MAX_CHARS),
  }).check(Schema.makeFilter((record) => record.lineEnd >= record.lineStart)))();
export type TerminalContextRecord = typeof TerminalContextRecord.Type;

export const ElementContextSource = /* @__PURE__ */ (() =>
  Schema.Struct({
    functionName: NullableShortString,
    fileName: NullableShortString,
    lineNumber: Schema.NullOr(NonNegativeInt),
    columnNumber: Schema.NullOr(NonNegativeInt),
  }))();
export type ElementContextSource = typeof ElementContextSource.Type;

export const ElementContextDetails = /* @__PURE__ */ (() =>
  Schema.Struct({
    pageUrl: PageUrl,
    pageTitle: PageTitle,
    tagName: TrimmedNonEmptyString.check(Schema.isMaxLength(COMPOSER_CONTEXT_TAG_NAME_MAX_CHARS)),
    selector: NullableShortString,
    htmlPreview: BoundedString(COMPOSER_CONTEXT_ELEMENT_HTML_MAX_CHARS),
    componentName: NullableShortString,
    source: Schema.NullOr(ElementContextSource),
    styles: BoundedString(COMPOSER_CONTEXT_ELEMENT_STYLES_MAX_CHARS),
  }))();
export type ElementContextDetails = typeof ElementContextDetails.Type;

export const ElementContextRecord = /* @__PURE__ */ (() =>
  Schema.Struct({
    ...recordBase,
    kind: Schema.Literal("element"),
    ...ElementContextDetails.fields,
  }))();
export type ElementContextRecord = typeof ElementContextRecord.Type;

// `optionalKey` rejects explicit undefined within one record, so only that record is dropped.
export const PreviewAnnotationContextRecord = /* @__PURE__ */ (() =>
  Schema.Struct({
    ...recordBase,
    kind: Schema.Literal("preview-annotation"),
    annotationId: ShortString,
    pageUrl: PageUrl,
    pageTitle: PageTitle,
    comment: BoundedString(COMPOSER_CONTEXT_PREVIEW_COMMENT_MAX_CHARS),
    targetSummary: ShortString,
    styleChanges: Schema.Array(ShortString).check(
      Schema.isMaxLength(COMPOSER_CONTEXT_PREVIEW_STYLE_CHANGES_MAX),
    ),
    elements: Schema.optionalKey(
      Schema.Array(ElementContextDetails).check(
        Schema.isMaxLength(COMPOSER_CONTEXT_PREVIEW_ELEMENTS_MAX),
      ),
    ),
    elementIds: Schema.optionalKey(
      Schema.Array(ShortString).check(Schema.isMaxLength(COMPOSER_CONTEXT_PREVIEW_ELEMENTS_MAX)),
    ),
    regionCount: Schema.optionalKey(NonNegativeInt),
    strokeCount: Schema.optionalKey(NonNegativeInt),
    styleChangeDetails: Schema.optionalKey(
      Schema.Array(
        Schema.Struct({
          targetId: ShortString,
          selector: NullableShortString,
          property: ShortString,
          previousValue: BoundedString(COMPOSER_CONTEXT_ELEMENT_STYLES_MAX_CHARS),
          value: BoundedString(COMPOSER_CONTEXT_ELEMENT_STYLES_MAX_CHARS),
        }),
      ).check(Schema.isMaxLength(COMPOSER_CONTEXT_PREVIEW_STYLE_CHANGES_MAX)),
    ),
    screenshotContextId: Schema.optionalKey(ComposerContextId),
  }))();
export type PreviewAnnotationContextRecord = typeof PreviewAnnotationContextRecord.Type;

export const ReviewCommentContextRecord = /* @__PURE__ */ (() =>
  Schema.Struct({
    ...recordBase,
    kind: Schema.Literal("review-comment"),
    sectionId: Schema.NonEmptyString.check(Schema.isMaxLength(4_096)),
    sectionTitle: ShortString,
    filePath: Schema.NonEmptyString.check(Schema.isMaxLength(2_048)),
    startIndex: NonNegativeInt,
    endIndex: NonNegativeInt,
    rangeLabel: ShortString,
    text: BoundedString(COMPOSER_CONTEXT_REVIEW_TEXT_MAX_CHARS),
    diff: BoundedString(COMPOSER_CONTEXT_REVIEW_DIFF_MAX_CHARS),
    fenceLanguage: Schema.optionalKey(BoundedString(64)),
    pullRequest: Schema.optionalKey(PullRequestContextMetadata),
  }).check(Schema.makeFilter((record) => record.endIndex >= record.startIndex)))();
export type ReviewCommentContextRecord = typeof ReviewCommentContextRecord.Type;

export const MentionContextRecord = /* @__PURE__ */ (() =>
  Schema.Struct({
    ...recordBase,
    kind: Schema.Literal("mention"),
    path: Schema.NonEmptyString.check(Schema.isMaxLength(2_048)),
  }))();
export type MentionContextRecord = typeof MentionContextRecord.Type;

export const SkillContextRecord = /* @__PURE__ */ (() =>
  Schema.Struct({
    ...recordBase,
    kind: Schema.Literal("skill"),
    name: TrimmedNonEmptyString.check(Schema.isMaxLength(255)),
  }))();
export type SkillContextRecord = typeof SkillContextRecord.Type;

export const ThreadContextRecord = /* @__PURE__ */ (() =>
  Schema.Struct({
    ...recordBase,
    kind: Schema.Literal("thread"),
    environmentId: EnvironmentId,
    threadId: ThreadId,
    title: ContextLabel,
  }))();
export type ThreadContextRecord = typeof ThreadContextRecord.Type;

/**
 * One of the user's machines (a T3 Code environment), mentioned so the agent
 * links it or works there. Only identity travels: the agent links it by id,
 * and the user's client supplies its addresses.
 */
export const EnvironmentContextRecord = /* @__PURE__ */ (() =>
  Schema.Struct({
    ...recordBase,
    kind: Schema.Literal("environment"),
    environmentId: EnvironmentId,
  }))();
export type EnvironmentContextRecord = typeof EnvironmentContextRecord.Type;

/**
 * An earlier assistant response the user is replying to. Only its identity and opening travel:
 * the agent rereads the rest by item id, so a reply costs the same however long the response is.
 */
export const ResponseContextRecord = /* @__PURE__ */ (() =>
  Schema.Struct({
    ...recordBase,
    kind: Schema.Literal("response"),
    /** Where the response is and how it starts, as the reader saw it. */
    citation: AssistantCitation,
    itemId: TurnItemId,
    /** The subagents whose results that response reported on. */
    subagents: Schema.optional(
      Schema.Array(
        Schema.Struct({
          threadId: ThreadId,
          title: ContextLabel,
          /** Set when the subagent's thread lives on a linked environment. */
          environmentId: Schema.optional(EnvironmentId),
        }),
      ).check(Schema.isMaxLength(20)),
    ),
  }))();
export type ResponseContextRecord = typeof ResponseContextRecord.Type;

const isJson = /* @__PURE__ */ Schema.is(Schema.Json);

/** Excludes known discriminators so malformed known records fail their own schema. */
export const UnknownContextRecord = /* @__PURE__ */ (() =>
  Schema.Struct({
    ...recordBase,
    kind: ComposerContextKind.check(Schema.isPattern(KNOWN_KIND_PATTERN)),
    payload: Schema.Unknown.check(
      Schema.makeFilter((payload) => {
        let encoded: string | undefined;
        try {
          encoded = JSON.stringify(payload);
        } catch {
          return false;
        }
        return encoded !== undefined && encoded.length <= 64_000 && isJson(payload);
      }),
    ),
  }))();
export type UnknownContextRecord = typeof UnknownContextRecord.Type;

export const KnownComposerContextRecord = /* @__PURE__ */ Schema.Union([
  ImageContextRecord,
  FileContextRecord,
  TerminalContextRecord,
  ElementContextRecord,
  PreviewAnnotationContextRecord,
  ReviewCommentContextRecord,
  MentionContextRecord,
  SkillContextRecord,
  ThreadContextRecord,
  EnvironmentContextRecord,
  ResponseContextRecord,
]);
export type KnownComposerContextRecord = typeof KnownComposerContextRecord.Type;

export const ComposerContextRecord = /* @__PURE__ */ (() =>
  Schema.Union([...KnownComposerContextRecord.members, UnknownContextRecord]))();
export type ComposerContextRecord = typeof ComposerContextRecord.Type;

export const COMPOSER_CONTEXT_MAX_RECORDS = 200;
const COMPOSER_CONTEXT_MAX_SERIALIZED_CHARS = 16_000_000;

/**
 * Marks a user message as a guest's, sent by the owner. The message `text` keeps the attributed
 * form the agent reads; clients show `text` here with `name` beside it. Only the server sets it.
 */
export const GuestMessageAttribution = /* @__PURE__ */ (() =>
  Schema.Struct({
    guestMessageId: GuestMessageId,
    name: TrimmedNonEmptyString.check(Schema.isMaxLength(GUEST_NAME_MAX_LENGTH)),
    text: Schema.String.check(Schema.isMaxLength(GUEST_MESSAGE_MAX_LENGTH)),
    /** The link the guest used. Only that link's guest may load the message's files. */
    shareId: Schema.optional(GuestShareId),
  }))();
export type GuestMessageAttribution = typeof GuestMessageAttribution.Type;

/** Structured context riding on a user message. Undecodable records are dropped, not fatal. */
export const OrchestrationMessageContext = /* @__PURE__ */ (() =>
  Schema.Struct({
    version: Schema.Literal(1),
    guest: Schema.optional(GuestMessageAttribution),
    records: Schema.Array(Schema.Unknown)
      .check(
        Schema.isMaxLength(COMPOSER_CONTEXT_MAX_RECORDS),
        Schema.makeFilter((records) => {
          try {
            return JSON.stringify(records).length <= COMPOSER_CONTEXT_MAX_SERIALIZED_CHARS;
          } catch {
            return false;
          }
        }),
      )
      .pipe(Schema.decodeTo(ForwardCompatibleArray(ComposerContextRecord)))
      .check(
        Schema.makeFilter(
          (records) => new Set(records.map((record) => record.contextId)).size === records.length,
        ),
      ),
  }))();
export type OrchestrationMessageContext = typeof OrchestrationMessageContext.Type;
