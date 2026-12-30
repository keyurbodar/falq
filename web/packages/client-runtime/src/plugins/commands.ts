import { type CommandContext, isReservedCommandId, type JsonValue } from "@falq/sdk";

import type { ExtensionErrorReporter } from "./crashGuard.ts";
import type { PluginRegistry } from "./registry.ts";

export type CommandHandler = (context: CommandContext) => unknown;

/** Runs a `core:*` command. `extId` is the extension that asked, or null for the user. */
export type RunCoreCommand = (
  id: string,
  args: JsonValue,
  extId: string | null,
) => Promise<unknown> | unknown;

export class UnknownCommandError extends Error {
  override readonly name = "UnknownCommandError";
  constructor(id: string) {
    super(`There is no command "${id}".`);
  }
}

export interface CommandRequest {
  readonly id: string;
  readonly args: JsonValue;
  readonly threadId: string | null;
  /** The extension that asked, or null for the user. */
  readonly extId: string | null;
  /** Handlers of the scopes around the focus, innermost first. They come before the registry. */
  readonly scopes?: readonly Readonly<Record<string, CommandHandler>>[];
}

export class CommandRunner {
  readonly #registry: PluginRegistry;
  readonly #reporter: ExtensionErrorReporter;
  readonly #runCore: RunCoreCommand;

  constructor(
    registry: PluginRegistry,
    reporter: ExtensionErrorReporter,
    runCore: RunCoreCommand = (id) => {
      throw new UnknownCommandError(id);
    },
  ) {
    this.#registry = registry;
    this.#reporter = reporter;
    this.#runCore = runCore;
  }

  async exec({ id, args, threadId, extId, scopes = [] }: CommandRequest): Promise<unknown> {
    const context: CommandContext = { args, threadId };
    for (const handlers of scopes) {
      const handler = Object.hasOwn(handlers, id) ? handlers[id] : undefined;
      if (handler) return handler(context);
    }
    if (isReservedCommandId(id)) return this.#runCore(id, args, extId);
    const command = this.#registry.getCommands().get(id);
    if (!command) throw new UnknownCommandError(id);
    try {
      return await command.run(context);
    } catch (error) {
      const bundleHash =
        this.#registry.inspect().extensions.find((extension) => extension.id === command.extId)
          ?.versionHash ?? "";
      this.#reporter.report({ extId: command.extId, bundleHash, surface: `command:${id}` }, error);
      throw error;
    }
  }
}
