import { FalqCore } from "./FalqCore.nitro";

export { FalqCore };

export interface FalqHighlightSpan {
  readonly s: number;
  readonly e: number;
  readonly t: string;
}

let cachedCore: FalqCore | null | undefined;

export function getFalqCoreNative(): FalqCore | null {
  if (cachedCore !== undefined) return cachedCore;
  try {
    cachedCore = new FalqCore();
  } catch {
    cachedCore = null;
  }
  return cachedCore;
}

export function highlightWithBlood(
  code: string,
  lang: string,
): ReadonlyArray<ReadonlyArray<FalqHighlightSpan>> | null {
  const native = getFalqCoreNative();
  if (!native) return null;
  const raw = native.highlightJson(code, lang);
  if (!raw) return null;
  try {
    return JSON.parse(raw) as ReadonlyArray<ReadonlyArray<FalqHighlightSpan>>;
  } catch {
    return null;
  }
}

export function diffWithBlood(oldText: string, newText: string, contextLines = 3): string | null {
  const native = getFalqCoreNative();
  if (!native) return null;
  return native.diffUnified(oldText, newText, contextLines);
}

export function renderVtWithBlood(
  ansiText: string,
  cols: number,
  rows: number,
  mode: "plain" | "html" = "plain",
): string | null {
  const native = getFalqCoreNative();
  if (!native) return null;
  return mode === "html"
    ? native.vtRenderHtml(ansiText, cols, rows)
    : native.vtRenderPlain(ansiText, cols, rows);
}

export function liveHashScopeWithBlood(scope: string): number | null {
  const native = getFalqCoreNative();
  if (!native) return null;
  return native.liveHashScope(scope);
}

export function livePluginTableIdWithBlood(pluginId: string, tableName: string): number | null {
  const native = getFalqCoreNative();
  if (!native) return null;
  return native.livePluginTableId(pluginId, tableName);
}

export function liveReplicaApplyWithBlood(reqJson: string): string | null {
  const native = getFalqCoreNative();
  if (!native) return null;
  return native.liveReplicaApply(reqJson) ?? null;
}

export function livePackSpliceWithBlood(jsonStr: string): ArrayBuffer | null {
  const native = getFalqCoreNative();
  if (!native) return null;
  return native.livePackSplice(jsonStr) ?? null;
}

export function liveUnpackSpliceWithBlood(packed: ArrayBuffer): string | null {
  const native = getFalqCoreNative();
  if (!native) return null;
  return native.liveUnpackSplice(packed) ?? null;
}

export function mirrorApplyCommitWithBlood(dbPath: string, commitJson: string): string | null {
  const native = getFalqCoreNative();
  if (!native) return null;
  return native.mirrorApplyCommit(dbPath, commitJson) ?? null;
}

export function mirrorListRowsWithBlood(dbPath: string, tableId: number, scope: string): string | null {
  const native = getFalqCoreNative();
  if (!native) return null;
  return native.mirrorListRows(dbPath, tableId, scope) ?? null;
}
