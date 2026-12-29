import { useAtomValue } from "@effect/atom-react";
import * as Atom from "effect/reactivity/Atom";
import { useCallback, useEffect, useMemo, useState } from "react";
import { Image, ScrollView, Text, TextInput, View } from "nitro-ui-renderer";

import { platformFetch } from "../platform/globals.ts";
import { appAtomRegistry } from "../state/registry.ts";
import { Pressable } from "../ui/Pressable.tsx";
import { imageLoaderFor } from "../ui/RemoteImage.tsx";
import { useTheme } from "../ui/theme.ts";
import { type MobileServerConnection, mobileExtensionHost } from "./mobileExtensions.ts";

export interface DiffReviewReply {
  readonly id: string;
  readonly author: string;
  readonly body: string;
  readonly createdAt: string;
}

export interface DiffReviewAnnotation {
  readonly id: string;
  readonly threadId: string;
  readonly filePath: string;
  readonly startLine: number;
  readonly endLine: number;
  readonly body: string;
  readonly resolved: boolean;
  readonly author: string;
  readonly createdAt: string;
  readonly replies: readonly DiffReviewReply[];
}

export interface DiffLineAttribution {
  readonly filePath: string;
  readonly startLine: number;
  readonly endLine: number;
  readonly source: "ai" | "human";
  readonly agentName?: string;
  readonly model?: string;
}

export interface AttributionSummary {
  readonly aiLines: number;
  readonly humanLines: number;
  readonly totalLines: number;
  readonly aiPercent: number;
}

export const reviewAnnotationsAtom = Atom.make<readonly DiffReviewAnnotation[]>([]).pipe(
  Atom.keepAlive,
  Atom.withLabel("falq:review-annotations"),
);

export const reviewAttributionAtom = Atom.make<readonly DiffLineAttribution[]>([]).pipe(
  Atom.keepAlive,
  Atom.withLabel("falq:review-attribution"),
);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asString(value: unknown, fallback = ""): string {
  return typeof value === "string" ? value : fallback;
}

function asPositiveInt(value: unknown, fallback = 1): number {
  const num = typeof value === "number" ? value : Number.parseInt(String(value ?? ""), 10);
  return Number.isFinite(num) && num >= 1 ? Math.trunc(num) : fallback;
}

function authHeaders(bearerToken?: string | null): Record<string, string> {
  const headers: Record<string, string> = {
    Accept: "application/json",
    "Content-Type": "application/json",
  };
  const token = bearerToken?.trim();
  if (token) headers["Authorization"] = `Bearer ${token}`;
  return headers;
}

function normalizeBase(url: string): string {
  return url.trim().replace(/\/+$/, "");
}

export function parseDiffReviewAnnotation(raw: unknown): DiffReviewAnnotation | null {
  if (!isRecord(raw)) return null;
  const id = asString(raw.id).trim();
  const body = asString(raw.body ?? raw.text ?? raw.comment).trim();
  if (!id || !body) return null;
  const startLine = asPositiveInt(raw.startLine ?? raw.start_line ?? raw.line, 1);
  const endLine = Math.max(
    startLine,
    asPositiveInt(raw.endLine ?? raw.end_line ?? startLine, startLine),
  );
  const rawReplies = Array.isArray(raw.replies) ? raw.replies : [];
  const replies: DiffReviewReply[] = [];
  for (const r of rawReplies) {
    if (!isRecord(r)) continue;
    const replyBody = asString(r.body ?? r.text).trim();
    if (!replyBody) continue;
    replies.push({
      id: asString(r.id, `reply-${replies.length + 1}`),
      author: asString(r.author, "User"),
      body: replyBody,
      createdAt: asString(r.createdAt ?? r.created_at),
    });
  }
  return {
    id,
    threadId: asString(raw.threadId ?? raw.thread_id),
    filePath: asString(raw.filePath ?? raw.file_path ?? raw.path, "(file)"),
    startLine,
    endLine,
    body,
    resolved: raw.status === "resolved" || raw.resolved === true,
    author: asString(raw.author, "Reviewer"),
    createdAt: asString(raw.createdAt ?? raw.created_at),
    replies,
  };
}

export function parseDiffLineAttribution(
  raw: unknown,
  fallbackFilePath?: string,
): DiffLineAttribution | null {
  if (!isRecord(raw)) return null;
  const filePath = asString(
    raw.filePath ?? raw.file_path ?? raw.file ?? raw.path,
    fallbackFilePath ?? "",
  ).trim();
  if (!filePath) return null;
  const startLine = asPositiveInt(raw.startLine ?? raw.start_line, 1);
  const endLine = Math.max(startLine, asPositiveInt(raw.endLine ?? raw.end_line, startLine));
  const rawSource = asString(raw.source ?? raw.origin ?? raw.author_kind).toLowerCase();
  const source: "ai" | "human" = rawSource === "human" || rawSource === "user" ? "human" : "ai";
  const agentName = asString(raw.agentName ?? raw.agent_name).trim() || undefined;
  const model = asString(raw.model).trim() || undefined;
  return {
    filePath,
    startLine,
    endLine,
    source,
    ...(agentName ? { agentName } : {}),
    ...(model ? { model } : {}),
  };
}

/** Applies a live `/ws` `review_annotations_updated` event payload to `reviewAnnotationsAtom`. */
export function applyReviewAnnotationsEvent(payload: unknown): readonly DiffReviewAnnotation[] {
  const list = Array.isArray(payload)
    ? payload
    : isRecord(payload) && Array.isArray(payload.annotations)
      ? payload.annotations
      : isRecord(payload) && Array.isArray(payload.items)
        ? payload.items
        : null;
  if (list !== null) {
    const parsed = list
      .map(parseDiffReviewAnnotation)
      .filter((item): item is DiffReviewAnnotation => item !== null);
    appAtomRegistry.set(reviewAnnotationsAtom, parsed);
    return parsed;
  }
  const single = parseDiffReviewAnnotation(isRecord(payload) ? (payload.annotation ?? payload) : payload);
  if (single !== null) {
    const current = appAtomRegistry.get(reviewAnnotationsAtom);
    const next = [...current.filter((a) => a.id !== single.id), single];
    appAtomRegistry.set(reviewAnnotationsAtom, next);
    return next;
  }
  return appAtomRegistry.get(reviewAnnotationsAtom);
}

/** Applies a live `/ws` `review_attribution_updated` event payload to `reviewAttributionAtom`. */
export function applyReviewAttributionEvent(
  payload: unknown,
  fallbackFilePath?: string,
): readonly DiffLineAttribution[] {
  const defaultFile = isRecord(payload)
    ? asString(payload.file ?? payload.file_path ?? payload.filePath, fallbackFilePath ?? "").trim() ||
      undefined
    : fallbackFilePath;
  const list = Array.isArray(payload)
    ? payload
    : isRecord(payload) && Array.isArray(payload.ranges)
      ? payload.ranges
      : isRecord(payload) && Array.isArray(payload.attribution)
        ? payload.attribution
        : isRecord(payload) && Array.isArray(payload.items)
          ? payload.items
          : [];
  const parsed = list
    .map((item) => parseDiffLineAttribution(item, defaultFile))
    .filter((item): item is DiffLineAttribution => item !== null);
  appAtomRegistry.set(reviewAttributionAtom, parsed);
  return parsed;
}

/**
 * Formats all unresolved line-anchored annotations into one structured prompt for batching
 * into a thread ("Send N Comments to Thread").
 */
export function formatBatchedAnnotationsPrompt(
  annotations: readonly DiffReviewAnnotation[],
): string {
  const open = annotations.filter((a) => !a.resolved);
  if (open.length === 0) return "";
  const byFile = new Map<string, DiffReviewAnnotation[]>();
  for (const item of open) {
    const bucket = byFile.get(item.filePath) ?? [];
    bucket.push(item);
    byFile.set(item.filePath, bucket);
  }
  const sections: string[] = [
    `Please address the following ${open.length} diff review comment${open.length === 1 ? "" : "s"}:`,
  ];
  for (const [filePath, items] of byFile) {
    const sorted = [...items].sort((a, b) => a.startLine - b.startLine);
    sections.push(`\n### ${filePath}`);
    for (const item of sorted) {
      const range =
        item.endLine > item.startLine
          ? `L${item.startLine}-L${item.endLine}`
          : `L${item.startLine}`;
      sections.push(`- [${range}] ${item.body}`);
      for (const reply of item.replies) {
        sections.push(`  - Reply (${reply.author}): ${reply.body}`);
      }
    }
  }
  return sections.join("\n");
}

/** Summarizes AI vs Human attributed line counts for a file or across all diff files. */
export function summarizeAttribution(
  items: readonly DiffLineAttribution[],
  filePath?: string,
): AttributionSummary {
  let aiLines = 0;
  let humanLines = 0;
  for (const item of items) {
    if (filePath && item.filePath !== filePath) continue;
    const count = Math.max(1, item.endLine - item.startLine + 1);
    if (item.source === "ai") aiLines += count;
    else humanLines += count;
  }
  const totalLines = aiLines + humanLines;
  const aiPercent = totalLines === 0 ? 0 : Math.round((aiLines / totalLines) * 100);
  return { aiLines, humanLines, totalLines, aiPercent };
}

export async function fetchReviewAnnotations(
  connection: MobileServerConnection,
  query: { readonly threadId?: string; readonly filePath?: string } = {},
): Promise<readonly DiffReviewAnnotation[]> {
  const base = normalizeBase(connection.httpBaseUrl);
  if (!base) return [];
  const params = new URLSearchParams();
  if (query.threadId) params.set("thread_id", query.threadId);
  if (query.filePath) params.set("file_path", query.filePath);
  const qs = params.toString();
  const fetcher = connection.fetchFn ?? platformFetch;
  const res = await fetcher(`${base}/api/v1/review/annotations${qs ? `?${qs}` : ""}`, {
    method: "GET",
    headers: authHeaders(connection.bearerToken),
  });
  if (!res.ok) return [];
  const json: unknown = await res.json();
  return applyReviewAnnotationsEvent(json);
}

export async function createReviewAnnotation(
  connection: MobileServerConnection,
  input: {
    readonly threadId: string;
    readonly filePath: string;
    readonly startLine: number;
    readonly endLine: number;
    readonly body: string;
  },
): Promise<DiffReviewAnnotation | null> {
  const base = normalizeBase(connection.httpBaseUrl);
  if (!base || !input.body.trim()) return null;
  const fetcher = connection.fetchFn ?? platformFetch;
  const res = await fetcher(`${base}/api/v1/review/annotations`, {
    method: "POST",
    headers: authHeaders(connection.bearerToken),
    body: JSON.stringify({
      thread_id: input.threadId,
      file_path: input.filePath,
      start_line: input.startLine,
      end_line: Math.max(input.startLine, input.endLine),
      body: input.body.trim(),
    }),
  });
  if (!res.ok) return null;
  const json: unknown = await res.json();
  const created = parseDiffReviewAnnotation(isRecord(json) ? (json.annotation ?? json) : json);
  if (created) {
    const current = appAtomRegistry.get(reviewAnnotationsAtom);
    appAtomRegistry.set(reviewAnnotationsAtom, [...current.filter((a) => a.id !== created.id), created]);
  }
  return created;
}

export async function toggleReviewAnnotationResolved(
  connection: MobileServerConnection,
  id: string,
  resolved: boolean,
): Promise<boolean> {
  const base = normalizeBase(connection.httpBaseUrl);
  if (!base || !id) return false;
  const fetcher = connection.fetchFn ?? platformFetch;
  const res = await fetcher(`${base}/api/v1/review/annotations/${encodeURIComponent(id)}`, {
    method: "PATCH",
    headers: authHeaders(connection.bearerToken),
    body: JSON.stringify({ status: resolved ? "resolved" : "open" }),
  });
  if (!res.ok) return false;
  const current = appAtomRegistry.get(reviewAnnotationsAtom);
  appAtomRegistry.set(
    reviewAnnotationsAtom,
    current.map((item) => (item.id === id ? { ...item, resolved } : item)),
  );
  return true;
}

export async function replyToReviewAnnotation(
  connection: MobileServerConnection,
  id: string,
  body: string,
): Promise<boolean> {
  const base = normalizeBase(connection.httpBaseUrl);
  if (!base || !id || !body.trim()) return false;
  const fetcher = connection.fetchFn ?? platformFetch;
  const res = await fetcher(`${base}/api/v1/review/annotations/${encodeURIComponent(id)}`, {
    method: "PATCH",
    headers: authHeaders(connection.bearerToken),
    body: JSON.stringify({ reply: { author: "human", body: body.trim() } }),
  });
  if (!res.ok) return false;
  const reply: DiffReviewReply = {
    id: `reply-${Date.now()}`,
    author: "human",
    body: body.trim(),
    createdAt: new Date().toISOString(),
  };
  const current = appAtomRegistry.get(reviewAnnotationsAtom);
  appAtomRegistry.set(
    reviewAnnotationsAtom,
    current.map((item) =>
      item.id === id ? { ...item, replies: [...item.replies, reply] } : item,
    ),
  );
  return true;
}

export async function sendReviewAnnotationsBatch(
  connection: MobileServerConnection,
  input: {
    readonly threadId: string;
    readonly annotations: readonly DiffReviewAnnotation[];
  },
): Promise<{ readonly ok: boolean; readonly sentCount: number; readonly prompt: string }> {
  const open = input.annotations.filter((a) => !a.resolved);
  const prompt = formatBatchedAnnotationsPrompt(open);
  if (open.length === 0) {
    return { ok: false, sentCount: 0, prompt: "" };
  }
  const base = normalizeBase(connection.httpBaseUrl);
  if (!base) {
    return { ok: false, sentCount: 0, prompt };
  }
  const fetcher = connection.fetchFn ?? platformFetch;
  const res = await fetcher(`${base}/api/v1/review/annotations/send-batch`, {
    method: "POST",
    headers: authHeaders(connection.bearerToken),
    body: JSON.stringify({
      thread_id: input.threadId,
      annotation_ids: open.map((a) => a.id),
      prompt,
    }),
  });
  return { ok: res.ok, sentCount: res.ok ? open.length : 0, prompt };
}

export async function fetchReviewAttribution(
  connection: MobileServerConnection,
  query: {
    readonly file?: string;
    readonly filePath?: string;
    readonly worktree?: string;
    readonly threadId?: string;
  } = {},
): Promise<readonly DiffLineAttribution[]> {
  const base = normalizeBase(connection.httpBaseUrl);
  if (!base) return [];
  const params = new URLSearchParams();
  const file = (query.file ?? query.filePath)?.trim();
  const worktree = query.worktree?.trim();
  if (file) params.set("file", file);
  if (worktree) params.set("worktree", worktree);
  const qs = params.toString();
  const fetcher = connection.fetchFn ?? platformFetch;
  const res = await fetcher(`${base}/api/v1/review/attribution${qs ? `?${qs}` : ""}`, {
    method: "GET",
    headers: authHeaders(connection.bearerToken),
  });
  if (!res.ok) return [];
  const json: unknown = await res.json();
  return applyReviewAttributionEvent(json, file);
}

// ---- Native Android NitroUI Components ----

export interface MobileAttributionBadgeProps {
  readonly filePath?: string;
  readonly worktree?: string;
  readonly connection?: MobileServerConnection | null;
  readonly items?: readonly DiffLineAttribution[];
  readonly compact?: boolean;
}

/** Renders AI vs Human line provenance indicator (`AI` / `Human` pill + summary count). */
export function MobileAttributionBadge({
  filePath,
  worktree,
  connection,
  items,
  compact = false,
}: MobileAttributionBadgeProps) {
  const theme = useTheme();
  const liveItems = useAtomValue(reviewAttributionAtom);
  const activeConnection = connection ?? mobileExtensionHost.getLastConnection();

  useEffect(() => {
    if (items || !activeConnection || !filePath) return;
    void fetchReviewAttribution(activeConnection, {
      file: filePath,
      ...(worktree ? { worktree } : {}),
    });
  }, [activeConnection, filePath, items, worktree]);

  const summary = useMemo(
    () => summarizeAttribution(items ?? liveItems, filePath),
    [items, liveItems, filePath],
  );

  if (summary.totalLines === 0) return null;

  const isMostlyAi = summary.aiLines >= summary.humanLines;
  const pillBg = isMostlyAi ? theme.subtle : theme.groupedCard;
  const pillFg = isMostlyAi ? theme.primaryText : theme.online;

  return (
    <View
      layout={{
        flexDirection: "row",
        alignItems: "center",
        gap: 6,
        paddingHorizontal: 10,
        paddingVertical: 4,
        alignSelf: "flex-start",
        borderWidth: 1,
      }}
      style={{
        background: pillBg,
        borderColor: theme.borderSubtle,
        cornerRadius: 999,
      }}
    >
      <Text fontSize={11} fontWeight="bold" color={pillFg}>
        {isMostlyAi ? "AI" : "Human"}
      </Text>
      <Text fontSize={11} color={theme.muted}>
        {compact
          ? `${summary.aiPercent}% AI`
          : `AI ${summary.aiLines}L (${summary.aiPercent}%) · Human ${summary.humanLines}L`}
      </Text>
    </View>
  );
}

export interface MobileDiffAnnotationSheetProps {
  readonly threadId: string;
  readonly filePath?: string;
  readonly worktree?: string;
  readonly connection?: MobileServerConnection | null;
  readonly onBatchSent?: (result: { readonly sentCount: number; readonly prompt: string }) => void;
  readonly onClose?: () => void;
}

/**
 * Native Android batched diff annotation sheet:
 * - Lists open & resolved line-anchored comments synced 1:1 with Web
 * - Lets user add a new line/range comment (`startLine`, `endLine`, `body`)
 * - Supports Resolve/Unresolve toggle and inline replies
 * - 1-tap "Send N Comments to Thread" batch delivery
 */
export function MobileDiffAnnotationSheet({
  threadId,
  filePath,
  worktree,
  connection,
  onBatchSent,
  onClose,
}: MobileDiffAnnotationSheetProps) {
  const theme = useTheme();
  const allAnnotations = useAtomValue(reviewAnnotationsAtom);
  const [filter, setFilter] = useState<"open" | "resolved" | "all">("open");
  const [draftFile, setDraftFile] = useState(filePath ?? "");
  const [draftStart, setDraftStart] = useState("1");
  const [draftEnd, setDraftEnd] = useState("1");
  const [draftBody, setDraftBody] = useState("");
  const [replyingId, setReplyingId] = useState<string | null>(null);
  const [replyDraft, setReplyDraft] = useState("");
  const [status, setStatus] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const activeConnection = connection ?? mobileExtensionHost.getLastConnection();

  useEffect(() => {
    if (!activeConnection) return;
    void fetchReviewAnnotations(activeConnection, { threadId, ...(filePath ? { filePath } : {}) });
    if (filePath) {
      void fetchReviewAttribution(activeConnection, {
        file: filePath,
        ...(worktree ? { worktree } : {}),
      });
    }
  }, [activeConnection, filePath, threadId, worktree]);

  const scoped = useMemo(
    () =>
      allAnnotations.filter(
        (a) =>
          (!a.threadId || a.threadId === threadId) &&
          (!filePath || a.filePath === filePath),
      ),
    [allAnnotations, filePath, threadId],
  );

  const openCount = useMemo(() => scoped.filter((a) => !a.resolved).length, [scoped]);
  const visible = useMemo(() => {
    if (filter === "open") return scoped.filter((a) => !a.resolved);
    if (filter === "resolved") return scoped.filter((a) => a.resolved);
    return scoped;
  }, [filter, scoped]);

  const handleAdd = useCallback(async () => {
    if (!activeConnection || !draftBody.trim()) return;
    setBusy(true);
    setStatus(null);
    try {
      const startLine = asPositiveInt(draftStart, 1);
      const endLine = Math.max(startLine, asPositiveInt(draftEnd, startLine));
      const created = await createReviewAnnotation(activeConnection, {
        threadId,
        filePath: draftFile.trim() || filePath || "(diff)",
        startLine,
        endLine,
        body: draftBody,
      });
      if (created) {
        setDraftBody("");
        setStatus("Comment added");
      } else {
        setStatus("Failed to add comment");
      }
    } finally {
      setBusy(false);
    }
  }, [activeConnection, draftBody, draftEnd, draftFile, draftStart, filePath, threadId]);

  const handleSendBatch = useCallback(async () => {
    if (!activeConnection || openCount === 0) return;
    setBusy(true);
    setStatus(null);
    try {
      const result = await sendReviewAnnotationsBatch(activeConnection, {
        threadId,
        annotations: scoped,
      });
      if (result.ok) {
        setStatus(`Sent ${result.sentCount} comments to thread`);
        onBatchSent?.({ sentCount: result.sentCount, prompt: result.prompt });
      } else {
        setStatus("Could not send comments");
      }
    } finally {
      setBusy(false);
    }
  }, [activeConnection, onBatchSent, openCount, scoped, threadId]);

  return (
    <View
      layout={{ flexDirection: "column", gap: 12, padding: 14, borderWidth: 1 }}
      style={{
        background: theme.sheetSolid,
        borderColor: theme.border,
        cornerRadius: 20,
      }}
    >
      <View layout={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
        <View layout={{ flex: 1, gap: 4 }}>
          <Text fontSize={16} fontWeight="bold" color={theme.foreground}>
            Review Annotations
          </Text>
          <MobileAttributionBadge {...(filePath ? { filePath } : {})} compact />
        </View>
        {onClose ? (
          <Pressable
            onPress={onClose}
            layout={{ paddingHorizontal: 10, paddingVertical: 6 }}
            style={{ background: theme.subtle, cornerRadius: 999 }}
          >
            <Text fontSize={12} fontWeight="medium" color={theme.foreground}>
              Close
            </Text>
          </Pressable>
        ) : null}
      </View>

      {/* Filter pills */}
      <View layout={{ flexDirection: "row", gap: 6 }}>
        {(["open", "resolved", "all"] as const).map((tab) => {
          const active = filter === tab;
          const label =
            tab === "open"
              ? `Open (${openCount})`
              : tab === "resolved"
                ? `Resolved (${scoped.length - openCount})`
                : `All (${scoped.length})`;
          return (
            <Pressable
              key={tab}
              onPress={() => setFilter(tab)}
              layout={{ paddingHorizontal: 12, paddingVertical: 7, borderWidth: 1 }}
              style={{
                background: active ? theme.primary : theme.groupedCard,
                borderColor: active ? theme.primary : theme.border,
                cornerRadius: 999,
              }}
            >
              <Text
                fontSize={12}
                fontWeight={active ? "semibold" : "medium"}
                color={active ? theme.primaryForeground : theme.foreground}
              >
                {label}
              </Text>
            </Pressable>
          );
        })}
      </View>

      {/* 1-tap Send N Comments to Thread */}
      <Pressable
        disabled={busy || openCount === 0}
        onPress={() => void handleSendBatch()}
        layout={{
          paddingHorizontal: 14,
          paddingVertical: 11,
          minHeight: 44,
          alignItems: "center",
          justifyContent: "center",
        }}
        style={{
          background: openCount > 0 ? theme.primary : theme.subtle,
          cornerRadius: 12,
          opacity: busy || openCount === 0 ? 0.55 : 1,
        }}
      >
        <Text
          fontSize={13}
          fontWeight="semibold"
          color={openCount > 0 ? theme.primaryForeground : theme.muted}
        >
          {openCount > 0
            ? `Send ${openCount} Comment${openCount === 1 ? "" : "s"} to Thread`
            : "No Open Comments to Send"}
        </Text>
      </Pressable>

      {/* New line-anchored comment composer */}
      <View
        layout={{ flexDirection: "column", gap: 8, padding: 10, borderWidth: 1 }}
        style={{
          background: theme.groupedCard,
          borderColor: theme.borderSubtle,
          cornerRadius: 14,
        }}
      >
        <Text fontSize={12} fontWeight="semibold" color={theme.secondary}>
          Add Line Comment
        </Text>
        <View layout={{ flexDirection: "row", gap: 8 }}>
          {!filePath ? (
            <TextInput
              defaultValue={draftFile}
              placeholder="File path"
              onTextChanged={(e) => setDraftFile(e.text)}
              layout={{ flex: 2, height: 38, paddingHorizontal: 10, borderWidth: 1 }}
              style={{ background: theme.inputBackground, borderColor: theme.inputBorder, cornerRadius: 8 }}
            />
          ) : null}
          <TextInput
            defaultValue={draftStart}
            placeholder="Start L"
            onTextChanged={(e) => setDraftStart(e.text)}
            layout={{ flex: 1, height: 38, paddingHorizontal: 10, borderWidth: 1 }}
            style={{ background: theme.inputBackground, borderColor: theme.inputBorder, cornerRadius: 8 }}
          />
          <TextInput
            defaultValue={draftEnd}
            placeholder="End L"
            onTextChanged={(e) => setDraftEnd(e.text)}
            layout={{ flex: 1, height: 38, paddingHorizontal: 10, borderWidth: 1 }}
            style={{ background: theme.inputBackground, borderColor: theme.inputBorder, cornerRadius: 8 }}
          />
        </View>
        <TextInput
          defaultValue={draftBody}
          placeholder="Write review comment..."
          onTextChanged={(e) => setDraftBody(e.text)}
          layout={{ minHeight: 44, paddingHorizontal: 10, paddingVertical: 8, borderWidth: 1 }}
          style={{ background: theme.inputBackground, borderColor: theme.inputBorder, cornerRadius: 8 }}
        />
        <Pressable
          disabled={busy || !draftBody.trim()}
          onPress={() => void handleAdd()}
          layout={{
            paddingHorizontal: 14,
            paddingVertical: 9,
            alignSelf: "flex-end",
          }}
          style={{
            background: theme.primary,
            cornerRadius: 10,
            opacity: busy || !draftBody.trim() ? 0.5 : 1,
          }}
        >
          <Text fontSize={12} fontWeight="semibold" color={theme.primaryForeground}>
            Add Comment
          </Text>
        </Pressable>
      </View>

      {/* Annotations list */}
      <ScrollView layout={{ maxHeight: 280 }}>
        <View layout={{ flexDirection: "column", gap: 8 }}>
          {visible.length === 0 ? (
            <Text fontSize={12} color={theme.muted}>
              No comments in this view.
            </Text>
          ) : (
            visible.map((item) => {
              const range =
                item.endLine > item.startLine
                  ? `L${item.startLine}-L${item.endLine}`
                  : `L${item.startLine}`;
              return (
                <View
                  key={item.id}
                  layout={{ flexDirection: "column", gap: 6, padding: 10, borderWidth: 1 }}
                  style={{
                    background: theme.groupedCard,
                    borderColor: theme.borderSubtle,
                    cornerRadius: 12,
                  }}
                >
                  <View layout={{ flexDirection: "row", justifyContent: "space-between", alignItems: "center", gap: 8 }}>
                    <Text fontSize={12} fontWeight="semibold" color={theme.primaryText} layout={{ flex: 1 }}>
                      {`${item.filePath} · ${range}`}
                    </Text>
                    <Pressable
                      disabled={busy}
                      onPress={() => {
                        if (activeConnection) {
                          void toggleReviewAnnotationResolved(activeConnection, item.id, !item.resolved);
                        }
                      }}
                      layout={{ paddingHorizontal: 8, paddingVertical: 4 }}
                      style={{
                        background: item.resolved ? theme.subtle : theme.cardAlt,
                        cornerRadius: 999,
                      }}
                    >
                      <Text fontSize={11} fontWeight="medium" color={item.resolved ? theme.online : theme.foreground}>
                        {item.resolved ? "Unresolve" : "Resolve"}
                      </Text>
                    </Pressable>
                  </View>
                  <Text fontSize={13} color={theme.foreground} numberOfLines={0}>
                    {item.body}
                  </Text>
                  {item.replies.map((reply) => (
                    <View
                      key={reply.id}
                      layout={{ flexDirection: "row", gap: 8, paddingVertical: 4 }}
                    >
                      <View layout={{ width: 2 }} style={{ background: theme.border }} />
                      <View layout={{ flex: 1 }}>
                        <Text fontSize={11} fontWeight="semibold" color={theme.muted}>
                          {reply.author}
                        </Text>
                        <Text fontSize={12} color={theme.foreground} numberOfLines={0}>
                          {reply.body}
                        </Text>
                      </View>
                    </View>
                  ))}
                  {replyingId === item.id ? (
                    <View layout={{ flexDirection: "row", gap: 6, alignItems: "center" }}>
                      <TextInput
                        defaultValue={replyDraft}
                        placeholder="Reply..."
                        onTextChanged={(e) => setReplyDraft(e.text)}
                        layout={{ flex: 1, height: 36, paddingHorizontal: 8, borderWidth: 1 }}
                        style={{ background: theme.inputBackground, borderColor: theme.inputBorder, cornerRadius: 8 }}
                      />
                      <Pressable
                        onPress={() => {
                          if (activeConnection && replyDraft.trim()) {
                            void replyToReviewAnnotation(activeConnection, item.id, replyDraft).then(() => {
                              setReplyDraft("");
                              setReplyingId(null);
                            });
                          }
                        }}
                        layout={{ paddingHorizontal: 10, paddingVertical: 8 }}
                        style={{ background: theme.primary, cornerRadius: 8 }}
                      >
                        <Text fontSize={11} fontWeight="semibold" color={theme.primaryForeground}>
                          Reply
                        </Text>
                      </Pressable>
                    </View>
                  ) : (
                    <Pressable
                      onPress={() => {
                        setReplyingId(item.id);
                        setReplyDraft("");
                      }}
                      layout={{ alignSelf: "flex-start", paddingVertical: 2 }}
                    >
                      <Text fontSize={11} fontWeight="medium" color={theme.primaryText}>
                        Reply
                      </Text>
                    </Pressable>
                  )}
                </View>
              );
            })
          )}
        </View>
      </ScrollView>

      {status ? (
        <Text fontSize={11} color={theme.muted}>
          {status}
        </Text>
      ) : null}
    </View>
  );
}

export type ImageDiffMode = "side-by-side" | "swipe-toggle" | "onion-skin";

export interface MobileImageDiffViewProps {
  readonly beforeUrl: string;
  readonly afterUrl: string;
  readonly filePath?: string;
  readonly height?: number;
}

const ONION_OPACITY_STEPS = [0, 0.25, 0.5, 0.75, 1] as const;

/**
 * Native Android image diff viewer supporting Side-by-Side, Swipe Toggle (Before/After),
 * and Onion-Skin opacity steps for binary image changes.
 */
export function MobileImageDiffView({
  beforeUrl,
  afterUrl,
  filePath,
  height = 220,
}: MobileImageDiffViewProps) {
  const theme = useTheme();
  const [mode, setMode] = useState<ImageDiffMode>("side-by-side");
  const [showAfter, setShowAfter] = useState(true);
  const [onionOpacity, setOnionOpacity] = useState<number>(0.5);

  const beforeLoader = useMemo(() => imageLoaderFor(beforeUrl), [beforeUrl]);
  const afterLoader = useMemo(() => imageLoaderFor(afterUrl), [afterUrl]);

  return (
    <View
      layout={{ flexDirection: "column", gap: 10, padding: 12, borderWidth: 1 }}
      style={{
        background: theme.groupedCard,
        borderColor: theme.border,
        cornerRadius: 16,
      }}
    >
      {filePath ? (
        <Text fontSize={12} fontWeight="semibold" color={theme.foreground}>
          {filePath}
        </Text>
      ) : null}

      <View layout={{ flexDirection: "row", gap: 6 }}>
        {(
          [
            ["side-by-side", "Side-by-Side"],
            ["swipe-toggle", "Swipe Toggle"],
            ["onion-skin", "Onion-Skin"],
          ] as const
        ).map(([id, label]) => {
          const active = mode === id;
          return (
            <Pressable
              key={id}
              onPress={() => setMode(id)}
              layout={{ paddingHorizontal: 10, paddingVertical: 6, borderWidth: 1 }}
              style={{
                background: active ? theme.primary : theme.card,
                borderColor: active ? theme.primary : theme.border,
                cornerRadius: 999,
              }}
            >
              <Text
                fontSize={11}
                fontWeight={active ? "semibold" : "medium"}
                color={active ? theme.primaryForeground : theme.foreground}
              >
                {label}
              </Text>
            </Pressable>
          );
        })}
      </View>

      {mode === "side-by-side" ? (
        <View layout={{ flexDirection: "row", gap: 8 }}>
          <View layout={{ flex: 1, gap: 4 }}>
            <Text fontSize={11} fontWeight="medium" color={theme.danger}>
              Before
            </Text>
            <Image
              image={beforeLoader}
              resizeMode="contain"
              layout={{ width: "100%", height }}
              style={{ background: theme.screen, cornerRadius: 10 }}
            />
          </View>
          <View layout={{ flex: 1, gap: 4 }}>
            <Text fontSize={11} fontWeight="medium" color={theme.online}>
              After
            </Text>
            <Image
              image={afterLoader}
              resizeMode="contain"
              layout={{ width: "100%", height }}
              style={{ background: theme.screen, cornerRadius: 10 }}
            />
          </View>
        </View>
      ) : null}

      {mode === "swipe-toggle" ? (
        <View layout={{ flexDirection: "column", gap: 8 }}>
          <Pressable
            onPress={() => setShowAfter((prev) => !prev)}
            layout={{ alignSelf: "flex-start", paddingHorizontal: 12, paddingVertical: 6, borderWidth: 1 }}
            style={{ background: theme.subtle, borderColor: theme.border, cornerRadius: 999 }}
          >
            <Text fontSize={12} fontWeight="semibold" color={theme.foreground}>
              {showAfter ? "Showing: After (tap for Before)" : "Showing: Before (tap for After)"}
            </Text>
          </Pressable>
          <Image
            image={showAfter ? afterLoader : beforeLoader}
            resizeMode="contain"
            layout={{ width: "100%", height }}
            style={{ background: theme.screen, cornerRadius: 10 }}
          />
        </View>
      ) : null}

      {mode === "onion-skin" ? (
        <View layout={{ flexDirection: "column", gap: 8 }}>
          <View layout={{ width: "100%", height, position: "relative" }} style={{ background: theme.screen, cornerRadius: 10 }}>
            <Image
              image={beforeLoader}
              resizeMode="contain"
              layout={{ position: "absolute", top: 0, left: 0, right: 0, bottom: 0 }}
            />
            <Image
              image={afterLoader}
              resizeMode="contain"
              layout={{ position: "absolute", top: 0, left: 0, right: 0, bottom: 0 }}
              style={{ opacity: onionOpacity }}
            />
          </View>
          <View layout={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
            <Text fontSize={11} color={theme.muted}>
              Opacity
            </Text>
            {ONION_OPACITY_STEPS.map((step) => {
              const active = onionOpacity === step;
              return (
                <Pressable
                  key={step}
                  onPress={() => setOnionOpacity(step)}
                  layout={{ paddingHorizontal: 9, paddingVertical: 5, borderWidth: 1 }}
                  style={{
                    background: active ? theme.primary : theme.card,
                    borderColor: active ? theme.primary : theme.border,
                    cornerRadius: 999,
                  }}
                >
                  <Text
                    fontSize={11}
                    fontWeight={active ? "semibold" : "medium"}
                    color={active ? theme.primaryForeground : theme.foreground}
                  >
                    {`${Math.round(step * 100)}%`}
                  </Text>
                </Pressable>
              );
            })}
          </View>
        </View>
      ) : null}
    </View>
  );
}
