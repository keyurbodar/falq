import { type ComposerCommandProvider, type ComposerMentionProvider, Slots } from "@falq/sdk";
import { use, useEffect, useState } from "react";

import type { ComposerTrigger } from "~/composer-logic";

import type { ExtensionErrorReporter } from "./crashGuard";
import { useSlotEntries } from "./outlets";
import type { SlotEntry } from "./registry";
import { PluginRuntimeContext } from "./runtimeContext";

// What extensions add to the composer's suggestions: mentions behind a trigger, and `/name` commands.

export interface ExtensionMentionItem {
  readonly id: string;
  readonly type: "extension-mention";
  readonly insertText: string;
  readonly label: string;
  readonly description: string;
}

export interface ExtensionCommandItem {
  readonly id: string;
  readonly type: "extension-command";
  readonly name: string;
  readonly takesArguments: boolean;
  readonly label: string;
  readonly description: string;
}

type CommandEntry = SlotEntry<"composer.commands">;
type MentionEntry = SlotEntry<"composer.mentions">;

/** The character that opens each of the composer's menus. Mention providers join one of these. */
const TRIGGER_BY_KIND: Readonly<Record<ComposerTrigger["kind"], string>> = {
  path: "@",
  "pull-request": "#",
  skill: "$",
  "slash-command": "/",
};

/** Falq answers these itself, so no extension can stand in for them. */
const OWN_COMMANDS = new Set(["model", "secret", "side", "btw", "fork", "clear", "compact"]);

const NO_MENTIONS: readonly ExtensionMentionItem[] = [];

async function searchMentions(
  entry: MentionEntry,
  query: string,
  context: { readonly threadId: string | null; readonly signal: AbortSignal },
  reporter: ExtensionErrorReporter | undefined,
): Promise<readonly ExtensionMentionItem[]> {
  const provider: ComposerMentionProvider = entry.contribution;
  try {
    const found = await provider.search(query, context);
    return found.map((item) => ({
      id: `extension:${entry.id}:${item.id}`,
      type: "extension-mention" as const,
      insertText: item.insertText,
      label: item.label,
      description: item.description ?? provider.label,
    }));
  } catch (error) {
    if (!context.signal.aborted) {
      reporter?.report(
        { extId: entry.extId, bundleHash: entry.versionHash, surface: "slot:composer.mentions" },
        error,
      );
    }
    return NO_MENTIONS;
  }
}

/** Suggestions extensions have for the open menu. Without any extension it does no work. */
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
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- asks extensions for matches, which they may fetch, and drops an answer that a newer query overtook
  useEffect(() => {
    if (search === null) return;
    const abort = new AbortController();
    const providers = entries.filter((entry) => entry.contribution.trigger === search.charAt(0));
    void Promise.all(
      providers.map((entry) =>
        searchMentions(entry, search.slice(1), { threadId, signal: abort.signal }, reporter),
      ),
    ).then((items) => {
      if (!abort.signal.aborted) setFound({ search, items: items.flat() });
    });
    return () => abort.abort();
  }, [search, threadId, entries, reporter]);
  return search !== null && found?.search === search
    ? { items: found.items, isLoading: false }
    : { items: NO_MENTIONS, isLoading: search !== null };
}

const commandItem = (entry: CommandEntry): ExtensionCommandItem => {
  const { name, description, argumentHint } = entry.contribution;
  return {
    id: `extension-command:${entry.id}`,
    type: "extension-command",
    name,
    takesArguments: argumentHint !== undefined,
    label: argumentHint === undefined ? `/${name}` : `/${name} ${argumentHint}`,
    description,
  };
};

export interface ExtensionCommands {
  readonly items: readonly ExtensionCommandItem[];
  /** The command a whole message invokes, such as `/deploy staging`, and what follows its name. */
  readonly parse: (
    message: string,
  ) => { readonly entry: CommandEntry; readonly args: string } | null;
  /** Runs it. Text it returns is the new draft. */
  readonly run: (
    entry: CommandEntry,
    context: { readonly threadId: string | null; readonly args: string },
  ) => Promise<string | null>;
}

export function useExtensionCommands(): ExtensionCommands {
  const reporter = use(PluginRuntimeContext)?.reporter;
  const entries = useSlotEntries(Slots.ComposerCommands).filter(
    ({ contribution }) => !OWN_COMMANDS.has(contribution.name.toLowerCase()),
  );
  return {
    items: entries.map(commandItem),
    parse: (message) => {
      if (entries.length === 0) return null;
      const match = /^\/(\S+)(?:\s+([\s\S]*))?$/.exec(message.trim());
      const entry = entries.find(({ contribution }) => contribution.name === match?.[1]);
      return entry ? { entry, args: match?.[2] ?? "" } : null;
    },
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
