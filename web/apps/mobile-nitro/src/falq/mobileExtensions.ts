import {
  createEnvironmentWatcherLayer, createMobileExtensionTransport as createTransportKernel,
  EMPTY_MOBILE_LISTING, evaluateMobileBundleWithGlobal, ExtensionCrashGuard, MOBILE_CRASH_LIMIT,
  MobileExtensionHost as MobileExtensionHostKernel, parseMobileExtensionEvent,
  pullLocalModeSnapshot as pullSnapshotKernel, pushLocalModeSnapshot as pushSnapshotKernel,
  readMobileExtensionListing as readListingKernel, validateMobileThemeJson as validateThemeKernel,
  type LocalModeSnapshot, type MobileExtensionEvent, type MobileExtensionEventName,
  type MobileExtensionHostOptions, type MobileExtensionListing, type MobileExtensionLoadState,
  type MobileExtensionMetadata, type MobileServerConnection, type MobileSlotRegistration,
  type MobileThemeSkin, type MobileUiRendererKind, type PullLocalModeSnapshotParams,
  type PushLocalModeSnapshotParams, type PushLocalModeSnapshotResult,
} from "@falq/client-runtime/plugins";
import { SealedSurfaceError } from "@falq/sdk";
import * as Atom from "effect/reactivity/Atom";
import { platformFetch } from "../platform/globals.ts";
import { savePreferences } from "../state/preferences.ts";
import { appAtomRegistry } from "../state/registry.ts";
import { DeclarativePanelView } from "./DeclarativePanelView.tsx";
import { getFalqCoreNative } from "./falqBridge.ts";
import { installMobileSdkGlobal } from "./mobileSdk.ts";

export {
  EMPTY_MOBILE_LISTING, ExtensionCrashGuard, MOBILE_CRASH_LIMIT, parseMobileExtensionEvent, SealedSurfaceError,
  type LocalModeSnapshot, type MobileExtensionEvent, type MobileExtensionEventName,
  type MobileExtensionHostOptions, type MobileExtensionListing, type MobileExtensionLoadState,
  type MobileExtensionMetadata, type MobileServerConnection, type MobileSlotRegistration,
  type MobileThemeSkin, type MobileUiRendererKind, type PullLocalModeSnapshotParams,
  type PushLocalModeSnapshotParams, type PushLocalModeSnapshotResult,
};

const defaultNativeValidate = (themeId: string, json: string) => getFalqCoreNative()?.validateTheme(themeId, json);
export const validateMobileThemeJson = (id: string, source: unknown, validateNative?: (themeId: string, json: string) => string | undefined): MobileThemeSkin | null =>
  validateThemeKernel(id, source, validateNative ?? defaultNativeValidate);
export const readMobileExtensionListing = (body: unknown, options?: { readonly validateTheme?: (themeId: string, json: string) => string | undefined }): MobileExtensionListing =>
  readListingKernel(body, { validateTheme: options?.validateTheme ?? defaultNativeValidate });
export const createMobileExtensionTransport = (connection: MobileServerConnection) => createTransportKernel(connection, platformFetch);
export const evaluateMobileBundle = (code: string) => evaluateMobileBundleWithGlobal(code, installMobileSdkGlobal());
export const pushLocalModeSnapshot = (params: PushLocalModeSnapshotParams): Promise<PushLocalModeSnapshotResult> => pushSnapshotKernel(params, platformFetch);
export const pullLocalModeSnapshot = (params: PullLocalModeSnapshotParams): Promise<LocalModeSnapshot | null> => pullSnapshotKernel(params, platformFetch);

export class MobileExtensionHost extends MobileExtensionHostKernel {
  constructor(options: MobileExtensionHostOptions = {}) {
    super({
      ...options,
      defaultFetch: options.defaultFetch ?? platformFetch,
      validateTheme: options.validateTheme ?? defaultNativeValidate,
      resolveCoreNative: options.resolveCoreNative ?? getFalqCoreNative,
      installSdkGlobal: options.installSdkGlobal ?? installMobileSdkGlobal,
      onSaveThemePreference: options.onSaveThemePreference ?? ((theme) => void savePreferences({ theme })),
      renderDeclarativePanel: options.renderDeclarativePanel ?? DeclarativePanelView,
    });
  }
}

export const mobileExtensionHost = new MobileExtensionHost();
export const activeModeIdAtom = Atom.make<string | null>(null).pipe(Atom.keepAlive, Atom.withLabel("falq:active-mode-id"));
export const activeModePathAtom = Atom.make<string | null>(null).pipe(Atom.keepAlive, Atom.withLabel("falq:active-mode-path"));
export const mobileExtensionsMetadataAtom = Atom.make<readonly MobileExtensionMetadata[]>([]).pipe(Atom.keepAlive, Atom.withLabel("falq:mobile-extensions-metadata"));
export const activeMobileThemeOverlayAtom = Atom.make<MobileThemeSkin | null>(null).pipe(Atom.keepAlive, Atom.withLabel("falq:mobile-theme-overlay"));

mobileExtensionHost.subscribe(() => {
  appAtomRegistry.set(mobileExtensionsMetadataAtom, mobileExtensionHost.getAllMetadata());
  appAtomRegistry.set(activeMobileThemeOverlayAtom, mobileExtensionHost.getActiveTheme());
});

export const applyThemeFromServerEvent = (themeId: string, appearance?: string): void =>
  mobileExtensionHost.applyThemeFromServerEvent(themeId, appearance);
export function setActiveMode(modeId: string | null, path?: string): void {
  const normalized = modeId?.trim() ? modeId.trim() : null;
  appAtomRegistry.set(activeModeIdAtom, normalized);
  appAtomRegistry.set(activeModePathAtom, normalized && path?.trim() ? path.trim() : null);
}
export const exitActiveMode = (): void => setActiveMode(null);
export const layerMobileExtensions = createEnvironmentWatcherLayer({
  onActivate: ({ httpBaseUrl, bearerToken }) => void mobileExtensionHost.syncFromServer({ httpBaseUrl, bearerToken }),
});
