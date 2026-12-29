import type { Disposer, JsonValue } from "@falq/sdk";
import type { AnyRouter } from "@tanstack/react-router";

import { openCommandPalette } from "~/commandPaletteBus";
import { toastManager } from "~/components/ui/toast";

import { UnknownCommandError } from "./commands";

// `core:*`: what keys and extensions may ask of the app itself. Each only moves the user around;
// nothing here changes data or answers a prompt.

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

/** The thread list in the sidebar says which thread is next, since it alone knows its order. */
export function setThreadTraversal(next: Traverse): Disposer {
  traverse = next;
  return () => {
    if (traverse === next) traverse = null;
  };
}

/** Registers the sidebar collapse controller for `core:sidebar.setCollapsed`. */
export function setSidebarController(next: SidebarCollapsedSetter): Disposer {
  sidebarCollapsedSetter = next;
  return () => {
    if (sidebarCollapsedSetter === next) sidebarCollapsedSetter = null;
  };
}

/** `target` as a path of this app, or null when it would lead anywhere else. */
export function readAppPath(target: unknown): string | null {
  if (typeof target !== "string" || !target.startsWith("/")) return null;
  // The browser reads "//host", "/\host" and "/<tab>/host" as another site.
  const base = "http://app.invalid";
  const url = URL.canParse(target, base) ? new URL(target, base) : null;
  if (url === null || url.origin !== base || url.pathname.startsWith("//")) return null;
  return `${url.pathname}${url.search}${url.hash}`;
}

export function navigateAppPath(target: string): boolean {
  const path = readAppPath(target);
  if (path === null || router === null) return false;
  router.history.push(path);
  return true;
}

function navigate(args: JsonValue): void {
  const target =
    typeof args === "object" && args !== null && "to" in args ? (args.to as JsonValue) : args;
  const path = readAppPath(target);
  if (path === null)
    throw new Error('core:navigate needs a path of this app, such as "/settings".');
  if (router === null) throw new Error("There is no page to navigate yet.");
  router.history.push(path);
}

function moveThread(direction: "previous" | "next"): void {
  if (traverse === null) throw new Error("The thread list is not on screen.");
  traverse(direction);
}

function setSidebarCollapsed(args: JsonValue): void {
  const collapsed =
    typeof args === "boolean"
      ? args
      : typeof args === "object" && args !== null && "collapsed" in args && typeof args.collapsed === "boolean"
        ? args.collapsed
        : null;
  if (collapsed === null) {
    throw new Error("core:sidebar.setCollapsed needs a boolean or { collapsed: boolean }.");
  }
  if (sidebarCollapsedSetter === null) {
    throw new Error("The sidebar is not mounted.");
  }
  sidebarCollapsedSetter(collapsed);
}

function showToast(args: JsonValue): void {
  if (typeof args === "string") {
    const title = args.trim();
    if (!title) throw new Error("core:toast needs a non-empty message.");
    toastManager.add({ type: "info", title });
    return;
  }
  if (typeof args !== "object" || args === null || Array.isArray(args)) {
    throw new Error('core:toast needs a string or { title, description?, type? }.');
  }
  const obj = args as Readonly<Record<string, JsonValue>>;
  const title = typeof obj.title === "string" ? obj.title.trim() : "";
  if (!title) throw new Error("core:toast needs a non-empty title.");
  const description = typeof obj.description === "string" ? obj.description : undefined;
  const rawType = typeof obj.type === "string" ? obj.type : "info";
  const type =
    rawType === "success" || rawType === "warning" || rawType === "error" || rawType === "info"
      ? rawType
      : "info";
  toastManager.add({
    type,
    title,
    ...(description !== undefined ? { description } : {}),
  });
}

const COMMANDS: Readonly<Record<string, (args: JsonValue) => void>> = {
  "core:navigate": navigate,
  "core:thread.next": () => moveThread("next"),
  "core:thread.prev": () => moveThread("previous"),
  "core:palette.open": () => openCommandPalette(),
  "core:sidebar.setCollapsed": setSidebarCollapsed,
  "core:toast": showToast,
};

export function runCoreCommand(id: string, args: JsonValue): void {
  const command = Object.hasOwn(COMMANDS, id) ? COMMANDS[id] : undefined;
  if (!command) throw new UnknownCommandError(id);
  command(args);
}
