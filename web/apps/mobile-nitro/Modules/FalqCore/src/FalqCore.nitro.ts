/**
 * Typed Nitro specification for Blood's on-device native core (`libfalq_core.so` / `.xcframework`).
 * Wraps Blood `pkg/protocol`, `pkg/vt`, `pkg/syntax`, `pkg/diff`, and `pkg/md` with zero JS/WASM overhead.
 */
export interface FalqCoreNative {
  readonly abiVersion: () => number;
  readonly parsePairUri: (uri: string) => string | null;
  readonly validateLuaUi: (json: string) => string | null;
  readonly validateTheme: (id: string, json: string) => string | null;
  readonly wsResumeUrl: (baseUrl: string, epoch: number, seq: number) => string | null;
  readonly vtRenderPlain: (ansiBytes: string, cols: number, rows: number) => string;
  readonly vtRenderHtml: (ansiBytes: string, cols: number, rows: number) => string;
  readonly highlightJson: (code: string, lang: string) => string;
  readonly diffUnified: (oldText: string, newText: string, contextLines: number) => string;
  readonly mdRenderHtml: (markdown: string) => string;
}
