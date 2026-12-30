import type { DeclarativePanelDocument } from "@falq/client-runtime/plugins";
import {
  type AnswerFootProps,
  type ChatMessageFooterProps,
  RoamTokens,
  type RunHeadProps,
  type RunLineProps,
  type Slot,
  type SlotId,
  type Token,
  type TokenId,
  type TokenPropsMap,
} from "@falq/sdk";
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
  readonly fallback?: ReactNode;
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
    return this.state.crashed ? (this.props.fallback ?? null) : this.props.children;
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
      TokenPropsMap[Id] & {
        readonly BuiltIn: ComponentType<Partial<TokenPropsMap[Id]>>;
        readonly Original: ComponentType<Partial<TokenPropsMap[Id]>>;
      }
    >;
    inner = (overrides) => (
      <SlotErrorBoundary
        extId={layer.extId}
        versionHash={layer.versionHash}
        slotName={token.id}
        resetKey={host.registry.getResetKey(layer.extId)}
        host={host}
        fallback={<Next {...overrides} />}
      >
        <LayerComp {...props} {...overrides} BuiltIn={Next} Original={Next} />
      </SlotErrorBoundary>
    );
  }
  const Outermost = inner;
  return <Outermost />;
}

/**
 * Pi Roam `<Original />` crash-fallback wrapper for Android token/slot extensions.
 */
export function OriginalFallback({
  fallback,
  extId = "unknown",
  versionHash = "0",
  slotName = "original",
  host = mobileExtensionHost,
  children,
}: {
  readonly fallback: ReactNode;
  readonly extId?: string;
  readonly versionHash?: string;
  readonly slotName?: string;
  readonly host?: MobileExtensionHost;
  readonly children: ReactNode;
}) {
  return (
    <SlotErrorBoundary
      extId={extId}
      versionHash={versionHash}
      slotName={slotName}
      resetKey={host.registry.getResetKey(extId)}
      host={host}
      fallback={fallback}
    >
      {children}
    </SlotErrorBoundary>
  );
}

export function RunHeadOutlet(props: {
  readonly tokenProps: RunHeadProps;
  readonly builtIn: ComponentType<RunHeadProps>;
  readonly host?: MobileExtensionHost;
}) {
  return (
    <MobileTokenOutlet
      token={RoamTokens.RunHead}
      props={props.tokenProps}
      builtIn={props.builtIn}
      host={props.host}
    />
  );
}

export function RunLineOutlet(props: {
  readonly tokenProps: RunLineProps;
  readonly builtIn: ComponentType<RunLineProps>;
  readonly host?: MobileExtensionHost;
}) {
  return (
    <MobileTokenOutlet
      token={RoamTokens.RunLine}
      props={props.tokenProps}
      builtIn={props.builtIn}
      host={props.host}
    />
  );
}

export function AnswerFootOutlet(props: {
  readonly tokenProps: AnswerFootProps;
  readonly builtIn: ComponentType<AnswerFootProps>;
  readonly host?: MobileExtensionHost;
}) {
  return (
    <MobileTokenOutlet
      token={RoamTokens.AnswerFoot}
      props={props.tokenProps}
      builtIn={props.builtIn}
      host={props.host}
    />
  );
}

export function MessageFootOutlet(props: {
  readonly tokenProps: ChatMessageFooterProps;
  readonly builtIn: ComponentType<ChatMessageFooterProps>;
  readonly host?: MobileExtensionHost;
}) {
  return (
    <MobileTokenOutlet
      token={RoamTokens.MessageFoot}
      props={props.tokenProps}
      builtIn={props.builtIn}
      host={props.host}
    />
  );
}

export function RailFootOutlet(props: {
  readonly host?: MobileExtensionHost;
  readonly context?: Readonly<Record<string, unknown>>;
  readonly builtIn?: ComponentType<Record<string, unknown>>;
}) {
  const BuiltIn = props.builtIn;
  return (
    <OriginalFallback
      extId="rail.foot"
      slotName="shell.railFoot"
      host={props.host}
      fallback={BuiltIn ? <BuiltIn {...(props.context ?? {})} /> : null}
    >
      <MobileSlot name="shell.railFoot" host={props.host} context={props.context} />
      {BuiltIn ? <BuiltIn {...(props.context ?? {})} /> : null}
    </OriginalFallback>
  );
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
