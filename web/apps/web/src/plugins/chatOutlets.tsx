import {
  extractToolTurnInput,
  extractToolTurnItem,
  extractToolTurnOutput,
  getToolTurnItemName,
  mapToolCallStatus,
  type ToolTurnItem,
} from "@falq/client-runtime/plugins";
import {
  type JsonValue,
  type MessageSummary,
  Slots,
  type ThreadStatus,
  Tokens,
  type ToolCallStatus,
} from "@falq/sdk";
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
  readonly children: (row: MessageRow, replacedText: boolean) => ReactNode;
}) {
  const threadId = useRowThreadId();
  const { threadRef } = use(TimelineRowCtx);
  const extended = useTokenExtended(Tokens.ChatMessage);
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

export function RunHeadOutlet({
  runId,
  status,
  model,
  label,
  startedAtMs,
  children,
}: {
  readonly runId: string;
  readonly status: ThreadStatus;
  readonly model?: string | null;
  readonly label?: string | null;
  readonly startedAtMs?: number;
  readonly children: ReactNode;
}) {
  const threadId = useRowThreadId();
  return (
    <HostOutlet
      token={Tokens.RunHead}
      model={() => ({
        threadId,
        runId,
        status,
        model: model ?? null,
        label: label ?? null,
        ...(startedAtMs === undefined ? {} : { startedAtMs }),
      })}
    >
      {() => children}
    </HostOutlet>
  );
}

export function RunLineOutlet({
  runId,
  lineId,
  kind,
  text,
  status,
  durationMs,
  children,
}: {
  readonly runId: string;
  readonly lineId: string;
  readonly kind: string;
  readonly text: string;
  readonly status?: ToolCallStatus;
  readonly durationMs?: number;
  readonly children: ReactNode;
}) {
  const threadId = useRowThreadId();
  return (
    <HostOutlet
      token={Tokens.RunLine}
      model={() => ({
        threadId,
        runId,
        lineId,
        kind,
        text,
        ...(status === undefined ? {} : { status }),
        ...(durationMs === undefined ? {} : { durationMs }),
      })}
    >
      {() => children}
    </HostOutlet>
  );
}

export function AnswerFootOutlet({
  message,
  children,
}: {
  readonly message: ChatMessage;
  readonly children: ReactNode;
}) {
  const threadId = useRowThreadId();
  return (
    <HostOutlet
      token={Tokens.AnswerFoot}
      model={() => ({ threadId, message: messageSummary(message, threadId), usage: null })}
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

export function ToolCardOutlet({
  entry,
  children,
}: {
  readonly entry: TimelineWorkEntry;
  readonly children: ReactNode;
}) {
  const item = extractToolTurnItem(entry.projectedItem?.item);
  return item === null ? children : <ToolCardHost item={item}>{children}</ToolCardHost>;
}

function ToolCardHost({ item, children }: { readonly item: ToolTurnItem; readonly children: ReactNode }) {
  const threadId = useRowThreadId();
  const name = getToolTurnItemName(item);
  return (
    <HostOutlet
      token={Tokens.ToolCard}
      tokenKey={name}
      model={() => ({
        toolName: name,
        toolCallId: item.id,
        threadId,
        status: mapToolCallStatus(item.status),
        input: extractToolTurnInput(item),
        ...extractToolTurnOutput(item),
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
