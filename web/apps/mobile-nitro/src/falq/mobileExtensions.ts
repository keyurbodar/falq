import {
  createEnvironmentWatcherLayer,
  createMobileExtensionTransport as createTransportKernel,
  EMPTY_MOBILE_LISTING,
  evaluateMobileBundleWithGlobal,
  ExtensionCrashGuard,
  type LocalModeSnapshot,
  MOBILE_CRASH_LIMIT,
  type MobileExtensionEvent,
  type MobileExtensionEventName,
  MobileExtensionHost as MobileExtensionHostKernel,
  type MobileExtensionHostOptions,
  type MobileExtensionListing,
  type MobileExtensionLoadState,
  type MobileExtensionMetadata,
  type MobileServerConnection,
  type MobileSlotRegistration,
  type MobileThemeSkin,
  type MobileUiRendererKind,
  parseMobileExtensionEvent,
  type PullLocalModeSnapshotParams,
  pullLocalModeSnapshot as pullSnapshotKernel,
  type PushLocalModeSnapshotParams,
  type PushLocalModeSnapshotResult,
  pushLocalModeSnapshot as pushSnapshotKernel,
  readMobileExtensionListing as readListingKernel,
  validateMobileThemeJson as validateThemeKernel,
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
  EMPTY_MOBILE_LISTING,
  ExtensionCrashGuard,
  type LocalModeSnapshot,
  MOBILE_CRASH_LIMIT,
  type MobileExtensionEvent,
  type MobileExtensionEventName,
  type MobileExtensionHostOptions,
  type MobileExtensionListing,
  type MobileExtensionLoadState,
  type MobileExtensionMetadata,
  type MobileServerConnection,
  type MobileSlotRegistration,
  type MobileThemeSkin,
  type MobileUiRendererKind,
  parseMobileExtensionEvent,
  type PullLocalModeSnapshotParams,
  type PushLocalModeSnapshotParams,
  type PushLocalModeSnapshotResult,
  SealedSurfaceError,
};

const defaultNativeValidate = (themeId: string, json: string) =>
  getFalqCoreNative()?.validateTheme(themeId, json);

export function validateMobileThemeJson(
  id: string,
  source: unknown,
  validateNative?: (themeId: string, json: string) => string | undefined,
): MobileThemeSkin | null {
  return validateThemeKernel(id, source, validateNative ?? defaultNativeValidate);
}

export function readMobileExtensionListing(
  body: unknown,
  options?: { readonly validateTheme?: (themeId: string, json: string) => string | undefined },
): MobileExtensionListing {
  return readListingKernel(body, {
    validateTheme: options?.validateTheme ?? defaultNativeValidate,
  });
}

export function createMobileExtensionTransport(connection: MobileServerConnection) {
  return createTransportKernel(connection, platformFetch);
}

export function evaluateMobileBundle(code: string) {
  return evaluateMobileBundleWithGlobal(code, installMobileSdkGlobal());
}

export function pushLocalModeSnapshot(
  params: PushLocalModeSnapshotParams,
): Promise<PushLocalModeSnapshotResult> {
  return pushSnapshotKernel(params, platformFetch);
}

export function pullLocalModeSnapshot(
  params: PullLocalModeSnapshotParams,
): Promise<LocalModeSnapshot | null> {
  return pullSnapshotKernel(params, platformFetch);
}

export class MobileExtensionHost extends MobileExtensionHostKernel {
  constructor(options: MobileExtensionHostOptions = {}) {
    super({
      ...options,
      defaultFetch: options.defaultFetch ?? platformFetch,
      validateTheme: options.validateTheme ?? defaultNativeValidate,
      resolveCoreNative: options.resolveCoreNative ?? getFalqCoreNative,
      installSdkGlobal: options.installSdkGlobal ?? installMobileSdkGlobal,
      onSaveThemePreference:
        options.onSaveThemePreference ?? ((theme) => void savePreferences({ theme })),
      renderDeclarativePanel: options.renderDeclarativePanel ?? DeclarativePanelView,
    });
  }
}

export const mobileExtensionHost = new MobileExtensionHost();

export const activeModeIdAtom = Atom.make<string | null>(null).pipe(
  Atom.keepAlive,
  Atom.withLabel("falq:active-mode-id"),
);

export const activeModePathAtom = Atom.make<string | null>(null).pipe(
  Atom.keepAlive,
  Atom.withLabel("falq:active-mode-path"),
);

export const mobileExtensionsMetadataAtom = Atom.make<readonly MobileExtensionMetadata[]>([]).pipe(
  Atom.keepAlive,
  Atom.withLabel("falq:mobile-extensions-metadata"),
);

export const activeMobileThemeOverlayAtom = Atom.make<MobileThemeSkin | null>(null).pipe(
  Atom.keepAlive,
  Atom.withLabel("falq:mobile-theme-overlay"),
);

mobileExtensionHost.subscribe(() => {
  appAtomRegistry.set(mobileExtensionsMetadataAtom, mobileExtensionHost.getAllMetadata());
  appAtomRegistry.set(activeMobileThemeOverlayAtom, mobileExtensionHost.getActiveTheme());
});

export function applyThemeFromServerEvent(themeId: string, appearance?: string): void {
  mobileExtensionHost.applyThemeFromServerEvent(themeId, appearance);
}

export function setActiveMode(modeId: string | null, path?: string): void {
  const normalized = modeId?.trim() ? modeId.trim() : null;
  appAtomRegistry.set(activeModeIdAtom, normalized);
  appAtomRegistry.set(activeModePathAtom, normalized && path?.trim() ? path.trim() : null);
}

export function exitActiveMode(): void {
  setActiveMode(null);
}

export const layerMobileExtensions = createEnvironmentWatcherLayer({
  onActivate: ({ httpBaseUrl, bearerToken }) => {
    void mobileExtensionHost.syncFromServer({ httpBaseUrl, bearerToken });
  },
});
