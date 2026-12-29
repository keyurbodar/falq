import {
  type BuiltinModuleInfo,
  createLiveExtClient,
  resolvePluginPreferences,
  type ResolvedPluginPreference,
} from "@falq/client-runtime/falq/liveExtClient";
import {
  type DerivedThemePreview,
  deriveWcagThemePreview,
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

// ---- Git Plugin Catalogs ----

export interface PluginCatalogSource {
  readonly id: string;
  readonly name: string;
  readonly url: string;
  readonly ref: string;
  readonly updatedAt?: string;
}

export interface PluginCatalogEntry {
  readonly id: string;
  readonly name: string;
  readonly description: string;
  readonly kind: "plugin" | "mode" | "theme";
  readonly catalogId?: string;
  readonly version?: string;
  readonly installed: boolean;
}

export interface PluginCatalogsResponse {
  readonly catalogs: readonly PluginCatalogSource[];
  readonly entries: readonly PluginCatalogEntry[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asString(value: unknown, fallback = ""): string {
  return typeof value === "string" ? value : fallback;
}

function normalizeBase(url: string): string {
  return url.trim().replace(/\/+$/, "");
}

function authHeaders(bearerToken?: string | null): Record<string, string> {
  const headers: Record<string, string> = {
    Accept: "application/json",
    "Content-Type": "application/json",
  };
  const token = bearerToken?.trim();
  if (token) headers["Authorization"] = `Bearer ${token}`;
  return headers;
}

export function parsePluginCatalogsResponse(raw: unknown): PluginCatalogsResponse {
  if (!isRecord(raw)) return { catalogs: [], entries: [] };
  const rawCatalogs = Array.isArray(raw.catalogs) ? raw.catalogs : [];
  const catalogs: PluginCatalogSource[] = [];
  const entries: PluginCatalogEntry[] = [];

  for (const c of rawCatalogs) {
    if (!isRecord(c)) continue;
    const url = asString(c.git_url ?? c.url).trim();
    const id = asString(c.id, url || `catalog-${catalogs.length + 1}`).trim();
    if (!id) continue;
    catalogs.push({
      id,
      name: asString(c.name, id),
      url,
      ref: asString(c.git_ref ?? c.ref, "main"),
      ...(typeof c.updated_at === "string" ? { updatedAt: c.updated_at } : {}),
    });
    if (Array.isArray(c.entries)) {
      for (const e of c.entries) {
        const parsed = parseCatalogEntry(e, id);
        if (parsed) entries.push(parsed);
      }
    }
  }

  const topEntries = Array.isArray(raw.entries)
    ? raw.entries
    : Array.isArray(raw.plugins)
      ? raw.plugins
      : [];
  const seen = new Set(entries.map((e) => e.id));
  for (const e of topEntries) {
    const parsed = parseCatalogEntry(e);
    if (parsed && !seen.has(parsed.id)) {
      seen.add(parsed.id);
      entries.push(parsed);
    }
  }

  return { catalogs, entries };
}

function parseCatalogEntry(raw: unknown, fallbackCatalogId?: string): PluginCatalogEntry | null {
  if (!isRecord(raw)) return null;
  const id = asString(raw.id).trim();
  if (!id) return null;
  const rawKind = asString(raw.kind ?? raw.type, "plugin").toLowerCase();
  const kind: PluginCatalogEntry["kind"] =
    rawKind === "mode" ? "mode" : rawKind === "theme" ? "theme" : "plugin";
  const catalogId = asString(raw.catalog_id ?? raw.catalogId, fallbackCatalogId ?? "").trim();
  const version = asString(raw.version).trim();
  return {
    id,
    name: asString(raw.name, id),
    description: asString(raw.description),
    kind,
    ...(catalogId ? { catalogId } : {}),
    ...(version ? { version } : {}),
    installed: Boolean(raw.installed),
  };
}

export async function fetchPluginCatalogs(
  connection: MobileServerConnection,
): Promise<PluginCatalogsResponse> {
  const base = normalizeBase(connection.httpBaseUrl);
  if (!base) return { catalogs: [], entries: [] };
  const fetcher = connection.fetchFn ?? platformFetch;
  const res = await fetcher(`${base}/api/v1/plugins/catalogs`, {
    method: "GET",
    headers: authHeaders(connection.bearerToken),
  });
  if (!res.ok) return { catalogs: [], entries: [] };
  return parsePluginCatalogsResponse(await res.json());
}

export async function addPluginCatalog(
  connection: MobileServerConnection,
  input: { readonly url: string; readonly ref?: string },
): Promise<boolean> {
  const base = normalizeBase(connection.httpBaseUrl);
  const url = input.url.trim();
  if (!base || !url) return false;
  const fetcher = connection.fetchFn ?? platformFetch;
  const res = await fetcher(`${base}/api/v1/plugins/catalogs`, {
    method: "POST",
    headers: authHeaders(connection.bearerToken),
    body: JSON.stringify({
      git_url: url,
      ...(input.ref?.trim() ? { git_ref: input.ref.trim() } : {}),
    }),
  });
  return res.ok;
}

export async function refreshPluginCatalogs(connection: MobileServerConnection): Promise<boolean> {
  const base = normalizeBase(connection.httpBaseUrl);
  if (!base) return false;
  const fetcher = connection.fetchFn ?? platformFetch;
  const res = await fetcher(`${base}/api/v1/plugins/catalogs/refresh`, {
    method: "POST",
    headers: authHeaders(connection.bearerToken),
    body: "{}",
  });
  return res.ok;
}

export async function installCatalogPlugin(
  connection: MobileServerConnection,
  input: { readonly id: string; readonly catalogId?: string },
): Promise<boolean> {
  const base = normalizeBase(connection.httpBaseUrl);
  if (!base || !input.id.trim()) return false;
  const fetcher = connection.fetchFn ?? platformFetch;
  const res = await fetcher(`${base}/api/v1/plugins/catalogs/install`, {
    method: "POST",
    headers: authHeaders(connection.bearerToken),
    body: JSON.stringify({
      plugin_id: input.id.trim(),
      ...(input.catalogId ? { catalog_id: input.catalogId } : {}),
    }),
  });
  if (res.ok) {
    void mobileExtensionHost.refresh({ immediate: true });
  }
  return res.ok;
}

export interface MobilePluginCatalogSectionProps {
  readonly connection?: MobileServerConnection | null;
}

/**
 * Native Android Git Plugin Catalogs section:
 * - Lists & refreshes Git plugin catalogs (`GET /api/v1/plugins/catalogs`)
 * - Adds new Git catalog URL + ref (`POST /api/v1/plugins/catalogs`)
 * - Searches available plugins / Modes / themes and 1-tap installs with live zero-reload hot-swap
 */
export function MobilePluginCatalogSection({ connection }: MobilePluginCatalogSectionProps) {
  const theme = useTheme();
  const activeConnection = connection ?? mobileExtensionHost.getLastConnection();
  const [data, setData] = useState<PluginCatalogsResponse>({ catalogs: [], entries: [] });
  const [catalogUrl, setCatalogUrl] = useState("");
  const [catalogRef, setCatalogRef] = useState("main");
  const [search, setSearch] = useState("");
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState<string | null>(null);

  const load = useCallback(async () => {
    if (!activeConnection) return;
    setBusy(true);
    try {
      const next = await fetchPluginCatalogs(activeConnection);
      setData(next);
    } finally {
      setBusy(false);
    }
  }, [activeConnection]);

  useEffect(() => {
    void load();
  }, [load]);

  const [modules, setModules] = useState<readonly BuiltinModuleInfo[]>([]);
  const [pluginSources, setPluginSources] = useState<readonly Record<string, unknown>[]>([]);
  const [selectedPluginId, setSelectedPluginId] = useState<string | null>(null);
  const [pluginPrefs, setPluginPrefs] = useState<readonly ResolvedPluginPreference[]>([]);
  const [prefDrafts, setPrefDrafts] = useState<Readonly<Record<string, string>>>({});

  const liveExtClient = useMemo(() => {
    if (!activeConnection || !normalizeBase(activeConnection.httpBaseUrl)) return null;
    const base = normalizeBase(activeConnection.httpBaseUrl);
    const tok = activeConnection.bearerToken?.trim();
    return createLiveExtClient({
      baseUrl: base,
      authHeader: () => (tok ? `Bearer ${tok}` : null),
      fetchImpl: activeConnection.fetchFn ?? platformFetch,
    });
  }, [activeConnection]);

  useEffect(() => {
    if (!liveExtClient) return;
    let cancelled = false;
    void Promise.all([
      liveExtClient.listBuiltinModules().catch(() => null),
      liveExtClient.listPluginSources().catch(() => null),
    ]).then(([modsRes, srcsRes]) => {
      if (cancelled) return;
      if (modsRes?.ok) setModules(modsRes.modules);
      if (srcsRes?.ok) setPluginSources(srcsRes.sources);
    });
    return () => {
      cancelled = true;
    };
  }, [liveExtClient]);

  const handleToggleModule = useCallback(
    async (mod: BuiltinModuleInfo) => {
      if (!liveExtClient) return;
      setBusy(true);
      try {
        const res = await liveExtClient.toggleBuiltinModule(mod.id, !mod.enabled);
        if (res.ok) {
          setModules((prev) => prev.map((m) => (m.id === mod.id ? res.module : m)));
        }
      } finally {
        setBusy(false);
      }
    },
    [liveExtClient],
  );

  const handleOpenPluginPrefs = useCallback(
    async (pluginId: string) => {
      if (!liveExtClient) return;
      setSelectedPluginId(pluginId);
      const res = await liveExtClient.getPluginPreferences(pluginId).catch(() => null);
      if (res?.ok) {
        const resolved = resolvePluginPreferences(res.schema, res.values);
        setPluginPrefs(resolved);
        const drafts: Record<string, string> = {};
        for (const p of resolved) {
          drafts[p.key] = p.kind === "secret" ? "" : String(p.value ?? "");
        }
        setPrefDrafts(drafts);
      }
    },
    [liveExtClient],
  );

  const handleUpdatePluginSource = useCallback(
    async (pluginId: string) => {
      if (!liveExtClient) return;
      setBusy(true);
      setStatus(null);
      try {
        const res = await liveExtClient.updatePluginSource(pluginId);
        if (res.ok) {
          setStatus(
            res.updated
              ? `Updated ${pluginId} (${res.old_sha || "none"} → ${res.new_sha})`
              : `${pluginId} up to date (${res.docs_count} docs)`,
          );
          const refreshed = await liveExtClient.listPluginSources().catch(() => null);
          if (refreshed?.ok) setPluginSources(refreshed.sources);
        } else {
          setStatus(`Failed to update ${pluginId}`);
        }
      } finally {
        setBusy(false);
      }
    },
    [liveExtClient],
  );

  const handleSavePrefValue = useCallback(
    async (pluginId: string, pref: ResolvedPluginPreference, rawValue: unknown) => {
      if (!liveExtClient) return;
      let nextVal = rawValue;
      if (pref.kind === "number") {
        const num = Number(rawValue);
        if (!Number.isFinite(num)) {
          setStatus(`Invalid number for ${pref.label}`);
          return;
        }
        nextVal = num;
      }
      const res = await liveExtClient.patchPluginPreferences(pluginId, { [pref.key]: nextVal });
      if (res.ok) {
        const resolved = resolvePluginPreferences(res.schema, res.values);
        setPluginPrefs(resolved);
        setStatus(`Saved ${pref.label}`);
      }
    },
    [liveExtClient],
  );

  const filteredEntries = useMemo(() => {
    const q = search.trim().toLowerCase();
    if (!q) return data.entries;
    return data.entries.filter(
      (e) =>
        e.name.toLowerCase().includes(q) ||
        e.id.toLowerCase().includes(q) ||
        e.description.toLowerCase().includes(q) ||
        e.kind.includes(q),
    );
  }, [data.entries, search]);

  const handleAddCatalog = useCallback(async () => {
    if (!activeConnection || !catalogUrl.trim()) return;
    setBusy(true);
    setStatus(null);
    try {
      const ok = await addPluginCatalog(activeConnection, {
        url: catalogUrl,
        ref: catalogRef,
      });
      if (ok) {
        setCatalogUrl("");
        setStatus("Catalog added");
        await load();
      } else {
        setStatus("Failed to add catalog");
      }
    } finally {
      setBusy(false);
    }
  }, [activeConnection, catalogRef, catalogUrl, load]);

  const handleRefresh = useCallback(async () => {
    if (!activeConnection) return;
    setBusy(true);
    setStatus(null);
    try {
      const ok = await refreshPluginCatalogs(activeConnection);
      await load();
      setStatus(ok ? "Catalogs refreshed" : "Refresh failed");
    } finally {
      setBusy(false);
    }
  }, [activeConnection, load]);

  const handleInstall = useCallback(
    async (entry: PluginCatalogEntry) => {
      if (!activeConnection) return;
      setBusy(true);
      setStatus(null);
      try {
        const ok = await installCatalogPlugin(activeConnection, {
          id: entry.id,
          ...(entry.catalogId ? { catalogId: entry.catalogId } : {}),
        });
        if (ok) {
          setStatus(`Installed ${entry.name} (hot-swapped)`);
          await load();
        } else {
          setStatus(`Failed to install ${entry.name}`);
        }
      } finally {
        setBusy(false);
      }
    },
    [activeConnection, load],
  );

  return (
    <GroupedSection
      title="Plugin Catalogs"
      footer={
        status ??
        `${data.catalogs.length} catalog${data.catalogs.length === 1 ? "" : "s"} · ${data.entries.length} available`
      }
    >
      <View layout={{ flexDirection: "column", gap: 10, padding: 14 }}>
        <View layout={{ flexDirection: "row", gap: 8 }}>
          <TextInput
            defaultValue={catalogUrl}
            placeholder="https://github.com/org/falq-catalog.git"
            onTextChanged={(e) => setCatalogUrl(e.text)}
            layout={{ flex: 2, height: 40, paddingHorizontal: 10, borderWidth: 1 }}
            style={{
              background: theme.inputBackground,
              borderColor: theme.inputBorder,
              cornerRadius: 10,
            }}
          />
          <TextInput
            defaultValue={catalogRef}
            placeholder="main"
            onTextChanged={(e) => setCatalogRef(e.text)}
            layout={{ flex: 1, height: 40, paddingHorizontal: 10, borderWidth: 1 }}
            style={{
              background: theme.inputBackground,
              borderColor: theme.inputBorder,
              cornerRadius: 10,
            }}
          />
        </View>

        <View layout={{ flexDirection: "row", gap: 8 }}>
          <Pressable
            disabled={busy || !activeConnection || !catalogUrl.trim()}
            onPress={() => void handleAddCatalog()}
            layout={{
              flex: 1,
              paddingVertical: 9,
              alignItems: "center",
              justifyContent: "center",
            }}
            style={{
              background: theme.primary,
              cornerRadius: 10,
              opacity: busy || !activeConnection || !catalogUrl.trim() ? 0.5 : 1,
            }}
          >
            <Text fontSize={12} fontWeight="semibold" color={theme.primaryForeground}>
              Add Git Catalog
            </Text>
          </Pressable>
          <Pressable
            disabled={busy || !activeConnection}
            onPress={() => void handleRefresh()}
            layout={{
              paddingHorizontal: 14,
              paddingVertical: 9,
              alignItems: "center",
              justifyContent: "center",
              borderWidth: 1,
            }}
            style={{
              background: theme.card,
              borderColor: theme.border,
              cornerRadius: 10,
              opacity: busy || !activeConnection ? 0.5 : 1,
            }}
          >
            <Text fontSize={12} fontWeight="semibold" color={theme.foreground}>
              Refresh
            </Text>
          </Pressable>
        </View>

        <TextInput
          defaultValue={search}
          placeholder="Search plugins, Modes, themes..."
          onTextChanged={(e) => setSearch(e.text)}
          layout={{ height: 38, paddingHorizontal: 10, borderWidth: 1 }}
          style={{
            background: theme.inputBackground,
            borderColor: theme.inputBorder,
            cornerRadius: 10,
          }}
        />

        {filteredEntries.length === 0 ? (
          <Text fontSize={12} color={theme.muted}>
            {activeConnection
              ? "No catalog plugins match your search."
              : "Connect to a Falq server to browse Git plugin catalogs."}
          </Text>
        ) : (
          <View layout={{ flexDirection: "column", gap: 8 }}>
            {filteredEntries.map((entry) => (
              <View
                key={`${entry.catalogId ?? "default"}:${entry.id}`}
                layout={{
                  flexDirection: "row",
                  alignItems: "center",
                  justifyContent: "space-between",
                  gap: 10,
                  padding: 10,
                  borderWidth: 1,
                }}
                style={{
                  background: theme.card,
                  borderColor: theme.borderSubtle,
                  cornerRadius: 12,
                }}
              >
                <View layout={{ flex: 1, gap: 2 }}>
                  <Text fontSize={13} fontWeight="semibold" color={theme.foreground}>
                    {entry.name}
                  </Text>
                  <Text fontSize={11} color={theme.muted} numberOfLines={2}>
                    {`${entry.kind.toUpperCase()}${entry.version ? ` · v${entry.version}` : ""}${entry.description ? ` — ${entry.description}` : ""}`}
                  </Text>
                </View>
                <Pressable
                  disabled={busy || entry.installed}
                  onPress={() => void handleInstall(entry)}
                  layout={{ paddingHorizontal: 12, paddingVertical: 7 }}
                  style={{
                    background: entry.installed ? theme.subtle : theme.primary,
                    cornerRadius: 999,
                    opacity: busy ? 0.5 : 1,
                  }}
                >
                  <Text
                    fontSize={11}
                    fontWeight="semibold"
                    color={entry.installed ? theme.muted : theme.primaryForeground}
                  >
                    {entry.installed ? "Installed" : "Install"}
                  </Text>
                </Pressable>
              </View>
            ))}
          </View>
        )}

        {modules.length > 0 && (
          <View layout={{ flexDirection: "column", gap: 6, marginTop: 10 }}>
            <Text fontSize={12} fontWeight="semibold" color={theme.foreground}>
              Built-in Falq Modules
            </Text>
            {modules.map((mod) => (
              <View
                key={mod.id}
                layout={{
                  flexDirection: "row",
                  alignItems: "center",
                  justifyContent: "space-between",
                  gap: 8,
                  padding: 8,
                  borderWidth: 1,
                }}
                style={{
                  background: theme.card,
                  borderColor: theme.borderSubtle,
                  cornerRadius: 10,
                }}
              >
                <View layout={{ flex: 1, gap: 2 }}>
                  <Text fontSize={12} fontWeight="semibold" color={theme.foreground}>
                    {mod.title}
                  </Text>
                  <Text fontSize={10} color={theme.muted} numberOfLines={2}>
                    {`${mod.category} · in_use=${mod.in_use} — ${mod.description}`}
                  </Text>
                </View>
                <Pressable
                  disabled={busy}
                  onPress={() => void handleToggleModule(mod)}
                  layout={{ paddingHorizontal: 10, paddingVertical: 6 }}
                  style={{
                    background: mod.enabled ? theme.primary : theme.subtle,
                    cornerRadius: 999,
                  }}
                >
                  <Text
                    fontSize={10}
                    fontWeight="semibold"
                    color={mod.enabled ? theme.primaryForeground : theme.muted}
                  >
                    {mod.enabled ? "ON" : "OFF"}
                  </Text>
                </Pressable>
              </View>
            ))}
          </View>
        )}

        {pluginSources.length > 0 && (
          <View layout={{ flexDirection: "column", gap: 6, marginTop: 10 }}>
            <Text fontSize={12} fontWeight="semibold" color={theme.foreground}>
              Installed Plugin Sources & Preferences
            </Text>
            {pluginSources.map((src) => {
              const pid = String(src.plugin_id ?? "");
              const sha = String(src.pinned_sha ?? "");
              return (
                <View
                  key={pid}
                  layout={{
                    flexDirection: "row",
                    alignItems: "center",
                    justifyContent: "space-between",
                    gap: 8,
                    padding: 8,
                    borderWidth: 1,
                  }}
                  style={{
                    background: theme.card,
                    borderColor: theme.borderSubtle,
                    cornerRadius: 10,
                  }}
                >
                  <View layout={{ flex: 1, gap: 2 }}>
                    <Text fontSize={12} fontWeight="semibold" color={theme.foreground}>
                      {pid}
                    </Text>
                    <Text fontSize={10} color={theme.muted}>
                      {`${String(src.source_kind ?? "folder")} · api ${String(src.api_range ?? "^1")}${sha ? ` · ${sha}` : ""}`}
                    </Text>
                  </View>
                  <View layout={{ flexDirection: "row", gap: 6 }}>
                    <Pressable
                      disabled={busy}
                      onPress={() => void handleUpdatePluginSource(pid)}
                      layout={{ paddingHorizontal: 10, paddingVertical: 6 }}
                      style={{ background: theme.subtle, cornerRadius: 999 }}
                    >
                      <Text fontSize={10} fontWeight="semibold" color={theme.foreground}>
                        Update
                      </Text>
                    </Pressable>
                    <Pressable
                      onPress={() => void handleOpenPluginPrefs(pid)}
                      layout={{ paddingHorizontal: 10, paddingVertical: 6 }}
                      style={{ background: theme.subtle, cornerRadius: 999 }}
                    >
                      <Text fontSize={10} fontWeight="semibold" color={theme.foreground}>
                        Prefs
                      </Text>
                    </Pressable>
                  </View>
                </View>
              );
            })}
            {selectedPluginId !== null && pluginPrefs.length > 0 && (
              <View layout={{ flexDirection: "column", gap: 6, marginTop: 4 }}>
                <Text fontSize={11} fontWeight="semibold" color={theme.muted}>
                  {`Preferences: ${selectedPluginId}`}
                </Text>
                {pluginPrefs.map((pref) => (
                  <View
                    key={`${selectedPluginId}:${pref.key}`}
                    layout={{
                      flexDirection: "column",
                      gap: 6,
                      padding: 8,
                      borderWidth: 1,
                    }}
                    style={{
                      background: theme.card,
                      borderColor: theme.borderSubtle,
                      cornerRadius: 8,
                    }}
                  >
                    <View
                      layout={{
                        flexDirection: "row",
                        alignItems: "center",
                        justifyContent: "space-between",
                        gap: 8,
                      }}
                    >
                      <View layout={{ flex: 1 }}>
                        <Text fontSize={11} color={theme.foreground}>
                          {pref.label}
                        </Text>
                        <Text fontSize={10} color={theme.muted}>
                          {pref.kind === "secret"
                            ? String(pref.value ?? "").length > 0
                              ? "••••••••"
                              : "(unset)"
                            : String(pref.value ?? "")}
                        </Text>
                      </View>
                      {pref.kind === "boolean" && (
                        <Pressable
                          onPress={() =>
                            void handleSavePrefValue(selectedPluginId, pref, !Boolean(pref.value))
                          }
                          layout={{ paddingHorizontal: 10, paddingVertical: 5 }}
                          style={{
                            background: pref.value ? theme.primary : theme.subtle,
                            cornerRadius: 999,
                          }}
                        >
                          <Text
                            fontSize={10}
                            color={pref.value ? theme.primaryForeground : theme.muted}
                          >
                            {pref.value ? "ON" : "OFF"}
                          </Text>
                        </Pressable>
                      )}
                    </View>
                    {pref.kind === "select" && pref.options.length > 0 && (
                      <View layout={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
                        {pref.options.map((opt) => {
                          const active = String(pref.value ?? "") === opt;
                          return (
                            <Pressable
                              key={opt}
                              onPress={() => void handleSavePrefValue(selectedPluginId, pref, opt)}
                              layout={{ paddingHorizontal: 9, paddingVertical: 4 }}
                              style={{
                                background: active ? theme.primary : theme.subtle,
                                cornerRadius: 999,
                              }}
                            >
                              <Text
                                fontSize={10}
                                color={active ? theme.primaryForeground : theme.foreground}
                              >
                                {opt}
                              </Text>
                            </Pressable>
                          );
                        })}
                      </View>
                    )}
                    {(pref.kind === "string" || pref.kind === "number" || pref.kind === "secret") && (
                      <View layout={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
                        <TextInput
                          defaultValue={prefDrafts[pref.key] ?? ""}
                          placeholder={
                            pref.kind === "secret"
                              ? "Enter new secret..."
                              : pref.kind === "number"
                                ? "Enter number..."
                                : "Enter value..."
                          }
                          onTextChanged={(e) =>
                            setPrefDrafts((prev) => ({ ...prev, [pref.key]: e.text }))
                          }
                          layout={{ flex: 1, height: 34, paddingHorizontal: 8, borderWidth: 1 }}
                          style={{
                            background: theme.inputBackground,
                            borderColor: theme.inputBorder,
                            cornerRadius: 8,
                          }}
                        />
                        <Pressable
                          onPress={() =>
                            void handleSavePrefValue(
                              selectedPluginId,
                              pref,
                              prefDrafts[pref.key] ?? "",
                            )
                          }
                          layout={{ paddingHorizontal: 10, paddingVertical: 7 }}
                          style={{ background: theme.primary, cornerRadius: 8 }}
                        >
                          <Text fontSize={10} fontWeight="semibold" color={theme.primaryForeground}>
                            Save
                          </Text>
                        </Pressable>
                      </View>
                    )}
                  </View>
                ))}
              </View>
            )}
          </View>
        )}
      </View>
    </GroupedSection>
  );
}

// ---- WCAG 2-Token Theme Studio ----

export type ThemeStudioDensity = "compact" | "comfortable" | "spacious";

export interface ThemeStudioPreset {
  readonly id: string;
  readonly name: string;
  readonly surface: string;
  readonly accent: string;
  readonly surfaceAlt?: string;
  readonly mode: "dark" | "light";
}

export const THEME_STUDIO_PRESETS: readonly ThemeStudioPreset[] = [
  { id: "gruvbox", name: "Gruvbox", surface: "#282828", accent: "#fe8019", surfaceAlt: "#32302f", mode: "dark" },
  { id: "tokyo-night", name: "Tokyo Night", surface: "#1a1b26", accent: "#7aa2f7", surfaceAlt: "#24283b", mode: "dark" },
  { id: "nord", name: "Nord", surface: "#2e3440", accent: "#88c0d0", surfaceAlt: "#3b4252", mode: "dark" },
  { id: "rose-pine", name: "Rose Pine", surface: "#191724", accent: "#ebbcba", surfaceAlt: "#1f1d2e", mode: "dark" },
  { id: "catppuccin", name: "Catppuccin", surface: "#1e1e2e", accent: "#cba6f7", surfaceAlt: "#313244", mode: "dark" },
  { id: "solarized", name: "Solarized", surface: "#002b36", accent: "#2aa198", surfaceAlt: "#073642", mode: "dark" },
  { id: "high-contrast", name: "High-Contrast", surface: "#000000", accent: "#38bdf8", surfaceAlt: "#111114", mode: "dark" },
];

export interface ThemeStudioSeedInput {
  readonly surface: string;
  readonly accent: string;
  readonly surfaceAlt?: string;
  readonly mode: "dark" | "light";
  readonly radius?: number;
  readonly density?: ThemeStudioDensity;
  readonly name?: string;
}

/**
 * Converts a WCAG-verified `DerivedThemePreview` into a `MobileThemeSkin` overlay consumable by
 * `activeMobileThemeOverlayAtom` and `mergeThemeOverlayVariables`.
 */
export function buildMobileThemeSkinFromDerived(
  derived: DerivedThemePreview,
  input: ThemeStudioSeedInput,
): MobileThemeSkin {
  const p = derived.palette;
  const tokens: Record<string, string> = {
    "--color-screen": p.screen,
    "--color-drawer": p.screen,
    "--color-header": p.surface,
    "--color-header-foreground": p.text,
    "--color-card": p.surface,
    "--color-grouped-card": p.surface,
    "--color-card-alt": p.elevated,
    "--color-sheet": p.surface,
    "--color-sheet-solid": p.surface,
    "--color-foreground": p.text,
    "--color-foreground-secondary": p.muted,
    "--color-foreground-muted": p.muted,
    "--color-border": p.border,
    "--color-border-subtle": p.border,
    "--color-separator": p.border,
    "--color-primary": p.accent,
    "--color-primary-foreground": p.accentFg,
    "--color-primary-text": p.accent,
    "--color-focus": p.accent,
    "--color-danger-foreground": p.danger,
    "--color-danger": p.diffDel,
    "--color-warning-foreground": p.warning,
  };
  return {
    id: `studio-${input.mode}-${input.surface.replace(/^#/, "")}-${input.accent.replace(/^#/, "")}`,
    name: input.name ?? "Custom Studio Theme",
    tokens,
    [input.mode]: tokens,
    mobile: {
      [input.mode]: tokens,
    },
  };
}

/**
 * Computes WCAG 4.5:1 AA preview locally via `deriveWcagThemePreview` and immediately updates
 * `activeMobileThemeOverlayAtom` via `mobileExtensionHost.setActiveThemeOverlay(...)`.
 */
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

/**
 * Applies the derived 2-token theme locally immediately and persists/syncs it to Phone & Web
 * via `POST /api/v1/theme/derive` with `{ save: true, apply: true }`.
 */
export async function applyAndSyncDerivedTheme(
  connection: MobileServerConnection | null,
  input: ThemeStudioSeedInput,
): Promise<{
  readonly ok: boolean;
  readonly syncedToServer: boolean;
  readonly derived: DerivedThemePreview;
  readonly skin: MobileThemeSkin;
}> {
  const { derived, skin } = applyDerivedThemeOverlayLocally(input);
  if (!connection || !normalizeBase(connection.httpBaseUrl)) {
    return { ok: true, syncedToServer: false, derived, skin };
  }
  const base = normalizeBase(connection.httpBaseUrl);
  const fetcher = connection.fetchFn ?? platformFetch;
  const res = await fetcher(`${base}/api/v1/theme/derive`, {
    method: "POST",
    headers: authHeaders(connection.bearerToken),
    body: JSON.stringify({
      surface: input.surface,
      accent: input.accent,
      ...(input.surfaceAlt?.trim() ? { surface_alt: input.surfaceAlt.trim() } : {}),
      mode: input.mode,
      ...(input.radius !== undefined ? { radius: input.radius } : {}),
      ...(input.density ? { density: input.density } : {}),
      save: true,
      apply: true,
    }),
  });
  return { ok: true, syncedToServer: res.ok, derived, skin };
}

export interface MobileThemeStudioSectionProps {
  readonly connection?: MobileServerConnection | null;
}

const RADIUS_OPTIONS = [0, 8, 14, 22] as const;
const DENSITY_OPTIONS: readonly ThemeStudioDensity[] = ["compact", "comfortable", "spacious"];

/**
 * Native Android WCAG 2-Token Theme Studio:
 * - Pick `surface` hex, `accent` hex, optional `surface_alt`, `mode`, `radius`, `density`
 * - Quick-seed presets (Gruvbox, Tokyo Night, Nord, Rose Pine, Catppuccin, Solarized, High-Contrast)
 * - Live WCAG 4.5:1 AA contrast score badge + live color swatch preview
 * - 1-tap "Apply to Phone & Web" calling `POST /api/v1/theme/derive` and updating `activeMobileThemeOverlayAtom`
 */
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

  const selectPreset = useCallback((preset: ThemeStudioPreset) => {
    setSurface(preset.surface);
    setAccent(preset.accent);
    setSurfaceAlt(preset.surfaceAlt ?? "");
    setMode(preset.mode);
    setStatus(`Loaded ${preset.name} seed`);
  }, []);

  const handleApply = useCallback(async () => {
    setBusy(true);
    setStatus(null);
    try {
      const result = await applyAndSyncDerivedTheme(activeConnection, {
        surface,
        accent,
        surfaceAlt,
        mode,
        radius,
        density,
      });
      setStatus(
        result.syncedToServer
          ? "Applied to Phone & Web"
          : "Applied locally on device (offline)",
      );
    } finally {
      setBusy(false);
    }
  }, [accent, activeConnection, density, mode, radius, surface, surfaceAlt]);

  const handleReset = useCallback(() => {
    mobileExtensionHost.setActiveThemeOverlay(null);
    setStatus("Reset custom theme overlay");
  }, []);

  const swatches: ReadonlyArray<readonly [string, string]> = [
    ["Screen", preview.palette.screen],
    ["Surface", preview.palette.surface],
    ["Elevated", preview.palette.elevated],
    ["Accent", preview.palette.accent],
    ["Text", preview.palette.text],
    ["Muted", preview.palette.muted],
    ["Success", preview.palette.success],
    ["Danger", preview.palette.danger],
  ];

  return (
    <GroupedSection
      title="WCAG 2-Token Theme Studio"
      footer={status ?? "Derives a full WCAG 4.5:1 AA palette from surface + accent."}
    >
      <View layout={{ flexDirection: "column", gap: 12, padding: 14 }}>
        {/* Quick-seed presets */}
        <ScrollView layout={{ flexDirection: "row" }}>
          <View layout={{ flexDirection: "row", gap: 6 }}>
            {THEME_STUDIO_PRESETS.map((preset) => (
              <Pressable
                key={preset.id}
                onPress={() => selectPreset(preset)}
                layout={{
                  flexDirection: "row",
                  alignItems: "center",
                  gap: 6,
                  paddingHorizontal: 10,
                  paddingVertical: 7,
                  borderWidth: 1,
                }}
                style={{
                  background: theme.card,
                  borderColor: theme.border,
                  cornerRadius: 999,
                }}
              >
                <View
                  layout={{ width: 10, height: 10 }}
                  style={{ background: preset.accent, cornerRadius: 999 }}
                />
                <Text fontSize={12} fontWeight="medium" color={theme.foreground}>
                  {preset.name}
                </Text>
              </Pressable>
            ))}
          </View>
        </ScrollView>

        {/* Hex inputs */}
        <View layout={{ flexDirection: "row", gap: 8 }}>
          <View layout={{ flex: 1, gap: 4 }}>
            <Text fontSize={11} color={theme.muted}>
              Surface Hex
            </Text>
            <TextInput
              defaultValue={surface}
              placeholder="#1a1b26"
              onTextChanged={(e) => setSurface(e.text)}
              layout={{ height: 38, paddingHorizontal: 10, borderWidth: 1 }}
              style={{
                background: theme.inputBackground,
                borderColor: theme.inputBorder,
                cornerRadius: 8,
              }}
            />
          </View>
          <View layout={{ flex: 1, gap: 4 }}>
            <Text fontSize={11} color={theme.muted}>
              Accent Hex
            </Text>
            <TextInput
              defaultValue={accent}
              placeholder="#7aa2f7"
              onTextChanged={(e) => setAccent(e.text)}
              layout={{ height: 38, paddingHorizontal: 10, borderWidth: 1 }}
              style={{
                background: theme.inputBackground,
                borderColor: theme.inputBorder,
                cornerRadius: 8,
              }}
            />
          </View>
          <View layout={{ flex: 1, gap: 4 }}>
            <Text fontSize={11} color={theme.muted}>
              Surface Alt
            </Text>
            <TextInput
              defaultValue={surfaceAlt}
              placeholder="Optional"
              onTextChanged={(e) => setSurfaceAlt(e.text)}
              layout={{ height: 38, paddingHorizontal: 10, borderWidth: 1 }}
              style={{
                background: theme.inputBackground,
                borderColor: theme.inputBorder,
                cornerRadius: 8,
              }}
            />
          </View>
        </View>

        {/* Mode, Radius, Density */}
        <View layout={{ flexDirection: "row", flexWrap: "wrap", gap: 8, alignItems: "center" }}>
          {(["dark", "light"] as const).map((m) => (
            <Pressable
              key={m}
              onPress={() => setMode(m)}
              layout={{ paddingHorizontal: 11, paddingVertical: 6, borderWidth: 1 }}
              style={{
                background: mode === m ? theme.primary : theme.card,
                borderColor: mode === m ? theme.primary : theme.border,
                cornerRadius: 999,
              }}
            >
              <Text
                fontSize={11}
                fontWeight="semibold"
                color={mode === m ? theme.primaryForeground : theme.foreground}
              >
                {m === "dark" ? "Dark" : "Light"}
              </Text>
            </Pressable>
          ))}
          {RADIUS_OPTIONS.map((r) => (
            <Pressable
              key={r}
              onPress={() => setRadius(r)}
              layout={{ paddingHorizontal: 9, paddingVertical: 6, borderWidth: 1 }}
              style={{
                background: radius === r ? theme.primary : theme.card,
                borderColor: radius === r ? theme.primary : theme.border,
                cornerRadius: 999,
              }}
            >
              <Text
                fontSize={11}
                fontWeight="medium"
                color={radius === r ? theme.primaryForeground : theme.foreground}
              >
                {`R${r}`}
              </Text>
            </Pressable>
          ))}
          {DENSITY_OPTIONS.map((d) => (
            <Pressable
              key={d}
              onPress={() => setDensity(d)}
              layout={{ paddingHorizontal: 9, paddingVertical: 6, borderWidth: 1 }}
              style={{
                background: density === d ? theme.primary : theme.card,
                borderColor: density === d ? theme.primary : theme.border,
                cornerRadius: 999,
              }}
            >
              <Text
                fontSize={11}
                fontWeight="medium"
                color={density === d ? theme.primaryForeground : theme.foreground}
              >
                {d}
              </Text>
            </Pressable>
          ))}
        </View>

        {/* Live WCAG 4.5:1 AA badge */}
        <View
          layout={{
            flexDirection: "row",
            alignItems: "center",
            justifyContent: "space-between",
            padding: 10,
            borderWidth: 1,
          }}
          style={{
            background: preview.palette.screen,
            borderColor: preview.palette.border,
            cornerRadius: Math.max(8, radius),
          }}
        >
          <View layout={{ flexDirection: "column", gap: 2 }}>
            <Text fontSize={13} fontWeight="bold" color={preview.palette.text}>
              Live Contrast Preview
            </Text>
            <Text fontSize={11} color={preview.palette.muted}>
              {`Text ${preview.contrast.textOnSurface}:1 · Muted ${preview.contrast.mutedOnSurface}:1 · Accent ${preview.contrast.accentOnSurface}:1`}
            </Text>
          </View>
          <View
            layout={{ paddingHorizontal: 9, paddingVertical: 4 }}
            style={{
              background: preview.contrast.aaPassed ? preview.palette.accent : preview.palette.danger,
              cornerRadius: 999,
            }}
          >
            <Text
              fontSize={11}
              fontWeight="bold"
              color={preview.contrast.aaPassed ? preview.palette.accentFg : "#ffffff"}
            >
              {preview.contrast.aaPassed ? "WCAG AA ✓" : "LOW CONTRAST"}
            </Text>
          </View>
        </View>

        {/* Swatch preview */}
        <View layout={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
          {swatches.map(([label, hex]) => (
            <View
              key={label}
              layout={{
                flexDirection: "row",
                alignItems: "center",
                gap: 5,
                paddingHorizontal: 8,
                paddingVertical: 4,
                borderWidth: 1,
              }}
              style={{ background: theme.card, borderColor: theme.borderSubtle, cornerRadius: 8 }}
            >
              <View
                layout={{ width: 12, height: 12, borderWidth: 1 }}
                style={{ background: hex, borderColor: theme.border, cornerRadius: 4 }}
              />
              <Text fontSize={10} color={theme.muted}>
                {label}
              </Text>
            </View>
          ))}
        </View>

        {/* Actions */}
        <View layout={{ flexDirection: "row", gap: 8 }}>
          <Pressable
            disabled={busy}
            onPress={() => void handleApply()}
            layout={{
              flex: 1,
              paddingVertical: 11,
              minHeight: 44,
              alignItems: "center",
              justifyContent: "center",
            }}
            style={{ background: theme.primary, cornerRadius: 12, opacity: busy ? 0.5 : 1 }}
          >
            <Text fontSize={13} fontWeight="semibold" color={theme.primaryForeground}>
              Apply to Phone & Web
            </Text>
          </Pressable>
          <Pressable
            onPress={handleReset}
            layout={{
              paddingHorizontal: 14,
              paddingVertical: 11,
              minHeight: 44,
              alignItems: "center",
              justifyContent: "center",
              borderWidth: 1,
            }}
            style={{ background: theme.card, borderColor: theme.border, cornerRadius: 12 }}
          >
            <Text fontSize={12} fontWeight="semibold" color={theme.foreground}>
              Reset
            </Text>
          </Pressable>
        </View>
      </View>
    </GroupedSection>
  );
}
