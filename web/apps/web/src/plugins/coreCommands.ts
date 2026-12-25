import type { Disposer, JsonValue } from "@falq/sdk";
import type { AnyRouter } from "@tanstack/react-router";

import { openCommandPalette } from "~/commandPaletteBus";

import { UnknownCommandError } from "./commands";

// `core:*`: what keys and extensions may ask of the app itself. Each only moves the user around;
// nothing here changes data or answers a prompt.

type Traverse = (direction: "previous" | "next") => void;

let router: AnyRouter | null = null;
let traverse: Traverse | null = null;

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

/** `target` as a path of this app, or null when it would lead anywhere else. */
export function readAppPath(target: unknown): string | null {
  if (typeof target !== "string" || !target.startsWith("/")) return null;
  // The browser reads "//host", "/\host" and "/<tab>/host" as another site.
  const base = "http://app.invalid";
  const url = URL.canParse(target, base) ? new URL(target, base) : null;
  if (url === null || url.origin !== base || url.pathname.startsWith("//")) return null;
  return `${url.pathname}${url.search}${url.hash}`;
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

const COMMANDS: Readonly<Record<string, (args: JsonValue) => void>> = {
  "core:navigate": navigate,
  "core:thread.next": () => moveThread("next"),
  "core:thread.prev": () => moveThread("previous"),
  "core:palette.open": () => openCommandPalette(),
};

export function runCoreCommand(id: string, args: JsonValue): void {
  const command = Object.hasOwn(COMMANDS, id) ? COMMANDS[id] : undefined;
  if (!command) throw new UnknownCommandError(id);
  command(args);
}
