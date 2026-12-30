import { createCoreCommandDispatcher, readSafeAppPath } from "@falq/client-runtime/plugins";
import type { Disposer } from "@falq/sdk";
import type { AnyRouter } from "@tanstack/react-router";

import { openCommandPalette } from "~/commandPaletteBus";
import { toastManager } from "~/components/ui/toast";

export const readAppPath = readSafeAppPath;

type Traverse = (direction: "previous" | "next") => void;
type SidebarCollapsedSetter = (collapsed: boolean) => void;

let router: AnyRouter | null = null;
let traverse: Traverse | null = null;
let sidebarCollapsedSetter: SidebarCollapsedSetter | null = null;

export function setCoreRouter(next: AnyRouter): Disposer {
  router = next;
  return () => {
    if (router === next) router = null;
  };
}

export function setThreadTraversal(next: Traverse): Disposer {
  traverse = next;
  return () => {
    if (traverse === next) traverse = null;
  };
}

export function setSidebarController(next: SidebarCollapsedSetter): Disposer {
  sidebarCollapsedSetter = next;
  return () => {
    if (sidebarCollapsedSetter === next) sidebarCollapsedSetter = null;
  };
}

export function navigateAppPath(target: string): boolean {
  const path = readAppPath(target);
  if (path === null || router === null) return false;
  router.history.push(path);
  return true;
}

export const runCoreCommand = createCoreCommandDispatcher({
  pushPath: (path) => {
    if (router === null) return false;
    router.history.push(path);
    return true;
  },
  traverseThread: (direction) => {
    if (traverse === null) return false;
    traverse(direction);
    return true;
  },
  openPalette: () => openCommandPalette(),
  setSidebarCollapsed: (collapsed) => {
    if (sidebarCollapsedSetter === null) return false;
    sidebarCollapsedSetter(collapsed);
    return true;
  },
  addToast: (toast) => toastManager.add(toast),
});
