import { falqEnvironments } from "@falq/client-runtime/falq";
import {
  type BuiltinModuleInfo,
  resolvePluginPreferences,
  type ResolvedPluginPreference,
} from "@falq/client-runtime/falq/liveExtClient";
import { BlocksIcon, CheckIcon, RefreshCwIcon, SlidersHorizontalIcon } from "lucide-react";
import { type ReactNode, useEffect, useState } from "react";
import { createPortal } from "react-dom";

import {
  ADDON_ICON_CLASS,
  ITEM_ICON_CLASS,
  type CommandPaletteActionItem,
  type CommandPaletteSubmenuItem,
} from "./CommandPalette.logic";
import { stackedThreadToast, toastManager } from "./ui/toast";

export const FALQ_MODULES_GROUP = "falq-modules";

interface ActivePrefEdit {
  readonly pluginId: string;
  readonly pref: ResolvedPluginPreference;
}

function activeLiveClient() {
  for (const env of falqEnvironments.values()) {
    if (env.liveClient) return env.liveClient;
  }
  return null;
}

export function useCommandPaletteFalqModulesItem(open: boolean): {
  readonly item: CommandPaletteSubmenuItem | null;
  readonly prefDialog: ReactNode;
} {
  const [modules, setModules] = useState<readonly BuiltinModuleInfo[]>([]);
  const [sources, setSources] = useState<readonly Record<string, unknown>[]>([]);
  const [prefsByPlugin, setPrefsByPlugin] = useState<
    Readonly<Record<string, readonly ResolvedPluginPreference[]>>
  >({});
  const [editing, setEditing] = useState<ActivePrefEdit | null>(null);
  const [draftValue, setDraftValue] = useState("");
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (!open) return;
    const client = activeLiveClient();
    if (!client) return;
    let cancelled = false;
    void Promise.all([
      client.listBuiltinModules().catch(() => null),
      client.listPluginSources().catch(() => null),
    ]).then(async ([modsRes, srcsRes]) => {
      if (cancelled) return;
      if (modsRes?.ok) setModules(modsRes.modules);
      if (srcsRes?.ok) {
        setSources(srcsRes.sources);
        const prefMap: Record<string, readonly ResolvedPluginPreference[]> = {};
        for (const src of srcsRes.sources) {
          const pid = String(src.plugin_id ?? "");
          if (!pid) continue;
          const pr = await client.getPluginPreferences(pid).catch(() => null);
          if (pr?.ok) {
            prefMap[pid] = resolvePluginPreferences(pr.schema, pr.values);
          }
        }
        if (!cancelled) setPrefsByPlugin(prefMap);
      }
    });
    return () => {
      cancelled = true;
    };
  }, [open]);

  const client = activeLiveClient();

  const submitEditing = async () => {
    if (!client || !editing) return;
    const { pluginId, pref } = editing;
    let nextVal: unknown = draftValue;
    if (pref.kind === "number") {
      const num = Number(draftValue);
      if (!Number.isFinite(num)) {
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: `Invalid number for ${pref.label}`,
            description: `"${draftValue}" is not a finite number.`,
          }),
        );
        return;
      }
      nextVal = num;
    }
    setSaving(true);
    try {
      const res = await client.patchPluginPreferences(pluginId, { [pref.key]: nextVal });
      if (res.ok) {
        setPrefsByPlugin((prev) => ({
          ...prev,
          [pluginId]: resolvePluginPreferences(res.schema, res.values),
        }));
        toastManager.add(
          stackedThreadToast({
            type: "info",
            title: `Saved ${pluginId} · ${pref.label}`,
            description:
              pref.kind === "secret" ? "Secret updated securely." : `Value set to ${String(nextVal)}`,
          }),
        );
        setEditing(null);
      }
    } finally {
      setSaving(false);
    }
  };

  const prefDialog: ReactNode =
    editing && typeof document !== "undefined"
      ? createPortal(
          <div
            role="dialog"
            aria-modal="true"
            aria-label={`Edit ${editing.pluginId} ${editing.pref.label}`}
            className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4"
            onClick={() => setEditing(null)}
          >
            <form
              className="w-full max-w-md rounded-xl border border-border bg-popover p-4 shadow-xl"
              onClick={(e) => e.stopPropagation()}
              onSubmit={(e) => {
                e.preventDefault();
                void submitEditing();
              }}
            >
              <div className="mb-1 text-sm font-semibold text-foreground">
                {editing.pluginId} · {editing.pref.label}
              </div>
              {editing.pref.description && (
                <div className="mb-3 text-xs text-muted-foreground">{editing.pref.description}</div>
              )}
              {editing.pref.kind === "select" && editing.pref.options.length > 0 ? (
                <select
                  autoFocus
                  value={draftValue}
                  onChange={(e) => setDraftValue(e.target.value)}
                  className="mb-3 w-full rounded-md border border-input bg-background px-3 py-2 text-sm text-foreground"
                >
                  {editing.pref.options.map((opt) => (
                    <option key={opt} value={opt}>
                      {opt}
                    </option>
                  ))}
                </select>
              ) : (
                <input
                  autoFocus
                  type={
                    editing.pref.kind === "secret"
                      ? "password"
                      : editing.pref.kind === "number"
                        ? "number"
                        : "text"
                  }
                  step={editing.pref.kind === "number" ? "any" : undefined}
                  autoComplete={editing.pref.kind === "secret" ? "new-password" : "off"}
                  value={draftValue}
                  onChange={(e) => setDraftValue(e.target.value)}
                  placeholder={
                    editing.pref.kind === "secret"
                      ? "Enter new secret..."
                      : editing.pref.kind === "number"
                        ? "Enter numeric value..."
                        : "Enter value..."
                  }
                  className="mb-3 w-full rounded-md border border-input bg-background px-3 py-2 text-sm text-foreground"
                />
              )}
              <div className="flex justify-end gap-2">
                <button
                  type="button"
                  onClick={() => setEditing(null)}
                  className="rounded-md border border-border px-3 py-1.5 text-xs font-medium text-muted-foreground hover:text-foreground"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={saving}
                  className="rounded-md bg-primary px-3 py-1.5 text-xs font-medium text-primary-foreground disabled:opacity-50"
                >
                  {saving ? "Saving..." : "Save"}
                </button>
              </div>
            </form>
          </div>,
          document.body,
        )
      : null;

  if (!client) return { item: null, prefDialog };

  const moduleItems: CommandPaletteActionItem[] = modules.map((mod) => ({
    kind: "action",
    value: `falq:module:${mod.id}`,
    searchTerms: [mod.id, mod.title, mod.category, "module", "falq"],
    title: `${mod.title} (${mod.enabled ? "ON" : "OFF"} · in_use=${mod.in_use})`,
    description: mod.description,
    icon: mod.enabled ? (
      <CheckIcon className={ITEM_ICON_CLASS} />
    ) : (
      <BlocksIcon className={ITEM_ICON_CLASS} />
    ),
    run: async () => {
      const next = !mod.enabled;
      const res = await client.toggleBuiltinModule(mod.id, next);
      if (res.ok) {
        setModules((prev) => prev.map((m) => (m.id === mod.id ? res.module : m)));
        toastManager.add(
          stackedThreadToast({
            type: "info",
            title: `${mod.title} ${next ? "enabled" : "disabled"}`,
            description: `Built-in module '${mod.id}' persisted.`,
          }),
        );
      }
    },
  }));

  const sourceItems: CommandPaletteActionItem[] = [];
  const prefItems: CommandPaletteActionItem[] = [];
  for (const src of sources) {
    const pid = String(src.plugin_id ?? "");
    if (!pid) continue;
    const sourceKind = String(src.source_kind ?? "folder");
    const pinnedSha = String(src.pinned_sha ?? "");
    sourceItems.push({
      kind: "action",
      value: `falq:source-update:${pid}`,
      searchTerms: [pid, sourceKind, pinnedSha, "plugin", "source", "update"],
      title: `Update ${pid} (${sourceKind}${pinnedSha ? ` · ${pinnedSha}` : ""})`,
      description: String(src.source_spec ?? "Pull latest plugin source and re-index docs"),
      icon: <RefreshCwIcon className={ITEM_ICON_CLASS} />,
      run: async () => {
        const res = await client.updatePluginSource(pid);
        if (res.ok) {
          toastManager.add(
            stackedThreadToast({
              type: "info",
              title: res.updated ? `Updated ${pid}` : `${pid} already up to date`,
              description: res.new_sha
                ? `${res.old_sha || "none"} → ${res.new_sha}`
                : `${res.docs_count} docs indexed`,
            }),
          );
          const refreshed = await client.listPluginSources().catch(() => null);
          if (refreshed?.ok) setSources(refreshed.sources);
        }
      },
    });
    const resolved = prefsByPlugin[pid] ?? [];
    for (const pref of resolved) {
      const displayVal =
        pref.kind === "secret"
          ? String(pref.value ?? "").length > 0
            ? "••••••••"
            : "(unset)"
          : String(pref.value ?? "");
      prefItems.push({
        kind: "action",
        value: `falq:pref:${pid}:${pref.key}`,
        searchTerms: [pid, pref.key, pref.label, pref.kind, "preference", "plugin"],
        title: `${pid} · ${pref.label}: ${displayVal}`,
        description: pref.description || `Edit ${pref.kind} preference`,
        icon: <SlidersHorizontalIcon className={ITEM_ICON_CLASS} />,
        run: async () => {
          if (pref.kind === "boolean") {
            const nextVal = !Boolean(pref.value);
            const res = await client.patchPluginPreferences(pid, { [pref.key]: nextVal });
            if (res.ok) {
              setPrefsByPlugin((prev) => ({
                ...prev,
                [pid]: resolvePluginPreferences(res.schema, res.values),
              }));
              toastManager.add(
                stackedThreadToast({
                  type: "info",
                  title: `Saved ${pid} · ${pref.label}`,
                  description: `Value set to ${String(nextVal)}`,
                }),
              );
            }
            return;
          }
          setDraftValue(pref.kind === "secret" ? "" : String(pref.value ?? ""));
          setEditing({ pluginId: pid, pref });
        },
      });
    }
  }

  return {
    item: {
      kind: "submenu",
      value: "action:falq-modules",
      searchTerms: ["modules", "plugins", "preferences", "falq", "magpie", "livegrid"],
      title: "Falq modules & plugin preferences",
      icon: <BlocksIcon className={ITEM_ICON_CLASS} />,
      addonIcon: <BlocksIcon className={ADDON_ICON_CLASS} />,
      groups: [
        {
          value: FALQ_MODULES_GROUP,
          label: "Built-in Falq modules",
          items: moduleItems,
        },
        ...(sourceItems.length > 0
          ? [
              {
                value: `${FALQ_MODULES_GROUP}-sources`,
                label: "Installed plugin sources",
                items: sourceItems,
              },
            ]
          : []),
        ...(prefItems.length > 0
          ? [
              {
                value: `${FALQ_MODULES_GROUP}-prefs`,
                label: "Declarative plugin preferences",
                items: prefItems,
              },
            ]
          : []),
      ],
    },
    prefDialog,
  };
}
