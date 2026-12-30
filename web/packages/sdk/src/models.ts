import type { ComponentType, ReactNode } from "react";

import type { JsonValue } from "./json.ts";

// The headless model of every token: enough data and actions to redraw the surface from nothing.
// Host wiring passes these; an extension reads them and may hand changed ones to `BuiltIn`.

export type ThreadStatus =
  | "idle"
  | "queued"
  | "running"
  | "waiting_approval"
  | "waiting_input"
  | "completed"
  | "error";

export interface ThreadSummary {
  readonly id: string;
  readonly title: string;
  readonly projectId: string | null;
  readonly status: ThreadStatus;
  readonly updatedAtMs: number;
  readonly unread: boolean;
  readonly pinned: boolean;
  readonly archived: boolean;
  readonly parentThreadId?: string | null;
  readonly model?: string | null;
  readonly branch?: string | null;
}

export interface ProjectSummary {
  readonly id: string;
  readonly name: string;
  readonly path: string;
}

export interface MessageSummary {
  readonly id: string;
  readonly threadId: string;
  readonly role: "user" | "assistant" | "system";
  readonly text: string;
  readonly createdAtMs: number;
  readonly streaming: boolean;
  readonly model?: string | null;
}

export interface MessageUsage {
  readonly inputTokens?: number;
  readonly outputTokens?: number;
  readonly durationMs?: number;
  readonly costUsd?: number;
}

export interface ShellAppProps {
  /** Path of the current route, such as `/p/board`. */
  readonly path: string;
  readonly navigate: (path: string) => void;
  /** The whole app below the shell. */
  readonly children?: ReactNode;
}

/**
 * Everything a tiling window manager needs. Each `render*` call returns an independent pane: a
 * thread pane carries its own thread id, draft, scroll position and stream, so several can be
 * mounted at once.
 */
export interface WorkspaceLayoutProps {
  readonly threads: readonly ThreadSummary[];
  readonly activeThreadId: string | null;
  readonly openThread: (threadId: string) => void;
  readonly renderThread: (threadId: string) => ReactNode;
  readonly renderTerminal: (id: string) => ReactNode;
  readonly renderDiff: (threadId: string) => ReactNode;
  readonly renderFile: (path: string) => ReactNode;
  readonly renderPage: (route: string) => ReactNode;
}

export interface SidebarProps {
  readonly threads: readonly ThreadSummary[];
  readonly projects: readonly ProjectSummary[];
  readonly activeThreadId: string | null;
  readonly collapsed: boolean;
  readonly setCollapsed: (collapsed: boolean) => void;
  readonly openThread: (threadId: string) => void;
  readonly newThread: (projectId?: string) => void;
}

export interface SidebarRowProps {
  readonly thread: ThreadSummary;
  readonly active: boolean;
  readonly depth: number;
  readonly open: () => void;
}

export interface HeaderProps {
  readonly title: string;
  readonly thread: ThreadSummary | null;
  readonly project: ProjectSummary | null;
}

export interface HeaderActionProps {
  readonly thread: ThreadSummary | null;
  readonly id?: string;
  readonly label?: string;
  readonly onPress?: () => void;
}

export interface RailViewProps {
  readonly threads: readonly ThreadSummary[];
  readonly projects: readonly ProjectSummary[];
  readonly activeThreadId: string | null;
  readonly collapsed: boolean;
  readonly openThread: (threadId: string) => void;
}

export interface RailFootProps {
  readonly connectionState?: "connected" | "connecting" | "disconnected";
  readonly accountLabel?: string | null;
  readonly version?: string | null;
}

export interface TitleBarViewProps {
  readonly title: string;
  readonly thread: ThreadSummary | null;
  readonly project: ProjectSummary | null;
  readonly connectionState?: "connected" | "connecting" | "disconnected";
}

export interface PaneTabProps {
  readonly id: string;
  readonly label: string;
  readonly active: boolean;
  readonly dirty?: boolean;
  readonly onSelect: () => void;
  readonly onClose?: () => void;
}

export interface SessionStripViewProps {
  readonly threads: readonly ThreadSummary[];
  readonly activeThreadId: string | null;
  readonly openThread: (threadId: string) => void;
}

export interface RunHeadProps {
  readonly threadId: string;
  readonly runId: string;
  readonly status: ThreadStatus;
  readonly model?: string | null;
  readonly label?: string | null;
  readonly startedAtMs?: number;
}

export interface RunLineProps {
  readonly threadId: string;
  readonly runId: string;
  readonly lineId: string;
  readonly kind: string;
  readonly text: string;
  readonly status?: ToolCallStatus;
  readonly durationMs?: number;
}

export interface AnswerFootProps {
  readonly threadId: string;
  readonly message: MessageSummary;
  readonly usage?: MessageUsage | null;
}

export interface RightPanelProps {
  readonly threadId: string | null;
  readonly open: boolean;
  readonly activeTab: string | null;
  readonly tabs: readonly { readonly id: string; readonly title: string }[];
  readonly selectTab: (id: string) => void;
  readonly close: () => void;
}

export interface StatusBarProps {
  readonly threadId: string | null;
  readonly connection: "connecting" | "online" | "offline";
}

export interface CommandPaletteItem {
  readonly id: string;
  readonly title: string;
  readonly group?: string;
  readonly shortcut?: string;
}

export interface CommandPaletteProps {
  readonly open: boolean;
  readonly query: string;
  readonly items: readonly CommandPaletteItem[];
  readonly setQuery: (query: string) => void;
  readonly run: (id: string) => void;
  readonly close: () => void;
}

export interface ChatTranscriptProps {
  readonly threadId: string;
  readonly messages: readonly MessageSummary[];
  readonly renderMessage: (messageId: string) => ReactNode;
  readonly streaming: boolean;
}

export interface ChatMessageProps {
  readonly message: MessageSummary;
  readonly children?: ReactNode;
}

export interface ChatMessageFooterProps {
  readonly message: MessageSummary;
  readonly usage?: MessageUsage | null;
}

export interface ChatEmptyStateProps {
  readonly projectId: string | null;
  readonly setDraft: (text: string) => void;
}

export interface ChatComposerProps {
  readonly threadId: string | null;
  readonly draft: string;
  readonly setDraft: (text: string) => void;
  readonly submit: () => void;
  readonly stop: () => void;
  readonly running: boolean;
  readonly disabled: boolean;
}

export interface ChatComposerFooterProps {
  readonly threadId: string | null;
  readonly model: string | null;
  readonly running: boolean;
}

export type ToolCallStatus = "pending" | "running" | "completed" | "error";

export interface ToolCardProps {
  /** The tool's name, which is also the key renderers register for. */
  readonly toolName: string;
  readonly toolCallId: string;
  readonly threadId: string;
  readonly status: ToolCallStatus;
  readonly input: JsonValue;
  readonly output?: JsonValue;
  readonly outputText?: string;
  readonly durationMs?: number;
}

export interface CodeBlockProps {
  /** The fence's language, which is also the key renderers register for. */
  readonly language: string;
  readonly code: string;
  readonly meta?: string;
  readonly streaming: boolean;
}

export interface FileViewerProps {
  readonly path: string;
  /** Lower-case extension without its dot, which is also the key renderers register for. */
  readonly extension: string;
  readonly text?: string;
  /** Same-origin address of the file's bytes. */
  readonly url?: string;
}

export interface MessagePartProps {
  /** The part's type, which is also the key renderers register for. */
  readonly type: string;
  readonly messageId: string;
  readonly threadId: string;
  readonly data: JsonValue;
}

export interface IconProps {
  readonly name: string;
  readonly size?: number;
  readonly className?: string;
  readonly label?: string;
}

/**
 * Token id to its headless props.
 *
 * **Portalled `STABLE_TOKENS` (native events only):** The 7 stateful surfaces — `"shell.app"`,
 * `"shell.workspaceLayout"`, `"shell.sidebar"`, `"shell.rightPanel"`, `"chat.transcript"`,
 * `"chat.composer"`, and `"renderer.fileViewer"` — are mounted through DOM portals so scroll
 * positions, focus, editors, and terminals survive extension hot-swaps. Because React synthetic
 * events follow the React tree rather than the DOM portal, wrappers around these 7 tokens only
 * observe events from inside `<BuiltIn />` via native DOM event listeners (`addEventListener`).
 *
 * **`<BuiltIn>` prop overrides:** Every wrapped or replaced surface receives a `BuiltIn` component
 * typed as `ComponentType<Partial<TokenPropsMap[Id]>>`. Passing props to `<BuiltIn {...overrides} />`
 * overrides the host's props for that render; omitting props forwards the host's original values.
 */
export interface TokenPropsMap {
  readonly "shell.app": ShellAppProps;
  readonly "shell.workspaceLayout": WorkspaceLayoutProps;
  readonly "shell.sidebar": SidebarProps;
  readonly "shell.sidebarRow": SidebarRowProps;
  readonly "shell.railView": RailViewProps;
  readonly "shell.railFoot": RailFootProps;
  readonly "shell.header": HeaderProps;
  readonly "shell.headerAction": HeaderActionProps;
  readonly "shell.titleBarView": TitleBarViewProps;
  readonly "shell.paneTab": PaneTabProps;
  readonly "shell.sessionStripView": SessionStripViewProps;
  readonly "shell.rightPanel": RightPanelProps;
  readonly "shell.statusBar": StatusBarProps;
  readonly "shell.commandPalette": CommandPaletteProps;
  readonly "chat.transcript": ChatTranscriptProps;
  readonly "chat.message": ChatMessageProps;
  readonly "chat.messageFooter": ChatMessageFooterProps;
  readonly "chat.runHead": RunHeadProps;
  readonly "chat.runLine": RunLineProps;
  readonly "chat.answerFoot": AnswerFootProps;
  readonly "chat.emptyState": ChatEmptyStateProps;
  readonly "chat.composer": ChatComposerProps;
  readonly "chat.composerFooter": ChatComposerFooterProps;
  readonly "renderer.toolCard": ToolCardProps;
  readonly "renderer.codeBlock": CodeBlockProps;
  readonly "renderer.fileViewer": FileViewerProps;
  readonly "renderer.messagePart": MessagePartProps;
  readonly "ui.icon": IconProps;
}

export type TokenId = keyof TokenPropsMap;

export type KeyedTokenId =
  | "renderer.toolCard"
  | "renderer.codeBlock"
  | "renderer.fileViewer"
  | "renderer.messagePart";

/**
 * What this layer sits on. `<BuiltIn />` draws it with the props this layer got; props passed to it
 * override those. In a `wrap` it is the next layer in, in a `replace` Falq's own component.
 */
export type BuiltInComponent<Id extends TokenId> = ComponentType<Partial<TokenPropsMap[Id]>>;

export type TokenComponentProps<Id extends TokenId> = TokenPropsMap[Id] & {
  readonly BuiltIn: BuiltInComponent<Id>;
};

export type TokenComponent<Id extends TokenId> = ComponentType<TokenComponentProps<Id>>;
