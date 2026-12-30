import {
  type BuiltinModuleInfo,
  createLiveExtClient,
  type ResolvedPluginPreference,
  resolvePluginPreferences,
} from "@falq/client-runtime/falq/liveExtClient";
import {
  addPluginCatalog as addCatalogKernel,
  buildMobileThemeSkinFromDerived,
  type DerivedThemePreview,
  deriveWcagThemePreview,
  fetchPluginCatalogs as fetchCatalogsKernel,
  installCatalogPluginRequest,
  parsePluginCatalogsResponse,
  type PluginCatalogEntry,
  type PluginCatalogSource,
  type PluginCatalogsResponse,
  refreshPluginCatalogs as refreshCatalogsKernel,
  syncDerivedThemeToServer,
  THEME_STUDIO_PRESETS,
  type ThemeStudioDensity,
  type ThemeStudioPreset,
  type ThemeStudioSeedInput,
} from "@falq/client-runtime/plugins";
import { useCallback, useEffect, useMemo, useState } from "react";
import { ScrollView, Text, TextInput, View } from "nitro-ui-renderer";

import { platformFetch } from "../platform/globals.ts";
import { GroupedSection } from "../ui/Grouped.tsx";
import { Pressable } from "../ui/Pressable.tsx";
import { useTheme } from "../ui/theme.ts";
import {
  type MobileServerConnection,
  type MobileThemeSkin,
  mobileExtensionHost,
} from "./mobileExtensions.ts";

export {
  buildMobileThemeSkinFromDerived,
  parsePluginCatalogsResponse,
  type PluginCatalogEntry,
  type PluginCatalogSource,
  type PluginCatalogsResponse,
  THEME_STUDIO_PRESETS,
  type ThemeStudioDensity,
  type ThemeStudioPreset,
  type ThemeStudioSeedInput,
};

export function fetchPluginCatalogs(connection: MobileServerConnection): Promise<PluginCatalogsResponse> {
  return fetchCatalogsKernel(connection, platformFetch);
}

export function addPluginCatalog(
  connection: MobileServerConnection,
  input: { readonly url: string; readonly ref?: string },
): Promise<boolean> {
  return addCatalogKernel(connection, input, platformFetch);
}

export function refreshPluginCatalogs(connection: MobileServerConnection): Promise<boolean> {
  return refreshCatalogsKernel(connection, platformFetch);
}

export async function installCatalogPlugin(
  connection: MobileServerConnection,
  input: { readonly id: string; readonly catalogId?: string },
): Promise<boolean> {
  const ok = await installCatalogPluginRequest(connection, input, platformFetch);
  if (ok) void mobileExtensionHost.refresh({ immediate: true });
  return ok;
}

export function applyDerivedThemeOverlayLocally(input: ThemeStudioSeedInput): {
  readonly derived: DerivedThemePreview;
  readonly skin: MobileThemeSkin;
} {
  const derived = deriveWcagThemePreview(
    input.surface,
    input.accent,
    input.mode,
    input.surfaceAlt?.trim() || undefined,
  );
  const skin = buildMobileThemeSkinFromDerived(derived, input);
  mobileExtensionHost.setActiveThemeOverlay(skin);
  return { derived, skin };
}

export function applyAndSyncDerivedTheme(
  connection: MobileServerConnection | null,
  input: ThemeStudioSeedInput,
) {
  return syncDerivedThemeToServer(
    connection,
    input,
    (skin) => mobileExtensionHost.setActiveThemeOverlay(skin),
    platformFetch,
  );
}

export interface MobilePluginCatalogSectionProps {
  readonly connection?: MobileServerConnection | null;
}

export function MobilePluginCatalogSection({ connection }: MobilePluginCatalogSectionProps) {
  const theme = useTheme();
  const activeConnection = connection ?? mobileExtensionHost.getLastConnection();
  const [data, setData] = useState<PluginCatalogsResponse>({ catalogs: [], entries: [] });
  const [catalogUrl, setCatalogUrl] = useState("");
  const [catalogRef, setCatalogRef] = useState("main");
  const [search, setSearch] = useState("");
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState<string | null>(null);
  const [modules, setModules] = useState<readonly BuiltinModuleInfo[]>([]);
  const [selectedPluginId, setSelectedPluginId] = useState<string | null>(null);
  const [pluginPrefs, setPluginPrefs] = useState<readonly ResolvedPluginPreference[]>([]);

  const liveExtClient = useMemo(() => {
    const base = activeConnection?.httpBaseUrl.trim().replace(/\/+$/, "") ?? "";
    if (!activeConnection || !base) return null;
    const tok = activeConnection.bearerToken?.trim();
    return createLiveExtClient({
      baseUrl: base,
      authHeader: () => (tok ? `Bearer ${tok}` : null),
      fetchImpl: activeConnection.fetchFn ?? platformFetch,
    });
  }, [activeConnection]);

  const load = useCallback(async () => {
    if (!activeConnection) return;
    setBusy(true);
    try {
      setData(await fetchPluginCatalogs(activeConnection));
      if (liveExtClient) {
        const res = await liveExtClient.listModules().catch(() => null);
        if (res?.modules) setModules(res.modules);
      }
    } finally {
      setBusy(false);
    }
  }, [activeConnection, liveExtClient]);

  useEffect(() => {
    void load();
  }, [load]);

  const openPrefs = useCallback(
    async (pluginId: string) => {
      setSelectedPluginId(pluginId);
      if (!liveExtClient) return;
      const res = await liveExtClient.getPluginPreferences(pluginId).catch(() => null);
      if (res) setPluginPrefs(resolvePluginPreferences(res.schema, res.values));
    },
    [liveExtClient],
  );

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    if (!q) return data.entries;
    return data.entries.filter(
      (e) => e.name.toLowerCase().includes(q) || e.description.toLowerCase().includes(q) || e.id.toLowerCase().includes(q),
    );
  }, [data.entries, search]);

  return (
    <GroupedSection title="Plugin Catalogs & Modules" footer={status ?? "Zero-reload Git plugin catalogs and built-in modules."}>
      <View layout={{ flexDirection: "column", gap: 10, padding: 14 }}>
        <View layout={{ flexDirection: "row", gap: 6 }}>
          <TextInput value={catalogUrl} onChangeText={setCatalogUrl} placeholder="https://github.com/org/falq-plugins" layout={{ flex: 1, padding: 8, borderWidth: 1 }} style={{ borderColor: theme.border, cornerRadius: 8 }} />
          <TextInput value={catalogRef} onChangeText={setCatalogRef} placeholder="main" layout={{ width: 64, padding: 8, borderWidth: 1 }} style={{ borderColor: theme.border, cornerRadius: 8 }} />
          <Pressable
            disabled={busy || !activeConnection}
            onPress={() => {
              if (!activeConnection || !catalogUrl.trim()) return;
              setBusy(true);
              void addPluginCatalog(activeConnection, { url: catalogUrl, ref: catalogRef }).then((ok) => {
                setStatus(ok ? "Catalog added" : "Failed to add catalog");
                if (ok) {
                  setCatalogUrl("");
                  void load();
                } else setBusy(false);
              });
            }}
            layout={{ paddingHorizontal: 10, justifyContent: "center" }}
            style={{ background: theme.primary, cornerRadius: 8 }}
          >
            <Text fontSize={12} fontWeight="semibold" color={theme.primaryForeground}>Add</Text>
          </Pressable>
        </View>
        <View layout={{ flexDirection: "row", gap: 6 }}>
          <TextInput value={search} onChangeText={setSearch} placeholder="Search plugins..." layout={{ flex: 1, padding: 8, borderWidth: 1 }} style={{ borderColor: theme.border, cornerRadius: 8 }} />
          <Pressable
            disabled={busy || !activeConnection}
            onPress={() => {
              if (!activeConnection) return;
              setBusy(true);
              void refreshPluginCatalogs(activeConnection).then(() => load());
            }}
            layout={{ paddingHorizontal: 10, justifyContent: "center", borderWidth: 1 }}
            style={{ background: theme.card, borderColor: theme.border, cornerRadius: 8 }}
          >
            <Text fontSize={12} color={theme.foreground}>Refresh</Text>
          </Pressable>
        </View>
        {filtered.map((entry) => (
          <View key={entry.id} layout={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", padding: 10, borderWidth: 1, gap: 8 }} style={{ background: theme.card, borderColor: theme.border, cornerRadius: 10 }}>
            <View layout={{ flex: 1, gap: 2 }}>
              <Text fontSize={13} fontWeight="semibold" color={theme.foreground}>{entry.name} ({entry.kind})</Text>
              {entry.description ? <Text fontSize={11} color={theme.muted}>{entry.description}</Text> : null}
            </View>
            <Pressable
              disabled={busy || !activeConnection || entry.installed}
              onPress={() => {
                if (!activeConnection) return;
                setBusy(true);
                void installCatalogPlugin(activeConnection, { id: entry.id, catalogId: entry.catalogId }).then((ok) => {
                  setStatus(ok ? `Installed ${entry.name}` : `Failed to install ${entry.name}`);
                  void load();
                });
              }}
              layout={{ paddingHorizontal: 10, paddingVertical: 6 }}
              style={{ background: entry.installed ? theme.subtle : theme.primary, cornerRadius: 8 }}
            >
              <Text fontSize={12} fontWeight="semibold" color={entry.installed ? theme.muted : theme.primaryForeground}>
                {entry.installed ? "Installed" : "Install"}
              </Text>
            </Pressable>
          </View>
        ))}
        {modules.length > 0 ? (
          <View layout={{ gap: 6 }}>
            <Text fontSize={12} fontWeight="semibold" color={theme.muted}>Built-in Modules</Text>
            {modules.map((mod) => (
              <View key={mod.id} layout={{ flexDirection: "row", justifyContent: "space-between", alignItems: "center", padding: 8, borderWidth: 1 }} style={{ background: theme.card, borderColor: theme.border, cornerRadius: 8 }}>
                <Pressable onPress={() => void openPrefs(mod.id)} layout={{ flex: 1 }}>
                  <Text fontSize={12} fontWeight="medium" color={theme.foreground}>{mod.title || mod.id}</Text>
                </Pressable>
                <Pressable
                  onPress={() => liveExtClient && void liveExtClient.setModuleEnabled(mod.id, !mod.enabled).then(() => load())}
                  layout={{ paddingHorizontal: 8, paddingVertical: 4 }}
                  style={{ background: mod.enabled ? theme.primary : theme.subtle, cornerRadius: 6 }}
                >
                  <Text fontSize={11} color={mod.enabled ? theme.primaryForeground : theme.muted}>
                    {mod.enabled ? "On" : "Off"}
                  </Text>
                </Pressable>
              </View>
            ))}
          </View>
        ) : null}
        {selectedPluginId && pluginPrefs.length > 0 ? (
          <View layout={{ gap: 6 }}>
            <Text fontSize={12} fontWeight="semibold" color={theme.muted}>Preferences ({selectedPluginId})</Text>
            {pluginPrefs.map((pref) => (
              <Text key={pref.key} fontSize={12} color={theme.foreground}>
                {pref.label}: {String(pref.value ?? "")}
              </Text>
            ))}
          </View>
        ) : null}
      </View>
    </GroupedSection>
  );
}

export interface MobileThemeStudioSectionProps {
  readonly connection?: MobileServerConnection | null;
}

const RADIUS_OPTIONS = [0, 8, 14, 22] as const;
const DENSITY_OPTIONS: readonly ThemeStudioDensity[] = ["compact", "comfortable", "spacious"];

export function MobileThemeStudioSection({ connection }: MobileThemeStudioSectionProps) {
  const theme = useTheme();
  const activeConnection = connection ?? mobileExtensionHost.getLastConnection();
  const [surface, setSurface] = useState("#1a1b26");
  const [accent, setAccent] = useState("#7aa2f7");
  const [surfaceAlt, setSurfaceAlt] = useState("#24283b");
  const [mode, setMode] = useState<"dark" | "light">("dark");
  const [radius, setRadius] = useState<number>(14);
  const [density, setDensity] = useState<ThemeStudioDensity>("comfortable");
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState<string | null>(null);

  const preview = useMemo(
    () => deriveWcagThemePreview(surface, accent, mode, surfaceAlt.trim() || undefined),
    [surface, accent, mode, surfaceAlt],
  );

  const handleApply = useCallback(async () => {
    setBusy(true);
    setStatus(null);
    try {
      const result = await applyAndSyncDerivedTheme(activeConnection, { surface, accent, surfaceAlt, mode, radius, density });
      setStatus(result.syncedToServer ? "Applied to Phone & Web" : "Applied locally on device (offline)");
    } finally {
      setBusy(false);
    }
  }, [accent, activeConnection, density, mode, radius, surface, surfaceAlt]);

  return (
    <GroupedSection title="WCAG 2-Token Theme Studio" footer={status ?? "Derives a full WCAG 4.5:1 AA palette from surface + accent."}>
      <View layout={{ flexDirection: "column", gap: 10, padding: 14 }}>
        <ScrollView layout={{ flexDirection: "row" }}>
          <View layout={{ flexDirection: "row", gap: 6 }}>
            {THEME_STUDIO_PRESETS.map((preset) => (
              <Pressable
                key={preset.id}
                onPress={() => {
                  setSurface(preset.surface);
                  setAccent(preset.accent);
                  setSurfaceAlt(preset.surfaceAlt ?? "");
                  setMode(preset.mode);
                  setStatus(`Loaded ${preset.name} seed`);
                }}
                layout={{ flexDirection: "row", alignItems: "center", gap: 6, paddingHorizontal: 10, paddingVertical: 6, borderWidth: 1 }}
                style={{ background: theme.card, borderColor: theme.border, cornerRadius: 999 }}
              >
                <View layout={{ width: 10, height: 10 }} style={{ background: preset.accent, cornerRadius: 999 }} />
                <Text fontSize={12} color={theme.foreground}>{preset.name}</Text>
              </Pressable>
            ))}
          </View>
        </ScrollView>
        <View layout={{ flexDirection: "row", gap: 6 }}>
          <TextInput value={surface} onChangeText={setSurface} placeholder="Surface #hex" layout={{ flex: 1, padding: 8, borderWidth: 1 }} style={{ borderColor: theme.border, cornerRadius: 8 }} />
          <TextInput value={accent} onChangeText={setAccent} placeholder="Accent #hex" layout={{ flex: 1, padding: 8, borderWidth: 1 }} style={{ borderColor: theme.border, cornerRadius: 8 }} />
        </View>
        <View layout={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
          {(["dark", "light"] as const).map((m) => (
            <Pressable key={m} onPress={() => setMode(m)} layout={{ paddingHorizontal: 10, paddingVertical: 6 }} style={{ background: mode === m ? theme.primary : theme.card, cornerRadius: 8 }}>
              <Text fontSize={12} color={mode === m ? theme.primaryForeground : theme.foreground}>{m}</Text>
            </Pressable>
          ))}
          {RADIUS_OPTIONS.map((r) => (
            <Pressable key={r} onPress={() => setRadius(r)} layout={{ paddingHorizontal: 8, paddingVertical: 6 }} style={{ background: radius === r ? theme.primary : theme.card, cornerRadius: 8 }}>
              <Text fontSize={12} color={radius === r ? theme.primaryForeground : theme.foreground}>{r}px</Text>
            </Pressable>
          ))}
          {DENSITY_OPTIONS.map((d) => (
            <Pressable key={d} onPress={() => setDensity(d)} layout={{ paddingHorizontal: 8, paddingVertical: 6 }} style={{ background: density === d ? theme.primary : theme.card, cornerRadius: 8 }}>
              <Text fontSize={12} color={density === d ? theme.primaryForeground : theme.foreground}>{d}</Text>
            </Pressable>
          ))}
        </View>
        <Text fontSize={12} color={preview.contrast.aaPassed ? theme.online : theme.dangerForeground}>
          WCAG AA {preview.contrast.aaPassed ? "PASS" : "CHECK"} · text {preview.contrast.textOnSurface}:1 · accent {preview.contrast.accentOnSurface}:1
        </Text>
        <View layout={{ flexDirection: "row", gap: 8 }}>
          <Pressable disabled={busy} onPress={() => void handleApply()} layout={{ flex: 1, padding: 10, alignItems: "center" }} style={{ background: theme.primary, cornerRadius: 10 }}>
            <Text fontSize={13} fontWeight="semibold" color={theme.primaryForeground}>
              {busy ? "Applying..." : "Apply to Phone & Web"}
            </Text>
          </Pressable>
          <Pressable
            onPress={() => {
              mobileExtensionHost.setActiveThemeOverlay(null);
              setStatus("Reset custom theme overlay");
            }}
            layout={{ paddingHorizontal: 12, justifyContent: "center", borderWidth: 1 }}
            style={{ background: theme.card, borderColor: theme.border, cornerRadius: 10 }}
          >
            <Text fontSize={12} color={theme.foreground}>Reset</Text>
          </Pressable>
        </View>
      </View>
    </GroupedSection>
  );
}
