/**
 * Declarative `@falq/sdk` Plugin Authoring API (`definePlugin`).
 *
 * Plugins declare `tables`, `preferences`, `actions`, and `tools` once.
 * Falq automatically backs every table with SQLite + `pkg/live` incremental splices,
 * auto-renders `preferences` in Web & Android Settings, and hot-reloads actions in `<50 ms`
 * inside ONE shared uncapped Bun host — zero WebSockets, zero SQL locking, zero HTTP boilerplate.
 */
import type { JsonValue } from "./json.ts";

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
  readonly actions?: Actions;
  readonly tools?: Readonly<Record<string, { readonly description: string; readonly input?: Record<string, unknown> }>>;
  readonly workflows?: ReadonlyArray<string>;
  readonly docs?: ReadonlyArray<string>;
}

export interface DefinedPlugin<
  Actions extends Record<string, PluginActionHandler<any, any>> = Record<
    string,
    PluginActionHandler<any, any>
  >,
> extends DefinePluginSpec<Actions> {
  readonly __falqPlugin: true;
  readonly schemaPayload: {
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
    readonly docs_paths: ReadonlyArray<string>;
  };
}

export function defineFalqPlugin<
  const Actions extends Record<string, PluginActionHandler<any, any>>,
>(spec: DefinePluginSpec<Actions>): DefinedPlugin<Actions> {
  const tables = (spec.tables ?? []).map((t) => ({
    name: t.name,
    sort_col: t.sort_col ?? "updated_at_ms",
    columns: t.columns ?? [],
  }));
  const preferences = (spec.preferences ?? []).map((p) => ({
    key: p.key,
    label: p.label,
    kind: p.kind,
    description: p.description ?? "",
    default_json: JSON.stringify(p.defaultValue ?? null),
    options: p.options ?? [],
  }));
  const actions = Object.keys(spec.actions ?? {}).map((name) => ({ name }));
  return {
    ...spec,
    __falqPlugin: true,
    schemaPayload: {
      plugin_id: spec.id,
      title: spec.title,
      version: spec.version ?? "1.0.0",
      api_range: spec.api ?? "^1",
      tables,
      preferences,
      actions,
      docs_paths: spec.docs ?? [],
    },
  };
}
