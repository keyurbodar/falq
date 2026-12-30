import {
  type FalqClient,
  makeFalqClient,
  type ReviewAnnotation,
} from "@falq/client-runtime/falq";
import type { EnvironmentId } from "@falq/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import {
  CheckCircle2Icon,
  CircleIcon,
  MessageSquareIcon,
  PlusIcon,
  ReplyIcon,
  SendIcon,
  Trash2Icon,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useState } from "react";

import { resolveFalqEnvironmentTarget } from "~/state/falqClient";

export interface DiffAnnotationBarProps {
  readonly threadId: string;
  readonly filePath?: string;
  readonly environmentId?: EnvironmentId | null;
  readonly client?: FalqClient;
  readonly initialAnnotations?: ReadonlyArray<ReviewAnnotation>;
  readonly onBatchSent?: (sentCount: number) => void;
  readonly className?: string;
}

export function DiffAnnotationBar({
  threadId,
  filePath,
  environmentId,
  client: injectedClient,
  initialAnnotations,
  onBatchSent,
  className = "",
}: DiffAnnotationBarProps) {
  const [annotations, setAnnotations] = useState<ReadonlyArray<ReviewAnnotation>>(
    initialAnnotations ?? [],
  );
  const [expanded, setExpanded] = useState(false);
  const [composing, setComposing] = useState(false);
  const [newFilePath, setNewFilePath] = useState(filePath ?? "");
  const [newStartLine, setNewStartLine] = useState(1);
  const [newEndLine, setNewEndLine] = useState(1);
  const [newBody, setNewBody] = useState("");
  const [replyingId, setReplyingId] = useState<string | null>(null);
  const [replyText, setReplyText] = useState("");
  const [sendingBatch, setSendingBatch] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (filePath) setNewFilePath(filePath);
  }, [filePath]);

  const getClient = useCallback(async (): Promise<FalqClient | null> => {
    if (injectedClient) return injectedClient;
    const target = await resolveFalqEnvironmentTarget(environmentId);
    return target ? makeFalqClient(target) : null;
  }, [environmentId, injectedClient]);

  const refresh = useCallback(async () => {
    if (!threadId) return;
    try {
      const client = await getClient();
      if (!client) return;
      const res = await Effect.runPromise(
        client.reviewAnnotationsList({
          thread_id: threadId,
          ...(filePath ? { file_path: filePath } : {}),
        }),
      );
      if (Array.isArray(res.annotations)) {
        setAnnotations(res.annotations as ReviewAnnotation[]);
      }
    } catch {
      // Quietly ignore if server does not expose annotations yet
    }
  }, [threadId, filePath, getClient]);

  useEffect(() => {
    if (!initialAnnotations) {
      void refresh();
    }
  }, [initialAnnotations, refresh]);

  const openAnnotations = useMemo(
    () => annotations.filter((a) => a.status === "open"),
    [annotations],
  );

  const handleCreate = async () => {
    const body = newBody.trim();
    const targetPath = (newFilePath || filePath || "").trim();
    if (!body || !targetPath) return;
    setError(null);
    try {
      const client = await getClient();
      if (!client) return;
      const res = await Effect.runPromise(
        client.reviewAnnotationCreate({
          thread_id: threadId,
          file_path: targetPath,
          start_line: Math.max(1, newStartLine),
          end_line: Math.max(newStartLine, newEndLine),
          body,
        }),
      );
      const created = (res.annotation ?? res) as ReviewAnnotation;
      if (created && created.id) {
        setAnnotations((prev) => [...prev, created]);
      } else {
        await refresh();
      }
      setNewBody("");
      setComposing(false);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to create annotation.");
    }
  };

  const handleToggleResolve = async (ann: ReviewAnnotation) => {
    const nextStatus = ann.status === "resolved" ? "open" : "resolved";
    setError(null);
    try {
      const client = await getClient();
      if (!client) return;
      await Effect.runPromise(client.reviewAnnotationUpdate(ann.id, { status: nextStatus }));
      setAnnotations((prev) =>
        prev.map((item) => (item.id === ann.id ? { ...item, status: nextStatus } : item)),
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to update annotation.");
    }
  };

  const handleReply = async (ann: ReviewAnnotation) => {
    const text = replyText.trim();
    if (!text) return;
    setError(null);
    try {
      const client = await getClient();
      if (!client) return;
      await Effect.runPromise(
        client.reviewAnnotationUpdate(ann.id, { reply: { author: "reviewer", body: text } }),
      );
      setAnnotations((prev) =>
        prev.map((item) =>
          item.id === ann.id
            ? {
                ...item,
                replies: [
                  ...(item.replies ?? []),
                  {
                    id: `r-${Date.now()}`,
                    author: "reviewer",
                    body: text,
                    created_at: new Date().toISOString(),
                  },
                ],
              }
            : item,
        ),
      );
      setReplyText("");
      setReplyingId(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to post reply.");
    }
  };

  const handleDelete = async (id: string) => {
    setError(null);
    try {
      const client = await getClient();
      if (!client) return;
      await Effect.runPromise(client.reviewAnnotationDelete(id));
      setAnnotations((prev) => prev.filter((item) => item.id !== id));
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to delete annotation.");
    }
  };

  const handleSendBatch = async () => {
    if (openAnnotations.length === 0) return;
    setSendingBatch(true);
    setError(null);
    try {
      const client = await getClient();
      if (!client) return;
      const ids = openAnnotations.map((a) => a.id);
      const res = await Effect.runPromise(
        client.reviewAnnotationsSendBatch({
          thread_id: threadId,
          annotation_ids: ids,
          dispatch: true,
          resolve_after: true,
        } as Parameters<typeof client.reviewAnnotationsSendBatch>[0]),
      );
      const rawRes = res as { readonly count?: number; readonly sent_count?: number };
      const sentCount =
        typeof rawRes.count === "number"
          ? rawRes.count
          : typeof rawRes.sent_count === "number"
            ? rawRes.sent_count
            : ids.length;
      setAnnotations((prev) =>
        prev.map((a) => (ids.includes(a.id) ? { ...a, status: "resolved" } : a)),
      );
      onBatchSent?.(sentCount);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to send comments to thread.");
    } finally {
      setSendingBatch(false);
    }
  };

  if (annotations.length === 0 && !composing && !expanded) {
    return (
      <div
        className={`flex items-center justify-between gap-2 border-b border-border/70 bg-muted/20 px-3 py-1 text-2xs text-muted-foreground ${className}`}
      >
        <span className="inline-flex items-center gap-1.5">
          <MessageSquareIcon className="h-3 w-3" />
          Review Annotations
        </span>
        <button
          type="button"
          onClick={() => {
            setExpanded(true);
            setComposing(true);
          }}
          className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-2xs font-medium text-foreground hover:bg-muted"
        >
          <PlusIcon className="h-3 w-3" />
          Add Comment
        </button>
      </div>
    );
  }

  return (
    <div className={`border-b border-border/70 bg-card/60 text-xs ${className}`}>
      <div className="flex flex-wrap items-center justify-between gap-2 px-3 py-1.5">
        <button
          type="button"
          onClick={() => setExpanded((e) => !e)}
          className="inline-flex items-center gap-1.5 font-medium text-foreground hover:opacity-80"
        >
          <MessageSquareIcon className="h-3.5 w-3.5 text-primary" />
          <span>
            {annotations.length} {annotations.length === 1 ? "Comment" : "Comments"}
          </span>
          {openAnnotations.length > 0 && (
            <span className="rounded-full bg-primary/15 px-1.5 py-0.5 text-[10px] text-primary">
              {openAnnotations.length} open
            </span>
          )}
        </button>

        <div className="flex items-center gap-1.5">
          <button
            type="button"
            onClick={() => {
              setExpanded(true);
              setComposing((c) => !c);
            }}
            className="inline-flex items-center gap-1 rounded border border-border bg-background px-2 py-1 text-[11px] text-foreground hover:bg-muted"
          >
            <PlusIcon className="h-3 w-3" />
            Comment
          </button>
          {openAnnotations.length > 0 && (
            <button
              type="button"
              onClick={() => void handleSendBatch()}
              disabled={sendingBatch}
              className="inline-flex items-center gap-1 rounded bg-primary px-2.5 py-1 text-[11px] font-medium text-primary-foreground hover:opacity-90 disabled:opacity-50"
            >
              <SendIcon className="h-3 w-3" />
              {sendingBatch
                ? "Sending..."
                : `Send ${openAnnotations.length} ${openAnnotations.length === 1 ? "Comment" : "Comments"} to Thread`}
            </button>
          )}
        </div>
      </div>

      {error && (
        <div className="mx-3 mb-2 rounded border border-destructive/40 bg-destructive/10 px-2.5 py-1 text-[11px] text-destructive">
          {error}
        </div>
      )}

      {expanded && (
        <div className="flex flex-col gap-2 border-t border-border/60 px-3 py-2">
          {composing && (
            <div className="flex flex-col gap-1.5 rounded-md border border-border bg-background p-2">
              <div className="flex flex-wrap items-center gap-1.5">
                <input
                  type="text"
                  value={newFilePath}
                  onChange={(e) => setNewFilePath(e.target.value)}
                  placeholder="path/to/file.ts"
                  className="min-w-[160px] flex-1 rounded border border-border bg-card px-2 py-1 font-mono text-[11px] text-foreground"
                />
                <input
                  type="number"
                  min={1}
                  value={newStartLine}
                  onChange={(e) => {
                    const v = Math.max(1, Number(e.target.value));
                    setNewStartLine(v);
                    if (newEndLine < v) setNewEndLine(v);
                  }}
                  className="w-16 rounded border border-border bg-card px-2 py-1 font-mono text-[11px] text-foreground"
                  title="Start line"
                />
                <span className="text-muted-foreground">-</span>
                <input
                  type="number"
                  min={newStartLine}
                  value={newEndLine}
                  onChange={(e) => setNewEndLine(Math.max(newStartLine, Number(e.target.value)))}
                  className="w-16 rounded border border-border bg-card px-2 py-1 font-mono text-[11px] text-foreground"
                  title="End line"
                />
              </div>
              <textarea
                rows={2}
                value={newBody}
                onChange={(e) => setNewBody(e.target.value)}
                placeholder="Write review comment..."
                className="rounded border border-border bg-card p-1.5 text-xs text-foreground outline-none focus:border-primary"
              />
              <div className="flex justify-end gap-1.5">
                <button
                  type="button"
                  onClick={() => setComposing(false)}
                  className="rounded px-2 py-1 text-[11px] text-muted-foreground hover:text-foreground"
                >
                  Cancel
                </button>
                <button
                  type="button"
                  onClick={() => void handleCreate()}
                  disabled={!newBody.trim() || !(newFilePath || filePath)}
                  className="rounded bg-primary px-2.5 py-1 text-[11px] font-medium text-primary-foreground disabled:opacity-50"
                >
                  Pin Comment
                </button>
              </div>
            </div>
          )}

          {annotations.map((ann) => (
            <div
              key={ann.id}
              className={`rounded-md border p-2 ${
                ann.status === "resolved"
                  ? "border-border/50 bg-muted/20 opacity-75"
                  : "border-border bg-background"
              }`}
            >
              <div className="flex items-center justify-between gap-2">
                <div className="flex min-w-0 items-center gap-1.5 font-mono text-[11px] text-muted-foreground">
                  <span className="truncate text-foreground">{ann.file_path}</span>
                  <span>
                    L{ann.start_line}
                    {ann.end_line > ann.start_line ? `–L${ann.end_line}` : ""}
                  </span>
                  <span className="rounded bg-muted px-1 py-0.5 text-[10px] capitalize">
                    {ann.status}
                  </span>
                </div>
                <div className="flex items-center gap-1">
                  <button
                    type="button"
                    onClick={() => void handleToggleResolve(ann)}
                    className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[11px] text-muted-foreground hover:bg-muted hover:text-foreground"
                    title={ann.status === "resolved" ? "Unresolve" : "Resolve"}
                  >
                    {ann.status === "resolved" ? (
                      <CheckCircle2Icon className="h-3.5 w-3.5 text-emerald-400" />
                    ) : (
                      <CircleIcon className="h-3.5 w-3.5" />
                    )}
                    {ann.status === "resolved" ? "Resolved" : "Resolve"}
                  </button>
                  <button
                    type="button"
                    onClick={() => setReplyingId(replyingId === ann.id ? null : ann.id)}
                    className="rounded p-1 text-muted-foreground hover:bg-muted hover:text-foreground"
                    title="Reply"
                  >
                    <ReplyIcon className="h-3 w-3" />
                  </button>
                  <button
                    type="button"
                    onClick={() => void handleDelete(ann.id)}
                    className="rounded p-1 text-muted-foreground hover:bg-destructive/15 hover:text-destructive"
                    title="Delete"
                  >
                    <Trash2Icon className="h-3 w-3" />
                  </button>
                </div>
              </div>
              <p className="mt-1 whitespace-pre-wrap text-xs text-foreground">{ann.body}</p>
              {ann.replies && ann.replies.length > 0 && (
                <div className="mt-1.5 space-y-1 border-l-2 border-border pl-2">
                  {ann.replies.map((reply) => (
                    <div key={reply.id} className="text-[11px]">
                      <span className="font-medium text-muted-foreground">{reply.author}: </span>
                      <span className="text-foreground">{reply.body}</span>
                    </div>
                  ))}
                </div>
              )}
              {replyingId === ann.id && (
                <div className="mt-1.5 flex items-center gap-1.5">
                  <input
                    type="text"
                    value={replyText}
                    onChange={(e) => setReplyText(e.target.value)}
                    placeholder="Write a reply..."
                    className="flex-1 rounded border border-border bg-card px-2 py-1 text-[11px] text-foreground outline-none"
                    onKeyDown={(e) => {
                      if (e.key === "Enter") void handleReply(ann);
                    }}
                  />
                  <button
                    type="button"
                    onClick={() => void handleReply(ann)}
                    className="rounded bg-primary px-2 py-1 text-[11px] font-medium text-primary-foreground"
                  >
                    Reply
                  </button>
                </div>
              )}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
