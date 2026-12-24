import type {
  OrchestrationV2Notification,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import type { ToolLifecycleItemType } from "@t3tools/contracts/providerRuntime";

const MULTI_COMMAND_NOTIFICATION_JOINER =
  /"(?: (?:finished|failed|was stopped|updated))?(?: \(exit -?\d+\))?(?: and command "|, command(?: "|(?: (?:finished|failed|was stopped|updated))?(?: \(exit -?\d+\))? and command "))/u;

// The single-command summary written by backgroundWorkNotification, including optional exit code.
export function commandNotificationLabel(
  notification: Pick<OrchestrationV2Notification, "source" | "summary">,
) {
  if (notification.source.kind !== "command") return undefined;
  const { commandCount } = notification.source;
  if (commandCount !== undefined && commandCount !== 1) return undefined;
  const match =
    /^(Command "(.+))(" (?:finished|failed|was stopped|updated)(?: \(exit -?\d+\))?)$/u.exec(
      notification.summary,
    );
  if (!match) return undefined;
  // Notifications stored before commandCount existed only show grouping in the summary.
  if (commandCount === undefined && MULTI_COMMAND_NOTIFICATION_JOINER.test(match[2]!)) {
    return undefined;
  }
  return { label: match[1]!, command: match[2]!, suffix: match[3]! };
}

export function truncatedCommandNotificationPrefix(
  notification: Pick<OrchestrationV2Notification, "source" | "summary">,
): string | undefined {
  const command = commandNotificationLabel(notification)?.command;
  return command?.endsWith("…") && command.length > 1 ? command.slice(0, -1) : undefined;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function asTrimmedString(value: unknown): string | undefined {
  if (typeof value !== "string") {
    return undefined;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

export function fileChangeOperation(
  item: Extract<OrchestrationV2TurnItem, { type: "file_change" }>,
) {
  if (!item.changes?.length) return item.operation;
  if (item.changes.length !== 1) return undefined;
  const change = item.changes[0]!;
  switch (change.operation) {
    case "add":
    case "added":
    case "create":
      return "create";
    case "modify":
    case "modified":
    case "update":
    case "edit":
      return change.oldPath && change.oldPath !== change.path ? "move" : "edit";
    case "delete":
    case "deleted":
      return "delete";
    case "move":
      return "move";
  }
}

export function claudeSkillInvocation(
  toolName: string | null | undefined,
  input: unknown,
): { readonly name: string; readonly args: string | undefined } | undefined {
  if (toolName !== "Skill") return undefined;
  const record = asRecord(input);
  const name = asTrimmedString(record?.skill);
  return name === undefined ? undefined : { name, args: asTrimmedString(record?.args) };
}

export function isJavaScriptReplTool(toolName: string | null | undefined): boolean {
  return toolName === "js" || toolName === "cua_repl.js" || toolName === "node_repl.js";
}

export const COMPUTER_USE_TOOL_SOURCE = {
  key: "computer-use",
  name: "Computer Use",
  kind: "computer",
} as const;

export function dynamicToolSurface(toolName: string | null | undefined, input: unknown) {
  if (toolName === "cua_repl.js") return "computer" as const;
  const code = asRecord(input)?.code;
  return isJavaScriptReplTool(toolName) &&
    typeof code === "string" &&
    (/\bsky\s*\./u.test(code) || /["']@oai\/sky["']/u.test(code))
    ? ("computer" as const)
    : undefined;
}

export type DynamicToolTitle =
  | { readonly kind: "title"; readonly title: string }
  | { readonly kind: "computer-use" }
  | { readonly kind: "run-javascript" }
  | { readonly kind: "skill"; readonly name: string };

export function describeDynamicToolTitle(
  toolName: string | null | undefined,
  input: unknown,
  retainedTitle?: string | null,
): DynamicToolTitle | undefined {
  if (isJavaScriptReplTool(toolName)) {
    const title = asTrimmedString(retainedTitle);
    const meaningfulTitle =
      title && title.toLowerCase() !== "js" && title.toLowerCase() !== toolName?.toLowerCase()
        ? title
        : undefined;
    const shown = asTrimmedString(asRecord(input)?.title) ?? meaningfulTitle;
    if (shown) return { kind: "title", title: shown };
    return dynamicToolSurface(toolName, input) === "computer"
      ? { kind: "computer-use" }
      : { kind: "run-javascript" };
  }
  const skill = claudeSkillInvocation(toolName, input);
  return skill === undefined ? undefined : { kind: "skill", name: skill.name };
}

function recordHasKeys(
  value: Record<string, unknown> | undefined,
): value is Record<string, unknown> {
  return value !== undefined && Object.keys(value).length > 0;
}

const PATH_KEYS = [
  "path",
  "filePath",
  "file_path",
  "relativePath",
  "filename",
  "fileName",
  "newPath",
  "oldPath",
] as const;

function collectPaths(value: unknown, paths: string[], seen: Set<string>, depth: number): void {
  if (depth > 4 || paths.length >= 8) {
    return;
  }
  if (Array.isArray(value)) {
    for (const entry of value) {
      collectPaths(entry, paths, seen, depth + 1);
      if (paths.length >= 8) {
        return;
      }
    }
    return;
  }
  const record = asRecord(value);
  if (!record) {
    return;
  }
  for (const key of PATH_KEYS) {
    const candidate = record[key];
    if (typeof candidate !== "string" || !candidate.trim() || seen.has(candidate)) {
      continue;
    }
    seen.add(candidate);
    paths.push(candidate);
    if (paths.length >= 8) {
      return;
    }
  }
  for (const nestedKey of ["locations", "item", "input", "result", "rawInput", "data", "changes"]) {
    if (!(nestedKey in record)) {
      continue;
    }
    collectPaths(record[nestedKey], paths, seen, depth + 1);
    if (paths.length >= 8) {
      return;
    }
  }
}

export function collectToolFilePaths(data: unknown): string[] {
  const paths: string[] = [];
  collectPaths(data, paths, new Set<string>(), 0);
  return paths;
}

export type ToolActivityAction = "command" | "read" | "file_change" | "search" | "other";

function toolNameToken(value: string | undefined): string | undefined {
  const trimmed = asTrimmedString(value);
  if (!trimmed || /__|[./]/u.test(trimmed)) {
    return undefined;
  }
  return trimmed.replace(/[_\s-]/gu, "").toLowerCase();
}

export function classifyToolActivity(input: {
  readonly itemType?: ToolLifecycleItemType | string | null | undefined;
  readonly requestKind?: string | null | undefined;
  readonly title?: string | undefined;
  readonly data?: Record<string, unknown> | undefined;
}): ToolActivityAction {
  const itemType = input.itemType ?? undefined;
  const requestKind = asTrimmedString(input.requestKind)?.toLowerCase();
  const kind = asTrimmedString(input.data?.kind)?.toLowerCase();
  const toolName = toolNameToken(
    asTrimmedString(input.data?.toolName) ?? asTrimmedString(asRecord(input.data?.item)?.tool),
  );

  if (itemType === "command_execution") {
    return "command";
  }
  if (itemType === "image_view") {
    return "read";
  }
  if (itemType === "file_change") {
    return "file_change";
  }
  if (itemType === "web_search") {
    return "search";
  }
  if (requestKind === "command" || kind === "execute") {
    return "command";
  }
  if (
    requestKind === "file-change" ||
    kind === "edit" ||
    kind === "move" ||
    kind === "delete" ||
    kind === "write"
  ) {
    return "file_change";
  }
  if (
    kind === "search" ||
    toolName === "find" ||
    toolName === "grep" ||
    toolName === "glob" ||
    toolName === "rg" ||
    toolName === "ls"
  ) {
    return "search";
  }
  if (requestKind === "file-read" || kind === "read") {
    return "read";
  }
  if (toolName === "terminal" || toolName === "bash" || toolName === "shell") {
    return "command";
  }
  if (toolName === "read" || toolName === "readfile") {
    return "read";
  }
  return "other";
}

const SEARCH_QUERY_KEYS = ["pattern", "query", "searchTerm", "regex", "grep", "needle"] as const;
const SEARCH_GLOB_KEYS = [
  "glob",
  "globPattern",
  "glob_pattern",
  "include",
  "filePattern",
  "file_pattern",
] as const;
const SEARCH_TARGET_KEYS = [
  "path",
  "target_directory",
  "targetDirectory",
  "directory",
  "cwd",
  "root",
] as const;

function firstInputString(
  record: Record<string, unknown> | undefined,
  keys: readonly string[],
): string | undefined {
  if (!record) {
    return undefined;
  }
  for (const key of keys) {
    const value = asTrimmedString(record[key]);
    if (value) {
      return value;
    }
  }
  return undefined;
}

function searchInputRecord(
  data: Record<string, unknown> | undefined,
): Record<string, unknown> | undefined {
  return (
    [data?.rawInput, data?.input, asRecord(data?.item)?.input]
      .map(asRecord)
      .find((record) => recordHasKeys(record ?? undefined)) ?? data
  );
}

function searchTargetName(value: string | undefined): string | undefined {
  if (!value) {
    return undefined;
  }
  return value.split(/[\\/]/u).findLast((part) => part.length > 0 && part !== ".");
}

export function searchToolLabelParts(data: Record<string, unknown> | undefined) {
  const input = searchInputRecord(data);
  return {
    query: firstInputString(input, SEARCH_QUERY_KEYS),
    glob: firstInputString(input, SEARCH_GLOB_KEYS),
    target: searchTargetName(firstInputString(input, SEARCH_TARGET_KEYS)),
  };
}

export function formatSearchToolLabel(
  data: Record<string, unknown> | undefined,
): string | undefined {
  const { query, glob, target } = searchToolLabelParts(data);
  const scope = target ?? glob;
  if (query && scope) {
    return `Searched ${query} in ${scope}`;
  }
  if (glob && target) {
    return `Searched files ${glob} in ${target}`;
  }
  if (glob) {
    return `Searched files ${glob}`;
  }
  if (query) {
    return `Searched ${query}`;
  }
  if (target) {
    return `Searched in ${target}`;
  }
  return undefined;
}

export interface ToolActivityPresentationInput {
  readonly itemType?: ToolLifecycleItemType | null | undefined;
  readonly title?: string | null | undefined;
  readonly detail?: string | null | undefined;
  readonly data?: unknown;
  readonly fallbackSummary?: string | null | undefined;
}

export interface ToolActivityPresentation {
  readonly summary: string;
  readonly detail?: string | undefined;
}
