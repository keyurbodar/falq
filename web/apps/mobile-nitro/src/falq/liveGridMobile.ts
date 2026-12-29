/**
 * Shared Falq LiveGrid + Plugin OS entry for Android (`mobile-nitro`).
 * Re-exports directly from `@falq/client-runtime` — ZERO duplicated store/transport logic.
 */
export {
  createLiveGridBridge,
  DEFAULT_LINGER_MS,
  MAX_LINGER_VIEWS,
  type LiveGridBridge,
  type LiveGridStats,
  type LiveRowRecord,
  type LiveRowSplice,
} from "@falq/client-runtime/state/liveHolds";
export {
  connectLiveGridToStore,
  createLiveExtClient,
  resolvePluginPreferences,
  type BuiltinModuleInfo,
  type LiveExtHttpClient,
  type LiveViewRegistration,
  type PluginPrefSchemaItem,
  type PluginPrefValueRow,
  type ResolvedPluginPreference,
} from "@falq/client-runtime/falq/liveExtClient";
