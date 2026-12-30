import type { DeclarativePanelDocument } from "@falq/client-runtime/plugins";
import { type Slot, type SlotId, type Token, type TokenId, type TokenPropsMap } from "@falq/sdk";
import { Component, type ComponentType, type ReactNode, useSyncExternalStore } from "react";
import { View } from "nitro-ui-renderer";

import { DeclarativePanelView, isDeclarativePanelDocument } from "./DeclarativePanelView.tsx";
import { type MobileExtensionHost, mobileExtensionHost } from "./mobileExtensions.ts";

export type MobileSlotName =
  | "home.header"
  | "home.footer"
  | "thread.header"
  | "thread.belowComposer"
  | "settings.top"
  | "settings.footer"
  | "chat.runHead"
  | "chat.runLine"
  | "chat.answerFoot"
  | "chat.messageFooter"
  | "chat.composerFooter"
  | "shell.statusBar"
  | "shell.sidebarRow"
  | "shell.headerAction"
  | (string & {});

export interface MobileSlotProps {
  readonly name: MobileSlotName;
  readonly host?: MobileExtensionHost;
  readonly context?: Readonly<Record<string, unknown>>;
}

interface SlotErrorBoundaryProps {
  readonly extId: string;
  readonly versionHash: string;
  readonly slotName: string;
  readonly resetKey: string;
  readonly host: MobileExtensionHost;
  readonly children: ReactNode;
}

class SlotErrorBoundary extends Component<SlotErrorBoundaryProps, { readonly crashed: boolean }> {
  override state = { crashed: false };
  static getDerivedStateFromError() {
    return { crashed: true };
  }
  override componentDidUpdate(prevProps: SlotErrorBoundaryProps): void {
    if (prevProps.resetKey !== this.props.resetKey && this.state.crashed) {
      this.setState({ crashed: false });
    }
  }
  override componentDidCatch(error: unknown, info: { readonly componentStack?: string | null }): void {
    this.props.host.crashGuard.recordCrash(
      { extId: this.props.extId, bundleHash: this.props.versionHash, surface: `slot:${this.props.slotName}` },
      error,
      info.componentStack ?? "",
    );
  }
  override render(): ReactNode {
    return this.state.crashed ? null : this.props.children;
  }
}

/**
 * Maps mobile slot names to canonical SDK `SlotId`s (including Pi Roam parity slots).
 */
const MOBILE_TO_SDK_SLOT_ALIASES: Readonly<Record<string, SlotId>> = {
  "home.header": "sidebar.header",
  "home.footer": "sidebar.footer",
  "thread.header": "header.actions",
  "thread.belowComposer": "composer.below",
  "shell.headerAction": "header.actions",
  "chat.composerFooter": "composer.footer",
  "shell.statusBar": "statusBar.right",
};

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
      const Comp =
        typeof contribution === "function"
          ? (contribution as ComponentType<Record<string, unknown>>)
          : typeof contribution === "object" &&
              contribution !== null &&
              typeof (contribution as Record<string, unknown>).component === "function"
            ? ((contribution as Record<string, unknown>).component as ComponentType<Record<string, unknown>>)
            : null;
      if (Comp !== null) {
        components.push({ id: entry.id, extId: entry.extId, versionHash: entry.versionHash, Component: Comp });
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

  return { components };
}

export interface SlotDeclarativePanelEntry {
  readonly extId: string;
  readonly document: DeclarativePanelDocument;
}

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
          : (item.id ?? "declarative");
      if (host.registry.isQuarantined(extId)) continue;
      out.push({ extId, document: item });
    }
  };
  collect(host.topics.get(`slot_declarative:${slotName}`));
  collect(host.topics.get(`slot_ui:${slotName}`));
  return out;
}

export interface MobileTokenOutletProps<Id extends TokenId> {
  readonly token: Token<Id>;
  readonly props: TokenPropsMap[Id];
  readonly builtIn: ComponentType<TokenPropsMap[Id]>;
  readonly tokenKey?: string;
  readonly host?: MobileExtensionHost;
}

/**
 * Full Pi Roam semantic token outlet on Android (`RunHead`, `RunLine`, `AnswerFoot`,
 * `MessageFoot`, `ComposerFooter`, `StatusBar`, `SidebarRow`, `HeaderAction`, etc.).
 */
export function MobileTokenOutlet<Id extends TokenId>({
  token,
  props,
  builtIn: BuiltIn,
  tokenKey,
  host = mobileExtensionHost,
}: MobileTokenOutletProps<Id>) {
  useSyncExternalStore(host.registry.subscribe, host.registry.getVersion, host.registry.getVersion);
  const chain = host.registry.resolveToken(token, tokenKey);
  if (chain.layers.length === 0) {
    return <BuiltIn {...props} />;
  }
  let inner: ComponentType<Partial<TokenPropsMap[Id]>> = (overrides) => (
    <BuiltIn {...props} {...overrides} />
  );
  for (const layer of [...chain.layers].reverse()) {
    const Next = inner;
    const LayerComp = layer.component as unknown as ComponentType<
      TokenPropsMap[Id] & { readonly BuiltIn: ComponentType<Partial<TokenPropsMap[Id]>> }
    >;
    inner = (overrides) => (
      <SlotErrorBoundary
        extId={layer.extId}
        versionHash={layer.versionHash}
        slotName={token.id}
        resetKey={host.registry.getResetKey(layer.extId)}
        host={host}
      >
        <LayerComp {...props} {...overrides} BuiltIn={Next} />
      </SlotErrorBoundary>
    );
  }
  const Outermost = inner;
  return <Outermost />;
}

export function MobileSlot({ name, host = mobileExtensionHost, context }: MobileSlotProps) {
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

  const { components } = resolveMobileSlotContent(host, name);
  const declarativePanels = resolveMobileSlotDeclarativePanels(host, name);
  if (components.length === 0 && declarativePanels.length === 0) return null;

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
          <DeclarativePanelView document={document} extId={extId} connection={host.getLastConnection()} />
        </SlotErrorBoundary>
      ))}
    </View>
  );
}
