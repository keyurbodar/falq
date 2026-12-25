import { type ComponentType, createElement, type ReactElement, type ReactNode } from "react";

import { type FalqHostComponents, requireHostBridge } from "./host.ts";
import type { JsonValue } from "./json.ts";

export interface TitleBarItemProps {
  readonly side?: "left" | "right";
  /** Lower comes first. Default 100. */
  readonly order?: number;
  readonly children?: ReactNode;
}

export interface TitleBarTitleProps {
  readonly children?: ReactNode;
}

export interface StatusBarItemProps {
  readonly side?: "left" | "center" | "right";
  /** Lower comes first. Default 100. */
  readonly order?: number;
  readonly children?: ReactNode;
}

export interface PortalProps {
  readonly children?: ReactNode;
}

export interface SandboxedWidgetAction {
  readonly name: string;
  readonly payload: JsonValue;
}

export interface SandboxedHtmlWidgetProps {
  /** Untrusted markup. It runs in its own opaque origin, without network access. */
  readonly html: string;
  readonly title: string;
  /** Data the widget reads as `falq.state` and gets again through `falq.onState(callback)`. */
  readonly state?: JsonValue;
  /** The widget called `falq.setState(next)`. */
  readonly onStateChange?: (state: JsonValue) => void;
  /** The widget called `falq.action(name, payload)`. Treat both as untrusted input. */
  readonly onAction?: (action: SandboxedWidgetAction) => void;
  readonly minHeight?: number;
  readonly maxHeight?: number;
  readonly className?: string;
}

// The app draws these. Going through the bridge lets an extension's bundle use the same component
// objects whichever version of the app loaded it.
function hostComponent<Name extends keyof FalqHostComponents>(
  name: Name,
): FalqHostComponents[Name] {
  type Props = Parameters<Extract<FalqHostComponents[Name], (...args: never[]) => unknown>>[0];
  function HostComponent(props: Props): ReactElement {
    return createElement(requireHostBridge().components[name] as ComponentType<object>, props);
  }
  HostComponent.displayName = name;
  return HostComponent as FalqHostComponents[Name];
}

/** Puts its children in the title bar for as long as it is mounted. */
export const TitleBarItem: ComponentType<TitleBarItemProps> = hostComponent("TitleBarItem");
/** Replaces the title bar's title while mounted. The one mounted last wins. */
export const TitleBarTitle: ComponentType<TitleBarTitleProps> = hostComponent("TitleBarTitle");
/** Puts its children in the status bar for as long as it is mounted. */
export const StatusBarItem: ComponentType<StatusBarItemProps> = hostComponent("StatusBarItem");
/** Draws its children above the app, outside any clipping parent. */
export const Portal: ComponentType<PortalProps> = hostComponent("Portal");
/** Draws untrusted HTML in an opaque-origin iframe. */
export const SandboxedHtmlWidget: ComponentType<SandboxedHtmlWidgetProps> =
  hostComponent("SandboxedHtmlWidget");
