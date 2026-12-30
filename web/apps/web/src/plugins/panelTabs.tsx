import {
  type DeclarativePanelRecord,
  getDeclarativePanelDocument,
  getDeclarativePanelsSnapshot,
  type SlotEntry,
  subscribeDeclarativePanels,
  upsertDeclarativePanelFromEvent,
  useSlotEntries,
} from "@falq/client-runtime/plugins";
import { Slots } from "@falq/sdk";
import { createElement, useCallback, useMemo, useState, useSyncExternalStore } from "react";

import { DeclarativePanelRenderer } from "~/components/plugins/DeclarativePanelRenderer";
import { readPrimaryBearerToken } from "~/environments/primary/accessKey";
import { resolvePrimaryEnvironmentHttpUrl } from "~/environments/primary/target";
import { getRenderedAppearance, subscribeRenderedAppearance } from "~/hooks/useTheme";
import { cn } from "~/lib/utils";

import { PluginSurface } from "./outlets";

export { getDeclarativePanelDocument };

type PanelTab = SlotEntry<"rightPanel.tabs">;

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
      if (typeof body === "object" && body !== null && !Array.isArray(body)) {
        const rec = body as Record<string, unknown>;
        upsertDeclarativePanelFromEvent({
          ext_id: record.extId,
          surface: record.surface,
          thread_id: threadId ?? record.threadId,
          document: rec.document ?? rec.tree,
        });
      }
    },
    [record.extId, record.surface, record.threadId, threadId],
  );
  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-auto p-2" data-declarative-panel={record.key}>
      <DeclarativePanelRenderer document={record.document} mode={mode} onAction={handleAction} />
    </div>
  );
}

export interface ExtensionPanelTabState {
  readonly entries: readonly PanelTab[];
  readonly active: PanelTab | null;
  readonly select: (id: string | null) => void;
}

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
        <span className="truncate" dir="auto">{tab.contribution.title}</span>
      </button>
    );
  });
}

export function ExtensionPanelTabContent({ tab, threadId }: { readonly tab: PanelTab; readonly threadId: string | null }) {
  return (
    <div key={tab.id} className="flex min-h-0 flex-1 flex-col overflow-auto">
      <PluginSurface extId={tab.extId} versionHash={tab.versionHash} surface="slot:rightPanel.tabs">
        {createElement(tab.contribution.component, { threadId })}
      </PluginSurface>
    </div>
  );
}
