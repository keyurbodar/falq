import "./i18n/initializeI18n";
import React from "react";
import ReactDOM from "react-dom/client";

import "@fontsource-variable/inter";
import "./index.css";

import { trackKeyboardLayout } from "@t3tools/shared/keyboardLayout";
import { startAppServices } from "./appInit";
import { AppRoot } from "./AppRoot";
import { toastManager } from "./components/ui/toast";
import { isElectron } from "./env";
import { isLocaleReady, whenLocaleReady } from "./i18n/runtime";
import {
  chunkLoadState,
  markAppBooted,
  registerChunkUpdateAvailableHandler,
} from "./lib/chunkReloadGuard";
import { scheduleFalqComputeWarmup } from "./lib/falqCompute";
import { registerFalqComputeLoaders } from "./lib/falqComputeLoader";
import { installGlobalDropGuard } from "./lib/globalDropGuard";
import { whenInitialExtensionSyncSettled } from "./plugins/hostShell";

const stopTrackingKeyboardLayout = trackKeyboardLayout();
const stopGlobalDropGuard = installGlobalDropGuard();
import.meta.hot?.dispose(() => {
  stopTrackingKeyboardLayout();
  stopGlobalDropGuard();
});

registerChunkUpdateAvailableHandler(() => {
  toastManager.add({
    type: "info",
    title: "A newer version of Falq is available — reload when ready",
    timeout: 0,
    actionProps: {
      children: "Reload",
      onClick: () => window.location.reload(),
    },
  });
});

registerFalqComputeLoaders();
scheduleFalqComputeWarmup(1500);

const router = startAppServices();

const initialRouteLoad = router.load();
// Run extension sync in parallel so first paint is never delayed waiting for plugins.
void whenInitialExtensionSyncSettled(120);

function renderApp(): void {
  // Route chunk failures resolve router.load() and surface later through the error boundary.
  if (chunkLoadState.reloadScheduled) return;
  ReactDOM.createRoot(document.getElementById("root") as HTMLElement).render(
    <React.StrictMode>
      <AppRoot router={router} />
    </React.StrictMode>,
  );
  markAppBooted();
}

export const startup = initialRouteLoad
  // Only wait for async translation catalogs when a non-default locale is loading.
  .then(() => (isLocaleReady() ? undefined : whenLocaleReady()))
  .then(renderApp)
  .catch((error: unknown) => {
    if (chunkLoadState.reloadScheduled) return;
    throw error;
  });

if (
  import.meta.env.PROD &&
  !isElectron &&
  "serviceWorker" in navigator &&
  new URLSearchParams(window.location.search).get("safe") !== "1"
) {
  const registerServiceWorker = () => {
    void navigator.serviceWorker.register("/sw.js").catch(() => undefined);
  };
  if (document.readyState === "complete") {
    registerServiceWorker();
  } else {
    window.addEventListener("load", registerServiceWorker, { once: true });
  }
}
