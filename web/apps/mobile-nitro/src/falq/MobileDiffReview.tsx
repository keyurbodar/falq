import {
  type AttributionSummary,
  createReviewAnnotationRequest,
  type DiffLineAttribution,
  type DiffReviewAnnotation,
  type DiffReviewReply,
  fetchReviewAnnotationsPayload,
  fetchReviewAttributionPayload,
  formatBatchedAnnotationsPrompt,
  parseDiffLineAttribution,
  parseDiffReviewAnnotation,
  parseReviewAttributionPayload,
  patchReviewAnnotationRequest,
  reduceReviewAnnotationsPayload,
  sendReviewAnnotationsBatchRequest,
  summarizeAttribution,
} from "@falq/client-runtime/plugins";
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

export {
  type AttributionSummary,
  type DiffLineAttribution,
  type DiffReviewAnnotation,
  type DiffReviewReply,
  formatBatchedAnnotationsPrompt,
  parseDiffLineAttribution,
  parseDiffReviewAnnotation,
  summarizeAttribution,
};

export const reviewAnnotationsAtom = Atom.make<readonly DiffReviewAnnotation[]>([]).pipe(
  Atom.keepAlive,
  Atom.withLabel("falq:review-annotations"),
);

export const reviewAttributionAtom = Atom.make<readonly DiffLineAttribution[]>([]).pipe(
  Atom.keepAlive,
  Atom.withLabel("falq:review-attribution"),
);

export function applyReviewAnnotationsEvent(payload: unknown): readonly DiffReviewAnnotation[] {
  const next = reduceReviewAnnotationsPayload(appAtomRegistry.get(reviewAnnotationsAtom), payload);
  appAtomRegistry.set(reviewAnnotationsAtom, next);
  return next;
}

export function applyReviewAttributionEvent(
  payload: unknown,
  fallbackFilePath?: string,
): readonly DiffLineAttribution[] {
  const next = parseReviewAttributionPayload(payload, fallbackFilePath);
  appAtomRegistry.set(reviewAttributionAtom, next);
  return next;
}

export async function fetchReviewAnnotations(
  connection: MobileServerConnection,
  query: { readonly threadId?: string; readonly filePath?: string } = {},
): Promise<readonly DiffReviewAnnotation[]> {
  const json = await fetchReviewAnnotationsPayload(connection, query, platformFetch);
  return json === null ? [] : applyReviewAnnotationsEvent(json);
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
  const created = await createReviewAnnotationRequest(connection, input, platformFetch);
  if (created) {
    const current = appAtomRegistry.get(reviewAnnotationsAtom);
    appAtomRegistry.set(reviewAnnotationsAtom, [
      ...current.filter((a) => a.id !== created.id),
      created,
    ]);
  }
  return created;
}

export async function toggleReviewAnnotationResolved(
  connection: MobileServerConnection,
  id: string,
  resolved: boolean,
): Promise<boolean> {
  const ok = await patchReviewAnnotationRequest(
    connection,
    id,
    { status: resolved ? "resolved" : "open" },
    platformFetch,
  );
  if (!ok) return false;
  appAtomRegistry.set(
    reviewAnnotationsAtom,
    appAtomRegistry.get(reviewAnnotationsAtom).map((item) => (item.id === id ? { ...item, resolved } : item)),
  );
  return true;
}

export async function replyToReviewAnnotation(
  connection: MobileServerConnection,
  id: string,
  body: string,
): Promise<boolean> {
  if (!body.trim()) return false;
  const ok = await patchReviewAnnotationRequest(
    connection,
    id,
    { reply: { author: "human", body: body.trim() } },
    platformFetch,
  );
  if (!ok) return false;
  const reply: DiffReviewReply = {
    id: `reply-${Date.now()}`,
    author: "human",
    body: body.trim(),
    createdAt: new Date().toISOString(),
  };
  appAtomRegistry.set(
    reviewAnnotationsAtom,
    appAtomRegistry
      .get(reviewAnnotationsAtom)
      .map((item) => (item.id === id ? { ...item, replies: [...item.replies, reply] } : item)),
  );
  return true;
}

export function sendReviewAnnotationsBatch(
  connection: MobileServerConnection,
  input: { readonly threadId: string; readonly annotations: readonly DiffReviewAnnotation[] },
) {
  return sendReviewAnnotationsBatchRequest(connection, input, platformFetch);
}

export async function fetchReviewAttribution(
  connection: MobileServerConnection,
  query: { readonly file?: string; readonly filePath?: string; readonly worktree?: string; readonly threadId?: string } = {},
): Promise<readonly DiffLineAttribution[]> {
  const res = await fetchReviewAttributionPayload(connection, query, platformFetch);
  return res === null ? [] : applyReviewAttributionEvent(res.json, res.file);
}

export interface MobileAttributionBadgeProps {
  readonly filePath?: string;
  readonly worktree?: string;
  readonly connection?: MobileServerConnection | null;
  readonly items?: readonly DiffLineAttribution[];
  readonly compact?: boolean;
}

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

  const summary = useMemo(() => summarizeAttribution(items ?? liveItems, filePath), [items, liveItems, filePath]);
  if (summary.totalLines === 0) return null;

  return (
    <View
      layout={{ flexDirection: "row", alignItems: "center", gap: 6, paddingHorizontal: 8, paddingVertical: 4, borderWidth: 1 }}
      style={{ background: theme.card, borderColor: theme.border, cornerRadius: 999 }}
    >
      <Text fontSize={11} fontWeight="semibold" color={theme.primaryText}>
        AI {summary.aiPercent}%
      </Text>
      {!compact ? (
        <Text fontSize={11} color={theme.muted}>
          ({summary.aiLines} AI · {summary.humanLines} Human)
        </Text>
      ) : null}
    </View>
  );
}

export interface MobileDiffAnnotationSheetProps {
  readonly threadId: string;
  readonly filePath: string;
  readonly initialStartLine?: number;
  readonly initialEndLine?: number;
  readonly connection?: MobileServerConnection | null;
  readonly onBatchSent?: (prompt: string, sentCount: number) => void;
  readonly onClose?: () => void;
}

export function MobileDiffAnnotationSheet({
  threadId,
  filePath,
  initialStartLine = 1,
  initialEndLine,
  connection,
  onBatchSent,
  onClose,
}: MobileDiffAnnotationSheetProps) {
  const theme = useTheme();
  const all = useAtomValue(reviewAnnotationsAtom);
  const activeConnection = connection ?? mobileExtensionHost.getLastConnection();
  const [startLine, setStartLine] = useState(String(initialStartLine));
  const [endLine, setEndLine] = useState(String(initialEndLine ?? initialStartLine));
  const [draft, setDraft] = useState("");
  const [replyDrafts, setReplyDrafts] = useState<Readonly<Record<string, string>>>({});
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!activeConnection) return;
    void fetchReviewAnnotations(activeConnection, { threadId, filePath });
  }, [activeConnection, threadId, filePath]);

  const fileAnnotations = useMemo(
    () => all.filter((a) => (!filePath || a.filePath === filePath) && (!threadId || !a.threadId || a.threadId === threadId)),
    [all, filePath, threadId],
  );
  const openCount = fileAnnotations.filter((a) => !a.resolved).length;

  const handleAdd = useCallback(async () => {
    if (!activeConnection || !draft.trim()) return;
    setBusy(true);
    try {
      const s = Math.max(1, Number.parseInt(startLine, 10) || 1);
      const e = Math.max(s, Number.parseInt(endLine, 10) || s);
      await createReviewAnnotation(activeConnection, { threadId, filePath, startLine: s, endLine: e, body: draft });
      setDraft("");
    } finally {
      setBusy(false);
    }
  }, [activeConnection, draft, endLine, filePath, startLine, threadId]);

  const handleBatch = useCallback(async () => {
    if (!activeConnection || openCount === 0) return;
    setBusy(true);
    try {
      const res = await sendReviewAnnotationsBatch(activeConnection, { threadId, annotations: fileAnnotations });
      if (res.ok) onBatchSent?.(res.prompt, res.sentCount);
    } finally {
      setBusy(false);
    }
  }, [activeConnection, fileAnnotations, onBatchSent, openCount, threadId]);

  return (
    <ScrollView layout={{ flex: 1 }}>
      <View layout={{ flexDirection: "column", gap: 10, padding: 14 }}>
        <View layout={{ flexDirection: "row", justifyContent: "space-between", alignItems: "center" }}>
          <Text fontSize={14} fontWeight="semibold" color={theme.foreground}>
            Review Comments ({openCount} open)
          </Text>
          {onClose ? (
            <Pressable onPress={onClose} layout={{ paddingHorizontal: 8, paddingVertical: 4 }}>
              <Text fontSize={12} color={theme.primaryText}>Done</Text>
            </Pressable>
          ) : null}
        </View>
        <View layout={{ flexDirection: "row", gap: 6 }}>
          <TextInput value={startLine} onChangeText={setStartLine} placeholder="Start L" layout={{ width: 70, padding: 6, borderWidth: 1 }} style={{ borderColor: theme.border, cornerRadius: 8 }} />
          <TextInput value={endLine} onChangeText={setEndLine} placeholder="End L" layout={{ width: 70, padding: 6, borderWidth: 1 }} style={{ borderColor: theme.border, cornerRadius: 8 }} />
          <TextInput value={draft} onChangeText={setDraft} placeholder="Add review comment..." layout={{ flex: 1, padding: 6, borderWidth: 1 }} style={{ borderColor: theme.border, cornerRadius: 8 }} />
          <Pressable disabled={busy} onPress={() => void handleAdd()} layout={{ paddingHorizontal: 10, justifyContent: "center" }} style={{ background: theme.primary, cornerRadius: 8 }}>
            <Text fontSize={12} fontWeight="semibold" color={theme.primaryForeground}>Add</Text>
          </Pressable>
        </View>
        {openCount > 0 ? (
          <Pressable disabled={busy} onPress={() => void handleBatch()} layout={{ padding: 10, alignItems: "center" }} style={{ background: theme.primary, cornerRadius: 10 }}>
            <Text fontSize={12} fontWeight="semibold" color={theme.primaryForeground}>
              Send {openCount} Comment{openCount === 1 ? "" : "s"} to Thread
            </Text>
          </Pressable>
        ) : null}
        {fileAnnotations.map((a) => (
          <View key={a.id} layout={{ padding: 10, gap: 6, borderWidth: 1 }} style={{ background: theme.card, borderColor: theme.border, cornerRadius: 10 }}>
            <View layout={{ flexDirection: "row", justifyContent: "space-between", alignItems: "center" }}>
              <Text fontSize={11} fontWeight="semibold" color={theme.muted}>
                L{a.startLine}{a.endLine > a.startLine ? `-L${a.endLine}` : ""} · {a.author}
              </Text>
              <Pressable onPress={() => activeConnection && void toggleReviewAnnotationResolved(activeConnection, a.id, !a.resolved)}>
                <Text fontSize={11} color={theme.primaryText}>{a.resolved ? "Reopen" : "Resolve"}</Text>
              </Pressable>
            </View>
            <Text fontSize={13} color={theme.foreground}>{a.body}</Text>
            {a.replies.map((r) => (
              <Text key={r.id} fontSize={12} color={theme.muted}>↳ {r.author}: {r.body}</Text>
            ))}
            <View layout={{ flexDirection: "row", gap: 6 }}>
              <TextInput
                value={replyDrafts[a.id] ?? ""}
                onChangeText={(text) => setReplyDrafts((prev) => ({ ...prev, [a.id]: text }))}
                placeholder="Reply..."
                layout={{ flex: 1, padding: 6, borderWidth: 1 }}
                style={{ borderColor: theme.border, cornerRadius: 8 }}
              />
              <Pressable
                onPress={() => {
                  const text = replyDrafts[a.id] ?? "";
                  if (!activeConnection || !text.trim()) return;
                  void replyToReviewAnnotation(activeConnection, a.id, text).then((ok) => {
                    if (ok) setReplyDrafts((prev) => ({ ...prev, [a.id]: "" }));
                  });
                }}
                layout={{ paddingHorizontal: 10, justifyContent: "center" }}
                style={{ background: theme.subtle, cornerRadius: 8 }}
              >
                <Text fontSize={12} color={theme.foreground}>Reply</Text>
              </Pressable>
            </View>
          </View>
        ))}
      </View>
    </ScrollView>
  );
}

export type ImageDiffMode = "side-by-side" | "swipe-toggle" | "onion-skin";

export interface MobileImageDiffViewProps {
  readonly beforeUrl: string;
  readonly afterUrl: string;
  readonly label?: string;
  readonly initialMode?: ImageDiffMode;
}

export function MobileImageDiffView({
  beforeUrl,
  afterUrl,
  label,
  initialMode = "side-by-side",
}: MobileImageDiffViewProps) {
  const theme = useTheme();
  const [mode, setMode] = useState<ImageDiffMode>(initialMode);
  const [showAfter, setShowAfter] = useState(true);
  const [opacity, setOpacity] = useState(0.5);
  const beforeLoader = useMemo(() => imageLoaderFor(beforeUrl), [beforeUrl]);
  const afterLoader = useMemo(() => imageLoaderFor(afterUrl), [afterUrl]);

  return (
    <View layout={{ flexDirection: "column", gap: 8, padding: 10, borderWidth: 1 }} style={{ background: theme.groupedCard, borderColor: theme.border, cornerRadius: 12 }}>
      {label ? <Text fontSize={12} fontWeight="semibold" color={theme.foreground}>{label}</Text> : null}
      <View layout={{ flexDirection: "row", gap: 6 }}>
        {(["side-by-side", "swipe-toggle", "onion-skin"] as const).map((m) => (
          <Pressable
            key={m}
            onPress={() => setMode(m)}
            layout={{ paddingHorizontal: 8, paddingVertical: 5 }}
            style={{ background: mode === m ? theme.primary : theme.card, cornerRadius: 8 }}
          >
            <Text fontSize={11} color={mode === m ? theme.primaryForeground : theme.foreground}>{m}</Text>
          </Pressable>
        ))}
      </View>
      {mode === "side-by-side" ? (
        <View layout={{ flexDirection: "row", gap: 6 }}>
          <View layout={{ flex: 1, height: 180 }}><Image image={beforeLoader} resizeMode="contain" layout={{ flex: 1 }} /></View>
          <View layout={{ flex: 1, height: 180 }}><Image image={afterLoader} resizeMode="contain" layout={{ flex: 1 }} /></View>
        </View>
      ) : mode === "swipe-toggle" ? (
        <Pressable onPress={() => setShowAfter((s) => !s)} layout={{ height: 200 }}>
          <Image image={showAfter ? afterLoader : beforeLoader} resizeMode="contain" layout={{ flex: 1 }} />
        </Pressable>
      ) : (
        <View layout={{ flexDirection: "column", gap: 6 }}>
          <View layout={{ height: 200 }}>
            <Image image={beforeLoader} resizeMode="contain" layout={{ position: "absolute", top: 0, left: 0, right: 0, bottom: 0 }} />
            <Image image={afterLoader} resizeMode="contain" layout={{ position: "absolute", top: 0, left: 0, right: 0, bottom: 0 }} style={{ opacity }} />
          </View>
          <View layout={{ flexDirection: "row", gap: 6 }}>
            {[0, 0.25, 0.5, 0.75, 1].map((v) => (
              <Pressable key={v} onPress={() => setOpacity(v)} layout={{ paddingHorizontal: 8, paddingVertical: 4 }} style={{ background: opacity === v ? theme.primary : theme.card, cornerRadius: 6 }}>
                <Text fontSize={11} color={opacity === v ? theme.primaryForeground : theme.foreground}>{Math.round(v * 100)}%</Text>
              </Pressable>
            ))}
          </View>
        </View>
      )}
    </View>
  );
}
