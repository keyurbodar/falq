import type { DeclarativePanelDocument } from "@falq/client-runtime/plugins";
import type { Slot, SlotId } from "@falq/sdk";
import { Component, type ComponentType, type ReactNode, useSyncExternalStore } from "react";
import { View } from "nitro-ui-renderer";

import { DeclarativePanelView, isDeclarativePanelDocument } from "./DeclarativePanelView.tsx";
import { type FalqLuaUiTree, LuaUiTreeView } from "./LuaUiTreeView.tsx";
import { type MobileExtensionHost, mobileExtensionHost } from "./mobileExtensions.ts";

export type MobileSlotName =
  | "home.header"
  | "home.footer"
  | "thread.header"
  | "thread.belowComposer"
  | "settings.top"
  | "settings.footer"
  | (string & {});

export interface MobileSlotProps {
  readonly name: MobileSlotName;
  readonly host?: MobileExtensionHost;
  readonly context?: Readonly<Record<string, unknown>>;
  readonly onLuaAction?: ((extId: string, actionId: string, payloadJson: string) => void) | undefined;
}

interface SlotErrorBoundaryProps {
  readonly extId: string;
  readonly versionHash: string;
  readonly slotName: string;
  readonly resetKey: string;
  readonly host: MobileExtensionHost;
  readonly children: ReactNode;
}

interface SlotErrorBoundaryState {
  readonly crashed: boolean;
}

class SlotErrorBoundary extends Component<SlotErrorBoundaryProps, SlotErrorBoundaryState> {
  override state: SlotErrorBoundaryState = { crashed: false };

  static getDerivedStateFromError(): Partial<SlotErrorBoundaryState> {
    return { crashed: true };
  }

  override componentDidUpdate(prevProps: SlotErrorBoundaryProps): void {
    if (prevProps.resetKey !== this.props.resetKey && this.state.crashed) {
      this.setState({ crashed: false });
    }
  }

  override componentDidCatch(
    error: unknown,
    info: { readonly componentStack?: string | null },
  ): void {
    this.props.host.crashGuard.recordCrash(
      {
        extId: this.props.extId,
        bundleHash: this.props.versionHash,
        surface: `slot:${this.props.slotName}`,
      },
      error,
      info.componentStack ?? "",
    );
  }

  override render(): ReactNode {
    if (this.state.crashed) return null;
    return this.props.children;
  }
}

function isLuaUiTree(value: unknown): value is FalqLuaUiTree {
  return (
    typeof value === "object" &&
    value !== null &&
    !Array.isArray(value) &&
    Array.isArray((value as Record<string, unknown>).nodes)
  );
}

function readSlotLuaTrees(host: MobileExtensionHost, slotName: string): readonly FalqLuaUiTree[] {
  const raw = host.topics.get(`slot_ui:${slotName}`);
  if (isLuaUiTree(raw)) {
    return host.registry.isQuarantined(raw.ext_id) ? [] : [raw];
  }
  if (Array.isArray(raw)) {
    return raw.filter(
      (item): item is FalqLuaUiTree =>
        isLuaUiTree(item) && !host.registry.isQuarantined(item.ext_id),
    );
  }
  return [];
}

const MOBILE_TO_SDK_SLOT_ALIASES: Readonly<Record<string, SlotId>> = {
  "home.header": "sidebar.header",
  "home.footer": "sidebar.footer",
};

/**
 * Resolves both registered `[mobile]` slot components and `ui.lua` slot trees for `slotName`.
 * Returns an empty summary when nothing is mounted so `<MobileSlot>` renders `null` with zero layout impact.
 */
export function resolveMobileSlotContent(
  host: MobileExtensionHost,
  slotName: string,
): {
  readonly components: ReadonlyArray<{
    readonly id: string;
    readonly extId: string;
    readonly versionHash: string;
    readonly Component: ComponentType<Record<string, unknown>>;
  }>;
  readonly luaTrees: ReadonlyArray<FalqLuaUiTree>;
} {
  const sdkSlotIds = new Set<string>([slotName]);
  const alias = MOBILE_TO_SDK_SLOT_ALIASES[slotName];
  if (alias) sdkSlotIds.add(alias);

  const components: Array<{
    readonly id: string;
    readonly extId: string;
    readonly versionHash: string;
    readonly Component: ComponentType<Record<string, unknown>>;
  }> = [];

  for (const sdkSlotId of sdkSlotIds) {
    const entries = host.registry.resolveSlot({ id: sdkSlotId } as unknown as Slot<SlotId>);
    for (const entry of entries) {
      if (host.registry.isQuarantined(entry.extId)) continue;
      const contribution = entry.contribution as unknown;
      let Comp: ComponentType<Record<string, unknown>> | null = null;
      if (typeof contribution === "function") {
        Comp = contribution as ComponentType<Record<string, unknown>>;
      } else if (
        typeof contribution === "object" &&
        contribution !== null &&
        typeof (contribution as Record<string, unknown>).component === "function"
      ) {
        Comp = (contribution as Record<string, unknown>).component as ComponentType<
          Record<string, unknown>
        >;
      }
      if (Comp !== null) {
        components.push({
          id: entry.id,
          extId: entry.extId,
          versionHash: entry.versionHash,
          Component: Comp,
        });
      }
    }
  }

  for (const mobileEntry of host.getMobileSlots(slotName)) {
    components.push({
      id: mobileEntry.id,
      extId: mobileEntry.extId,
      versionHash: mobileEntry.versionHash,
      Component: mobileEntry.component,
    });
  }

  const luaTrees = readSlotLuaTrees(host, slotName);
  return { components, luaTrees };
}

export interface SlotDeclarativePanelEntry {
  readonly extId: string;
  readonly document: DeclarativePanelDocument;
}

/**
 * Resolves declarative `ui: "components"` panel cards published for `slotName`
 * on either `slot_declarative:<slotName>` or `slot_ui:<slotName>`.
 */
export function resolveMobileSlotDeclarativePanels(
  host: MobileExtensionHost,
  slotName: string,
): readonly SlotDeclarativePanelEntry[] {
  const out: SlotDeclarativePanelEntry[] = [];
  const collect = (raw: unknown) => {
    const items = Array.isArray(raw) ? raw : raw !== undefined ? [raw] : [];
    for (const item of items) {
      if (!isDeclarativePanelDocument(item)) continue;
      const extId =
        typeof (item as Record<string, unknown>).ext_id === "string"
          ? String((item as Record<string, unknown>).ext_id)
          : item.id ?? "declarative";
      if (host.registry.isQuarantined(extId)) continue;
      out.push({ extId, document: item });
    }
  };
  collect(host.topics.get(`slot_declarative:${slotName}`));
  collect(host.topics.get(`slot_ui:${slotName}`));
  return out;
}

/**
 * Declarative extension outlet for mobile screens.
 * Renders registered `[mobile]` slot components, `ui.lua` trees, and declarative `ui: "components"`
 * cards (all guarded by `CrashGuard` ErrorBoundary). Renders `null` with zero layout impact when empty.
 */
export function MobileSlot({
  name,
  host = mobileExtensionHost,
  context,
  onLuaAction,
}: MobileSlotProps) {
  useSyncExternalStore(host.registry.subscribe, host.registry.getVersion, host.registry.getVersion);
  useSyncExternalStore(host.subscribe, host.getAllMetadata, host.getAllMetadata);
  useSyncExternalStore(
    (cb) => host.topics.subscribe(`slot_ui:${name}`, cb),
    () => host.topics.get(`slot_ui:${name}`),
    () => host.topics.get(`slot_ui:${name}`),
  );
  useSyncExternalStore(
    (cb) => host.topics.subscribe(`slot_declarative:${name}`, cb),
    () => host.topics.get(`slot_declarative:${name}`),
    () => host.topics.get(`slot_declarative:${name}`),
  );

  const { components, luaTrees } = resolveMobileSlotContent(host, name);
  const declarativePanels = resolveMobileSlotDeclarativePanels(host, name);
  if (components.length === 0 && luaTrees.length === 0 && declarativePanels.length === 0) {
    return null;
  }

  return (
    <View layout={{ flexDirection: "column", gap: 6 }}>
      {components.map(({ id, extId, versionHash, Component: SlotComp }) => (
        <SlotErrorBoundary
          key={id}
          extId={extId}
          versionHash={versionHash}
          slotName={name}
          resetKey={host.registry.getResetKey(extId)}
          host={host}
        >
          <SlotComp {...(context ?? {})} />
        </SlotErrorBoundary>
      ))}
      {declarativePanels.map(({ extId, document }, idx) => (
        <SlotErrorBoundary
          key={`decl:${extId}:${idx}`}
          extId={extId}
          versionHash="declarative"
          slotName={name}
          resetKey={host.registry.getResetKey(extId)}
          host={host}
        >
          <DeclarativePanelView
            document={document}
            extId={extId}
            connection={host.getLastConnection()}
          />
        </SlotErrorBoundary>
      ))}
      {luaTrees.map((tree, idx) => (
        <SlotErrorBoundary
          key={`lua:${tree.ext_id}:${idx}`}
          extId={tree.ext_id}
          versionHash="lua"
          slotName={name}
          resetKey={host.registry.getResetKey(tree.ext_id)}
          host={host}
        >
          <LuaUiTreeView
            tree={tree}
            onAction={
              onLuaAction
                ? (actionId, payloadJson) => onLuaAction(tree.ext_id, actionId, payloadJson)
                : undefined
            }
          />
        </SlotErrorBoundary>
      ))}
    </View>
  );
}
