import { Slots } from "@falq/sdk";
import { createElement, useState } from "react";

import { cn } from "~/lib/utils";

import { PluginSurface, useSlotEntries } from "./outlets";
import type { SlotEntry } from "./registry";

// Extensions' tabs in the right panel, after the panel's own.

type PanelTab = SlotEntry<"rightPanel.tabs">;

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
  const entries = useSlotEntries(Slots.RightPanelTabs);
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
