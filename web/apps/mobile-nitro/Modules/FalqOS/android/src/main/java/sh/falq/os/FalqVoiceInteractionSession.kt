package sh.falq.os

import android.app.assist.AssistContent
import android.app.assist.AssistStructure
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.service.voice.VoiceInteractionSession
import androidx.annotation.RequiresApi
import java.util.concurrent.atomic.AtomicReference
import org.json.JSONArray
import org.json.JSONObject

/**
 * Captures compact screen assist structure when Falq is invoked as the Default Digital Assistant,
 * stores the latest context JSON, and launches Falq (`falq://mode/assist`).
 */
class FalqVoiceInteractionSession(context: Context) : VoiceInteractionSession(context) {
  @RequiresApi(Build.VERSION_CODES.Q)
  override fun onHandleAssist(state: AssistState) {
    super.onHandleAssist(state)
    recordAssist(state.assistStructure, state.assistContent)
    launchFalqAssistant()
  }

  @Suppress("DEPRECATION", "OVERRIDE_DEPRECATION")
  override fun onHandleAssist(
    data: Bundle?,
    structure: AssistStructure?,
    content: AssistContent?,
  ) {
    super.onHandleAssist(data, structure, content)
    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.Q) {
      recordAssist(structure, content)
      launchFalqAssistant()
    }
  }

  private fun recordAssist(structure: AssistStructure?, content: AssistContent?) {
    val payload = JSONObject()
    payload.put("timestampMs", System.currentTimeMillis())

    val component = structure?.activityComponent
    if (component != null) {
      payload.put("packageName", component.packageName)
      payload.put("activityName", component.className)
    }

    content?.webUri?.toString()?.let { uri ->
      if (uri.isNotBlank()) payload.put("webUri", uri)
    }

    val texts = JSONArray()
    if (structure != null) {
      val windowCount = structure.windowNodeCount.coerceAtMost(MAX_WINDOWS)
      for (i in 0 until windowCount) {
        val windowNode = structure.getWindowNodeAt(i)
        windowNode.rootViewNode?.let { collectTexts(it, texts, 0) }
      }
    }
    payload.put("texts", texts)

    lastAssistContextJson.set(payload.toString())
  }

  private fun collectTexts(
    node: AssistStructure.ViewNode,
    out: JSONArray,
    depth: Int,
  ) {
    if (depth > MAX_DEPTH || out.length() >= MAX_TEXT_NODES) return

    val text = node.text?.toString()?.trim().orEmpty()
    val desc = node.contentDescription?.toString()?.trim().orEmpty()
    val value = text.ifEmpty { desc }
    if (value.isNotEmpty()) {
      out.put(value.take(MAX_TEXT_LEN))
    }

    val childCount = node.childCount
    for (i in 0 until childCount) {
      if (out.length() >= MAX_TEXT_NODES) break
      val child = node.getChildAt(i) ?: continue
      collectTexts(child, out, depth + 1)
    }
  }

  private fun launchFalqAssistant() {
    val intent =
      Intent(Intent.ACTION_VIEW, Uri.parse("falq://mode/assist")).apply {
        setPackage(context.packageName)
        addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TOP)
      }
    runCatching { context.startActivity(intent) }
    hide()
  }

  companion object {
    private const val MAX_WINDOWS = 4
    private const val MAX_DEPTH = 16
    private const val MAX_TEXT_NODES = 80
    private const val MAX_TEXT_LEN = 200

    private val lastAssistContextJson = AtomicReference("{}")

    fun getLastAssistContextJson(): String = lastAssistContextJson.get()
  }
}
