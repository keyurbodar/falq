import {
  isJsonValue,
  type JsonValue,
  type MessageSummary,
  Slots,
  Tokens,
  type ToolCallStatus,
} from "@falq/sdk";
import type { OrchestrationV2TurnItem } from "@t3tools/contracts/orchestrationV2";
import { type ReactNode, use } from "react";

import {
  type TimelineRow,
  TimelineRowCtx,
  type TimelineWorkEntry,
} from "~/components/chat/timelineRowContext";
import { useAssistantMessageText } from "~/state/entities";
import type { ChatMessage } from "~/types";

import { messageSummary, publicThreadId } from "./hostModels";
import { HostOutlet, HostSlot, useTokenExtended } from "./hostOutlets";

// Outlets around the rows of a chat. Each one draws its row as it is until an extension wraps it.

/** The row's thread as extensions know it; empty while a draft has no thread yet. */
export function useRowThreadId(): string {
  const { threadRef } = use(TimelineRowCtx);
  return threadRef ? publicThreadId(threadRef) : "";
}

type MessageRow = Extract<TimelineRow, { kind: "message" }>;

export function ChatMessageOutlet({
  row,
  children,
}: {
  readonly row: MessageRow;
  /** Text an extension gave the message is all it can change of one. */
  readonly children: (row: MessageRow, replacedText: boolean) => ReactNode;
}) {
  const threadId = useRowThreadId();
  const { threadRef } = use(TimelineRowCtx);
  const extended = useTokenExtended(Tokens.ChatMessage);
  // The timeline holds a streaming message's row while only its text grows.
  const liveText = useAssistantMessageText(
    extended && row.message.streaming ? threadRef : null,
    row.projectedItem?.item.id,
  );
  const text = liveText ?? row.message.text;
  const draw = (passed: { readonly message: MessageSummary } | null) =>
    passed === null || passed.message.text === text
      ? children(row, false)
      : children({ ...row, message: { ...row.message, text: passed.message.text } }, true);
  return (
    <HostOutlet
      token={Tokens.ChatMessage}
      model={() => ({ message: messageSummary({ ...row.message, text }, threadId) })}
    >
      {draw}
    </HostOutlet>
  );
}

export function ChatMessageFooterOutlet({
  message,
  children,
}: {
  readonly message: ChatMessage;
  readonly children: ReactNode;
}) {
  const threadId = useRowThreadId();
  return (
    <HostOutlet
      token={Tokens.ChatMessageFooter}
      model={() => ({ message: messageSummary(message, threadId), usage: null })}
    >
      {() => children}
    </HostOutlet>
  );
}

export function MessageActionsSlot({ message }: { readonly message: ChatMessage }) {
  const threadId = useRowThreadId();
  return (
    <HostSlot
      slot={Slots.MessageActions}
      model={() => ({ message: messageSummary(message, threadId) })}
    />
  );
}

export function MessagePartOutlet({
  type,
  messageId,
  data,
  children,
}: {
  readonly type: string;
  readonly messageId: string;
  readonly data: () => JsonValue;
  readonly children: ReactNode;
}) {
  const threadId = useRowThreadId();
  return (
    <HostOutlet
      token={Tokens.MessagePart}
      tokenKey={type}
      model={() => ({ type, messageId, threadId, data: data() })}
    >
      {() => children}
    </HostOutlet>
  );
}

type ToolItem = Extract<
  OrchestrationV2TurnItem,
  { type: "dynamic_tool" | "command_execution" | "file_change" | "file_search" | "web_search" }
>;

// Approvals, questions and errors are not here: what asks the user for a decision stays Falq's.
function toolItem(entry: TimelineWorkEntry): ToolItem | null {
  const item = entry.projectedItem?.item;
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

/** The tool's own name. Tools every provider has go by the type of their row. */
const toolName = (item: ToolItem): string =>
  item.type === "dynamic_tool" ? (item.toolName ?? item.type) : item.type;

function toolStatus(status: string): ToolCallStatus {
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

/** Leaves out what is not set, which JSON has no value for. */
function definedFields(fields: Readonly<Record<string, unknown>>): JsonValue {
  return jsonOrNull(
    Object.fromEntries(Object.entries(fields).filter(([, value]) => value !== undefined)),
  );
}

function toolInput(item: ToolItem): JsonValue {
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

function toolOutput(item: ToolItem): { readonly output?: JsonValue; readonly outputText?: string } {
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

export function ToolCardOutlet({
  entry,
  children,
}: {
  readonly entry: TimelineWorkEntry;
  readonly children: ReactNode;
}) {
  const item = toolItem(entry);
  return item === null ? children : <ToolCardHost item={item}>{children}</ToolCardHost>;
}

function ToolCardHost({
  item,
  children,
}: {
  readonly item: ToolItem;
  readonly children: ReactNode;
}) {
  const threadId = useRowThreadId();
  const name = toolName(item);
  return (
    <HostOutlet
      token={Tokens.ToolCard}
      tokenKey={name}
      model={() => ({
        toolName: name,
        toolCallId: item.id,
        threadId,
        status: toolStatus(item.status),
        input: toolInput(item),
        ...toolOutput(item),
        ...(item.startedAt && item.completedAt
          ? {
              durationMs: Math.max(
                0,
                item.completedAt.epochMilliseconds - item.startedAt.epochMilliseconds,
              ),
            }
          : {}),
      })}
    >
      {() => children}
    </HostOutlet>
  );
}
