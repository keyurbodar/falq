import { useAtomValue } from "@effect/atom-react";
import { Component, type ReactNode, useState, useSyncExternalStore } from "react";
import { ScrollView, Text, View } from "nitro-ui-renderer";

import { Pressable } from "../ui/Pressable.tsx";
import { DeclarativePanelView, isDeclarativePanelDocument } from "./DeclarativePanelView.tsx";
import {
  activeModeIdAtom,
  activeModePathAtom,
  exitActiveMode,
  type MobileExtensionHost,
  mobileExtensionHost,
  setActiveMode,
} from "./mobileExtensions.ts";

export { activeModeIdAtom, activeModePathAtom, exitActiveMode, setActiveMode };

interface ModeErrorBoundaryProps {
  readonly extId: string;
  readonly versionHash: string;
  readonly resetKey: string;
  readonly host: MobileExtensionHost;
  readonly onExit: () => void;
  readonly children: ReactNode;
}

interface ModeErrorBoundaryState {
  readonly error: unknown;
  readonly quarantined: boolean;
}

/**
 * Per-Mode ErrorBoundary that reports crashes into `ExtensionCrashGuard` (2-crash circuit breaker).
 * When a Mode hits the circuit breaker, it is quarantined and falls back to Falq Code.
 */
export class ModeErrorBoundary extends Component<
  ModeErrorBoundaryProps,
  ModeErrorBoundaryState
> {
  override state: ModeErrorBoundaryState = { error: undefined, quarantined: false };

  static getDerivedStateFromError(error: unknown): Partial<ModeErrorBoundaryState> {
    return { error };
  }

  override componentDidUpdate(prevProps: ModeErrorBoundaryProps): void {
    if (prevProps.resetKey !== this.props.resetKey && this.state.error !== undefined) {
      this.setState({ error: undefined, quarantined: false });
    }
  }

  override componentDidCatch(
    error: unknown,
    info: { readonly componentStack?: string | null },
  ): void {
    const quarantined = this.props.host.crashGuard.recordCrash(
      {
        extId: this.props.extId,
        bundleHash: this.props.versionHash,
        surface: `mode:${this.props.extId}`,
      },
      error,
      info.componentStack ?? "",
    );
    if (quarantined) {
      this.setState({ quarantined: true });
      this.props.onExit();
    }
  }

  override render(): ReactNode {
    if (this.state.error === undefined) {
      return this.props.children;
    }
    if (this.state.quarantined) {
      return null;
    }
    const message =
      this.state.error instanceof Error
        ? this.state.error.message
        : String(this.state.error);
    return (
      <View
        layout={{
          flex: 1,
          alignItems: "center",
          justifyContent: "center",
          padding: 24,
          gap: 12,
        }}
        style={{ background: "#09090b" }}
      >
        <Text fontSize={16} fontWeight="semibold" color="#f4f4f5">
          Mode crashed
        </Text>
        <Text fontSize={13} color="#a1a1aa">
          {message}
        </Text>
        <View layout={{ flexDirection: "row", gap: 10, marginTop: 8 }}>
          <Pressable
            layout={{ paddingHorizontal: 14, paddingVertical: 8 }}
            style={{ background: "#27272a", cornerRadius: 8 }}
            onPress={() => this.setState({ error: undefined, quarantined: false })}
          >
            <Text fontSize={13} fontWeight="medium" color="#f4f4f5">
              Retry
            </Text>
          </Pressable>
          <Pressable
            layout={{ paddingHorizontal: 14, paddingVertical: 8 }}
            style={{ background: "#2563eb", cornerRadius: 8 }}
            onPress={this.props.onExit}
          >
            <Text fontSize={13} fontWeight="semibold" color="#ffffff">
              Falq Code
            </Text>
          </Pressable>
        </View>
      </View>
    );
  }
}

export interface ModeHostProps {
  readonly host?: MobileExtensionHost;
  readonly children: ReactNode;
}

/**
 * Root `chrome = "full"` Mode switcher.
 * - When `activeModeIdAtom` is `null` (default), renders existing Falq Code (`children`) untouched.
 * - When a `chrome = "full"` Mode is active, renders it cleanly at the root with 0% Falq Code
 *   chrome, a per-Mode `ModeErrorBoundary`, and a subtle kernel back/switcher escape hatch.
 */
export function ModeHost({ host = mobileExtensionHost, children }: ModeHostProps) {
  const activeModeId = useAtomValue(activeModeIdAtom);
  const activeModePath = useAtomValue(activeModePathAtom);
  const [switcherOpen, setSwitcherOpen] = useState(false);

  // Re-render when extensions hot-swap, quarantine, or register/unregister routes.
  useSyncExternalStore(host.registry.subscribe, host.registry.getVersion, host.registry.getVersion);
  const declarativeTopicKey = activeModeId ? `panel_ui:${activeModeId}` : "panel_ui:";
  const declarativeModeDoc = useSyncExternalStore(
    (cb) => host.topics.subscribe(declarativeTopicKey, cb),
    () => (activeModeId ? host.topics.get(declarativeTopicKey) : undefined),
    () => (activeModeId ? host.topics.get(declarativeTopicKey) : undefined),
  );

  if (activeModeId === null) {
    return <>{children}</>;
  }

  const matched = host.resolveFullModeRoute(activeModeId, activeModePath ?? undefined);
  const hasDeclarativeMode =
    !host.registry.isQuarantined(activeModeId) && isDeclarativePanelDocument(declarativeModeDoc);
  if (
    (matched === null || host.registry.isQuarantined(matched.route.extId)) &&
    !hasDeclarativeMode
  ) {
    // Quarantined or missing Mode falls back cleanly to Falq Code (`<BuiltIn />`).
    return <>{children}</>;
  }

  const route = matched?.route ?? null;
  const params = matched?.params ?? {};
  const ModeComponent = route?.component ?? null;
  const resetKey = host.registry.getResetKey(route?.extId ?? activeModeId);
  const fullModes = host.getFullModes();

  return (
    <View layout={{ flex: 1 }}>
      <ModeErrorBoundary
        extId={route?.extId ?? activeModeId}
        versionHash={route?.versionHash ?? "declarative"}
        resetKey={resetKey}
        host={host}
        onExit={() => {
          setSwitcherOpen(false);
          exitActiveMode();
        }}
      >
        {ModeComponent !== null && route !== null ? (
          <ModeComponent
            path={activeModePath ? `/app/${activeModeId}/${activeModePath}` : route.path}
            params={params}
          />
        ) : hasDeclarativeMode ? (
          <ScrollView layout={{ flex: 1 }}>
            <View layout={{ padding: 16, paddingTop: 56 }}>
              <DeclarativePanelView
                document={declarativeModeDoc}
                extId={activeModeId}
                connection={host.getLastConnection()}
              />
            </View>
          </ScrollView>
        ) : null}
      </ModeErrorBoundary>

      {/* Subtle kernel escape hatch: 0% Falq Code chrome, always reachable to exit or switch Modes. */}
      <View
        layout={{
          position: "absolute",
          top: 48,
          right: 12,
          alignItems: "flex-end",
          gap: 6,
        }}
      >
        <Pressable
          layout={{
            flexDirection: "row",
            alignItems: "center",
            gap: 6,
            paddingHorizontal: 10,
            paddingVertical: 5,
            borderWidth: 1,
          }}
          style={{
            background: "rgba(18, 18, 22, 0.76)",
            borderColor: "rgba(255, 255, 255, 0.14)",
            cornerRadius: 999,
          }}
          onPress={() => {
            if (fullModes.length > 1) {
              setSwitcherOpen((open) => !open);
            } else {
              exitActiveMode();
            }
          }}
        >
          <Text fontSize={11} fontWeight="medium" color="#e4e4e7">
            ← Falq
          </Text>
        </Pressable>

        {switcherOpen ? (
          <View
            layout={{ padding: 6, gap: 4, minWidth: 148, borderWidth: 1 }}
            style={{
              background: "rgba(18, 18, 22, 0.94)",
              borderColor: "rgba(255, 255, 255, 0.14)",
              cornerRadius: 10,
            }}
          >
            <Pressable
              layout={{ paddingHorizontal: 10, paddingVertical: 7 }}
              style={{ cornerRadius: 6 }}
              onPress={() => {
                setSwitcherOpen(false);
                exitActiveMode();
              }}
            >
              <Text fontSize={12} fontWeight="semibold" color="#f4f4f5">
                Falq Code
              </Text>
            </Pressable>
            {fullModes.map((mode) => (
              <Pressable
                key={mode.id}
                layout={{ paddingHorizontal: 10, paddingVertical: 7 }}
                style={{
                  background:
                    mode.extId === (route?.extId ?? activeModeId)
                      ? "rgba(59, 130, 246, 0.25)"
                      : "transparent",
                  cornerRadius: 6,
                }}
                onPress={() => {
                  setSwitcherOpen(false);
                  setActiveMode(mode.extId);
                }}
              >
                <Text fontSize={12} color="#e4e4e7">
                  {mode.title ?? mode.extId}
                </Text>
              </Pressable>
            ))}
          </View>
        ) : null}
      </View>
    </View>
  );
}
