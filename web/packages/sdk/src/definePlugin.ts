/**
 * Unified `@falq/sdk` Plugin Authoring API (`definePlugin` / `defineFalqPlugin`).
 *
 * Accepts either:
 * - A declarative plugin specification (`{ id, title, tables, preferences, actions, tokens, slots, commands, themes, setup }`), or
 * - A direct UI setup function `(sdk) => { ... }` (legacy shorthand).
 */
import type { JsonValue } from "./json.ts";
import type { TokenComponent, TokenId } from "./models.ts";
import type {
  CommandDefinition,
  Disposer,
  FalqPluginSdk,
  PluginDefinition,
  PluginSetup,
} from "./sdk.ts";
import type { Slot, SlotContributionMap, SlotId } from "./slots.ts";
import type { Token } from "./tokens.ts";

export type ServiceAccessLevel = "owner" | "member" | "everyone";
export type ServiceTargetPlane = "server" | "host";

/**
 * First-class Service Contract (`contract != package`, `get-bb/bb` + Blood service model).
 * Decouples contract identity and SemVer from the package implementing it so any plugin can
 * provide or swap a contract (`falq plugin use <contract> <plugin>`).
 */
export interface ServiceContractDef<Id extends string = string> {
  readonly id: Id;
  readonly version: string;
  readonly target?: ServiceTargetPlane;
  readonly access?: ServiceAccessLevel;
  readonly retryable?: boolean;
  readonly description?: string;
}

export function defineServiceContract<const Id extends string>(
  spec: ServiceContractDef<Id>,
): ServiceContractDef<Id> {
  return Object.freeze({
    target: "server",
    access: "owner",
    retryable: false,
    ...spec,
  });
}

export interface TypedPluginTableSpec<Row = Record<string, unknown>> extends PluginTableSpec {
  readonly __rowType?: Row;
}

export function defineTable<Row = Record<string, unknown>>(
  spec: PluginTableSpec,
): TypedPluginTableSpec<Row> {
  return spec;
}

export interface TypedPluginPreferenceSpec<T extends JsonValue = JsonValue>
  extends PluginPreferenceSpec {
  readonly defaultValue?: T;
  readonly __valueType?: T;
}

export function definePreference<T extends JsonValue = JsonValue>(
  spec: TypedPluginPreferenceSpec<T>,
): TypedPluginPreferenceSpec<T> {
  return spec;
}

export interface PluginTableSpec {
  readonly name: string;
  readonly sort_col?: string;
  readonly columns?: ReadonlyArray<string>;
}

export type PluginPrefKind = "string" | "boolean" | "number" | "select" | "secret";

export interface PluginPreferenceSpec {
  readonly key: string;
  readonly label: string;
  readonly kind: PluginPrefKind;
  readonly description?: string;
  readonly defaultValue?: JsonValue;
  readonly options?: ReadonlyArray<string>;
}

export interface PluginThemeSpec {
  readonly id: string;
  readonly name: string;
  readonly light?: Readonly<Record<string, string>>;
  readonly dark?: Readonly<Record<string, string>>;
}

export interface PluginTokenDeclaration<Id extends TokenId = TokenId> {
  readonly token: Token<Id>;
  readonly mode?: "wrap" | "replace";
  readonly component: TokenComponent<Id>;
  readonly key?: string;
  readonly priority?: number;
}

export interface PluginSlotDeclaration<Id extends SlotId = SlotId> {
  readonly slot: Slot<Id>;
  readonly contribution: SlotContributionMap[Id];
  readonly order?: number;
}

export interface PluginTableHandle {
  readonly upsert: (rowId: string, payload: Record<string, unknown>, sortKey?: number) => void;
  readonly delete: (rowId: string) => void;
  readonly rows: () => ReadonlyArray<unknown>;
}

export interface PluginActionContext {
  readonly pluginId: string;
  readonly action: string;
  readonly generation: number;
  readonly prefs: Readonly<Record<string, unknown>>;
  readonly now: () => number;
  readonly table: (tableName: string) => PluginTableHandle;
}

export type PluginActionHandler<Args = Record<string, unknown>, Res = unknown> = (
  args: Args,
  ctx: PluginActionContext,
) => Promise<Res> | Res;

export interface DefinePluginSpec<
  Actions extends Record<string, PluginActionHandler<any, any>> = Record<
    string,
    PluginActionHandler<any, any>
  >,
> {
  readonly id: string;
  readonly title: string;
  readonly description?: string;
  readonly version?: string;
  /** SemVer 2.0.0 host API range (default `"^1"`), validated by Blood `pkg/semver`. */
  readonly api?: string;
  readonly tables?: ReadonlyArray<PluginTableSpec>;
  readonly preferences?: ReadonlyArray<PluginPreferenceSpec>;
  /** Service contracts this plugin implements (`contract != package`). */
  readonly provides?: ReadonlyArray<ServiceContractDef>;
  /** Required service contracts injected into this plugin's runtime context. */
  readonly injects?: ReadonlyArray<ServiceContractDef>;
  /** Optional service contracts injected when available. */
  readonly optional?: ReadonlyArray<ServiceContractDef>;
  readonly actions?: Actions;
  readonly tokens?: ReadonlyArray<PluginTokenDeclaration<any>>;
  readonly slots?: ReadonlyArray<PluginSlotDeclaration<any>>;
  readonly commands?: ReadonlyArray<CommandDefinition>;
  readonly themes?: ReadonlyArray<PluginThemeSpec>;
  readonly tools?: Readonly<
    Record<string, { readonly description: string; readonly input?: Record<string, unknown> }>
  >;
  readonly workflows?: ReadonlyArray<string>;
  readonly docs?: ReadonlyArray<string>;
  readonly setup?: PluginSetup;
}

export interface DefinedPluginSchemaPayload {
  readonly plugin_id: string;
  readonly title: string;
  readonly version: string;
  readonly api_range: string;
  readonly tables: ReadonlyArray<{
    readonly name: string;
    readonly sort_col: string;
    readonly columns: ReadonlyArray<string>;
  }>;
  readonly preferences: ReadonlyArray<{
    readonly key: string;
    readonly label: string;
    readonly kind: PluginPrefKind;
    readonly description: string;
    readonly default_json: string;
    readonly options: ReadonlyArray<string>;
  }>;
  readonly actions: ReadonlyArray<{ readonly name: string }>;
  readonly commands: ReadonlyArray<{ readonly id: string; readonly title: string }>;
  readonly themes: ReadonlyArray<PluginThemeSpec>;
  readonly docs_paths: ReadonlyArray<string>;
}

export interface DefinedPlugin<
  Actions extends Record<string, PluginActionHandler<any, any>> = Record<
    string,
    PluginActionHandler<any, any>
  >,
> extends DefinePluginSpec<Actions>,
    PluginDefinition {
  readonly kind: "falq-plugin";
  readonly __falqPlugin: true;
  readonly setup: PluginSetup;
  readonly schemaPayload: DefinedPluginSchemaPayload;
}

function createDeclarativeSetup<Actions extends Record<string, PluginActionHandler<any, any>>>(
  spec: DefinePluginSpec<Actions>,
): PluginSetup {
  return async (sdk: FalqPluginSdk): Promise<Disposer> => {
    const disposers: Disposer[] = [];
    for (const decl of spec.tokens ?? []) {
      const opts = {
        ...(decl.priority === undefined ? {} : { priority: decl.priority }),
        ...(decl.key === undefined ? {} : { key: decl.key }),
      } as never;
      disposers.push(
        decl.mode === "replace"
          ? sdk.replace(decl.token, decl.component, opts)
          : sdk.wrap(decl.token, decl.component, opts),
      );
    }
    for (const decl of spec.slots ?? []) {
      disposers.push(
        sdk.registerSlot(
          decl.slot,
          decl.contribution,
          decl.order === undefined ? undefined : { order: decl.order },
        ),
      );
    }
    for (const cmd of spec.commands ?? []) {
      disposers.push(sdk.registerCommand(cmd));
    }
    const userDispose = spec.setup ? await spec.setup(sdk) : undefined;
    if (typeof userDispose === "function") {
      disposers.push(userDispose);
    }
    return () => {
      for (const dispose of disposers.toReversed()) {
        dispose();
      }
    };
  };
}

/**
 * Canonical unified plugin definition API.
 * Accepts either a setup callback `(sdk) => void | Disposer` or a full declarative `DefinePluginSpec`.
 */
export function definePlugin(setup: PluginSetup): PluginDefinition;
export function definePlugin<
  const Actions extends Record<string, PluginActionHandler<any, any>> = Record<
    string,
    PluginActionHandler<any, any>
  >,
>(spec: DefinePluginSpec<Actions>): DefinedPlugin<Actions>;
export function definePlugin<
  const Actions extends Record<string, PluginActionHandler<any, any>> = Record<
    string,
    PluginActionHandler<any, any>
  >,
>(specOrSetup: PluginSetup | DefinePluginSpec<Actions>): PluginDefinition | DefinedPlugin<Actions> {
  if (typeof specOrSetup === "function") {
    return { kind: "falq-plugin", setup: specOrSetup };
  }
  const tables = (specOrSetup.tables ?? []).map((t) => ({
    name: t.name,
    sort_col: t.sort_col ?? "updated_at_ms",
    columns: t.columns ?? [],
  }));
  const preferences = (specOrSetup.preferences ?? []).map((p) => ({
    key: p.key,
    label: p.label,
    kind: p.kind,
    description: p.description ?? "",
    default_json: JSON.stringify(p.defaultValue ?? null),
    options: p.options ?? [],
  }));
  const actions = Object.keys(specOrSetup.actions ?? {}).map((name) => ({ name }));
  const commands = (specOrSetup.commands ?? []).map((c) => ({ id: c.id, title: c.title }));
  const themes = specOrSetup.themes ?? [];
  return {
    ...specOrSetup,
    kind: "falq-plugin",
    __falqPlugin: true,
    setup: createDeclarativeSetup(specOrSetup),
    schemaPayload: {
      plugin_id: specOrSetup.id,
      title: specOrSetup.title,
      version: specOrSetup.version ?? "1.0.0",
      api_range: specOrSetup.api ?? "^1",
      tables,
      preferences,
      actions,
      commands,
      themes,
      docs_paths: specOrSetup.docs ?? [],
    },
  };
}

/** Alias for `definePlugin` kept for backwards compatibility with existing declarative plugins. */
export function defineFalqPlugin(setup: PluginSetup): PluginDefinition;
export function defineFalqPlugin<
  const Actions extends Record<string, PluginActionHandler<any, any>> = Record<
    string,
    PluginActionHandler<any, any>
  >,
>(spec: DefinePluginSpec<Actions>): DefinedPlugin<Actions>;
export function defineFalqPlugin<
  const Actions extends Record<string, PluginActionHandler<any, any>> = Record<
    string,
    PluginActionHandler<any, any>
  >,
>(specOrSetup: PluginSetup | DefinePluginSpec<Actions>): PluginDefinition | DefinedPlugin<Actions> {
  return typeof specOrSetup === "function" ? definePlugin(specOrSetup) : definePlugin(specOrSetup);
}
