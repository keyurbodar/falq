import type {
  Disposer,
  PortalProps,
  StatusBarItemProps,
  TitleBarItemProps,
  TitleBarTitleProps,
} from "@falq/sdk";
import {
  type ReactNode,
  use,
  useCallback,
  useLayoutEffect,
  useId,
  useSyncExternalStore,
} from "react";
import { createPortal } from "react-dom";

import { PluginRuntimeContext, usePluginRuntime } from "./runtimeContext";

export type PortalOutletName =
  | "titleBar.left"
  | "titleBar.title"
  | "titleBar.right"
  | "statusBar.left"
  | "statusBar.center"
  | "statusBar.right"
  | "overlay";

/** Where the host's outlets are in the page, and which title is on top. */
export class PortalOutlets {
  // Newest last. A bar that remounts mounts its new outlet before the old one unmounts.
  readonly #nodes = new Map<PortalOutletName, readonly HTMLElement[]>();
  readonly #listeners = new Set<() => void>();
  #titles: readonly string[] = [];

  readonly subscribe = (listener: () => void): Disposer => {
    this.#listeners.add(listener);
    return () => void this.#listeners.delete(listener);
  };

  #notify(): void {
    for (const listener of Array.from(this.#listeners)) listener();
  }

  getNode(name: PortalOutletName): HTMLElement | null {
    return this.#nodes.get(name)?.at(-1) ?? null;
  }

  addNode(name: PortalOutletName, node: HTMLElement): Disposer {
    this.#nodes.set(name, [...(this.#nodes.get(name) ?? []), node]);
    this.#notify();
    return () => {
      this.#nodes.set(name, this.#nodes.get(name)?.filter((other) => other !== node) ?? []);
      this.#notify();
    };
  }

  readonly getTopTitle = (): string | null => this.#titles.at(-1) ?? null;

  addTitle(id: string): Disposer {
    this.#titles = [...this.#titles, id];
    this.#notify();
    return () => {
      this.#titles = this.#titles.filter((other) => other !== id);
      this.#notify();
    };
  }
}

const neverChanges = () => () => {};

/** A place the host gives to `<TitleBarItem>` and the like. It has no box of its own. */
export function PortalOutlet({ name }: { readonly name: PortalOutletName }) {
  const portals = use(PluginRuntimeContext)?.portals;
  const ref = useCallback(
    (node: HTMLElement | null) => (node && portals ? portals.addNode(name, node) : undefined),
    [portals, name],
  );
  if (!portals) return null;
  return <div ref={ref} data-falq-outlet={name} style={{ display: "contents" }} />;
}

/** The title bar's title: `children`, until an extension mounts a `<TitleBarTitle>`. */
export function TitleOutlet({ children }: { readonly children?: ReactNode }) {
  const portals = use(PluginRuntimeContext)?.portals;
  const replaced = useSyncExternalStore(
    portals?.subscribe ?? neverChanges,
    () => (portals?.getTopTitle() ?? null) !== null,
  );
  return (
    <>
      {replaced ? null : children}
      <PortalOutlet name="titleBar.title" />
    </>
  );
}

function useOutletNode(name: PortalOutletName): HTMLElement | null {
  const { portals } = usePluginRuntime();
  return useSyncExternalStore(portals.subscribe, () => portals.getNode(name));
}

function OutletItem({
  name,
  order = 100,
  children,
}: {
  readonly name: PortalOutletName;
  readonly order?: number | undefined;
  readonly children?: ReactNode;
}) {
  const node = useOutletNode(name);
  return node && createPortal(<div style={{ order }}>{children}</div>, node);
}

export function TitleBarItem({ side = "right", order, children }: TitleBarItemProps) {
  return (
    <OutletItem name={`titleBar.${side}`} order={order}>
      {children}
    </OutletItem>
  );
}

export function StatusBarItem({ side = "right", order, children }: StatusBarItemProps) {
  return (
    <OutletItem name={`statusBar.${side}`} order={order}>
      {children}
    </OutletItem>
  );
}

export function TitleBarTitle({ children }: TitleBarTitleProps) {
  const { portals } = usePluginRuntime();
  const id = useId();
  const node = useOutletNode("titleBar.title");
  const top = useSyncExternalStore(portals.subscribe, portals.getTopTitle);
  useLayoutEffect(() => portals.addTitle(id), [portals, id]);
  return node && top === id ? createPortal(children, node) : null;
}

/** Outside every clipping parent: the overlay outlet, or the page's body before it mounts. */
export function PluginPortal({ children }: PortalProps) {
  const node = useOutletNode("overlay");
  return createPortal(children, node ?? document.body);
}
