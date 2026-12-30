package com.margelo.nitro.app.falqcore

import com.margelo.nitro.core.ArrayBuffer
import java.nio.ByteBuffer
import sh.falq.core.FalqCoreBridge

/**
 * Nitro HybridObject backed directly by Blood's `libfalq_core.so`.
 */
class HybridFalqCore : HybridFalqCoreSpec() {
  companion object : HybridFalqCoreSpec.Companion {
    override fun constructor(): HybridFalqCore = HybridFalqCore()
  }

  override fun abiVersion(): Double = FalqCoreBridge.nativeAbiVersion().toDouble()

  override fun parsePairUri(uri: String): String? = FalqCoreBridge.nativeParsePairUri(uri)

  override fun validateLuaUi(json: String): String? = FalqCoreBridge.nativeValidateLuaUi(json)

  override fun validateTheme(id: String, json: String): String? =
    FalqCoreBridge.nativeValidateTheme(id, json)

  override fun wsResumeUrl(baseUrl: String, epoch: Double, seq: Double): String? =
    FalqCoreBridge.nativeWsResumeUrl(baseUrl, epoch.toLong(), seq.toLong())

  override fun vtRenderPlain(ansiBytes: String, cols: Double, rows: Double): String =
    FalqCoreBridge.nativeVtRenderPlain(ansiBytes, cols.toInt(), rows.toInt()) ?: ""

  override fun vtRenderHtml(ansiBytes: String, cols: Double, rows: Double): String =
    FalqCoreBridge.nativeVtRenderHtml(ansiBytes, cols.toInt(), rows.toInt()) ?: ""

  override fun highlightJson(code: String, lang: String): String =
    FalqCoreBridge.nativeHighlightJson(code, lang) ?: "[]"

  override fun diffUnified(oldText: String, newText: String, contextLines: Double): String =
    FalqCoreBridge.nativeDiffUnified(oldText, newText, contextLines.toInt()) ?: ""

  override fun mdRenderHtml(markdown: String): String =
    FalqCoreBridge.nativeMdRenderHtml(markdown) ?: ""

  override fun renderMermaidSvg(source: String): String =
    FalqCoreBridge.nativeRenderMermaidSvg(source) ?: ""

  override fun liveHashScope(scope: String): Double =
    FalqCoreBridge.nativeLiveHashScope(scope).toDouble()

  override fun livePluginTableId(pluginId: String, tableName: String): Double =
    FalqCoreBridge.nativeLivePluginTableId(pluginId, tableName).toDouble()

  override fun liveReplicaApply(reqJson: String): String? =
    FalqCoreBridge.nativeLiveReplicaApply(reqJson)

  override fun livePackSplice(jsonStr: String): ArrayBuffer? {
    val packed = FalqCoreBridge.nativeLivePackSplice(jsonStr) ?: return null
    return ArrayBuffer.copy(ByteBuffer.wrap(packed))
  }

  override fun liveUnpackSplice(packed: ArrayBuffer): String? {
    val dup = packed.getBuffer(false).duplicate()
    val bytes = ByteArray(dup.remaining())
    dup.get(bytes)
    return FalqCoreBridge.nativeLiveUnpackSplice(bytes)
  }

  override fun mirrorApplyCommit(dbPath: String, commitJson: String): String? =
    FalqCoreBridge.nativeMirrorApplyCommit(dbPath, commitJson)

  override fun mirrorListRows(dbPath: String, tableId: Double, scope: String): String? =
    FalqCoreBridge.nativeMirrorListRows(dbPath, tableId.toInt(), scope)
}
