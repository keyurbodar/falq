import type { ComponentType, ReactNode } from "react";

import type { MessageSummary, ThreadSummary } from "./models.ts";

export interface SidebarSlotProps {
  readonly activeThreadId: string | null;
  readonly openThread: (threadId: string) => void;
}

export interface HeaderActionsSlotProps {
  readonly thread: ThreadSummary | null;
}

export interface MessageActionsSlotProps {
  readonly message: MessageSummary;
}

export interface ComposerSlotProps {
  readonly threadId: string | null;
  readonly draft: string;
  readonly setDraft: (text: string) => void;
}

export interface StatusBarSlotProps {
  readonly threadId: string | null;
}

export interface MentionItem {
  readonly id: string;
  readonly label: string;
  readonly description?: string;
  /** What choosing the item puts in the draft. */
  readonly insertText: string;
}

/** Adds suggestions behind a trigger such as `@` or `#`. */
export interface ComposerMentionProvider {
  readonly trigger: string;
  readonly label: string;
  readonly search: (
    query: string,
    context: { readonly threadId: string | null; readonly signal: AbortSignal },
  ) => Promise<readonly MentionItem[]> | readonly MentionItem[];
}

/** Adds a `/name` command to the composer. */
export interface ComposerCommandProvider {
  readonly name: string;
  readonly description: string;
  readonly argumentHint?: string;
  /** Return text to replace the draft with it. */
  readonly run: (context: {
    readonly threadId: string | null;
    readonly args: string;
  }) => Promise<string | void> | string | void;
}

export interface RightPanelTab {
  readonly title: string;
  readonly icon?: ReactNode;
  readonly component: ComponentType<{ readonly threadId: string | null }>;
}

/** Slot id to what an extension puts in it. */
export interface SlotContributionMap {
  readonly "sidebar.header": ComponentType<SidebarSlotProps>;
  readonly "sidebar.sections": ComponentType<SidebarSlotProps>;
  readonly "sidebar.footer": ComponentType<SidebarSlotProps>;
  readonly "header.actions": ComponentType<HeaderActionsSlotProps>;
  readonly "message.actions": ComponentType<MessageActionsSlotProps>;
  readonly "composer.controls": ComponentType<ComposerSlotProps>;
  readonly "composer.footer": ComponentType<ComposerSlotProps>;
  readonly "composer.below": ComponentType<ComposerSlotProps>;
  readonly "composer.mentions": ComposerMentionProvider;
  readonly "composer.commands": ComposerCommandProvider;
  readonly "rightPanel.tabs": RightPanelTab;
  readonly "statusBar.left": ComponentType<StatusBarSlotProps>;
  readonly "statusBar.center": ComponentType<StatusBarSlotProps>;
  readonly "statusBar.right": ComponentType<StatusBarSlotProps>;
  readonly overlays: ComponentType;
}

export type SlotId = keyof SlotContributionMap;

/** Slots filled with data that Falq draws, rather than with a component. */
export type DataSlotId = "composer.mentions" | "composer.commands" | "rightPanel.tabs";
export type ComponentSlotId = Exclude<SlotId, DataSlotId>;

export type SlotProps<Id extends ComponentSlotId> =
  SlotContributionMap[Id] extends ComponentType<infer Props> ? Props : never;

/** An additive place in the UI. `Id` carries the contribution's type. */
export interface Slot<Id extends SlotId = SlotId> {
  readonly kind: "slot";
  readonly id: Id;
  readonly symbol: symbol;
}

const slots = new Map<string, Slot>();

function slot<Id extends SlotId>(id: Id): Slot<Id> {
  const created: Slot<Id> = Object.freeze({
    kind: "slot",
    id,
    symbol: Symbol.for(`falq.slot:${id}`),
  });
  slots.set(id, created);
  return created;
}

export interface SlotCatalog {
  readonly SidebarHeader: Slot<"sidebar.header">;
  readonly SidebarSections: Slot<"sidebar.sections">;
  readonly SidebarFooter: Slot<"sidebar.footer">;
  readonly HeaderActions: Slot<"header.actions">;
  readonly MessageActions: Slot<"message.actions">;
  readonly ComposerControls: Slot<"composer.controls">;
  readonly ComposerFooter: Slot<"composer.footer">;
  readonly ComposerBelow: Slot<"composer.below">;
  readonly ComposerMentions: Slot<"composer.mentions">;
  readonly ComposerCommands: Slot<"composer.commands">;
  readonly RightPanelTabs: Slot<"rightPanel.tabs">;
  readonly StatusBarLeft: Slot<"statusBar.left">;
  readonly StatusBarCenter: Slot<"statusBar.center">;
  readonly StatusBarRight: Slot<"statusBar.right">;
  readonly Overlays: Slot<"overlays">;
}

export const Slots: SlotCatalog = Object.freeze({
  SidebarHeader: slot("sidebar.header"),
  SidebarSections: slot("sidebar.sections"),
  SidebarFooter: slot("sidebar.footer"),
  HeaderActions: slot("header.actions"),
  MessageActions: slot("message.actions"),
  ComposerControls: slot("composer.controls"),
  ComposerFooter: slot("composer.footer"),
  ComposerBelow: slot("composer.below"),
  ComposerMentions: slot("composer.mentions"),
  ComposerCommands: slot("composer.commands"),
  RightPanelTabs: slot("rightPanel.tabs"),
  StatusBarLeft: slot("statusBar.left"),
  StatusBarCenter: slot("statusBar.center"),
  StatusBarRight: slot("statusBar.right"),
  Overlays: slot("overlays"),
});

/** The slot with this id, or `undefined` when Falq has no such slot. */
export function getSlot(id: string): Slot | undefined {
  return slots.get(id);
}
