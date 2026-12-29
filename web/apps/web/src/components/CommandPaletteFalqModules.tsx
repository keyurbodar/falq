import { falqEnvironments } from "@falq/client-runtime/falq";
import {
  type BuiltinModuleInfo,
  resolvePluginPreferences,
  type ResolvedPluginPreference,
} from "@falq/client-runtime/falq/liveExtClient";
import { BlocksIcon, CheckIcon, RefreshCwIcon, SlidersHorizontalIcon } from "lucide-react";
import { useEffect, useState } from "react";

import {
  ADDON_ICON_CLASS,
  ITEM_ICON_CLASS,
  type CommandPaletteActionItem,
  type CommandPaletteSubmenuItem,
} from "./CommandPalette.logic";
import { stackedThreadToast, toastManager } from "./ui/toast";

export const FALQ_MODULES_GROUP = "falq-modules";

function activeLiveClient() {
  for (const env of falqEnvironments.values()) {
    if (env.liveClient) return env.liveClient;
  }
  return null;
}

export function useCommandPaletteFalqModulesItem(open: boolean): CommandPaletteSubmenuItem | null {
  const [modules, setModules] = useState<readonly BuiltinModuleInfo[]>([]);
  const [sources, setSources] = useState<readonly Record<string, unknown>[]>([]);
  const [prefsByPlugin, setPrefsByPlugin] = useState<
    Readonly<Record<string, readonly ResolvedPluginPreference[]>>
  >({});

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
  if (!client) return null;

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
              description: res.new_sha ? `${res.old_sha || "none"} → ${res.new_sha}` : `${res.docs_count} docs indexed`,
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
          let nextVal: unknown;
          if (pref.kind === "boolean") {
            nextVal = !Boolean(pref.value);
          } else if (pref.kind === "select" && pref.options.length > 0) {
            const idx = pref.options.indexOf(String(pref.value ?? ""));
            nextVal = pref.options[(idx + 1) % pref.options.length];
          } else if (typeof window !== "undefined" && typeof window.prompt === "function") {
            const raw = window.prompt(
              `${pid} · ${pref.label} (${pref.kind})`,
              pref.kind === "secret" ? "" : String(pref.value ?? ""),
            );
            if (raw === null) return;
            if (pref.kind === "number") {
              const num = Number(raw);
              if (!Number.isFinite(num)) {
                toastManager.add(
                  stackedThreadToast({
                    type: "error",
                    title: `Invalid number for ${pref.label}`,
                    description: `"${raw}" is not a finite number.`,
                  }),
                );
                return;
              }
              nextVal = num;
            } else {
              nextVal = raw;
            }
          } else {
            return;
          }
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
                description: pref.kind === "secret" ? "Secret updated." : `Value set to ${String(nextVal)}`,
              }),
            );
          }
        },
      });
    }
  }

  return {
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
  };
}
