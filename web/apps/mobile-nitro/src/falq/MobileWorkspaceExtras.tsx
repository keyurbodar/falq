import { useAtomValue } from "@effect/atom-react";
import * as Atom from "effect/reactivity/Atom";
import { useEffect, useMemo } from "react";
import { ScrollView, Text, View } from "nitro-ui-renderer";

import { platformFetch } from "../platform/globals.ts";
import { openUrl } from "../platform/native.ts";
import { appAtomRegistry } from "../state/registry.ts";
import { Pressable } from "../ui/Pressable.tsx";
import { useTheme } from "../ui/theme.ts";
import type { CommandPaletteItem } from "../features/keyboard/commandPaletteItems.ts";
import { type MobileServerConnection, mobileExtensionHost } from "./mobileExtensions.ts";

// ---- Worktree Checkpoints & Live Port Badges ----

export type WorktreeStatusKind = "todo" | "in-progress" | "in-review" | "completed";

export interface WorktreeCheckpointRecord {
  readonly id: string;
  readonly workspacePath: string;
  readonly branch?: string;
  readonly status: WorktreeStatusKind;
  readonly summary: string;
  readonly updatedAt?: string;
}

export interface WorktreePortRecord {
  readonly port: number;
  readonly label?: string;
  readonly url: string;
  readonly workspacePath?: string;
  readonly protocol?: string;
}

export const worktreeCheckpointsAtom = Atom.make<readonly WorktreeCheckpointRecord[]>([]).pipe(
  Atom.keepAlive,
  Atom.withLabel("falq:worktree-checkpoints"),
);

export const worktreePortsAtom = Atom.make<readonly WorktreePortRecord[]>([]).pipe(
  Atom.keepAlive,
  Atom.withLabel("falq:worktree-ports"),
);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asString(value: unknown, fallback = ""): string {
  return typeof value === "string" ? value : fallback;
}

function normalizeBase(url: string): string {
  return url.trim().replace(/\/+$/, "");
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

function normalizeWorktreeStatus(raw: unknown): WorktreeStatusKind {
  const value = asString(raw).trim().toLowerCase().replace(/_/g, "-");
  if (value === "in-progress" || value === "in-review" || value === "completed") {
    return value;
  }
  return "todo";
}

export function parseWorktreeCheckpoint(raw: unknown): WorktreeCheckpointRecord | null {
  if (!isRecord(raw)) return null;
  const id = asString(raw.id ?? raw.checkpoint_id).trim();
  const workspacePath = asString(raw.workspacePath ?? raw.workspace_path ?? raw.cwd).trim();
  if (!id && !workspacePath) return null;
  const branch = asString(raw.branch).trim() || undefined;
  const updatedAt = asString(raw.updatedAt ?? raw.updated_at).trim() || undefined;
  return {
    id: id || workspacePath,
    workspacePath,
    ...(branch ? { branch } : {}),
    status: normalizeWorktreeStatus(raw.status ?? raw.state),
    summary: asString(raw.summary ?? raw.title ?? raw.message, "Checkpoint"),
    ...(updatedAt ? { updatedAt } : {}),
  };
}

export function parseWorktreePort(raw: unknown, httpBaseUrl: string): WorktreePortRecord | null {
  if (!isRecord(raw)) return null;
  const port = typeof raw.port === "number" ? raw.port : Number.parseInt(String(raw.port ?? ""), 10);
  if (!Number.isFinite(port) || port <= 0) return null;
  const base = normalizeBase(httpBaseUrl);
  const rawUrl = asString(raw.url ?? raw.preview_url ?? raw.previewUrl).trim();
  const url = rawUrl
    ? /^https?:\/\//i.test(rawUrl)
      ? rawUrl
      : `${base}/${rawUrl.replace(/^\/+/, "")}`
    : `${base}/proxy/${port}/`;
  const label = asString(raw.label ?? raw.name ?? raw.process).trim() || undefined;
  const workspacePath = asString(raw.workspacePath ?? raw.workspace_path ?? raw.cwd).trim() || undefined;
  const protocol = asString(raw.protocol).trim() || undefined;
  return {
    port: Math.trunc(port),
    url,
    ...(label ? { label } : {}),
    ...(workspacePath ? { workspacePath } : {}),
    ...(protocol ? { protocol } : {}),
  };
}

/** Applies a live `/ws` `worktree_checkpoint_updated` event payload to `worktreeCheckpointsAtom`. */
export function applyWorktreeCheckpointEvent(payload: unknown): readonly WorktreeCheckpointRecord[] {
  const list = Array.isArray(payload)
    ? payload
    : isRecord(payload) && Array.isArray(payload.checkpoints)
      ? payload.checkpoints
      : isRecord(payload) && Array.isArray(payload.items)
        ? payload.items
        : null;
  if (list !== null) {
    const parsed = list
      .map(parseWorktreeCheckpoint)
      .filter((item): item is WorktreeCheckpointRecord => item !== null);
    appAtomRegistry.set(worktreeCheckpointsAtom, parsed);
    return parsed;
  }
  const single = parseWorktreeCheckpoint(isRecord(payload) ? (payload.checkpoint ?? payload) : payload);
  if (single !== null) {
    const current = appAtomRegistry.get(worktreeCheckpointsAtom);
    const next = [...current.filter((item) => item.id !== single.id), single];
    appAtomRegistry.set(worktreeCheckpointsAtom, next);
    return next;
  }
  return appAtomRegistry.get(worktreeCheckpointsAtom);
}

export async function fetchWorktreeCheckpoints(
  connection: MobileServerConnection,
  workspacePath?: string,
): Promise<readonly WorktreeCheckpointRecord[]> {
  const base = normalizeBase(connection.httpBaseUrl);
  if (!base) return [];
  const qs = workspacePath ? `?workspace=${encodeURIComponent(workspacePath)}` : "";
  const fetcher = connection.fetchFn ?? platformFetch;
  const res = await fetcher(`${base}/api/v1/worktrees/checkpoints${qs}`, {
    method: "GET",
    headers: authHeaders(connection.bearerToken),
  });
  if (!res.ok) return [];
  return applyWorktreeCheckpointEvent(await res.json());
}

export async function fetchWorktreePorts(
  connection: MobileServerConnection,
  workspacePath?: string,
): Promise<readonly WorktreePortRecord[]> {
  const base = normalizeBase(connection.httpBaseUrl);
  if (!base) return [];
  const qs = workspacePath ? `?workspace=${encodeURIComponent(workspacePath)}` : "";
  const fetcher = connection.fetchFn ?? platformFetch;
  const res = await fetcher(`${base}/api/v1/worktrees/ports${qs}`, {
    method: "GET",
    headers: authHeaders(connection.bearerToken),
  });
  if (!res.ok) return [];
  const json: unknown = await res.json();
  const rawList = Array.isArray(json)
    ? json
    : isRecord(json) && Array.isArray(json.ports)
      ? json.ports
      : [];
  const parsed = rawList
    .map((item) => parseWorktreePort(item, base))
    .filter((item): item is WorktreePortRecord => item !== null);
  appAtomRegistry.set(worktreePortsAtom, parsed);
  return parsed;
}

export interface MobileWorktreeStatusStripProps {
  readonly workspacePath?: string;
  readonly connection?: MobileServerConnection | null;
  readonly onOpenPortUrl?: (url: string) => void;
}

/**
 * Compact worktree checkpoint & live dev-server port strip for active workspaces.
 * Renders status pill (`todo | in-progress | in-review | completed`), checkpoint summary,
 * and 1-tap clickable dev-server port badges opening preview URLs over the server tunnel.
 */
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

  const activeCheckpoint = useMemo(() => {
    if (!workspacePath) return checkpoints[0] ?? null;
    return (
      checkpoints.find((c) => c.workspacePath === workspacePath) ??
      checkpoints[0] ??
      null
    );
  }, [checkpoints, workspacePath]);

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
      layout={{
        flexDirection: "column",
        gap: 6,
        paddingHorizontal: 12,
        paddingVertical: 8,
        borderWidth: 1,
      }}
      style={{
        background: theme.groupedCard,
        borderColor: theme.borderSubtle,
        cornerRadius: 14,
      }}
    >
      {activeCheckpoint ? (
        <View layout={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
          <View
            layout={{ paddingHorizontal: 8, paddingVertical: 3, borderWidth: 1 }}
            style={{
              background: theme.card,
              borderColor: statusColor,
              cornerRadius: 999,
            }}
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
                onPress={() => {
                  if (onOpenPortUrl) onOpenPortUrl(p.url);
                  else openUrl(p.url);
                }}
                layout={{
                  flexDirection: "row",
                  alignItems: "center",
                  gap: 4,
                  paddingHorizontal: 9,
                  paddingVertical: 4,
                  borderWidth: 1,
                }}
                style={{
                  background: theme.subtle,
                  borderColor: theme.border,
                  cornerRadius: 999,
                }}
              >
                <View
                  layout={{ width: 6, height: 6 }}
                  style={{ background: theme.online, cornerRadius: 999 }}
                />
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

// ---- Cross-Host Session Search ----

export interface CrossHostSessionHit {
  readonly id: string;
  readonly threadId: string;
  readonly title: string;
  readonly snippet: string;
  readonly hostId: string;
  readonly hostLabel: string;
  readonly updatedAt?: string;
}

export function parseCrossHostSessionHits(raw: unknown): readonly CrossHostSessionHit[] {
  const list = Array.isArray(raw)
    ? raw
    : isRecord(raw) && Array.isArray(raw.sessions)
      ? raw.sessions
      : isRecord(raw) && Array.isArray(raw.results)
        ? raw.results
        : isRecord(raw) && Array.isArray(raw.hits)
          ? raw.hits
          : [];
  const hits: CrossHostSessionHit[] = [];
  for (const item of list) {
    if (!isRecord(item)) continue;
    const threadId = asString(item.threadId ?? item.thread_id ?? item.session_id ?? item.id).trim();
    if (!threadId) continue;
    const hostId = asString(item.hostId ?? item.host_id ?? item.environment_id, "local").trim();
    const hostLabel = asString(item.hostLabel ?? item.host_label ?? item.host, hostId).trim();
    const updatedAt = asString(item.updatedAt ?? item.updated_at).trim() || undefined;
    hits.push({
      id: `${hostId}:${threadId}`,
      threadId,
      title: asString(item.title ?? item.name, threadId),
      snippet: asString(item.snippet ?? item.preview ?? item.match),
      hostId,
      hostLabel,
      ...(updatedAt ? { updatedAt } : {}),
    });
  }
  return hits;
}

/** Queries `GET /api/v1/search/sessions` across all connected hosts and past threads. */
export async function searchCrossHostSessions(
  connection: MobileServerConnection,
  query: string,
  limit = 15,
): Promise<readonly CrossHostSessionHit[]> {
  const trimmed = query.trim();
  const base = normalizeBase(connection.httpBaseUrl);
  if (!trimmed || !base) return [];
  const fetcher = connection.fetchFn ?? platformFetch;
  const params = new URLSearchParams({ q: trimmed, limit: String(limit) });
  const res = await fetcher(`${base}/api/v1/search/sessions?${params.toString()}`, {
    method: "GET",
    headers: authHeaders(connection.bearerToken),
  });
  if (!res.ok) return [];
  return parseCrossHostSessionHits(await res.json());
}

/**
 * Converts cross-host session search results into `CommandPaletteItem` entries for
 * `CommandPalette.tsx`.
 */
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
