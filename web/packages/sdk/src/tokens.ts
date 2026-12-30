import type { KeyedTokenId, TokenId } from "./models.ts";

/** A surface an extension can wrap or replace. `Id` carries the props type. */
export interface Token<Id extends TokenId = TokenId> {
  readonly kind: "token";
  readonly id: Id;
  readonly symbol: symbol;
  /** Keyed tokens pick a renderer by exact key, then by `*`. */
  readonly keyed: Id extends KeyedTokenId ? true : false;
}

/** The key that matches whatever has no renderer of its own. */
export const WILDCARD_KEY = "*";

const tokens = new Map<string, Token>();

function token<Id extends TokenId>(id: Id, keyed: Token<Id>["keyed"]): Token<Id> {
  const created: Token<Id> = Object.freeze({
    kind: "token",
    id,
    symbol: Symbol.for(`falq.token:${id}`),
    keyed,
  });
  tokens.set(id, created as unknown as Token);
  return created;
}

export interface TokenCatalog {
  readonly ShellApp: Token<"shell.app">;
  readonly WorkspaceLayout: Token<"shell.workspaceLayout">;
  readonly Sidebar: Token<"shell.sidebar">;
  readonly SidebarRow: Token<"shell.sidebarRow">;
  readonly RailView: Token<"shell.railView">;
  readonly RailFoot: Token<"shell.railFoot">;
  readonly Header: Token<"shell.header">;
  readonly HeaderAction: Token<"shell.headerAction">;
  readonly TitleBarView: Token<"shell.titleBarView">;
  readonly PaneTab: Token<"shell.paneTab">;
  readonly SessionStripView: Token<"shell.sessionStripView">;
  readonly RightPanel: Token<"shell.rightPanel">;
  readonly StatusBar: Token<"shell.statusBar">;
  readonly CommandPalette: Token<"shell.commandPalette">;
  readonly ChatTranscript: Token<"chat.transcript">;
  readonly ChatMessage: Token<"chat.message">;
  readonly ChatMessageFooter: Token<"chat.messageFooter">;
  /** Canonical Pi Roam alias for `ChatMessageFooter`. */
  readonly MessageFoot: Token<"chat.messageFooter">;
  readonly RunHead: Token<"chat.runHead">;
  readonly RunLine: Token<"chat.runLine">;
  readonly AnswerFoot: Token<"chat.answerFoot">;
  readonly ChatEmptyState: Token<"chat.emptyState">;
  readonly ChatComposer: Token<"chat.composer">;
  readonly ChatComposerFooter: Token<"chat.composerFooter">;
  /** Canonical Pi Roam alias for `ChatComposerFooter`. */
  readonly ComposerFooter: Token<"chat.composerFooter">;
  readonly ToolCard: Token<"renderer.toolCard">;
  readonly CodeBlock: Token<"renderer.codeBlock">;
  readonly FileViewer: Token<"renderer.fileViewer">;
  readonly MessagePart: Token<"renderer.messagePart">;
  readonly Icon: Token<"ui.icon">;
}

const chatMessageFooterToken = token("chat.messageFooter", false);
const chatComposerFooterToken = token("chat.composerFooter", false);
const headerActionToken = token("shell.headerAction", false);

export const Tokens: TokenCatalog = Object.freeze({
  ShellApp: token("shell.app", false),
  WorkspaceLayout: token("shell.workspaceLayout", false),
  Sidebar: token("shell.sidebar", false),
  SidebarRow: token("shell.sidebarRow", false),
  RailView: token("shell.railView", false),
  RailFoot: token("shell.railFoot", false),
  Header: token("shell.header", false),
  HeaderAction: headerActionToken,
  TitleBarView: token("shell.titleBarView", false),
  PaneTab: token("shell.paneTab", false),
  SessionStripView: token("shell.sessionStripView", false),
  RightPanel: token("shell.rightPanel", false),
  StatusBar: token("shell.statusBar", false),
  CommandPalette: token("shell.commandPalette", false),
  ChatTranscript: token("chat.transcript", false),
  ChatMessage: token("chat.message", false),
  ChatMessageFooter: chatMessageFooterToken,
  MessageFoot: chatMessageFooterToken,
  RunHead: token("chat.runHead", false),
  RunLine: token("chat.runLine", false),
  AnswerFoot: token("chat.answerFoot", false),
  ChatEmptyState: token("chat.emptyState", false),
  ChatComposer: token("chat.composer", false),
  ChatComposerFooter: chatComposerFooterToken,
  ComposerFooter: chatComposerFooterToken,
  ToolCard: token("renderer.toolCard", true),
  CodeBlock: token("renderer.codeBlock", true),
  FileViewer: token("renderer.fileViewer", true),
  MessagePart: token("renderer.messagePart", true),
  Icon: token("ui.icon", false),
});

const TOKEN_ALIASES: Readonly<Record<string, Token>> = {
  "chat.messageFoot": chatMessageFooterToken,
  "header.action": headerActionToken,
};

/** The token with this id, or `undefined` when Falq has no such surface. */
export function getToken(id: string): Token | undefined {
  return tokens.get(id) ?? TOKEN_ALIASES[id];
}
