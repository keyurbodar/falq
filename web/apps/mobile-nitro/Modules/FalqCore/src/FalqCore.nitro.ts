import { Android, type HybridObject } from "nitro-core";

export * from "#nitro/FalqCore";

/**
 * Pure-Blood on-device native core (`libfalq_core.so` — `pkg/vt`, `pkg/syntax`, `pkg/diff`, `pkg/md`, `pkg/mermaid`, `pkg/protocol`).
 */
@Android({
  language: "kotlin",
  implementation: { className: "HybridFalqCore" },
})
export declare class FalqCore extends HybridObject {
  public constructor();

  abiVersion(): number;
  parsePairUri(uri: string): string | undefined;
  validateLuaUi(json: string): string | undefined;
  validateTheme(id: string, json: string): string | undefined;
  wsResumeUrl(baseUrl: string, epoch: number, seq: number): string | undefined;
  vtRenderPlain(ansiBytes: string, cols: number, rows: number): string;
  vtRenderHtml(ansiBytes: string, cols: number, rows: number): string;
  highlightJson(code: string, lang: string): string;
  diffUnified(oldText: string, newText: string, contextLines: number): string;
  mdRenderHtml(markdown: string): string;
  renderMermaidSvg(source: string): string;
  liveHashScope(scope: string): number;
  livePluginTableId(pluginId: string, tableName: string): number;
  liveReplicaApply(reqJson: string): string | undefined;
  livePackSplice(jsonStr: string): ArrayBuffer | undefined;
  liveUnpackSplice(packed: ArrayBuffer): string | undefined;
  mirrorApplyCommit(dbPath: string, commitJson: string): string | undefined;
  mirrorListRows(dbPath: string, tableId: number, scope: string): string | undefined;
}
