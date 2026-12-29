import type { DeclarativePanelDocument } from "@falq/client-runtime/plugins";
import { Slots } from "@falq/sdk";
import { createElement, useCallback, useMemo, useState, useSyncExternalStore } from "react";

import { DeclarativePanelRenderer } from "~/components/plugins/DeclarativePanelRenderer";
import { readPrimaryBearerToken } from "~/environments/primary/accessKey";
import { resolvePrimaryEnvironmentHttpUrl } from "~/environments/primary/target";
import { getRenderedAppearance, subscribeRenderedAppearance } from "~/hooks/useTheme";
import { cn } from "~/lib/utils";

import { onExtensionEvent } from "./extensionEvents";
import { PluginSurface, useSlotEntries } from "./outlets";
import type { SlotEntry } from "./registry";

// Extensions' tabs in the right panel, after the panel's own.

type PanelTab = SlotEntry<"rightPanel.tabs">;

interface DeclarativePanelRecord {
  readonly key: string;
  readonly extId: string;
  readonly surface: string;
  readonly threadId: string;
  readonly title: string;
  readonly document: DeclarativePanelDocument;
  readonly revision: number;
}

const declarativePanels = new Map<string, DeclarativePanelRecord>();
const declarativePanelListeners = new Set<() => void>();
let declarativePanelsSnapshot: readonly DeclarativePanelRecord[] = [];
let declarativeRevision = 0;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isDeclarativePanelDocument(value: unknown): value is DeclarativePanelDocument {
  if (!isRecord(value)) return false;
  return isRecord(value.root) || Array.isArray(value.nodes);
}

function notifyDeclarativePanels(): void {
  declarativePanelsSnapshot = Array.from(declarativePanels.values());
  for (const listener of declarativePanelListeners) listener();
}

function upsertDeclarativePanelFromEvent(data: unknown): void {
  if (!isRecord(data)) return;
  const extId =
    (typeof data.ext_id === "string" && data.ext_id.trim()) ||
    (typeof data.extId === "string" && data.extId.trim()) ||
    "";
  if (!extId) return;
  const surface =
    typeof data.surface === "string" && data.surface.trim() ? data.surface.trim() : "panel";
  const threadId =
    (typeof data.thread_id === "string" && data.thread_id.trim()) ||
    (typeof data.threadId === "string" && data.threadId.trim()) ||
    "";
  const rawDoc = data.document ?? data.tree;
  if (!isDeclarativePanelDocument(rawDoc)) return;
  const title =
    (typeof rawDoc.title === "string" && rawDoc.title.trim()) ||
    (typeof data.title === "string" && data.title.trim()) ||
    extId;
  const key = `${extId}:${surface}`;
  declarativePanels.set(key, {
    key,
    extId,
    surface,
    threadId,
    title,
    document: rawDoc,
    revision: ++declarativeRevision,
  });
  notifyDeclarativePanels();
}

onExtensionEvent((event) => {
  if (event.name === "ext_ui_updated") {
    upsertDeclarativePanelFromEvent(event.data);
  }
});

function subscribeDeclarativePanels(listener: () => void): () => void {
  declarativePanelListeners.add(listener);
  return () => {
    declarativePanelListeners.delete(listener);
  };
}

function getDeclarativePanelsSnapshot(): readonly DeclarativePanelRecord[] {
  return declarativePanelsSnapshot;
}

export function getDeclarativePanelDocument(
  extId: string,
  surface?: string,
): DeclarativePanelRecord | null {
  if (surface) {
    return declarativePanels.get(`${extId}:${surface}`) ?? null;
  }
  for (const record of declarativePanels.values()) {
    if (record.extId === extId) return record;
  }
  return null;
}

export function DeclarativeExtensionPanel({
  record,
  threadId,
}: {
  readonly record: DeclarativePanelRecord;
  readonly threadId: string | null;
}) {
  const appearance = useSyncExternalStore(subscribeRenderedAppearance, getRenderedAppearance);
  const mode = appearance === "light" ? "light" : "dark";
  const handleAction = useCallback(
    async (
      action: string,
      payload?: Record<string, unknown>,
      formValues?: Record<string, unknown>,
    ) => {
      const token = await readPrimaryBearerToken();
      const url = resolvePrimaryEnvironmentHttpUrl(
        `/api/v1/extensions/${encodeURIComponent(record.extId)}/ui/action`,
      );
      const res = await fetch(url, {
        method: "POST",
        headers: {
          Accept: "application/json",
          "Content-Type": "application/json",
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
        },
        credentials: "same-origin",
        body: JSON.stringify({
          ext_id: record.extId,
          surface: record.surface,
          ...(threadId ? { thread_id: threadId } : {}),
          action_id: action,
          payload: payload ?? {},
          form_values: formValues ?? {},
        }),
      });
      if (!res.ok) return;
      const body: unknown = await res.json().catch(() => null);
      if (isRecord(body)) {
        upsertDeclarativePanelFromEvent({
          ext_id: record.extId,
          surface: record.surface,
          thread_id: threadId ?? record.threadId,
          document: body.document ?? body.tree,
        });
      }
    },
    [record.extId, record.surface, record.threadId, threadId],
  );
  return (
    <div
      className="flex min-h-0 flex-1 flex-col overflow-auto p-2"
      data-declarative-panel={record.key}
    >
      <DeclarativePanelRenderer
        document={record.document}
        mode={mode}
        onAction={handleAction}
      />
    </div>
  );
}

export interface ExtensionPanelTabState {
  readonly entries: readonly PanelTab[];
  /** The extension's tab in front, or null while one of the panel's own is. */
  readonly active: PanelTab | null;
  readonly select: (id: string | null) => void;
}

/** Choosing, opening or closing one of the panel's own tabs, or another thread, puts those in front. */
export function useExtensionPanelTabs(
  scope: string | null | undefined,
  activeSurfaceId: string | null,
): ExtensionPanelTabState {
  const slotEntries = useSlotEntries(Slots.RightPanelTabs);
  const declarativeRecords = useSyncExternalStore(
    subscribeDeclarativePanels,
    getDeclarativePanelsSnapshot,
  );
  const entries = useMemo<readonly PanelTab[]>(() => {
    if (declarativeRecords.length === 0) return slotEntries;
    const declarativeEntries: PanelTab[] = declarativeRecords.map((record, index) => ({
      id: `declarative:${record.key}`,
      extId: record.extId,
      versionHash: `declarative-r${record.revision}`,
      order: 1000 + index,
      contribution: {
        title: record.title,
        component: ({ threadId }: { readonly threadId: string | null }) => (
          <DeclarativeExtensionPanel record={record} threadId={threadId} />
        ),
      },
    }));
    return [...slotEntries, ...declarativeEntries];
  }, [slotEntries, declarativeRecords]);

  const [selected, setSelected] = useState<{
    readonly id: string;
    readonly scope: string | null | undefined;
    readonly activeSurfaceId: string | null;
  } | null>(null);
  const current =
    selected !== null && selected.scope === scope && selected.activeSurfaceId === activeSurfaceId;
  if (selected !== null && !current) setSelected(null);
  return {
    entries,
    active: current ? (entries.find(({ id }) => id === selected.id) ?? null) : null,
    select: (id) => setSelected(id === null ? null : { id, scope, activeSurfaceId }),
  };
}

export function ExtensionPanelTabs({ tabs }: { readonly tabs: ExtensionPanelTabState }) {
  return tabs.entries.map((tab) => {
    const active = tab.id === tabs.active?.id;
    return (
      <button
        key={tab.id}
        type="button"
        aria-pressed={active}
        data-extension-panel-tab={tab.extId}
        className={cn(
          "flex h-7 max-w-40 shrink-0 items-center gap-1.5 rounded-md px-2 text-xs outline-hidden focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset [-webkit-app-region:no-drag]",
          active
            ? "bg-accent text-foreground"
            : "text-muted-foreground hover:bg-accent/60 hover:text-foreground",
        )}
        onClick={() => tabs.select(tab.id)}
      >
        {tab.contribution.icon}
        <span className="truncate" dir="auto">
          {tab.contribution.title}
        </span>
      </button>
    );
  });
}

export function ExtensionPanelTabContent({
  tab,
  threadId,
}: {
  readonly tab: PanelTab;
  readonly threadId: string | null;
}) {
  return (
    <div key={tab.id} className="flex min-h-0 flex-1 flex-col overflow-auto">
      <PluginSurface extId={tab.extId} versionHash={tab.versionHash} surface="slot:rightPanel.tabs">
        {createElement(tab.contribution.component, { threadId })}
      </PluginSurface>
    </div>
  );
}
