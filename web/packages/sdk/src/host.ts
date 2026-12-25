import type { ComponentType } from "react";

import type {
  PortalProps,
  SandboxedHtmlWidgetProps,
  StatusBarItemProps,
  TitleBarItemProps,
  TitleBarTitleProps,
} from "./components.ts";

// The app's half of the SDK. Only the app imports `@falq/sdk/host`; extensions never see it.

export interface FalqHostComponents {
  readonly TitleBarItem: ComponentType<TitleBarItemProps>;
  readonly TitleBarTitle: ComponentType<TitleBarTitleProps>;
  readonly StatusBarItem: ComponentType<StatusBarItemProps>;
  readonly Portal: ComponentType<PortalProps>;
  readonly SandboxedHtmlWidget: ComponentType<SandboxedHtmlWidgetProps>;
}

export interface FalqHostBridge {
  readonly components: FalqHostComponents;
}

let installed: FalqHostBridge | null = null;

/** Returns a function that takes this bridge away again, unless another replaced it. */
export function installHostBridge(bridge: FalqHostBridge): () => void {
  installed = bridge;
  return () => {
    if (installed === bridge) installed = null;
  };
}

export function requireHostBridge(): FalqHostBridge {
  if (installed === null) {
    throw new Error("@falq/sdk components only work inside Falq: no host bridge is installed.");
  }
  return installed;
}
