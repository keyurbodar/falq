/**
 * Cross-plugin singleton React Context factory (`namedContext`) and canonical Pi Roam semantic
 * UI token parity catalog (`RoamTokens`).
 */
import { createContext, type Context } from "react";

import { type Token, Tokens } from "./tokens.ts";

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

export interface RoamTokenCatalog {
  readonly RailView: Token<"shell.railView">;
  readonly RailFoot: Token<"shell.railFoot">;
  readonly TitleBarView: Token<"shell.titleBarView">;
  readonly PaneTab: Token<"shell.paneTab">;
  readonly SessionStripView: Token<"shell.sessionStripView">;
  readonly RunHead: Token<"chat.runHead">;
  readonly RunLine: Token<"chat.runLine">;
  readonly AnswerFoot: Token<"chat.answerFoot">;
  readonly MessageFoot: Token<"chat.messageFooter">;
  readonly ComposerFooter: Token<"chat.composerFooter">;
  readonly StatusBar: Token<"shell.statusBar">;
  readonly SidebarRow: Token<"shell.sidebarRow">;
  readonly HeaderAction: Token<"shell.headerAction">;
}

/** Canonical Pi Roam semantic UI tokens supported on both Web and Android. */
export const RoamTokens: RoamTokenCatalog = Object.freeze({
  RailView: Tokens.RailView,
  RailFoot: Tokens.RailFoot,
  TitleBarView: Tokens.TitleBarView,
  PaneTab: Tokens.PaneTab,
  SessionStripView: Tokens.SessionStripView,
  RunHead: Tokens.RunHead,
  RunLine: Tokens.RunLine,
  AnswerFoot: Tokens.AnswerFoot,
  MessageFoot: Tokens.MessageFoot,
  ComposerFooter: Tokens.ComposerFooter,
  StatusBar: Tokens.StatusBar,
  SidebarRow: Tokens.SidebarRow,
  HeaderAction: Tokens.HeaderAction,
});

export const PI_ROAM_TOKEN_IDS: readonly string[] = Object.freeze(
  Object.values(RoamTokens).map((t) => t.id),
);
