import {
  PluginRuntimeContext,
  type PortalOutletName,
  PortalOutlets,
  usePluginRuntime,
} from "@falq/client-runtime/plugins";
import type {
  PortalProps,
  StatusBarItemProps,
  TitleBarItemProps,
  TitleBarTitleProps,
} from "@falq/sdk";
import { type ReactNode, use, useCallback, useId, useLayoutEffect, useSyncExternalStore } from "react";
import { createPortal } from "react-dom";

export { type PortalOutletName, PortalOutlets };

const neverChanges = () => () => {};

export function PortalOutlet({ name }: { readonly name: PortalOutletName }) {
  const portals = use(PluginRuntimeContext)?.portals;
  const ref = useCallback(
    (node: HTMLElement | null) => (node && portals ? portals.addNode(name, node) : undefined),
    [portals, name],
  );
  return portals ? <div ref={ref} data-falq-outlet={name} style={{ display: "contents" }} /> : null;
}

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
  return <OutletItem name={`titleBar.${side}`} order={order}>{children}</OutletItem>;
}

export function StatusBarItem({ side = "right", order, children }: StatusBarItemProps) {
  return <OutletItem name={`statusBar.${side}`} order={order}>{children}</OutletItem>;
}

export function TitleBarTitle({ children }: TitleBarTitleProps) {
  const { portals } = usePluginRuntime();
  const id = useId();
  const node = useOutletNode("titleBar.title");
  const top = useSyncExternalStore(portals.subscribe, portals.getTopTitle);
  useLayoutEffect(() => portals.addTitle(id), [portals, id]);
  return node && top === id ? createPortal(children, node) : null;
}

export function PluginPortal({ children }: PortalProps) {
  const node = useOutletNode("overlay");
  return createPortal(children, node ?? document.body);
}
