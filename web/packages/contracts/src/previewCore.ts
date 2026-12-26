import { TrimmedNonEmptyString } from "./baseSchemas.ts";
import * as Schema from "effect/Schema";
import { BrowserProfileId } from "./browserProfile.ts";

export const PREVIEW_URL_MAX_LENGTH = 2_048;

export const Url = /* @__PURE__ */ (() =>
  TrimmedNonEmptyString.check(Schema.isMaxLength(PREVIEW_URL_MAX_LENGTH)))();
export const PREVIEW_TITLE_MAX_LENGTH = 512;

export const Title = /* @__PURE__ */ (() =>
  Schema.String.check(Schema.isMaxLength(PREVIEW_TITLE_MAX_LENGTH)))();

export const HtmlPreviewColor = /* @__PURE__ */ (() =>
  Schema.String.check(
    Schema.isMaxLength(96),
    Schema.isPattern(
      /^(?:#[\da-f]{3,8}|[a-z]+|(?:rgba?|hsla?|oklch|oklab|lch|lab|hwb|color)\([a-z\d.,%+ /-]+\))$/i,
    ),
  ))();

export const PreviewTabId = /* @__PURE__ */ (() =>
  TrimmedNonEmptyString.check(Schema.isMaxLength(128)))();
export type PreviewTabId = typeof PreviewTabId.Type;

export const PREVIEW_VIEWPORT_MIN_DIMENSION = 240;
export const PREVIEW_VIEWPORT_MAX_DIMENSION = 3840;
export const PREVIEW_VIEWPORT_MAX_AREA = 3840 * 2160;

const PreviewViewportDimension = /* @__PURE__ */ (() =>
  Schema.Int.check(
    Schema.isBetween({
      minimum: PREVIEW_VIEWPORT_MIN_DIMENSION,
      maximum: PREVIEW_VIEWPORT_MAX_DIMENSION,
    }),
  ))();

const viewportAreaFilter = /* @__PURE__ */ Schema.makeFilter(
  ({ width, height }: { readonly width: number; readonly height: number }) =>
    width * height <= PREVIEW_VIEWPORT_MAX_AREA ||
    `Viewport area must not exceed ${PREVIEW_VIEWPORT_MAX_AREA} pixels.`,
);

export const PreviewViewportSize = /* @__PURE__ */ (() =>
  Schema.Struct({
    width: PreviewViewportDimension,
    height: PreviewViewportDimension,
  }).check(viewportAreaFilter))();
export type PreviewViewportSize = typeof PreviewViewportSize.Type;

export const PREVIEW_VIEWPORT_PRESET_IDS = [
  "iphone-se",
  "iphone-xr",
  "iphone-12-pro",
  "iphone-14-pro-max",
  "pixel-7",
  "samsung-galaxy-s8-plus",
  "samsung-galaxy-s20-ultra",
  "ipad-mini",
  "ipad-air",
  "ipad-pro",
  "surface-pro-7",
  "surface-duo",
  "galaxy-z-fold-5",
  "asus-zenbook-fold",
  "samsung-galaxy-a51-71",
  "nest-hub",
  "nest-hub-max",
] as const;

const LEGACY_PREVIEW_VIEWPORT_PRESET_IDS = [
  "desktop-1920x1080",
  "desktop-1440x900",
  "laptop-1366x768",
  "laptop-1280x800",
  "ipad-pro-11",
  "iphone-15-pro",
  "pixel-8",
  "galaxy-s24",
] as const;

const StoredPreviewViewportPresetId = /* @__PURE__ */ (() =>
  Schema.Literals([...PREVIEW_VIEWPORT_PRESET_IDS, ...LEGACY_PREVIEW_VIEWPORT_PRESET_IDS]))();

export const PreviewViewportSetting = /* @__PURE__ */ (() =>
  Schema.Union([
    Schema.TaggedStruct("fill", {}),
    Schema.TaggedStruct("freeform", {
      ...PreviewViewportSize.fields,
    }).check(viewportAreaFilter),
    Schema.TaggedStruct("preset", {
      ...PreviewViewportSize.fields,
      presetId: StoredPreviewViewportPresetId,
    }).check(viewportAreaFilter),
  ]))();
export type PreviewViewportSetting = typeof PreviewViewportSetting.Type;

export const FILL_PREVIEW_VIEWPORT = {
  _tag: "fill",
} as const satisfies PreviewViewportSetting;

/** Shared steps keep settings aligned with desktop Chromium zoom controls. */
export const PREVIEW_ZOOM_LEVELS = [
  0.25, 0.33, 0.5, 0.67, 0.75, 0.8, 0.9, 1.0, 1.1, 1.25, 1.5, 1.75, 2.0, 2.5, 3.0, 4.0, 5.0,
] as const;

export const PreviewZoomFactor = /* @__PURE__ */ Schema.Literals(PREVIEW_ZOOM_LEVELS);
export type PreviewZoomFactor = typeof PreviewZoomFactor.Type;

export const DEFAULT_PREVIEW_ZOOM_FACTOR: PreviewZoomFactor = 1.0;

export const PreviewAppearancePreference = /* @__PURE__ */ Schema.Literals([
  "system",
  "light",
  "dark",
]);
export type PreviewAppearancePreference = typeof PreviewAppearancePreference.Type;

export const DEFAULT_PREVIEW_APPEARANCE: PreviewAppearancePreference = "system";

export const PreviewFileDownload = /* @__PURE__ */ Schema.Struct({
  id: Schema.String,
  fileName: Schema.String,
});

export const PreviewNavStatus = /* @__PURE__ */ (() =>
  Schema.Union([
    Schema.TaggedStruct("Idle", {}),
    Schema.TaggedStruct("Loading", {
      url: Url,
      title: Title,
    }),
    Schema.TaggedStruct("Success", {
      url: Url,
      title: Title,
    }),
    Schema.TaggedStruct("LoadFailed", {
      url: Url,
      title: Title,
      code: Schema.Int,
      description: Schema.String,
      download: Schema.optional(PreviewFileDownload),
    }),
  ]))();
export type PreviewNavStatus = typeof PreviewNavStatus.Type;

export const PreviewRuntime = /* @__PURE__ */ Schema.Literals(["desktop", "server"]);
export type PreviewRuntime = typeof PreviewRuntime.Type;

export const PreviewSessionSnapshot = /* @__PURE__ */ (() =>
  Schema.Struct({
    threadId: TrimmedNonEmptyString,
    tabId: PreviewTabId,
    navStatus: PreviewNavStatus,
    canGoBack: Schema.Boolean,
    canGoForward: Schema.Boolean,
    viewport: Schema.optional(PreviewViewportSetting),
    colorScheme: Schema.optional(PreviewAppearancePreference),
    zoomFactor: Schema.optional(PreviewZoomFactor),
    /** Fixed at open; Electron cannot change a webview partition after attach without losing page state. */
    profileId: Schema.optional(BrowserProfileId),
    runtime: Schema.optional(PreviewRuntime),
    /** The server runs this tab in headless Chromium, so the desktop streams it like other clients. */
    headless: Schema.optional(Schema.Boolean),
    automationOwner: Schema.optional(Schema.String),
    reveal: Schema.optional(Schema.Boolean),
    revealRequest: Schema.optional(Schema.Struct({ id: Schema.String, force: Schema.Boolean })),
    /** The tab whose page opened this one as a popup; clients return to it when the popup closes. */
    openerTabId: Schema.optional(PreviewTabId),
    updatedAt: Schema.String,
  }))();
export type PreviewSessionSnapshot = typeof PreviewSessionSnapshot.Type;

export const BROWSER_RECORDING_FRAME_RATES = [30, 60] as const;
export const BrowserRecordingFrameRate = /* @__PURE__ */ Schema.Literals(
  BROWSER_RECORDING_FRAME_RATES,
);
export type BrowserRecordingFrameRate = typeof BrowserRecordingFrameRate.Type;
export const DEFAULT_BROWSER_RECORDING_FRAME_RATE: BrowserRecordingFrameRate = 30;

export class PreviewStopLocalServerError
  extends /* @__PURE__ */ (() =>
    Schema.TaggedError<PreviewStopLocalServerError>()("PreviewStopLocalServerError", {
      reason: Schema.Literals(["not-found", "shared-group", "unsupported", "signal-failed"]),
      cause: Schema.optional(Schema.Defect()),
    }))()
{
  override get message() {
    switch (this.reason) {
      case "not-found":
        return "This server is no longer running.";
      case "shared-group":
        return "This server shares a process group with T3 Code, an agent, or a terminal shell, so it can't be stopped on its own.";
      case "unsupported":
        return "Stopping servers is not supported on this environment's platform.";
      case "signal-failed":
        return "The server's processes could not be signaled.";
    }
  }
}
