import {
  type FalqClient,
  makeFalqClient,
  type PluginCatalogEntry,
  type PluginCatalogSource,
} from "@falq/client-runtime/falq";
import type { EnvironmentId } from "@falq/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import {
  DownloadIcon,
  GitBranchIcon,
  PackageIcon,
  PaletteIcon,
  PlusIcon,
  RefreshCwIcon,
  SearchIcon,
  SparklesIcon,
  Trash2Icon,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useState } from "react";

import { resolveFalqEnvironmentTarget } from "~/state/falqClient";

export interface PluginCatalogSettingsProps {
  readonly environmentId?: EnvironmentId | null;
  readonly client?: FalqClient;
  readonly onInstalled?: (entry: PluginCatalogEntry) => void;
  readonly className?: string;
}

type KindFilter = "all" | "plugin" | "mode" | "theme";

export function PluginCatalogSettings({
  environmentId,
  client: injectedClient,
  onInstalled,
  className = "",
}: PluginCatalogSettingsProps) {
  const [catalogs, setCatalogs] = useState<ReadonlyArray<PluginCatalogSource>>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [urlInput, setUrlInput] = useState("");
  const [refInput, setRefInput] = useState("main");
  const [searchQuery, setSearchQuery] = useState("");
  const [kindFilter, setKindFilter] = useState<KindFilter>("all");
  const [busyId, setBusyId] = useState<string | null>(null);

  const getClient = useCallback(async (): Promise<FalqClient | null> => {
    if (injectedClient) return injectedClient;
    const target = await resolveFalqEnvironmentTarget(environmentId);
    if (!target) return null;
    return makeFalqClient(target);
  }, [environmentId, injectedClient]);

  const loadCatalogs = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const client = await getClient();
      if (!client) {
        setError("No active Falq server connection.");
        return;
      }
      const res = await Effect.runPromise(client.pluginCatalogsList());
      setCatalogs(Array.isArray(res.catalogs) ? (res.catalogs as PluginCatalogSource[]) : []);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to load plugin catalogs.");
    } finally {
      setLoading(false);
    }
  }, [getClient]);

  useEffect(() => {
    void loadCatalogs();
  }, [loadCatalogs]);

  const handleAddCatalog = async () => {
    const url = urlInput.trim();
    if (!url) return;
    setBusyId("add");
    setError(null);
    try {
      const client = await getClient();
      if (!client) return;
      await Effect.runPromise(
        client.pluginCatalogAdd({ url, ref: refInput.trim() || "main" }),
      );
      setUrlInput("");
      await loadCatalogs();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to add catalog.");
    } finally {
      setBusyId(null);
    }
  };

  const handleRemoveCatalog = async (id: string) => {
    setBusyId(`rm:${id}`);
    setError(null);
    try {
      const client = await getClient();
      if (!client) return;
      await Effect.runPromise(client.pluginCatalogRemove(id));
      await loadCatalogs();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to remove catalog.");
    } finally {
      setBusyId(null);
    }
  };

  const handleRefresh = async (id?: string) => {
    setBusyId(id ? `refresh:${id}` : "refresh:all");
    setError(null);
    try {
      const client = await getClient();
      if (!client) return;
      await Effect.runPromise(client.pluginCatalogsRefresh(id ? { id } : {}));
      await loadCatalogs();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to refresh catalogs.");
    } finally {
      setBusyId(null);
    }
  };

  const handleInstall = async (catalogId: string, entry: PluginCatalogEntry) => {
    setBusyId(`install:${catalogId}:${entry.id}`);
    setError(null);
    try {
      const client = await getClient();
      if (!client) return;
      await Effect.runPromise(
        client.pluginCatalogInstall({
          catalog_id: catalogId,
          entry_id: entry.id,
          kind: entry.kind,
        }),
      );
      onInstalled?.(entry);
      await loadCatalogs();
    } catch (err) {
      setError(err instanceof Error ? err.message : `Failed to install ${entry.name}.`);
    } finally {
      setBusyId(null);
    }
  };

  const filteredEntries = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    const rows: Array<{ readonly catalog: PluginCatalogSource; readonly entry: PluginCatalogEntry }> =
      [];
    for (const catalog of catalogs) {
      for (const entry of catalog.entries ?? []) {
        if (kindFilter !== "all" && entry.kind !== kindFilter) continue;
        if (
          q &&
          !entry.name.toLowerCase().includes(q) &&
          !(entry.description ?? "").toLowerCase().includes(q) &&
          !(entry.tags ?? []).some((t) => t.toLowerCase().includes(q))
        ) {
          continue;
        }
        rows.push({ catalog, entry });
      }
    }
    return rows;
  }, [catalogs, searchQuery, kindFilter]);

  return (
    <div className={`flex flex-col gap-4 ${className}`}>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h3 className="text-sm font-semibold text-foreground">Plugin &amp; Theme Catalogs</h3>
          <p className="text-xs text-muted-foreground">
            Subscribe to Git-backed <code>falq-catalog.json</code> feeds for plugins, modes, and
            themes.
          </p>
        </div>
        <button
          type="button"
          onClick={() => void handleRefresh()}
          disabled={loading || busyId !== null}
          className="inline-flex items-center gap-1.5 rounded-md border border-border bg-card px-2.5 py-1.5 text-xs font-medium text-foreground hover:bg-muted disabled:opacity-50"
        >
          <RefreshCwIcon className={`h-3.5 w-3.5 ${loading ? "animate-spin" : ""}`} />
          Refresh All
        </button>
      </div>

      {/* Add Catalog Form */}
      <div className="flex flex-wrap items-center gap-2 rounded-lg border border-border bg-card/50 p-2.5">
        <input
          type="url"
          value={urlInput}
          onChange={(e) => setUrlInput(e.target.value)}
          placeholder="https://github.com/org/repo/raw/main/falq-catalog.json"
          className="min-w-[220px] flex-1 rounded border border-border bg-background px-2.5 py-1.5 text-xs text-foreground outline-none focus:border-primary"
        />
        <div className="flex items-center gap-1 rounded border border-border bg-background px-2 py-1.5">
          <GitBranchIcon className="h-3.5 w-3.5 text-muted-foreground" />
          <input
            type="text"
            value={refInput}
            onChange={(e) => setRefInput(e.target.value)}
            placeholder="main"
            className="w-20 bg-transparent text-xs text-foreground outline-none"
          />
        </div>
        <button
          type="button"
          onClick={() => void handleAddCatalog()}
          disabled={!urlInput.trim() || busyId === "add"}
          className="inline-flex items-center gap-1 rounded-md bg-primary px-3 py-1.5 text-xs font-medium text-primary-foreground hover:opacity-90 disabled:opacity-50"
        >
          <PlusIcon className="h-3.5 w-3.5" />
          Add Catalog
        </button>
      </div>

      {error && (
        <div className="rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-destructive">
          {error}
        </div>
      )}

      {/* Catalog Sources List */}
      {catalogs.length > 0 && (
        <div className="flex flex-col gap-1.5">
          <div className="text-[11px] font-medium uppercase tracking-wide text-muted-foreground">
            Connected Sources ({catalogs.length})
          </div>
          {catalogs.map((cat) => (
            <div
              key={cat.id}
              className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border bg-card px-3 py-2 text-xs"
            >
              <div className="min-w-0 flex-1">
                <div className="flex items-center gap-2">
                  <span className="font-medium text-foreground">{cat.name || cat.id}</span>
                  <span className="rounded bg-muted px-1.5 py-0.5 font-mono text-[10px] text-muted-foreground">
                    {cat.ref}
                  </span>
                  {cat.commit_sha && (
                    <span className="rounded bg-muted px-1.5 py-0.5 font-mono text-[10px] text-muted-foreground">
                      @{cat.commit_sha.slice(0, 7)}
                    </span>
                  )}
                </div>
                <div className="truncate text-[11px] text-muted-foreground">{cat.url}</div>
              </div>
              <div className="flex items-center gap-1">
                <button
                  type="button"
                  onClick={() => void handleRefresh(cat.id)}
                  disabled={busyId !== null}
                  className="rounded p-1.5 text-muted-foreground hover:bg-muted hover:text-foreground"
                  title="Refresh catalog"
                >
                  <RefreshCwIcon className="h-3.5 w-3.5" />
                </button>
                <button
                  type="button"
                  onClick={() => void handleRemoveCatalog(cat.id)}
                  disabled={busyId !== null}
                  className="rounded p-1.5 text-muted-foreground hover:bg-destructive/15 hover:text-destructive"
                  title="Remove catalog"
                >
                  <Trash2Icon className="h-3.5 w-3.5" />
                </button>
              </div>
            </div>
          ))}
        </div>
      )}

      {/* Search & Kind Filter */}
      <div className="flex flex-wrap items-center gap-2">
        <div className="flex min-w-[200px] flex-1 items-center gap-1.5 rounded-md border border-border bg-background px-2.5 py-1.5">
          <SearchIcon className="h-3.5 w-3.5 text-muted-foreground" />
          <input
            type="text"
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            placeholder="Filter plugins, modes, and themes..."
            className="w-full bg-transparent text-xs text-foreground outline-none"
          />
        </div>
        <div className="flex items-center gap-1 rounded-md border border-border bg-card p-0.5">
          {(["all", "plugin", "mode", "theme"] as const).map((kind) => (
            <button
              key={kind}
              type="button"
              onClick={() => setKindFilter(kind)}
              className={`rounded px-2 py-1 text-xs capitalize transition-colors ${
                kindFilter === kind
                  ? "bg-primary text-primary-foreground"
                  : "text-muted-foreground hover:text-foreground"
              }`}
            >
              {kind === "all" ? "All" : `${kind}s`}
            </button>
          ))}
        </div>
      </div>

      {/* Catalog Entries */}
      {filteredEntries.length === 0 ? (
        <div className="rounded-lg border border-dashed border-border p-6 text-center text-xs text-muted-foreground">
          {loading ? "Loading catalog entries..." : "No matching plugins, modes, or themes."}
        </div>
      ) : (
        <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
          {filteredEntries.map(({ catalog, entry }) => {
            const installKey = `install:${catalog.id}:${entry.id}`;
            const Icon =
              entry.kind === "theme"
                ? PaletteIcon
                : entry.kind === "mode"
                  ? SparklesIcon
                  : PackageIcon;
            return (
              <div
                key={`${catalog.id}:${entry.id}`}
                className="flex flex-col justify-between gap-2 rounded-lg border border-border bg-card p-3"
              >
                <div className="space-y-1">
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex min-w-0 items-center gap-1.5">
                      <Icon className="h-3.5 w-3.5 shrink-0 text-primary" />
                      <span className="truncate text-xs font-semibold text-foreground">
                        {entry.name}
                      </span>
                    </div>
                    <span className="rounded bg-muted px-1.5 py-0.5 text-[10px] capitalize text-muted-foreground">
                      {entry.kind}
                    </span>
                  </div>
                  {entry.description && (
                    <p className="line-clamp-2 text-[11px] text-muted-foreground">
                      {entry.description}
                    </p>
                  )}
                </div>
                <div className="flex items-center justify-between gap-2 pt-1">
                  <div className="flex items-center gap-1.5 text-[10px] text-muted-foreground">
                    {entry.version && <span className="font-mono">v{entry.version}</span>}
                    {entry.commit_sha && (
                      <span className="font-mono">@{entry.commit_sha.slice(0, 7)}</span>
                    )}
                  </div>
                  <button
                    type="button"
                    onClick={() => void handleInstall(catalog.id, entry)}
                    disabled={busyId === installKey}
                    className="inline-flex items-center gap-1 rounded bg-primary px-2.5 py-1 text-[11px] font-medium text-primary-foreground hover:opacity-90 disabled:opacity-50"
                  >
                    <DownloadIcon className="h-3 w-3" />
                    {entry.update_available
                      ? "Update"
                      : entry.installed
                        ? "Reinstall"
                        : "Install"}
                  </button>
                </div>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
