import {
  EMPTY_LISTING,
  type ExtensionListing,
  readExtensionListing,
  startWebExtensionSync,
  toHotSnapshotExtensions,
} from "@falq/client-runtime/plugins";

import { toastManager } from "~/components/ui/toast";
import { consumeFalqPreload, type FalqHotSnapshotExtensions } from "~/connection/falqHotSnapshot";

import { navigateAppPath } from "./coreCommands";
import type { PluginRuntime } from "./runtime";

export { EMPTY_LISTING, type ExtensionListing, readExtensionListing, toHotSnapshotExtensions };

export interface ExtensionSyncOptions {
  readonly runtime: PluginRuntime;
  readonly url: (path: string) => string;
  readonly readToken: () => Promise<string | null>;
  readonly readBootstrapListing?: () => unknown;
  readonly onListing?: (listing: FalqHotSnapshotExtensions) => void;
  readonly onSettled?: () => void;
}

export function startExtensionSync(options: ExtensionSyncOptions): () => void {
  return startWebExtensionSync({
    ...options,
    consumePreload: consumeFalqPreload,
    onNavigate: navigateAppPath,
    onToast: (toast) => toastManager.add(toast),
  });
}
