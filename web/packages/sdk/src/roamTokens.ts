/**
 * Headless UI Extension Tokens (Roam-grade parity++) & `namedContext` for cross-plugin sharing.
 */
import { createContext, type Context } from "react";

export const ROAM_UI_EXTENSION_TOKENS = {
  Sidebar: "falq.ui.sidebar",
  Header: "falq.ui.header",
  RunHead: "falq.ui.runHead",
  RunLine: "falq.ui.runLine",
  MessageFoot: "falq.ui.messageFoot",
  AnswerFoot: "falq.ui.answerFoot",
  ComposerFooter: "falq.ui.composerFooter",
} as const;

export type RoamUiTokenName = keyof typeof ROAM_UI_EXTENSION_TOKENS;
export type RoamUiTokenId = (typeof ROAM_UI_EXTENSION_TOKENS)[RoamUiTokenName];

const NAMED_CONTEXTS_KEY = Symbol.for("falq.sdk.namedContexts");

function contextRegistry(): Map<string, Context<any>> {
  const g = globalThis as unknown as Record<symbol, Map<string, Context<any>> | undefined>;
  let map = g[NAMED_CONTEXTS_KEY];
  if (!map) {
    map = new Map<string, Context<any>>();
    g[NAMED_CONTEXTS_KEY] = map;
  }
  return map;
}

/**
 * Returns a process-wide singleton React Context by stable string name so independently bundled
 * plugins can share live state without importing each other's build output.
 */
export function namedContext<T>(name: string, defaultValue: T): Context<T> {
  const map = contextRegistry();
  const existing = map.get(name);
  if (existing !== undefined) return existing as Context<T>;
  const created = createContext<T>(defaultValue);
  created.displayName = `FalqNamedContext(${name})`;
  map.set(name, created);
  return created;
}
