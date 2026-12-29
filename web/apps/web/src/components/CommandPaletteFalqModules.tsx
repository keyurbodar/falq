import { falqEnvironments } from "@falq/client-runtime/falq";
import {
  type BuiltinModuleInfo,
  resolvePluginPreferences,
  type ResolvedPluginPreference,
} from "@falq/client-runtime/falq/liveExtClient";
import { BlocksIcon, CheckIcon, SlidersHorizontalIcon } from "lucide-react";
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

  const prefItems: CommandPaletteActionItem[] = [];
  for (const src of sources) {
    const pid = String(src.plugin_id ?? "");
    const resolved = prefsByPlugin[pid] ?? [];
    for (const pref of resolved) {
      prefItems.push({
        kind: "action",
        value: `falq:pref:${pid}:${pref.key}`,
        searchTerms: [pid, pref.key, pref.label, "preference", "plugin"],
        title: `${pid} · ${pref.label}: ${String(pref.value)}`,
        description: pref.description || `Toggle or inspect ${pref.kind} preference`,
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
            }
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
