import {
  type CrossHostSessionHit,
  fetchWorktreeCheckpointsPayload,
  fetchWorktreePortsList,
  parseCrossHostSessionHits,
  parseWorktreeCheckpoint,
  parseWorktreePort,
  reduceWorktreeCheckpointsPayload,
  searchCrossHostSessions as searchSessionsKernel,
  type WorktreeCheckpointRecord,
  type WorktreePortRecord,
  type WorktreeStatusKind,
} from "@falq/client-runtime/plugins";
import { useAtomValue } from "@effect/atom-react";
import * as Atom from "effect/reactivity/Atom";
import { useEffect, useMemo } from "react";
import { ScrollView, Text, View } from "nitro-ui-renderer";

import type { CommandPaletteItem } from "../features/keyboard/commandPaletteItems.ts";
import { platformFetch } from "../platform/globals.ts";
import { openUrl } from "../platform/native.ts";
import { appAtomRegistry } from "../state/registry.ts";
import { Pressable } from "../ui/Pressable.tsx";
import { useTheme } from "../ui/theme.ts";
import { type MobileServerConnection, mobileExtensionHost } from "./mobileExtensions.ts";

export {
  type CrossHostSessionHit,
  parseCrossHostSessionHits,
  parseWorktreeCheckpoint,
  parseWorktreePort,
  type WorktreeCheckpointRecord,
  type WorktreePortRecord,
  type WorktreeStatusKind,
};

export const worktreeCheckpointsAtom = Atom.make<readonly WorktreeCheckpointRecord[]>([]).pipe(
  Atom.keepAlive,
  Atom.withLabel("falq:worktree-checkpoints"),
);

export const worktreePortsAtom = Atom.make<readonly WorktreePortRecord[]>([]).pipe(
  Atom.keepAlive,
  Atom.withLabel("falq:worktree-ports"),
);

export function applyWorktreeCheckpointEvent(payload: unknown): readonly WorktreeCheckpointRecord[] {
  const next = reduceWorktreeCheckpointsPayload(appAtomRegistry.get(worktreeCheckpointsAtom), payload);
  appAtomRegistry.set(worktreeCheckpointsAtom, next);
  return next;
}

export async function fetchWorktreeCheckpoints(
  connection: MobileServerConnection,
  workspacePath?: string,
): Promise<readonly WorktreeCheckpointRecord[]> {
  const json = await fetchWorktreeCheckpointsPayload(connection, workspacePath, platformFetch);
  return json === null ? [] : applyWorktreeCheckpointEvent(json);
}

export async function fetchWorktreePorts(
  connection: MobileServerConnection,
  workspacePath?: string,
): Promise<readonly WorktreePortRecord[]> {
  const parsed = await fetchWorktreePortsList(connection, workspacePath, platformFetch);
  appAtomRegistry.set(worktreePortsAtom, parsed);
  return parsed;
}

export interface MobileWorktreeStatusStripProps {
  readonly workspacePath?: string;
  readonly connection?: MobileServerConnection | null;
  readonly onOpenPortUrl?: (url: string) => void;
}

export function MobileWorktreeStatusStrip({
  workspacePath,
  connection,
  onOpenPortUrl,
}: MobileWorktreeStatusStripProps) {
  const theme = useTheme();
  const checkpoints = useAtomValue(worktreeCheckpointsAtom);
  const ports = useAtomValue(worktreePortsAtom);
  const activeConnection = connection ?? mobileExtensionHost.getLastConnection();

  useEffect(() => {
    if (!activeConnection) return;
    void fetchWorktreeCheckpoints(activeConnection, workspacePath);
    void fetchWorktreePorts(activeConnection, workspacePath);
  }, [activeConnection, workspacePath]);

  const activeCheckpoint = useMemo(
    () =>
      workspacePath
        ? (checkpoints.find((c) => c.workspacePath === workspacePath) ?? checkpoints[0] ?? null)
        : (checkpoints[0] ?? null),
    [checkpoints, workspacePath],
  );
  const activePorts = useMemo(() => {
    if (!workspacePath) return ports;
    const matching = ports.filter((p) => !p.workspacePath || p.workspacePath === workspacePath);
    return matching.length > 0 ? matching : ports;
  }, [ports, workspacePath]);

  if (!activeCheckpoint && activePorts.length === 0) return null;
  const statusColor =
    activeCheckpoint?.status === "completed"
      ? theme.online
      : activeCheckpoint?.status === "in-review"
        ? theme.warningForeground
        : activeCheckpoint?.status === "in-progress"
          ? theme.primaryText
          : theme.muted;

  return (
    <View
      layout={{ flexDirection: "column", gap: 6, paddingHorizontal: 12, paddingVertical: 8, borderWidth: 1 }}
      style={{ background: theme.groupedCard, borderColor: theme.borderSubtle, cornerRadius: 14 }}
    >
      {activeCheckpoint ? (
        <View layout={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
          <View
            layout={{ paddingHorizontal: 8, paddingVertical: 3, borderWidth: 1 }}
            style={{ background: theme.card, borderColor: statusColor, cornerRadius: 999 }}
          >
            <Text fontSize={10} fontWeight="bold" color={statusColor}>
              {activeCheckpoint.status.toUpperCase()}
            </Text>
          </View>
          <Text fontSize={12} color={theme.foreground} numberOfLines={1} layout={{ flex: 1 }}>
            {activeCheckpoint.summary}
          </Text>
        </View>
      ) : null}
      {activePorts.length > 0 ? (
        <ScrollView layout={{ flexDirection: "row" }}>
          <View layout={{ flexDirection: "row", gap: 6 }}>
            {activePorts.map((p) => (
              <Pressable
                key={`${p.port}:${p.url}`}
                onPress={() => (onOpenPortUrl ? onOpenPortUrl(p.url) : openUrl(p.url))}
                layout={{ flexDirection: "row", alignItems: "center", gap: 4, paddingHorizontal: 9, paddingVertical: 4, borderWidth: 1 }}
                style={{ background: theme.subtle, borderColor: theme.border, cornerRadius: 999 }}
              >
                <View layout={{ width: 6, height: 6 }} style={{ background: theme.online, cornerRadius: 999 }} />
                <Text fontSize={11} fontWeight="semibold" color={theme.primaryText}>
                  {p.label ? `${p.label} :${p.port}` : `:${p.port}`}
                </Text>
              </Pressable>
            ))}
          </View>
        </ScrollView>
      ) : null}
    </View>
  );
}

export function searchCrossHostSessions(
  connection: MobileServerConnection,
  query: string,
  limit = 15,
): Promise<readonly CrossHostSessionHit[]> {
  return searchSessionsKernel(connection, query, limit, platformFetch);
}

export function buildCrossHostSessionPaletteItems(
  hits: readonly CrossHostSessionHit[],
  onOpenHit: (hit: CrossHostSessionHit) => void,
): CommandPaletteItem[] {
  return hits.map((hit) => ({
    key: `session:${hit.id}`,
    kind: "action",
    title: hit.title,
    detail: hit.snippet ? `${hit.hostLabel} · ${hit.snippet}` : hit.hostLabel,
    searchTerms: ["session", "search", hit.hostLabel, hit.hostId, hit.threadId, hit.snippet],
    run: () => onOpenHit(hit),
  }));
}

export const MobileSessionSearchHelper = {
  search: searchCrossHostSessions,
  parseHits: parseCrossHostSessionHits,
  toPaletteItems: buildCrossHostSessionPaletteItems,
} as const;
