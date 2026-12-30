import { RegistryContext } from "@effect/atom-react";
import * as Atom from "effect/reactivity/Atom";
import { renderRoot, Text, View, ViewController } from "nitro-ui-renderer";

import { appAtomRegistry } from "../../state/registry.ts";
import { Pressable } from "../../ui/Pressable.tsx";
import { ScrollPage } from "../../ui/ScrollPage.tsx";
import { useTheme } from "../../ui/theme.ts";

export const accountSheetOpenAtom = Atom.make(false).pipe(
  Atom.keepAlive,
  Atom.withLabel("nitro:self-hosted:server-status-sheet-open"),
);

function SelfHostedServerStatusPage({ onClose }: { readonly onClose: () => void }) {
  const theme = useTheme();
  return (
    <ScrollPage
      title="Self-Hosted Falq"
      background={theme.sheetSolid}
      contentInset={{ top: 20, bottom: 32, left: 20, right: 20 }}
    >
      <View layout={{ flexDirection: "column", gap: 12 }}>
        <View
          layout={{ padding: 16, gap: 6, borderWidth: 1 }}
          style={{ background: theme.groupedCard, borderColor: theme.border, cornerRadius: 12 }}
        >
          <Text fontSize={16} fontWeight="semibold" color={theme.foreground}>
            Direct Server Pairing
          </Text>
          <Text fontSize={14} color={theme.muted} numberOfLines={0}>
            Falq mobile connects directly to your self-hosted Falq servers over LAN, Tailscale,
            QUIC, or your own domain with bearer token pairing.
          </Text>
        </View>
        <Pressable
          onPress={onClose}
          layout={{ minHeight: 44, alignItems: "center", justifyContent: "center" }}
          style={{ background: theme.primary, cornerRadius: 10 }}
        >
          <Text fontSize={15} fontWeight="semibold" color={theme.primaryForeground}>
            Done
          </Text>
        </Pressable>
      </View>
    </ScrollPage>
  );
}

let statusSheet: ViewController | undefined;

export function openAccount(): void {
  if (statusSheet === undefined) {
    statusSheet = new ViewController();
    renderRoot(
      <RegistryContext.Provider value={appAtomRegistry}>
        <SelfHostedServerStatusPage
          onClose={() => {
            appAtomRegistry.set(accountSheetOpenAtom, false);
          }}
        />
      </RegistryContext.Provider>,
      statusSheet,
    );
  }
  appAtomRegistry.set(accountSheetOpenAtom, true);
}
