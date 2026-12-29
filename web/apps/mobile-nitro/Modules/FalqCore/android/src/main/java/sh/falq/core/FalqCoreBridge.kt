package sh.falq.core

/**
 * Direct Kotlin bridge to Blood's pure-Blood native core (`libfalq_core.so`).
 * Powers VT100 terminal (`pkg/vt`), syntax highlighting (`pkg/syntax`), unified diff (`pkg/diff`),
 * Markdown HTML (`pkg/md`), and protocol/Lua-UI/Theme validation (`pkg/protocol`).
 */
object FalqCoreBridge {
  init {
    try {
      System.loadLibrary("falq_core")
    } catch (_: UnsatisfiedLinkError) {
      // Already loaded via libNitroUIRuntime.so dependency.
    }
  }

  @JvmStatic external fun nativeAbiVersion(): Int
  @JvmStatic external fun nativeParsePairUri(uri: String): String?
  @JvmStatic external fun nativeValidateLuaUi(json: String): String?
  @JvmStatic external fun nativeValidateTheme(id: String, json: String): String?
  @JvmStatic external fun nativeWsResumeUrl(baseUrl: String, epoch: Long, seq: Long): String?
  @JvmStatic external fun nativeVtRenderPlain(ansi: String, cols: Int, rows: Int): String?
  @JvmStatic external fun nativeVtRenderHtml(ansi: String, cols: Int, rows: Int): String?
  @JvmStatic external fun nativeHighlightJson(code: String, lang: String): String?
  @JvmStatic external fun nativeDiffUnified(oldText: String, newText: String, contextLines: Int): String?
  @JvmStatic external fun nativeMdRenderHtml(markdown: String): String?
  @JvmStatic external fun nativeRenderMermaidSvg(source: String): String?
  @JvmStatic external fun nativeLiveHashScope(scope: String): Long
  @JvmStatic external fun nativeLivePluginTableId(pluginId: String, tableName: String): Int
  @JvmStatic external fun nativeLiveReplicaApply(reqJson: String): String?
  @JvmStatic external fun nativeLivePackSplice(jsonStr: String): ByteArray?
  @JvmStatic external fun nativeLiveUnpackSplice(packed: ByteArray): String?
  @JvmStatic external fun nativeMirrorApplyCommit(dbPath: String, commitJson: String): String?
  @JvmStatic external fun nativeMirrorListRows(dbPath: String, tableId: Int, scope: String): String?
}
