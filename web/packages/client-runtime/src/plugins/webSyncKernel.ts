import type { OrchestrationV2TurnItem } from "@falq/contracts/orchestrationV2";
import {
  isJsonValue,
  type JsonValue,
  type MessageSummary,
  type ProjectSummary,
  type ThreadStatus,
  type ToolCallStatus,
  type TopicMap,
} from "@falq/sdk";

import type {
  EnvironmentProject,
  EnvironmentThreadShell,
} from "../state/models.ts";
import { resolveThreadListStatus } from "../state/threadStatus.ts";

import { onExtensionEvent } from "./extensionEvents.ts";
import {
  EMPTY_LISTING,
  type HotSnapshotExtensions,
  readExtensionListing,
  toHotSnapshotExtensions,
  type UiExtensionDescriptor,
} from "./extensionListing.ts";
import type { KeybindingRule } from "./keybindingEngine.ts";
import type { PluginRegistry } from "./registry.ts";
import { applyTheme, applyThemeAppearance, parseThemeFile } from "./themes.ts";
import type { TopicStore } from "./topics.ts";

// ---- Web Extension Sync Kernel ----

const REFRESH_DELAY_MS = 150;
const COOKIE_MINTED_KEY = "falq:cookie-minted";

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const text = (value: unknown): string | null =>
  typeof value === "string" && value !== "" ? value : null;

const isCookieMinted = (): boolean => {
  try {
    return sessionStorage.getItem(COOKIE_MINTED_KEY) === "1";
  } catch {
    return false;
  }
};

const markCookieMinted = (): void => {
  try {
    sessionStorage.setItem(COOKIE_MINTED_KEY, "1");
  } catch {
    // Ignore storage errors in private contexts.
  }
};

export interface WebExtensionSyncRuntimeLike {
  readonly loader: {
    readonly safeMode: boolean;
    readonly apply: (
      descriptors: readonly UiExtensionDescriptor[],
      restoreAccess?: () => Promise<boolean>,
    ) => Promise<void>;
  };
  readonly registry: Pick<PluginRegistry, "setTokenPins">;
  readonly keybindings: {
    readonly manager: {
      readonly setUserOverrides: (rules: readonly KeybindingRule[]) => void;
    };
  };
  readonly topics: Pick<TopicStore, "publish">;
}

export interface WebExtensionSyncKernelOptions {
  readonly runtime: WebExtensionSyncRuntimeLike;
  readonly url: (path: string) => string;
  readonly readToken: () => Promise<string | null>;
  readonly readBootstrapListing?: (() => unknown) | undefined;
  readonly consumePreload?: (
    path: string,
    token: string | null,
  ) => Promise<{ readonly ok: boolean; readonly status: number; readonly json: unknown } | null> | null;
  readonly onListing?: ((listing: HotSnapshotExtensions) => void) | undefined;
  readonly onSettled?: (() => void) | undefined;
  readonly onNavigate?: (path: string) => void;
  readonly onToast?: (toast: {
    readonly type: "info" | "success" | "warning" | "error";
    readonly title: string;
    readonly description?: string;
  }) => void;
}

export function startWebExtensionSync({
  runtime,
  url,
  readToken,
  readBootstrapListing,
  consumePreload,
  onListing,
  onSettled,
  onNavigate,
  onToast,
}: WebExtensionSyncKernelOptions): () => void {
  if (runtime.loader.safeMode) {
    onSettled?.();
    return () => {};
  }
  let stopped = false;
  let applied = "";
  let pins = "{}";
  let keys = "[]";
  let themed = false;
  let signedIn = false;
  let first = true;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let force = false;
  let latest = 0;

  const signIn = async (token: string | null): Promise<boolean> => {
    if (token === null) return false;
    try {
      const { ok } = await fetch(url("/api/v1/auth/session"), {
        method: "POST",
        headers: { authorization: `Bearer ${token}` },
        credentials: "same-origin",
      });
      if (ok) {
        signedIn = true;
        markCookieMinted();
      }
      return ok;
    } catch {
      return false;
    }
  };

  const ask = async (token: string | null) => {
    const path = "/api/v1/extensions";
    if (first) {
      first = false;
      if (
        consumePreload &&
        typeof location !== "undefined" &&
        new URL(url(path), location.href).origin === location.origin
      ) {
        const preloaded = await consumePreload(path, token)?.catch(() => null);
        if (preloaded?.ok) return preloaded;
      }
      const listing = readBootstrapListing?.();
      if (isRecord(listing) && Array.isArray(listing.extensions)) {
        return { ok: true, status: 200, json: listing };
      }
    }
    const response = await fetch(url(path), {
      headers: {
        accept: "application/json",
        ...(token === null ? {} : { authorization: `Bearer ${token}` }),
      },
      credentials: "same-origin",
    });
    return {
      ok: response.ok,
      status: response.status,
      json: response.ok ? ((await response.json()) as unknown) : null,
    };
  };

  const read = async () => {
    try {
      const token = await readToken();
      const cookie = signedIn || isCookieMinted() ? null : signIn(token);
      const { ok, status, json } = await ask(token);
      if (status === 404) return { listing: EMPTY_LISTING, body: null, token };
      if (!ok) return null;
      const listing = readExtensionListing(json);
      if (listing.extensions.length > 0) await cookie;
      return { listing, body: json, token };
    } catch {
      return null;
    }
  };

  const refresh = async () => {
    const run = ++latest;
    const forced = force;
    force = false;
    const answer = await read();
    if (stopped || run !== latest) {
      force ||= forced;
      return;
    }
    if (answer !== null) {
      const { listing, body, token } = answer;
      onListing?.(toHotSnapshotExtensions(body, listing));
      const fingerprint = JSON.stringify(listing);
      if (forced || fingerprint !== applied) {
        applied = fingerprint;
        if (listing.theme !== null || themed) applyTheme(listing.theme);
        themed = listing.theme !== null;
        const nextPins = JSON.stringify(listing.tokenPins);
        if (nextPins !== pins) runtime.registry.setTokenPins(listing.tokenPins);
        pins = nextPins;
        const nextKeys = JSON.stringify(listing.keybindings);
        if (nextKeys !== keys) runtime.keybindings.manager.setUserOverrides(listing.keybindings);
        keys = nextKeys;
        let restored: Promise<boolean> | undefined;
        await runtime.loader.apply(listing.extensions, () => (restored ??= signIn(token)));
      }
    }
    if (!stopped) onSettled?.();
  };

  const dispatchWin = (type: string, detail: unknown) => {
    if (typeof globalThis.window !== "undefined") {
      globalThis.window.dispatchEvent(new CustomEvent(type, { detail }));
    }
  };

  const stopEvents = onExtensionEvent(({ name, data }) => {
    if (name !== "reconnected") runtime.topics.publish(name, data);

    if (name === "theme_updated" || name === "theme_changed") {
      const rec = isRecord(data) ? data : null;
      const themeId =
        text(rec?.theme) ??
        text(rec?.theme_id) ??
        text(rec?.themeId) ??
        text(rec?.active_theme) ??
        "";
      const appearance =
        text(rec?.appearance) ?? text(rec?.mode) ?? text(rec?.color_scheme) ?? undefined;
      if (appearance !== undefined && typeof document !== "undefined") {
        applyThemeAppearance(appearance);
      }
      if (rec && (isRecord(rec.light) || isRecord(rec.dark))) {
        try {
          applyTheme(parseThemeFile(rec, themeId || "live-theme").theme);
          themed = true;
        } catch {
          // Fall through to full extension listing refresh.
        }
      } else if (themeId === "" || themeId === "default") {
        applyTheme(null);
        themed = false;
      } else if (typeof document !== "undefined") {
        document.documentElement.setAttribute("data-falq-theme", themeId);
      }
      force = true;
      clearTimeout(timer);
      timer = setTimeout(() => void refresh(), REFRESH_DELAY_MS);
      return;
    }

    if (name === "mode_open" || name === "mode_changed") {
      const rec = isRecord(data) ? data : null;
      const modeId = text(rec?.mode_id) ?? text(rec?.modeId) ?? text(rec?.id) ?? "";
      const rawPath = text(rec?.path);
      const targetPath =
        rawPath && rawPath.startsWith("/")
          ? rawPath
          : modeId
            ? `/app/${encodeURIComponent(modeId)}`
            : null;
      if (targetPath !== null) onNavigate?.(targetPath);
      dispatchWin("falq:mode-open", { modeId, path: targetPath, data });
      return;
    }

    if (name === "system_pressure_updated") {
      dispatchWin("falq:system-pressure", data);
      return;
    }

    if (name === "routine_alert") {
      const rec = isRecord(data) ? data : null;
      const rawSeverity = text(rec?.severity)?.toLowerCase();
      const type =
        rawSeverity === "error" || rawSeverity === "critical"
          ? "error"
          : rawSeverity === "warning" || rawSeverity === "warn"
            ? "warning"
            : rawSeverity === "success"
              ? "success"
              : "info";
      const description = text(rec?.message) ?? text(rec?.body) ?? undefined;
      onToast?.({
        type,
        title: text(rec?.title) ?? "Routine alert",
        ...(description !== undefined ? { description } : {}),
      });
      dispatchWin("falq:routine-alert", data);
      return;
    }

    if (name === "extensions_build_error") {
      const rec = isRecord(data) ? data : null;
      const extId = text(rec?.ext_id) ?? text(rec?.extId) ?? text(rec?.id);
      onToast?.({
        type: "error",
        title: extId ? `Extension build error (${extId})` : "Extension build error",
        description: text(rec?.message) ?? text(rec?.error) ?? "Extension build failed",
      });
      dispatchWin("falq:extensions-build-error", data);
      return;
    }

    if (name === "ext_push_notice") {
      const rec = isRecord(data) ? data : null;
      const description = text(rec?.message) ?? text(rec?.body) ?? undefined;
      onToast?.({
        type: "info",
        title: text(rec?.title) ?? "Extension notice",
        ...(description !== undefined ? { description } : {}),
      });
      dispatchWin("falq:ext-push-notice", data);
      return;
    }

    if (name !== "extensions_reloaded" && name !== "extension_reload" && name !== "reconnected") {
      return;
    }
    force ||= name === "extensions_reloaded" || name === "extension_reload";
    clearTimeout(timer);
    timer = setTimeout(() => void refresh(), REFRESH_DELAY_MS);
  });
  void refresh();
  return () => {
    stopped = true;
    clearTimeout(timer);
    stopEvents();
  };
}

// ---- Tool Card Pure Mappers ----

export type ToolTurnItem = Extract<
  OrchestrationV2TurnItem,
  { type: "dynamic_tool" | "command_execution" | "file_change" | "file_search" | "web_search" }
>;

export function extractToolTurnItem(item: OrchestrationV2TurnItem | undefined): ToolTurnItem | null {
  switch (item?.type) {
    case "dynamic_tool":
    case "command_execution":
    case "file_change":
    case "file_search":
    case "web_search":
      return item;
    default:
      return null;
  }
}

export const getToolTurnItemName = (item: ToolTurnItem): string =>
  item.type === "dynamic_tool" ? (item.toolName ?? item.type) : item.type;

export function mapToolCallStatus(status: string): ToolCallStatus {
  switch (status) {
    case "completed":
      return "completed";
    case "failed":
    case "interrupted":
    case "cancelled":
    case "declined":
      return "error";
    case "pending":
      return "pending";
    default:
      return "running";
  }
}

const jsonOrNull = (value: unknown): JsonValue => (isJsonValue(value) ? value : null);

const definedFields = (fields: Readonly<Record<string, unknown>>): JsonValue =>
  jsonOrNull(Object.fromEntries(Object.entries(fields).filter(([, value]) => value !== undefined)));

export function extractToolTurnInput(item: ToolTurnItem): JsonValue {
  switch (item.type) {
    case "dynamic_tool":
      return jsonOrNull(item.input);
    case "command_execution":
      return definedFields({ command: item.input, description: item.description });
    case "file_change":
      return definedFields({
        path: item.fileName,
        operation: item.operation,
        diff: item.diffStr,
        oldText: item.oldStr,
        newText: item.newStr,
      });
    case "file_search":
      return definedFields({ pattern: item.pattern });
    case "web_search":
      return definedFields({ patterns: item.patterns });
  }
}

export function extractToolTurnOutput(
  item: ToolTurnItem,
): { readonly output?: JsonValue; readonly outputText?: string } {
  switch (item.type) {
    case "dynamic_tool":
      return item.output === undefined
        ? {}
        : {
            output: jsonOrNull(item.output),
            ...(typeof item.output === "string" ? { outputText: item.output } : {}),
          };
    case "command_execution":
      return {
        output: definedFields({ exitCode: item.exitCode }),
        ...(item.output === undefined ? {} : { outputText: item.output }),
      };
    case "file_change":
      return { output: definedFields({ additions: item.additions, deletions: item.deletions }) };
    case "file_search":
    case "web_search":
      return item.results === undefined ? {} : { output: jsonOrNull(item.results) };
  }
}

// ---- Host Summary Mappers ----

export function mapThreadShellStatus(shell: EnvironmentThreadShell): ThreadStatus {
  if (shell.runtime?.status === "queued") return "queued";
  switch (resolveThreadListStatus(shell)) {
    case "approval":
      return "waiting_approval";
    case "input":
    case "action":
    case "request":
      return "waiting_input";
    case "preparing":
    case "working":
    case "waiting":
      return "running";
    case "failed":
    case "limited":
      return "error";
    default:
      return shell.latestRun?.status === "completed" ? "completed" : "idle";
  }
}

export function projectSummary(project: EnvironmentProject): ProjectSummary {
  return { id: project.id, name: project.title, path: project.workspaceRoot };
}

export function messageSummary(
  message: {
    readonly id: string;
    readonly role: "user" | "assistant" | "system";
    readonly text: string;
    readonly createdAt: string;
    readonly streaming?: boolean;
  },
  threadId: string,
): MessageSummary {
  return {
    id: message.id,
    threadId,
    role: message.role,
    text: message.text,
    createdAtMs: Date.parse(message.createdAt) || 0,
    streaming: message.streaming === true,
  };
}

export function connectionSummary(phase: string | null): TopicMap["connection"] {
  if (phase === "connected") return "online";
  return phase === "connecting" || phase === "reconnecting" ? "connecting" : "offline";
}
