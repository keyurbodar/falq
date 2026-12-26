import * as Schema from "effect/Schema";
import {
  Url,
  PREVIEW_TITLE_MAX_LENGTH,
  HtmlPreviewColor,
  PREVIEW_VIEWPORT_PRESET_IDS,
  PreviewViewportSetting,
  PreviewRuntime,
  PreviewAppearancePreference,
  PreviewZoomFactor,
  PreviewTabId,
  PreviewNavStatus,
  BrowserRecordingFrameRate,
  PreviewSessionSnapshot,
  Title,
  PreviewFileDownload,
} from "./previewCore.ts";
import { ThreadId, TrimmedNonEmptyString, NonNegativeInt, PositiveInt } from "./baseSchemas.ts";
import { BrowserProfileId, BrowserProfile, BROWSER_PROFILE_MAX_COUNT } from "./browserProfile.ts";

export const CONFIGURED_LOCAL_SERVER_URLS_MAX_ITEMS = 32;

export const ConfiguredLocalServerUrls = /* @__PURE__ */ (() =>
  Schema.Array(Url).check(Schema.isMaxLength(CONFIGURED_LOCAL_SERVER_URLS_MAX_ITEMS)))();
export const truncatePreviewTitle = (title: string) => {
  const cut = title.slice(0, PREVIEW_TITLE_MAX_LENGTH).replace(/[\uD800-\uDBFF]$/u, "");
  // Regional indicators pair from the start of a run, so an odd run before the cut splits a flag.
  const indicators = /\p{RI}+$/u.exec(cut)?.[0].length ?? 0;
  return indicators % 4 === 2 && /^\p{RI}/u.test(title.slice(cut.length)) ? cut.slice(0, -2) : cut;
};
export const HtmlPreviewTheme = /* @__PURE__ */ (() =>
  Schema.Struct({
    appearance: Schema.Literals(["dark", "light"]),
    colors: Schema.Record(
      Schema.String.check(Schema.isPattern(/^--[a-z0-9-]{1,40}$/)),
      HtmlPreviewColor,
    ).check(Schema.makeFilter((colors) => Object.keys(colors).length <= 48)),
  }))();
export type HtmlPreviewTheme = typeof HtmlPreviewTheme.Type;

/** Fill mode can measure below selectable minimum sizes; validate measurements separately. */
export const PreviewRenderedViewportSize = /* @__PURE__ */ (() =>
  Schema.Struct({
    width: Schema.Int.check(Schema.isGreaterThan(0)),
    height: Schema.Int.check(Schema.isGreaterThan(0)),
  }))();
export type PreviewRenderedViewportSize = typeof PreviewRenderedViewportSize.Type;

export const PreviewViewportPresetId = /* @__PURE__ */ Schema.Literals(PREVIEW_VIEWPORT_PRESET_IDS);
export type PreviewViewportPresetId = typeof PreviewViewportPresetId.Type;

/** Sent as a `hostSetup` message, then as the JSON reason for close code 4503 (shortened to fit 123 bytes). */
export const PreviewStreamHostSetup = /* @__PURE__ */ (() =>
  Schema.Struct({
    need: Schema.Literals(["sandbox", "libraries"]),
    command: Schema.String,
  }))();
export type PreviewStreamHostSetup = typeof PreviewStreamHostSetup.Type;
export const PREVIEW_STREAM_HOST_SETUP_CLOSE_CODE = 4503;
/** The server's browser cannot start (not installed, still installing, unsupported). Preceded by an `unavailable` message with its reason. */
export const PREVIEW_STREAM_UNAVAILABLE_CLOSE_CODE = 4500;

export const PreviewOpenInput = /* @__PURE__ */ (() =>
  Schema.Struct({
    threadId: ThreadId,
    url: Schema.optional(Url),
    viewport: Schema.optional(PreviewViewportSetting),
    profileId: Schema.optional(BrowserProfileId),
    runtime: Schema.optional(PreviewRuntime),
    colorScheme: Schema.optional(PreviewAppearancePreference),
    zoomFactor: Schema.optional(PreviewZoomFactor),
    reveal: Schema.optional(Schema.Boolean),
  }))();
export type PreviewOpenInput = typeof PreviewOpenInput.Type;

export const PreviewReportStatusInput = /* @__PURE__ */ Schema.Struct({
  threadId: ThreadId,
  tabId: PreviewTabId,
  navStatus: PreviewNavStatus,
  canGoBack: Schema.Boolean,
  canGoForward: Schema.Boolean,
});
export type PreviewReportStatusInput = typeof PreviewReportStatusInput.Type;

export const PreviewResizeInput = /* @__PURE__ */ Schema.Struct({
  threadId: ThreadId,
  tabId: PreviewTabId,
  viewport: PreviewViewportSetting,
});
export type PreviewResizeInput = typeof PreviewResizeInput.Type;

/** Requires no tab control, unlike page input. */
export const PreviewAdjustInput = /* @__PURE__ */ (() =>
  Schema.Struct({
    threadId: ThreadId,
    tabId: PreviewTabId,
    colorScheme: Schema.optional(PreviewAppearancePreference),
    zoomFactor: Schema.optional(PreviewZoomFactor),
    hardReload: Schema.optional(Schema.Boolean),
    clear: Schema.optional(Schema.Literals(["cookies", "cache"])),
  }))();
export type PreviewAdjustInput = typeof PreviewAdjustInput.Type;

export const PreviewCloseInput = /* @__PURE__ */ (() =>
  Schema.Struct({
    threadId: ThreadId,
    tabId: Schema.optional(PreviewTabId),
  }))();
export type PreviewCloseInput = typeof PreviewCloseInput.Type;

export const PreviewReportProfilesInput = /* @__PURE__ */ (() =>
  Schema.Struct({
    profiles: Schema.Array(BrowserProfile).check(Schema.isMaxLength(BROWSER_PROFILE_MAX_COUNT)),
    defaultProfileId: BrowserProfileId,
    /** Optional so older clients keep reporting; omitting it keeps the last reported rate. */
    recordingFrameRate: Schema.optional(BrowserRecordingFrameRate),
  }))();
export type PreviewReportProfilesInput = typeof PreviewReportProfilesInput.Type;

export const PreviewClearProfileInput = /* @__PURE__ */ Schema.Struct({
  profileId: BrowserProfileId,
});
export type PreviewClearProfileInput = typeof PreviewClearProfileInput.Type;

export const PreviewListInput = /* @__PURE__ */ Schema.Struct({
  threadId: ThreadId,
});
export type PreviewListInput = typeof PreviewListInput.Type;

export const PreviewListResult = /* @__PURE__ */ (() =>
  Schema.Struct({
    sessions: Schema.Array(PreviewSessionSnapshot),
    /** Identifies the current server process so revision resets are safe. */
    serverEpoch: TrimmedNonEmptyString,
    revision: NonNegativeInt,
  }))();
export type PreviewListResult = typeof PreviewListResult.Type;

const PreviewEventBaseSchema = /* @__PURE__ */ Schema.Struct({
  threadId: TrimmedNonEmptyString,
  tabId: PreviewTabId,
  createdAt: Schema.String,
  serverEpoch: TrimmedNonEmptyString,
  /** Monotonic server state revision shared with PreviewListResult. */
  revision: PositiveInt,
});

const PreviewOpenedEvent = /* @__PURE__ */ (() =>
  Schema.Struct({
    ...PreviewEventBaseSchema.fields,
    type: Schema.Literal("opened"),
    snapshot: PreviewSessionSnapshot,
  }))();

const PreviewNavigatedEvent = /* @__PURE__ */ (() =>
  Schema.Struct({
    ...PreviewEventBaseSchema.fields,
    type: Schema.Literal("navigated"),
    snapshot: PreviewSessionSnapshot,
  }))();

const PreviewResizedEvent = /* @__PURE__ */ (() =>
  Schema.Struct({
    ...PreviewEventBaseSchema.fields,
    type: Schema.Literal("resized"),
    snapshot: PreviewSessionSnapshot,
    request: Schema.optional(
      Schema.Struct({
        hardReload: Schema.optional(Schema.Boolean),
        clear: Schema.optional(Schema.Literals(["cookies", "cache"])),
      }),
    ),
  }))();

const PreviewFailedEvent = /* @__PURE__ */ (() =>
  Schema.Struct({
    ...PreviewEventBaseSchema.fields,
    type: Schema.Literal("failed"),
    url: Url,
    title: Title,
    code: Schema.Int,
    description: Schema.String,
    download: Schema.optional(PreviewFileDownload),
    // Optional so clients still accept failures from servers that predate them.
    canGoBack: Schema.optional(Schema.Boolean),
    canGoForward: Schema.optional(Schema.Boolean),
  }))();

const PreviewClosedEvent = /* @__PURE__ */ (() =>
  Schema.Struct({
    ...PreviewEventBaseSchema.fields,
    type: Schema.Literal("closed"),
  }))();

export const PreviewEvent = /* @__PURE__ */ Schema.Union([
  PreviewOpenedEvent,
  PreviewNavigatedEvent,
  PreviewResizedEvent,
  PreviewFailedEvent,
  PreviewClosedEvent,
]);
export type PreviewEvent = typeof PreviewEvent.Type;

const LocalServerPort = /* @__PURE__ */ (() =>
  Schema.Int.check(Schema.isGreaterThan(0)).check(Schema.isLessThan(65536)))();

export const DiscoveredLocalServer = /* @__PURE__ */ (() =>
  Schema.Struct({
    host: TrimmedNonEmptyString,
    port: LocalServerPort,
    url: Url,
    processName: Schema.NullOr(TrimmedNonEmptyString),
    pid: Schema.NullOr(Schema.Int.check(Schema.isGreaterThan(0))),
    terminal: Schema.NullOr(
      Schema.Struct({
        threadId: ThreadId,
        terminalId: TrimmedNonEmptyString,
      }),
    ),
    /** Started by the thread's agent. Older servers omit it. */
    agent: Schema.optionalKey(Schema.NullOr(Schema.Struct({ threadId: ThreadId }))),
  }))();
export type DiscoveredLocalServer = typeof DiscoveredLocalServer.Type;

export const PreviewStopLocalServerInput = /* @__PURE__ */ Schema.Struct({
  pid: PositiveInt,
  port: LocalServerPort,
});
export type PreviewStopLocalServerInput = typeof PreviewStopLocalServerInput.Type;

export const DiscoveredLocalServerList = /* @__PURE__ */ (() =>
  Schema.Struct({
    servers: Schema.Array(DiscoveredLocalServer),
    scannedAt: Schema.String,
    configuredUrlProbing: Schema.optional(Schema.Literal(true)),
  }))();
export type DiscoveredLocalServerList = typeof DiscoveredLocalServerList.Type;

export class PreviewSessionLookupError
  extends /* @__PURE__ */ (() =>
    Schema.TaggedError<PreviewSessionLookupError>()("PreviewSessionLookupError", {
      threadId: Schema.String,
      tabId: Schema.String,
    }))()
{
  override get message() {
    return `Unknown preview session: thread=${this.threadId}, tab=${this.tabId}`;
  }
}

export class PreviewInvalidUrlError
  extends /* @__PURE__ */ (() =>
    Schema.TaggedError<PreviewInvalidUrlError>()("PreviewInvalidUrlError", {
      inputLength: Schema.Number,
      reason: Schema.Literals(["empty", "parse", "unsupported-protocol", "unexpected"]),
      protocol: Schema.optional(Schema.String),
      cause: Schema.Defect(),
    }))()
{
  override get message() {
    const protocol = this.protocol === undefined ? "" : `: ${this.protocol}`;
    return `Invalid preview URL (${this.reason}${protocol}; input length ${this.inputLength}). Use an http(s) URL or a schemeless host such as localhost:5173. With preview_open, omit url when creating a new tab to open a blank tab.`;
  }
}

export class PreviewControlRequiredError
  extends /* @__PURE__ */ (() =>
    Schema.TaggedError<PreviewControlRequiredError>()("PreviewControlRequiredError", {
      tabId: Schema.String,
    }))()
{
  override get message() {
    return "Take control of the server browser and use its viewer controls.";
  }
}

export class PreviewClearProfileError
  extends /* @__PURE__ */ (() =>
    Schema.TaggedError<PreviewClearProfileError>()("PreviewClearProfileError", {
      profileId: Schema.String,
      cause: Schema.Defect(),
    }))()
{
  override get message() {
    return "The environment could not delete this browser profile's data.";
  }
}

export const PreviewError = /* @__PURE__ */ Schema.Union([
  PreviewSessionLookupError,
  PreviewInvalidUrlError,
  PreviewControlRequiredError,
]);
export type PreviewError = typeof PreviewError.Type;
