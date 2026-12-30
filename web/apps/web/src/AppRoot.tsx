import { RouterProvider } from "@tanstack/react-router";
import { isElectron } from "./env";
import { startDesktopUpdateLaunchNotice } from "./components/sidebar/updateEverythingRun";
import { useMessages } from "gt-react";
import { useEffect, useState } from "react";

import { startBackgroundThreadAnnouncements } from "./components/BackgroundThreadAnnouncer";
import { startHostFreezeToasts } from "./components/HostFreezeToastCoordinator";
import { startLegacyThreadMigrationToast } from "./components/LegacyThreadMigrationToast";
import { startPermissionUpdateNotices } from "./components/PermissionUpdateNotice";
import { installChatRouteCommands } from "./shortcuts/chatRouteCommands";
import { installCommandPaletteCommands } from "./shortcuts/commandPaletteCommands";
import { useStableCallback } from "./hooks/useStableCallback";
import { appAtomRegistry } from "./rpc/atomRegistry";

import { QuitHoldOverlay } from "./components/QuitHoldOverlay";
import { I18nProvider } from "./i18n/I18nProvider";
import { AppAtomRegistryProvider } from "./rpc/atomRegistry";
import { appPluginRuntime } from "./plugins/appRuntime";
import { CommandScope } from "./plugins/keybindings";
import { PluginRuntimeProvider } from "./plugins/runtime";
import type { AppRouter } from "./router";

function AppNotifications({ router }: { readonly router: AppRouter }) {
  const m = useStableCallback(useMessages());
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Keep notification history and shortcut registrations across language changes.
  useEffect(() => {
    const stop = [
      installChatRouteCommands(router, m),
      installCommandPaletteCommands(router, { messages: m }),
      startBackgroundThreadAnnouncements(appAtomRegistry, router, m),
      startHostFreezeToasts(m),
      startLegacyThreadMigrationToast(m),
      startPermissionUpdateNotices(router, m),
    ];
    if (isElectron) stop.push(startDesktopUpdateLaunchNotice(m));

    let cancelled = false;
    let stopGuideRuns: (() => void) | undefined;
    const loadGuideRuns = () => {
      if (cancelled) return;
      void import("./components/pullRequest/guide/PullRequestGuideRunCoordinator").then(
        ({ startGuideRunNotifications }) => {
          if (cancelled) return;
          stopGuideRuns = startGuideRunNotifications(appAtomRegistry, router, m);
        },
      );
    };
    const idleHandle =
      typeof requestIdleCallback === "function"
        ? requestIdleCallback(loadGuideRuns, { timeout: 2_000 })
        : window.setTimeout(loadGuideRuns, 500);

    return () => {
      cancelled = true;
      if (typeof cancelIdleCallback === "function") cancelIdleCallback(idleHandle);
      else window.clearTimeout(idleHandle);
      stopGuideRuns?.();
      for (const unsubscribe of stop) unsubscribe();
    };
  }, [router, m]);
  return null;
}

export function AppRoot({ router }: { readonly router: AppRouter }) {
  const [pluginRuntime] = useState(appPluginRuntime);
  return (
    <I18nProvider>
      <AppAtomRegistryProvider>
        <AppNotifications router={router} />
        {/* Draws the extensions' overlays and modals and the surface inspector beside the app, and
            the recovery bar in safe mode. */}
        <PluginRuntimeProvider runtime={pluginRuntime}>
          <CommandScope scope="global">
            <RouterProvider router={router} />
          </CommandScope>
        </PluginRuntimeProvider>
        <QuitHoldOverlay />
      </AppAtomRegistryProvider>
    </I18nProvider>
  );
}
