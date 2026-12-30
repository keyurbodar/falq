import {
  type ExtensionCommandItem,
  type ExtensionMentionItem,
  NO_EXTENSION_MENTIONS,
  OWN_COMPOSER_COMMANDS,
  parseExtensionSlashCommand,
  PluginRuntimeContext,
  searchExtensionMentions,
  type SlotEntry,
  toExtensionCommandItem,
  useSlotEntries,
} from "@falq/client-runtime/plugins";
import { type ComposerCommandProvider, Slots } from "@falq/sdk";
import { use, useEffect, useState } from "react";

import type { ComposerTrigger } from "~/composer-logic";

export type { ExtensionCommandItem, ExtensionMentionItem };

type CommandEntry = SlotEntry<"composer.commands">;

const TRIGGER_BY_KIND: Readonly<Record<ComposerTrigger["kind"], string>> = {
  path: "@",
  "pull-request": "#",
  skill: "$",
  "slash-command": "/",
};

export function useExtensionMentions(
  trigger: ComposerTrigger | null,
  threadId: string | null,
): { readonly items: readonly ExtensionMentionItem[]; readonly isLoading: boolean } {
  const reporter = use(PluginRuntimeContext)?.reporter;
  const entries = useSlotEntries(Slots.ComposerMentions);
  const character = trigger === null ? null : TRIGGER_BY_KIND[trigger.kind];
  const query = trigger?.query ?? "";
  const answers = entries.some((entry) => entry.contribution.trigger === character);
  const search = answers ? `${character}${query}` : null;
  const [found, setFound] = useState<{
    readonly search: string;
    readonly items: readonly ExtensionMentionItem[];
  } | null>(null);
  useEffect(() => {
    if (search === null) return;
    const abort = new AbortController();
    const providers = entries.filter((entry) => entry.contribution.trigger === search.charAt(0));
    void Promise.all(
      providers.map((entry) =>
        searchExtensionMentions(entry, search.slice(1), { threadId, signal: abort.signal }, reporter),
      ),
    ).then((items) => {
      if (!abort.signal.aborted) setFound({ search, items: items.flat() });
    });
    return () => abort.abort();
  }, [search, threadId, entries, reporter]);
  return search !== null && found?.search === search
    ? { items: found.items, isLoading: false }
    : { items: NO_EXTENSION_MENTIONS, isLoading: search !== null };
}

export interface ExtensionCommands {
  readonly items: readonly ExtensionCommandItem[];
  readonly parse: (message: string) => { readonly entry: CommandEntry; readonly args: string } | null;
  readonly run: (
    entry: CommandEntry,
    context: { readonly threadId: string | null; readonly args: string },
  ) => Promise<string | null>;
}

export function useExtensionCommands(): ExtensionCommands {
  const reporter = use(PluginRuntimeContext)?.reporter;
  const entries = useSlotEntries(Slots.ComposerCommands).filter(
    ({ contribution }) => !OWN_COMPOSER_COMMANDS.has(contribution.name.toLowerCase()),
  );
  return {
    items: entries.map(toExtensionCommandItem),
    parse: (message) => parseExtensionSlashCommand(entries, message),
    run: async (entry, context) => {
      const command: ComposerCommandProvider = entry.contribution;
      try {
        return (await command.run(context)) ?? null;
      } catch (error) {
        reporter?.report(
          { extId: entry.extId, bundleHash: entry.versionHash, surface: "slot:composer.commands" },
          error,
        );
        throw error;
      }
    },
  };
}
